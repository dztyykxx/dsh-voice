/**
 * 这里保留已实测的字节布局。探针和发布包共用这份 JS，避免安装到 node_modules 后加载 TS。
 * Doubao speech wire protocol: binary framing shared by streaming ASR and
 * bidirectional TTS.
 *
 * Provenance:
 * - ASR framing, header bits, and the server-response parser follow the official
 *   sample published with the Volcengine ASR docs (constants ProtocolVersion /
 *   MessageType / MessageTypeSpecificFlags / SerializationType / CompressionType).
 * - TTS event ids and the `0x04` event flag follow the published TTS packet
 *   layout: message byte `0x14` (full client request + event), response
 *   `0x94` (full server) and `0xB4` (audio-only server), events
 *   1/2/100/102/200 outbound and 50/150/152/350/351/352 inbound.
 *
 * Everything here is pure and unit-tested; no sockets, no timers.
 */

import { gzipSync, gunzipSync } from 'node:zlib'

/** Protocol version 1 with a 4-byte header. */
export const PROTOCOL_VERSION = 0b0001
export const HEADER_SIZE = 4

export const MessageType = {
  FullClient: 0b0001,
  AudioOnlyClient: 0b0010,
  FullServer: 0b1001,
  AudioOnlyServer: 0b1011,
  Error: 0b1111,
}

export const Flags = {
  None: 0b0000,
  PositiveSequence: 0b0001,
  LastWithoutSequence: 0b0010,
  NegativeSequence: 0b0011,
  Event: 0b0100,
}

export const Serialization = {
  None: 0b0000,
  Json: 0b0001,
}

export const Compression = {
  None: 0b0000,
  Gzip: 0b0001,
}

/** Event ids for bidirectional TTS. */
export const TtsEvent = {
  // outbound
  StartConnection: 1,
  FinishConnection: 2,
  StartSession: 100,
  CancelSession: 101,
  FinishSession: 102,
  TaskRequest: 200,
  // inbound
  ConnectionStarted: 50,
  ConnectionFailed: 51,
  ConnectionFinished: 52,
  SessionStarted: 150,
  SessionFinished: 152,
  SessionFailed: 153,
  TTSSentenceStart: 350,
  TTSSentenceEnd: 351,
  TTSResponse: 352,
}

/** Encode the fixed 4-byte header. */
export function encodeHeader(header) {
  return Buffer.from([
    (PROTOCOL_VERSION << 4) | (HEADER_SIZE / 4),
    (header.messageType << 4) | header.flags,
    (header.serialization << 4) | header.compression,
    0x00,
  ])
}

/**
 * One ASR frame: header, optional sequence (int32), payload size (uint32),
 * payload. This is the layout the official sample writes.
 */
export function encodeAsrFrame(options) {
  const serialization = options.serialization ?? Serialization.None
  const compression = options.compression ?? Compression.None
  const header = encodeHeader({
    messageType: options.messageType,
    flags: options.flags,
    serialization,
    compression,
  })
  const parts = [header]
  if (options.flags & Flags.PositiveSequence || options.flags === Flags.NegativeSequence) {
    const seq = Buffer.alloc(4)
    seq.writeInt32BE(options.sequence ?? 0)
    parts.push(seq)
  }
  const payload = options.payload ?? Buffer.alloc(0)
  const size = Buffer.alloc(4)
  size.writeUInt32BE(payload.length)
  parts.push(size, payload)
  return Buffer.concat(parts)
}

/** First ASR packet: JSON config, gzip-compressed, positive sequence. */
export function encodeAsrFullClientRequest(
  sequence,
  config,
  gzip = true,
) {
  const raw = Buffer.from(JSON.stringify(config), 'utf8')
  return encodeAsrFrame({
    messageType: MessageType.FullClient,
    flags: Flags.PositiveSequence,
    sequence,
    serialization: Serialization.Json,
    compression: gzip ? Compression.Gzip : Compression.None,
    payload: gzip ? gzipSync(raw) : raw,
  })
}

/**
 * Audio packet. The final one flips to the negative-sequence flag so the server
 * knows the stream ended; this is what triggers the closing result.
 */
export function encodeAsrAudioPacket(
  sequence,
  pcm,
  options = {},
) {
  const last = options.last === true
  const gzip = options.gzip === true
  return encodeAsrFrame({
    messageType: MessageType.AudioOnlyClient,
    flags: last ? Flags.NegativeSequence : Flags.PositiveSequence,
    sequence: last ? -Math.abs(sequence) : sequence,
    compression: gzip ? Compression.Gzip : Compression.None,
    payload: gzip ? gzipSync(pcm) : pcm,
  })
}

/**
 * One bidirectional TTS event frame.
 *
 * Connection-level events (1, 2) are `header + event + size + payload`.
 * Session-level events (100, 101, 102, 200) additionally carry the session id:
 * `header + event + uint32 id-length + id + size + payload`. Omitting it makes
 * the server answer `parse payload size failed: body too short`.
 */
