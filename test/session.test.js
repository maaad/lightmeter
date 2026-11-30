import { test } from 'node:test';
import assert from 'node:assert/strict';

import { OppleMeter } from '../src/meter.js';
import { FLICKER_PERIODS } from '../src/flicker.js';
import { installFakeBluetooth } from './fake-bluetooth.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Rory, 28 Sep 2026: the meter dropped its link during service discovery, and
// every retry in the same tab then failed the same way. The failed session was
// still listening on the shared device and ran its auto-reconnect behind the
// page's back, grabbing the meter and cancelling the next attempt.
test('a failed connect leaves nothing running on the meter', async () => {
  const fake = installFakeBluetooth({ dropAfter: (n) => (n === 1 ? 5 : null) });
  const first = new OppleMeter();
  await assert.rejects(first.connect(), /GATT Server is disconnected/);
  await sleep(1200); // past the first auto-reconnect delay
  assert.equal(fake.links, 1, 'the failed session reopened the link');
  assert.equal(fake.device.gatt.connected, false);

  const second = new OppleMeter();
  await second.connect();
  assert.equal(second.connected, true);
  assert.equal(second.modelName(), 'Light Master 4');
  second.disconnect();
});

test('Disconnect releases the meter and nothing takes it back', async () => {
  const fake = installFakeBluetooth({ dropAfter: (n) => (n === 1 ? 5 : null) });
  await assert.rejects(new OppleMeter().connect());
  const meter = new OppleMeter();
  await meter.connect();
  meter.disconnect();
  await sleep(1200);
  assert.equal(fake.device.gatt.connected, false, 'something reconnected after Disconnect');
  assert.equal(fake.links, 2);
});

test('a live session still reconnects by itself after a dropped link', async () => {
  const fake = installFakeBluetooth();
  const meter = new OppleMeter();
  await meter.connect();
  meter.startPolling(200);
  fake.drop();
  await sleep(1200);
  assert.equal(meter.connected, true);
  assert.equal(fake.links, 2);
  meter.disconnect();
});

test('flicker keeps an in-flight photometry poll from scheduling a new poll mid-capture', async () => {
  const meter = new OppleMeter();
  meter.server = { connected: true };
  meter.writeChar = {};
  let calls = 0;
  const pollStarted = Promise.withResolvers();
  const pollDone = Promise.withResolvers();
  const flickerStarted = Promise.withResolvers();
  const flickerDone = Promise.withResolvers();
  meter.measure = async () => {
    if (++calls === 1) {
      pollStarted.resolve();
      await pollDone.promise;
    }
    return {};
  };
  meter.requestFlicker = async () => {
    flickerStarted.resolve();
    await flickerDone.promise;
    return { frequency: 0, modulationDepth: 0, flickerIndex: 0, detected: false };
  };

  meter.startPolling(10);
  try {
    await pollStarted.promise;
    const capture = meter.measureFlicker();
    pollDone.resolve();
    await flickerStarted.promise;
    await sleep(40);
    assert.equal(calls, 1);

    const resumed = new Promise((resolve) => meter.addEventListener('reading', resolve, { once: true }));
    flickerDone.resolve();
    await capture;
    await resumed;
    assert.equal(calls, 2);
  } finally {
    meter.stopPolling();
    flickerDone.resolve();
    meter.server.connected = false;
  }
});

test('flicker results retain attempted passes when the follow-up fails', async () => {
  const { broad, fine } = FLICKER_PERIODS;
  const meter = new OppleMeter();
  const first = { period: broad, detected: true, frequency: 0, modulationDepth: 8.42, flickerIndex: 0.0151 };
  meter.requestFlicker = async (period) => {
    if (period === broad) return first;
    throw new Error('test timeout');
  };

  const result = await meter.measureFlicker();
  assert.equal(result.period, broad);
  assert.deepEqual(result.attemptedPeriods, [broad, fine]);
  assert.deepEqual(result.passes, { [broad]: first });
});
