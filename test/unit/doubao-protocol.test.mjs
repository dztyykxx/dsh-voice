import test from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync, gunzipSync } from 'node:zlib'

import {
  MessageType,
  Flags,
  Serialization,
  Compression,
  TtsEvent,
  encodeAsrAudioPacket,
  encodeAsrFullClientRequest,
  encodeHeader,
  encodeTtsEventFrame,
  encodeWav,
  isWav,
  parseServerFrame,
  parseWav,
  pcmBytesPerSecond,
} from '../../src/doubao/protocol.mjs'

test('the fixed header encodes version, type, flags, serialization and compression', () => {
  assert.deepEqual(
    [...encodeHeader({ messageType: MessageType.FullClient, flags: Flags.PositiveSequence, serialization: Serialization.Json, compression: Compression.Gzip })],
    [0x11, 0x11, 0x11, 0x00],
  )
  assert.deepEqual(
    [...encodeHeader({ messageType: MessageType.FullClient, flags: Flags.Event, serialization: Serialization.Json, compression: Compression.None })],
    [0x11, 0x14, 0x10, 0x00],
  )
})

test('the ASR first packet is a gzipped JSON request with a positive sequence', () => {
  const frame = encodeAsrFullClientRequest(1, { request: { model_name: 'bigmodel' } }, true)
  assert.equal(frame[0], 0x11)
  assert.equal(frame[1], 0x11)
  assert.equal(frame[2], 0x11)
  assert.equal(frame.readInt32BE(4), 1)
  const size = frame.readUInt32BE(8)
  assert.equal(size, frame.length - 12)
  const body = JSON.parse(gunzipSync(frame.subarray(12)).toString('utf8'))
  assert.equal(body.request.model_name, 'bigmodel')
})

test('audio packets carry a positive sequence, and the last one goes negative', () => {
  const pcm = Buffer.alloc(6400, 1)
  const middle = encodeAsrAudioPacket(2, pcm)
  assert.equal(middle[1], 0x21, 'audio-only + positive sequence')
  assert.equal(middle.readInt32BE(4), 2)
  assert.equal(middle.readUInt32BE(8), pcm.length)
  assert.deepEqual(middle.subarray(12), pcm, 'uncompressed payload is the raw PCM')

  const last = encodeAsrAudioPacket(3, Buffer.alloc(0), { last: true })
  assert.equal(last[1], 0x23, 'audio-only + negative sequence')
  assert.equal(last.readInt32BE(4), -3)
})

test('a full server response parses sequence, last-packet flag and JSON body', () => {
  const payload = gzipSync(Buffer.from(JSON.stringify({ result: { text: '你好', utterances: [{ text: '你好', definite: true }] } })))
  const frame = Buffer.concat([
    encodeHeader({ messageType: MessageType.FullServer, flags: Flags.PositiveSequence, serialization: Serialization.Json, compression: Compression.Gzip }),
    int32(2),
    uint32(payload.length),
    payload,
  ])
  const parsed = parseServerFrame(frame)
  assert.equal(parsed.messageType, MessageType.FullServer)
  assert.equal(parsed.sequence, 2)
  assert.equal(parsed.last, false)
  assert.equal(parsed.json.result.text, '你好')
})

test('the last-packet bit is read from the flags', () => {
  const payload = Buffer.from(JSON.stringify({ result: { text: '完' } }))
  const frame = Buffer.concat([
    Buffer.from([0x11, 0x93, 0x10, 0x00]), // full server + sequence + last
    int32(7),
    uint32(payload.length),
    payload,
  ])
  const parsed = parseServerFrame(frame)
  assert.equal(parsed.last, true)
  assert.equal(parsed.sequence, 7)
})