export function encodeTtsEventFrame(
  event,
  payload,
  options = {},
) {
  const body = { ...(payload) }
  // The body repeats the event as an int32; the server rejects a string here.
  if (options.includeEvent !== false) body.event = event
  const raw = Buffer.from(JSON.stringify(body), 'utf8')
  const gzip = options.gzip === true
  const header = encodeHeader({
    messageType: MessageType.FullClient,
    flags: Flags.Event,
    serialization: Serialization.Json,
    compression: gzip ? Compression.Gzip : Compression.None,
  })
  const eventBuffer = Buffer.alloc(4)
  eventBuffer.writeInt32BE(event)
  const size = Buffer.alloc(4)
  const payloadBuffer = gzip ? gzipSync(raw) : raw
  size.writeUInt32BE(payloadBuffer.length)

  const parts = [header, eventBuffer]
  if (options.sessionId) {
    const id = Buffer.from(options.sessionId, 'utf8')
    const idLength = Buffer.alloc(4)
    idLength.writeUInt32BE(id.length)
    parts.push(idLength, id)
  }
  parts.push(size, payloadBuffer)
  return Buffer.concat(parts)
}

function readInt32(buffer, offset) {
  return buffer.readInt32BE(offset)
}

function readUInt32(buffer, offset) {
  return buffer.readUInt32BE(offset)
}

/**
 * Parse a server frame. ASR responses carry a sequence and possibly the
 * last-packet flag; TTS responses carry an event id instead.
 *
 * TTS audio-only frames prefix the payload with a session id
 * (`uint32 length + bytes`); the parser strips it and returns the audio.
 */
export function parseServerFrame(input) {
  if (input.length < HEADER_SIZE) throw new Error(`frame too short: ${input.length} bytes`)
  const headerSize = (input[0] & 0x0f) * 4
  const messageType = input[1] >> 4
  const flags = input[1] & 0x0f
  const serialization = input[2] >> 4
  const compression = input[2] & 0x0f

  let offset = headerSize
  const frame = {
    messageType,
    flags,
    serialization,
    compression,
    last: false,
    payloadSize: 0,
    body: Buffer.alloc(0),
  }

  if (flags & Flags.PositiveSequence) {
    frame.sequence = readInt32(input, offset)
    offset += 4
  }
  if (flags & Flags.LastWithoutSequence) frame.last = true
  if (flags & Flags.Event) {
    frame.event = readInt32(input, offset)
    offset += 4
  }

  let payloadOffset = offset

  if (messageType === MessageType.Error) {
    frame.code = readInt32(input, offset)
    frame.payloadSize = readUInt32(input, offset + 4)
    payloadOffset = offset + 8
  } else if (messageType === MessageType.AudioOnlyServer) {
    // TTS audio: uint32 session-id length, session id, then uint32 size + audio.
    const sessionLength = readUInt32(input, offset)
    if (sessionLength <= input.length - offset - 4) {
      payloadOffset = offset + 4 + sessionLength
      frame.payloadSize = readUInt32(input, payloadOffset)
      payloadOffset += 4
    } else {
      frame.payloadSize = input.length - offset
    }
  } else {
    frame.payloadSize = readUInt32(input, offset)
    payloadOffset = offset + 4
  }

  const declared = Math.max(0, Math.min(frame.payloadSize, input.length - payloadOffset))
  let body = input.subarray(payloadOffset, payloadOffset + declared)
  if (declared !== frame.payloadSize) {
    frame.leftover = input.subarray(payloadOffset + declared)
  }
  if (compression === Compression.Gzip && body.length > 0) body = gunzipSync(body)
  frame.body = body

  if (messageType === MessageType.AudioOnlyServer) {
    frame.audio = body
    frame.payloadSize = body.length
  } else if (serialization === Serialization.Json && body.length > 0) {
    try {
      frame.json = JSON.parse(body.toString('utf8'))
    } catch {
      // Leave `body` for the caller; a malformed payload is diagnostic data.
    }
  }
  return frame
}

/** PCM/RIFF helpers, enough for a 16 kHz mono 16-bit fixture. */

export function isWav(buffer) {
  return buffer.length >= 44 && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WAVE'
}

export function parseWav(buffer) {
  if (!isWav(buffer)) throw new Error('not a RIFF/WAVE file')
  const channels = buffer.readUInt16LE(22)
  const sampleRate = buffer.readUInt32LE(24)
  const bitsPerSample = buffer.readUInt16LE(34)
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = buffer.subarray(offset, offset + 4).toString('ascii')
    const size = buffer.readUInt32LE(offset + 4)
    if (id === 'data') {
      return { channels, sampleRate, bitsPerSample, data: buffer.subarray(offset + 8, offset + 8 + size) }
    }
    offset += 8 + size + (size % 2)
  }
  throw new Error('WAVE file has no data chunk')
}

/** Wrap bare PCM in a 44-byte RIFF header so the result is playable. */
export function encodeWav(
  pcm,
  options,
) {
  const channels = options.channels ?? 1
  const bits = options.bitsPerSample ?? 16
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(options.sampleRate, 24)
  header.writeUInt32LE((options.sampleRate * channels * bits) / 8, 28)
  header.writeUInt16LE((channels * bits) / 8, 32)
  header.writeUInt16LE(bits, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

/** Bytes per second of PCM, for segment sizing. */
export function pcmBytesPerSecond(info) {
  return (info.sampleRate * info.channels * info.bitsPerSample) / 8
}
