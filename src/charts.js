import { CMF_1931_2DEG, WL_START, WL_STEP } from './cie-data.js';
import { spdOfPlanck, spdToXyz, wavelengthToCss, xyzToXy } from './colour.js';

const cieX = (x) => 40 + 320 * x / 0.85;
const cieY = (y) => 340 - 320 * y / 0.85;
const ciePoint = ([x, y]) => `${cieX(x).toFixed(2)},${cieY(y).toFixed(2)}`;
const spectralPoints = [];
// The rounded CIE table loses the red-tail chromaticity once its values approach zero.
for (let i = 0; WL_START + i / 3 * WL_STEP <= 700; i += 3) {
  spectralPoints.push(ciePoint(xyzToXy(...CMF_1931_2DEG.slice(i, i + 3))));
}

const cieGrid = Array.from({ length: 9 }, (_, i) => {
  const x = cieX(i / 10);
  const y = cieY(i / 10);
  return `<path d="M${x} 20V340 M40 ${y}H360" stroke="#ddd"/>
    <text x="${x}" y="357" text-anchor="middle">${i / 10}</text>
    <text x="32" y="${y + 4}" text-anchor="end">${i / 10}</text>`;
}).join('');
const planckTemperatures = [1500, 1750, 2000, 2250, 2500, 2750, 3000, 3500, 4000, 5000, 6500, 8000, 10000, 15000, 25000];
const planckPoints = planckTemperatures.map((kelvin) => ciePoint(xyzToXy(...spdToXyz(spdOfPlanck(kelvin)))));
export const CIE_CHART = `<g font-size="14" fill="currentColor">${cieGrid}
  <text x="372" y="344">x</text><text x="36" y="14">y</text></g>
  <polygon points="${spectralPoints.join(' ')}" fill="#fafafa" fill-opacity=".55" stroke="#72396e" stroke-width="2"/>
  ${spectralPoints.slice(1).map((point, i) => `<polyline points="${spectralPoints[i]} ${point}" fill="none"
    stroke="${wavelengthToCss(WL_START + (i + 0.5) * WL_STEP)}" stroke-width="2.5"/>`).join('')}
  <polyline points="${planckPoints.join(' ')}" fill="none" stroke="#222" stroke-width="1.5" stroke-dasharray="4 2"/>`;

export function cieMarker(reading) {
  const { x, y } = reading || {};
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x + y <= 0 || x + y > 1 || x > 0.85 || y > 0.85) return '';
  return `<circle cx="${cieX(x)}" cy="${cieY(y)}" r="5" fill="#222" stroke="#fff" stroke-width="2"/>`;
}

export function waveformDisplay(f, referenceLux) {
  const usable = !(f.lowSignal || f.saturated || f.pedestalSuspect || f.slack);
  const mean = f.coupled.reduce((sum, value) => sum + value, 0) / f.coupled.length;
  const estimated = usable && Number.isFinite(referenceLux) && referenceLux > 0 && mean > 0;
  const samples = estimated ? f.coupled.map((value) => value * referenceLux / mean) : f.waveform;
  const max = Math.max(...samples);
  return {
    samples,
    stepMs: 1000 / f.sampleRate,
    endMs: (samples.length - 1) * 1000 / f.sampleRate,
    ceiling: estimated ? max : 4095,
    estimated,
    stats: estimated ? { min: Math.min(...samples), max, mean: referenceLux } : null,
  };
}

export function waveformSvg(wave, t = (text) => text) {
  const { samples, stepMs, endMs, ceiling, estimated } = wave;
  const x = (ms) => 65 + 410 * ms / endMs;
  const y = (value) => 128 - 100 * value / ceiling;
  const xTicks = Array.from({ length: 5 }, (_, i) => {
    const ms = endMs * i / 4;
    return `<path d="M${x(ms)} 28V128" stroke="#ddd"/><text x="${x(ms)}" y="146" text-anchor="middle">${+ms.toFixed(2)}</text>`;
  }).join('');
  const yTicks = Array.from({ length: 5 }, (_, i) => {
    const value = ceiling * i / 4;
    return `<path d="M65 ${y(value)}H475" stroke="#ddd"/><text x="58" y="${y(value) + 4}" text-anchor="end">${+value.toPrecision(4)}</text>`;
  }).join('');
  return `<g font-size="15" fill="currentColor">${xTicks}${yTicks}
    <text x="65" y="18">${t(estimated ? 'Illuminance (estimated lx)' : 'Sensor counts')}</text>
    <text x="270" y="165" text-anchor="middle">${t('Time (ms)')}</text></g>
    <polyline points="${samples.map((value, i) => `${x(i * stepMs).toFixed(2)},${y(value).toFixed(2)}`).join(' ')}"
      fill="none" stroke="#225eb0" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`;
}
