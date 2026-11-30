import test from 'node:test';
import assert from 'node:assert/strict';
import { CIE_CHART, cieMarker, waveformDisplay, waveformSvg } from '../src/charts.js';

test('CIE diagram has a spectral boundary and Planckian locus without a placeholder point', () => {
  const boundary = /<polygon points="([^"]+)"/.exec(CIE_CHART)[1].split(' ');
  assert.ok(boundary.every((point) => Number(point.split(',')[0]) <= 360));
  assert.match(CIE_CHART, /stroke-dasharray/);
  assert.equal(cieMarker(null), '');
  assert.equal(cieMarker({ x: 0, y: 0 }), '');
  assert.equal(cieMarker({ x: 0.6, y: 0.6 }), '');
  assert.match(cieMarker({ x: 0.425, y: 0.425 }), /cx="200" cy="180"/);
});

test('waveform uses the time of the last sample and scales the whole trace to the reference lux', () => {
  const capture = { sampleRate: 1000, coupled: [0, 3, 6], waveform: [10, 13, 16] };
  const wave = waveformDisplay(capture, 30);
  assert.deepEqual(wave.samples, [0, 30, 60]);
  assert.equal(wave.stepMs, 1);
  assert.equal(wave.endMs, 2);
  assert.deepEqual(wave.stats, { min: 0, max: 60, mean: 30 });
  assert.match(waveformSvg(wave), /estimated lx/);
  assert.match(waveformSvg(wave), /Time \(ms\)/);

  for (const reason of ['lowSignal', 'saturated', 'pedestalSuspect', 'slack']) {
    const raw = waveformDisplay({ ...capture, [reason]: true }, 30);
    assert.equal(raw.samples, capture.waveform);
    assert.equal(raw.ceiling, 4095);
    assert.equal(raw.stats, null);
    assert.match(waveformSvg(raw), /Sensor counts/);
  }
  assert.equal(waveformDisplay(capture, null).stats, null);
});
