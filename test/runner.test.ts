import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { MAX_UNUSED_PAIRING_CODES } from '../src/constants.js';
import type { Fetch } from '../src/http.js';
import { ListenerRunner } from '../src/runner.js';
import type { PairingPoll, PairingStart, SeekquelClient } from '../src/seekquel.js';
import { newListener } from '../src/state.js';

const EXPIRES_IN_SECONDS = 900;
const INTERVAL_SECONDS = 2;
const STEP_MS = INTERVAL_SECONDS * 1000;
const START = Date.parse('2026-12-09T08:00:00');

interface Calls {
  starts: number;
  polls: number;
}

function scene(): { runner: ListenerRunner; calls: Calls; clock: { now: number } } {
  const calls: Calls = { starts: 0, polls: 0 };
  const clock = { now: START };
  const seekquel = {
    startPairing: async (): Promise<PairingStart> => {
      calls.starts++;

      return { deviceCode: `device-${calls.starts}`, userCode: 'ABCD-EFGH', expiresInSeconds: EXPIRES_IN_SECONDS, intervalSeconds: INTERVAL_SECONDS };
    },
    pollPairing: async (): Promise<PairingPoll> => {
      calls.polls++;

      return { outcome: 'pending' };
    },
  } as unknown as SeekquelClient;
  const fetcher: Fetch = async () => {
    throw new Error('No source request is expected while pairing.');
  };
  const listener = newListener({ kind: 'audiobookshelf', url: 'http://abs.test', token: 'abs-token', refreshToken: null }, 'tester');
  const runner = new ListenerRunner(listener, {
    config: loadConfig({}),
    seekquel,
    fetcher,
    now: () => clock.now,
    save: async () => undefined,
    log: () => undefined,
  });

  return { runner, calls, clock };
}

async function runFor(runner: ListenerRunner, clock: { now: number }, ms: number): Promise<void> {
  const end = clock.now + ms;

  while (clock.now < end) {
    await runner.tick();
    clock.now += STEP_MS;
  }
}

test('a Bridge nobody approves stops asking for codes after three expire, and opening the page starts again', async () => {
  const { runner, calls, clock } = scene();

  await runFor(runner, clock, (MAX_UNUSED_PAIRING_CODES + 2) * EXPIRES_IN_SECONDS * 1000);

  assert.equal(calls.starts, MAX_UNUSED_PAIRING_CODES);
  assert.equal(runner.pairingPaused, true);
  assert.equal(runner.pairing, null);

  const pollsWhilePaused = calls.polls;

  await runFor(runner, clock, EXPIRES_IN_SECONDS * 1000);

  assert.equal(calls.polls, pollsWhilePaused);

  runner.resumePairing();
  await runFor(runner, clock, STEP_MS);

  assert.equal(calls.starts, MAX_UNUSED_PAIRING_CODES + 1);
  assert.equal(runner.pairingPaused, false);
  assert.notEqual(runner.pairing, null);
});