test('an error frame exposes the code and the message body', () => {
  const message = Buffer.from(JSON.stringify({ message: 'invalid audio' }))
  const frame = Buffer.concat([
    Buffer.from([0x11, 0xf0, 0x10, 0x00]),
    int32(45000151),
    uint32(message.length),
    message,
  ])
  const parsed = parseServerFrame(frame)
  assert.equal(parsed.messageType, MessageType.Error)
  assert.equal(parsed.code, 45000151)
  assert.equal(parsed.json.message, 'invalid audio')
})

test('a connection-level TTS event is header + event + size + payload', () => {
  const frame = encodeTtsEventFrame(TtsEvent.StartConnection, {})
  assert.equal(frame[1], 0x14)
  assert.equal(frame.readInt32BE(4), TtsEvent.StartConnection)
  const size = frame.readUInt32BE(8)
  const body = JSON.parse(frame.subarray(12, 12 + size).toString('utf8'))
  assert.equal(body.event, 1, 'the body repeats the event as an int32')
})

test('a session-level TTS event carries the session id before the payload', () => {
  const frame = encodeTtsEventFrame(
    TtsEvent.StartSession,
    { req_params: { speaker: 'x' } },
    { sessionId: 'sess-1' },
  )
  assert.equal(frame.readInt32BE(4), 100)
  const idLength = frame.readUInt32BE(8)
  assert.equal(frame.subarray(12, 12 + idLength).toString('utf8'), 'sess-1')
  const sizeOffset = 12 + idLength
  const size = frame.readUInt32BE(sizeOffset)
  const body = JSON.parse(frame.subarray(sizeOffset + 4, sizeOffset + 4 + size).toString('utf8'))
  assert.equal(body.req_params.speaker, 'x')
  assert.equal(body.event, 100)
})

test('a TTS audio frame strips the session id and returns audio', () => {
  const sessionId = Buffer.from('session-1')
  const audio = Buffer.alloc(96, 7)
  const frame = Buffer.concat([
    Buffer.from([0x11, 0xb4, 0x10, 0x00]), // audio-only server + event
    int32(TtsEvent.TTSResponse),
    uint32(sessionId.length),
    sessionId,
    uint32(audio.length),
    audio,
  ])
  const parsed = parseServerFrame(frame)
  assert.equal(parsed.messageType, MessageType.AudioOnlyServer)
  assert.equal(parsed.event, TtsEvent.TTSResponse)
  assert.equal(parsed.audio.length, 96)
  assert.equal(parsed.audio[0], 7)
})

test('WAV parsing and segment sizing match a 16 kHz mono 16-bit file', () => {
  const wav = makeWav(Buffer.alloc(3200, 3), 16_000, 1, 16)
  assert.equal(isWav(wav), true)
  const info = parseWav(wav)
  assert.equal(info.sampleRate, 16_000)
  assert.equal(info.channels, 1)
  assert.equal(info.bitsPerSample, 16)
  assert.equal(info.data.length, 3200)
  assert.equal(pcmBytesPerSecond(info), 32_000, '32000 bytes per second at 16 kHz mono 16-bit')
})

test('a WAV written from bare PCM parses back to the same samples', () => {
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0])
  const wav = encodeWav(pcm, { sampleRate: 16_000 })
  const info = parseWav(wav)
  assert.equal(info.sampleRate, 16_000)
  assert.equal(info.channels, 1)
  assert.equal(info.bitsPerSample, 16)
  assert.deepEqual([...info.data], [...pcm])
})

test('a truncated frame is rejected instead of guessed', () => {
  assert.throws(() => parseServerFrame(Buffer.from([0x11, 0x90])), /too short/)
})

function int32(value) {
  const buffer = Buffer.alloc(4)
  buffer.writeInt32BE(value)
  return buffer
}

function uint32(value) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32BE(value)
  return buffer
}

function makeWav(data, sampleRate, channels, bits) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE((sampleRate * channels * bits) / 8, 28)
  header.writeUInt16LE((channels * bits) / 8, 32)
  header.writeUInt16LE(bits, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}
