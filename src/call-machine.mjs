// M0 的离线状态机实验，仅保留历史测试与初始值。实时通话由 client.js 的 Call 管理。
// 旧实验在发言结束后会停麦，不能直接用于持续收音的原型。
/**
 * Pure call state machine for the voice panel.
 *
 * One call moves through four states. Nothing in this module touches audio,
 * the network, React, or Cordis: it maps (state, event) to the next state plus
 * the side effects the caller must perform. That keeps the hard part — who is
 * allowed to speak when — unit-testable without a browser or a Host.
 *
 * @module dsh-voice/call-machine
 */

/** @typedef {'idle' | 'listening' | 'thinking' | 'speaking'} CallState */

/** States where the microphone is open and the call is live. */
const LIVE = new Set(['listening', 'thinking', 'speaking'])

/**
 * Side effects a caller performs after a transition. The machine never performs
 * them itself.
 * @typedef {'start_capture' | 'stop_capture' | 'flush_capture' | 'stop_playback'
 *   | 'cancel_upstream' | 'announce_idle'} CallEffect
 */

/**
 * Each entry: event name -> { to, effects }.
 * A missing entry means "this event is ignored in this state".
 * @type {Record<CallState, Record<string, { to: CallState, effects: CallEffect[] }>>}
 */
const TRANSITIONS = {
  idle: {
    'call/start': { to: 'listening', effects: ['start_capture'] },
  },
  listening: {
    // Barge-in while the user is already talking changes nothing.
    'user/speech-start': { to: 'listening', effects: [] },
    'user/speech-end': { to: 'thinking', effects: ['stop_capture', 'flush_capture'] },
    'call/end': { to: 'idle', effects: ['stop_capture', 'stop_playback', 'cancel_upstream'] },
    // The agent may speak before the user's turn is committed (greeting).
    'agent/speech-start': { to: 'speaking', effects: ['stop_capture'] },
    'call/error': { to: 'idle', effects: ['stop_capture', 'stop_playback', 'cancel_upstream'] },
  },
  thinking: {
    'agent/speech-start': { to: 'speaking', effects: [] },
    'user/speech-start': { to: 'listening', effects: ['start_capture', 'cancel_upstream'] },
    'call/end': { to: 'idle', effects: ['stop_capture', 'stop_playback', 'cancel_upstream'] },
    'call/error': { to: 'idle', effects: ['stop_capture', 'stop_playback', 'cancel_upstream'] },
  },
  speaking: {
    // Barge-in: the user takes the floor, playback stops immediately.
    'user/speech-start': { to: 'listening', effects: ['stop_playback', 'cancel_upstream', 'start_capture'] },
    'agent/speech-end': { to: 'listening', effects: [] },
    'call/end': { to: 'idle', effects: ['stop_capture', 'stop_playback', 'cancel_upstream'] },
    'call/error': { to: 'idle', effects: ['stop_capture', 'stop_playback', 'cancel_upstream'] },
  },
}

/** The state every call starts in. */
export const INITIAL_STATE = /** @type {CallState} */ ('idle')

/** Every state name, for assertions and UI labels. */
export const STATES = /** @type {CallState[]} */ (['idle', 'listening', 'thinking', 'speaking'])

/**
 * Apply one event.
 * @param {CallState} state - current state.
 * @param {string} event - event name such as `user/speech-start`.
 * @returns {{ state: CallState, effects: CallEffect[], ignored: boolean }}
 */
export function reduce(state, event) {
  const next = TRANSITIONS[state]?.[event]
  if (!next) return { state, effects: [], ignored: true }
  return { state: next.to, effects: [...next.effects], ignored: false }
}

/**
 * Whether a call is live (microphone open, UI should show an active call).
 * @param {CallState} state
 * @returns {boolean}
 */
export function isLive(state) {
  return LIVE.has(state)
}

/**
 * Drive a machine from a list of events. Used by tests and by replaying a
 * recorded call log; the live client now manages its own continuous capture.
 * @param {string[]} events
 * @param {CallState} [from]
 * @returns {{ state: CallState, effects: CallEffect[], ignored: string[] }}
 */
export function run(events, from = INITIAL_STATE) {
  let state = from
  /** @type {CallEffect[]} */
  const effects = []
  /** @type {string[]} */
  const ignored = []
  for (const event of events) {
    const step = reduce(state, event)
    state = step.state
    effects.push(...step.effects)
    if (step.ignored) ignored.push(event)
  }
  return { state, effects, ignored }
}
