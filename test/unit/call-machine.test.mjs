import test from 'node:test'
import assert from 'node:assert/strict'

import { INITIAL_STATE, STATES, isLive, reduce, run } from '../../src/call-machine.mjs'

test('a call starts idle and nothing is live yet', () => {
  assert.equal(INITIAL_STATE, 'idle')
  assert.equal(isLive(INITIAL_STATE), false)
  for (const state of STATES) assert.equal(typeof state, 'string')
})

test('starting a call opens the microphone', () => {
  const step = reduce('idle', 'call/start')
  assert.equal(step.state, 'listening')
  assert.equal(step.ignored, false)
  assert.deepEqual(step.effects, ['start_capture'])
})

test('the user finishing speech commits the turn and releases the mic', () => {
  const step = reduce('listening', 'user/speech-end')
  assert.equal(step.state, 'thinking')
  assert.deepEqual(step.effects, ['stop_capture', 'flush_capture'])
})

test('the agent speaking takes the floor from thinking', () => {
  const step = reduce('thinking', 'agent/speech-start')
  assert.equal(step.state, 'speaking')
  assert.deepEqual(step.effects, [])
})

test('barge-in stops playback and re-opens the microphone immediately', () => {
  const step = reduce('speaking', 'user/speech-start')
  assert.equal(step.state, 'listening')
  assert.deepEqual(step.effects, ['stop_playback', 'cancel_upstream', 'start_capture'])
})

test('finishing a reply returns to listening without stopping capture', () => {
  const step = reduce('speaking', 'agent/speech-end')
  assert.equal(step.state, 'listening')
  assert.deepEqual(step.effects, [])
})

test('ending a call releases every resource', () => {
  for (const state of ['listening', 'thinking', 'speaking']) {
    const step = reduce(state, 'call/end')
    assert.equal(step.state, 'idle', `from ${state}`)
    assert.deepEqual(step.effects, ['stop_capture', 'stop_playback', 'cancel_upstream'], `from ${state}`)
  }
})

test('an error always lands in idle and stops everything', () => {
  for (const state of ['listening', 'thinking', 'speaking']) {
    const step = reduce(state, 'call/error')
    assert.equal(step.state, 'idle', `from ${state}`)
    assert.equal(step.effects.includes('stop_playback'), true)
  }
})

test('events that do not apply are ignored rather than guessed', () => {
  for (const event of ['user/speech-start', 'user/speech-end', 'agent/speech-start', 'agent/speech-end', 'call/error']) {
    const step = reduce('idle', event)
    assert.equal(step.state, 'idle', `${event} must not start a call`)
    assert.equal(step.ignored, true, `${event} must be reported as ignored`)
    assert.deepEqual(step.effects, [])
  }
})

test('a full turn with an interruption replays deterministically', () => {
  const { state, effects, ignored } = run([
    'call/start',
    'user/speech-start',
    'user/speech-end',
    'agent/speech-start',
    'user/speech-start', // barge-in mid-answer
    'user/speech-end',
    'agent/speech-start',
    'agent/speech-end',
    'call/end',
  ])
  assert.equal(state, 'idle')
  assert.deepEqual(ignored, [])
  assert.deepEqual(effects, [
    'start_capture',
    'stop_capture', 'flush_capture',
    'stop_playback', 'cancel_upstream', 'start_capture',
    'stop_capture', 'flush_capture',
    'stop_capture', 'stop_playback', 'cancel_upstream',
  ])
})

test('reduce never mutates the input state', () => {
  const before = 'speaking'
  reduce(before, 'call/end')
  assert.equal(before, 'speaking')
})
