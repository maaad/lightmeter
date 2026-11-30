// Light Meter - page controller.
//
// Mounts into a root element, talks to an Opple Light Master over Web
// Bluetooth (see meter.js) and renders the live readout, a reading log
// with CSV export, and a diagnostics panel.

import { OppleMeter, bluetoothSupport, processMeasurement, releasePermittedDevices, advertisingState, meterKey, sanitiseLuxFactor, LUX_FACTOR_MIN, LUX_FACTOR_MAX } from './meter.js';
import { wavelengthToCss } from './colour.js';
import { RISK_LABEL, FLICKER_KIND_LABEL, FLICKER_PERIODS, riskChartSvg } from './flicker.js';
import { bindMetricHelp } from './help.js';
import { createLanguage, METRIC_HELP, readingCount, uiText } from './i18n.js';
import { CIE_CHART, cieMarker, waveformDisplay, waveformSvg } from './charts.js';

const STORAGE = { log: 'slm.readings.v1', luxcal: 'slm.luxcal.v1' };
const CAPTURE_SAMPLES = 8;
const LIVE_SMOOTHING = 3;
const DIAG_LINES = 500;

const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : JSON.parse(v);
    } catch (_) {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_) {
      // private mode etc. - the page still works without persistence
    }
  },
};

function displayFormat(language) {
  const locale = language === 'ru' ? 'ru-RU' : 'en-GB';
  const numberFormats = new Map();
  const number = (value, digits, options = {}) => {
    if (!Number.isFinite(value)) return '–';
    const key = `${digits}:${options.useGrouping}:${options.signDisplay}`;
    if (!numberFormats.has(key)) {
      numberFormats.set(key, new Intl.NumberFormat(locale, {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
        ...options,
      }));
    }
    return numberFormats.get(key).format(value);
  };
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const fixed = (value, digits = 1) => number(value, digits, { useGrouping: false });
  return {
    int: (value) => number(value, 0),
    fixed,
    signed: (value, digits = 0) => number(value, digits, { useGrouping: false, signDisplay: 'exceptZero' }),
    lux: (value) => value >= 100 ? number(value, 0) : fixed(value),
    pair: (a, b) => [fixed(a, 4), fixed(b, 4)].join(language === 'ru' ? '; ' : ', '),
    time: (ts) => Number.isFinite(ts) ? time.format(ts) : '–',
  };
}

function diagnosticClock(ts) {
  return new Date(ts).toLocaleTimeString('en-GB', { hour12: false }) + '.' + String(ts % 1000).padStart(3, '0');
}

function message(key, values) {
  return { key, values };
}

const CRI_METHOD = {
  reconstruction: 'Estimated from a spectrum reconstructed from the six sensor bands',
  spline: 'Estimated from a spline through the sensor bands',
  'opple-model': "Opple's LM4 model",
};

function luxLimits(fmt) {
  return { min: fmt.fixed(LUX_FACTOR_MIN), max: fmt.fixed(LUX_FACTOR_MAX, 0) };
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function photometrySummary(r, t, fmt) {
  if (!r) return '';
  if (!(r.lux > 0.5)) return t('There is too little light for a reliable colour reading.');
  const illuminance = t('The sensor measured {lux} lux here. How much light you need depends on the task.', { lux: fmt.lux(r.lux) });
  if (!Number.isFinite(r.cct)) return `${illuminance} ${t('The meter could not determine the colour of the light.')}`;

  const colour = r.cct < 3500 ? 'Warm white light.' : r.cct <= 4500 ? 'Neutral white light.' : 'Cool white light.';
  const parts = [t(colour), illuminance];
  if (r.duv >= 0.003) parts.push(t('The light leans green.'));
  if (r.duv <= -0.003) parts.push(t('The light leans pink.'));
  if (Number.isFinite(r.Ra)) {
    parts.push(t(r.Ra >= 90 ? 'The overall colour rendering score is close to the reference.' : 'The overall colour rendering score shows some difference from the reference.'));
    if (Number.isFinite(r.R?.[8]) && r.R[8] <= r.Ra - 15) {
      parts.push(t('Deep red is reproduced less faithfully than the overall score suggests.'));
    }
  }
  return parts.join(' ');
}

export function flickerSummary(f, t, fmt) {
  if (f.saturated) {
    const summary = t('Too much light — {percent}% of the samples are pinned at the sensor’s ceiling, which flattens the trace and makes any flicker look smaller than it is. Move the meter back or dim the source and measure again.', { percent: Math.round(f.saturatedFraction * 100) });
    return summary + (f.detected ? t(' The observed {depth}% is a lower bound.', { depth: fmt.fixed(f.modulationDepth) }) : '');
  }
  if (f.slack) return t('Unexpected waveform layout. This capture could not be assessed.');
  if (f.pedestalSuspect || f.lowSignal) return t('Too little light reached the sensor for a trustworthy flicker measurement. Move the meter closer or use a brighter setting.');
  if (!f.detected) return t('The meter found no flicker above its detection threshold.');
  if (f.nearNyquist) return t('The measured frequency is close to the meter’s limit for this mode. The true frequency may be higher, so there is no IEEE rating.');
  if (!f.frequencyConfident) return t('The sensor recorded changes in light level but found no clear repetition rate. An IEEE rating needs both the depth and the frequency.');

  const ratings = {
    'no-risk': 'The result falls in the IEEE zone where no effects were observed in the research behind the recommendation.',
    'low-risk': 'At this frequency, the measured changes in light level are within the IEEE low-risk limits.',
    'high-risk': 'At this frequency, the measured changes in light level exceed the IEEE low-risk limits.',
    unknown: 'This reading does not have an IEEE rating.',
  };
  return t(ratings[f.risk] ?? ratings.unknown);
}

export function flickerPassSummary(f, t) {
  if (!f.attemptedPeriods?.length) return '';
  const names = {
    [FLICKER_PERIODS.broad]: 'Short',
    [FLICKER_PERIODS.fine]: 'Long (150 ms)',
    [FLICKER_PERIODS.fast]: 'High-speed',
  };
  const passes = f.attemptedPeriods.map((period) => {
    const pass = t(names[period]);
    if (!f.passes[period]) return t('{pass} (did not finish)', { pass });
    if (f.attemptedPeriods.length > 1 && period === f.period) return t('{pass} (result shown)', { pass });
    return pass;
  });
  return t('Measurement passes: {passes}', { passes: passes.join(' · ') });
}

// ---------------------------------------------------------------------------
// Markup
// ---------------------------------------------------------------------------

function msg(key) {
  return `<span data-msg="${esc(key)}">${esc(key)}</span>`;
}

function msgAttr(attr, key) {
  return `${attr}="${esc(key)}" data-msg-${attr}="${esc(key)}"`;
}

function helpMark(metric) {
  return `<button class="slm__question" type="button" data-help="${metric}">?</button><span class="slm__tooltip" role="tooltip" hidden></span>`;
}

const BLUEFY_LINK = '<a href="https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055" rel="noopener" target="_blank">Bluefy</a>';
const CREDIT_LINKS = {
  lm3: '<a href="https://github.com/OlliV/open-light-master" rel="noopener" target="_blank">open-light-master</a>',
  lm4: '<a href="https://github.com/gabrielebaudo/opple-bridge" rel="noopener" target="_blank">opple-bridge</a>',
  notes: '<a href="https://github.com/Geomaniac15/tag-tester" rel="noopener" target="_blank">tag-tester</a>',
};

function template() {
  return `
<header class="page-head">
  <h1>${msg("Light Meter")}</h1>
  <label class="slm__language">
    <span>${msg("Language")}</span>
    <select data-el="language">
      <option value="auto" data-msg="Browser default">Browser default</option>
      <option value="en" lang="en">English</option>
      <option value="ru" lang="ru">Русский</option>
    </select>
  </label>
</header>
<div class="slm__notice" data-el="support" hidden></div>

<section class="slm__connect" ${msgAttr("aria-label", "Meter connection")}>
  <button class="slm__btn slm__btn--primary" type="button" data-el="connect">${msg("Connect light meter")}</button>
  <button class="slm__btn slm__btn--ghost" type="button" data-el="disconnect" hidden>${msg("Disconnect")}</button>
  <div class="slm__status">
    <span class="slm__dot" data-el="dot"></span>
    <span data-el="status-text"></span>
    <span class="slm__chip" data-el="battery" hidden></span>
    <span class="slm__chip slm__chip--warn" data-el="uncal" hidden ${msgAttr("title", "The meter did not return its calibration factors - readings are raw")}>${msg("uncalibrated")}</span>
    <span class="slm__chip" data-el="luxcal-chip" hidden ${msgAttr("title", "Your lux calibration for this meter is applied")}></span>
  </div>
  <details class="slm__help" data-el="help">
    <summary class="slm__help-toggle">${msg("Trouble connecting?")}</summary>
    <div class="slm__help-panel">
      <button class="slm__btn slm__btn--link" type="button" data-el="connect-all">${msg("Not listed? Show all devices")}</button>
      <p class="slm__help-note">${msg("Chrome only lists devices that look like a Light Master; this shows everything in range.")}</p>
      <button class="slm__btn slm__btn--link" type="button" data-el="force">${msg("Meter stuck? Force disconnect")}</button>
    </div>
  </details>
  <details class="slm__help" data-el="luxcal" hidden>
    <summary class="slm__help-toggle">${msg("Lux calibration")}</summary>
    <div class="slm__help-panel">
      <p class="slm__help-note slm__help-note--first">${msg("If this meter reads high or low against a lux meter you trust, hold both in the same spot and enter what the reference reads. The factor is saved in this browser for this meter only; colour readings are not affected.")}</p>
      <div class="slm__luxcal-row">
        <label class="slm__field"><span>${msg("Reference reads (lux)")}</span><input type="number" min="0" step="any" inputmode="decimal" data-el="luxcal-ref" ${msgAttr("placeholder", "e.g. 2450")}></label>
        <button class="slm__btn slm__btn--ghost slm__btn--sm" type="button" data-el="luxcal-match">${msg("Match")}</button>
      </div>
      <div class="slm__luxcal-row">
        <div class="slm__field"><span>${msg("Factor")} ${helpMark("factor")}</span><input ${msgAttr("aria-label", "Factor")} type="number" min="${LUX_FACTOR_MIN}" max="${LUX_FACTOR_MAX}" step="0.001" inputmode="decimal" data-el="luxcal-factor"></div>
        <button class="slm__btn slm__btn--ghost slm__btn--sm" type="button" data-el="luxcal-apply">${msg("Apply")}</button>
        <button class="slm__btn slm__btn--link" type="button" data-el="luxcal-reset">${msg("Reset to 1")}</button>
      </div>
    </div>
  </details>
</section>

<div class="slm__notice slm__notice--reset" data-el="reset" hidden></div>

<section class="slm__live" aria-labelledby="photometry-heading">
  <h2 id="photometry-heading">${msg("Photometry")}</h2>
  <div class="slm__hero">
    <div class="slm__hero-value"><span data-el="cct">–</span><span class="slm__hero-unit">${msg("K")}</span></div>
    <div class="slm__hero-label">${msg("Colour temperature")} ${helpMark("cct")} <span data-el="mode" class="slm__mode"></span></div>
    <div class="slm__hero-sub">
      <span><b data-el="lux">–</b> ${msg("lux")} ${helpMark("lux")}</span>
      <span>Duv <b data-el="duv">–</b> ${helpMark("duv")}</span>
      <span>${msg("tint")} <b data-el="tint">–</b> ${helpMark("tint")}</span>
    </div>
  </div>
  <dl class="slm__metrics">
    <div><dt>CRI Ra ${helpMark("ra")}</dt><dd data-el="ra">–</dd></div>
    <div><dt>R9 <small>${msg("deep red")}</small> ${helpMark("r9")}</dt><dd data-el="r9">–</dd></div>
    <div><dt>${msg("Melanopic")} <small>EML</small> ${helpMark("eml")}</dt><dd data-el="eml">–</dd></div>
    <div><dt>x, y ${helpMark("xy")}</dt><dd data-el="xy" class="slm__small">–</dd></div>
    <div data-el="cs-wrap"><dt>${msg("Circadian")} <small>CS</small> ${helpMark("cs")}</dt><dd data-el="cs">–</dd></div>
    <div><dt>u, v <small>CIE 1960</small> ${helpMark("uv")}</dt><dd data-el="uv" class="slm__small">–</dd></div>
  </dl>
  <p class="slm__summary slm__summary--live" data-el="live-summary" hidden></p>
  <figure class="slm__cie">
    <figcaption>${msg("CIE 1931 · dashed line indicates the Planckian locus")}</figcaption>
    <svg viewBox="0 0 390 372" role="img" ${msgAttr("aria-label", "CIE 1931 chromaticity diagram")}>
      ${CIE_CHART}<g data-el="cie-marker"></g>
    </svg>
  </figure>
  <div class="slm__cri-group">
    <div class="slm__cri-heading">R1–R14 ${helpMark("cri")}</div>
    <dl class="slm__cri" ${msgAttr("aria-label", "Individual colour rendering indices")}>
    ${Array.from({ length: 14 }, (_, i) => `<div><dt>R${i + 1}</dt><dd data-el="cri-${i}">–</dd></div>`).join('')}
    </dl>
  </div>
  <div class="slm__spectrum" data-el="spectrum" ${msgAttr("aria-label", "Sensor bands")} hidden>
    <p class="slm__spectrum-caption">${msg("Sensor bands, nm - relative response per band")} ${helpMark("spectrum")}</p>
    <div class="slm__spectrum-bars" data-el="spectrum-bars"></div>
    <div class="slm__spectrum-labels" data-el="spectrum-labels"></div>
  </div>
</section>

<section class="slm__flicker" aria-labelledby="flicker-heading">
  <h2 id="flicker-heading">${msg("Flicker")}</h2>
  <div class="slm__flicker-bar">
    <button class="slm__btn slm__btn--primary" type="button" data-el="flicker-go" data-msg="Measure flicker" disabled>Measure flicker</button>
    <span class="slm__flicker-risk" data-el="flicker-risk" hidden></span>
    <span class="slm__hint">${msg("Samples the light 1024 times to find PWM and driver ripple. Takes a few seconds.")}</span>
  </div>
  <div class="slm__flicker-body" data-el="flicker-body" hidden>
    <dl class="slm__metrics">
      <div><dt>${msg("Modulation")} <small>${msg("% flicker")}</small> ${helpMark("depth")}</dt><dd data-el="flicker-depth">–</dd></div>
      <div><dt>${msg("Flicker index")} ${helpMark("index")}</dt><dd data-el="flicker-index">–</dd></div>
      <div><dt>${msg("Frequency")} ${helpMark("freq")}</dt><dd data-el="flicker-freq">–</dd></div>
      <div><dt>${msg("Source")} <small>${msg("what is causing it")}</small> ${helpMark("kind")}</dt><dd data-el="flicker-kind">–</dd></div>
      <div><dt>IEEE 1789-2015 ${helpMark("zone")}</dt><dd data-el="flicker-zone">–</dd></div>
    </dl>
    <p class="slm__summary slm__summary--flicker" data-el="flicker-note"></p>
    <p class="slm__pass-summary" data-el="flicker-passes" hidden></p>
    <svg class="slm__wave" data-el="flicker-wave" viewBox="0 0 500 172" role="img" ${msgAttr("aria-label", "Flicker waveform")}></svg>
    <dl class="slm__metrics slm__wave-stats" ${msgAttr("aria-label", "Estimated illuminance statistics")}>
      <div><dt>${msg("Minimum")} <small>${msg("lx")}</small> ${helpMark("min")}</dt><dd data-el="wave-min">–</dd></div>
      <div><dt>${msg("Maximum")} <small>${msg("lx")}</small> ${helpMark("max")}</dt><dd data-el="wave-max">–</dd></div>
      <div><dt>${msg("Average")} <small>${msg("lx")}</small> ${helpMark("mean")}</dt><dd data-el="wave-mean">–</dd></div>
    </dl>
    <figure class="slm__risk-chart">
      <svg data-el="flicker-chart" viewBox="0 0 480 265" role="img" ${msgAttr("aria-label", "IEEE 1789-2015 flicker risk chart")}></svg>
      <figcaption>
        ${msg(RISK_LABEL['no-risk'])}
        ${msg(RISK_LABEL['low-risk'])}
        ${msg(RISK_LABEL['high-risk'])}
      </figcaption>
    </figure>
  </div>
</section>

<section class="slm__log" aria-labelledby="log-heading">
  <h2 id="log-heading">${msg("Reading log")}</h2>
  <form class="slm__log-form" data-el="form">
    <label class="slm__field slm__field--grow">
      <span>${msg("Label")}</span>
      <input type="text" data-el="label" ${msgAttr("placeholder", "e.g. desk lamp at 3000 K")} maxlength="80" autocomplete="off">
    </label>
    <label class="slm__field slm__field--grow">
      <span>${msg("Conditions (optional)")}</span>
      <input type="text" data-el="conditions" ${msgAttr("placeholder", "e.g. on the desk, 50 cm, 30% brightness")} maxlength="160" autocomplete="off">
    </label>
    <button class="slm__btn slm__btn--primary" type="submit" data-el="capture" data-msg="Log reading" disabled>Log reading</button>
    <button class="slm__btn slm__btn--ghost" type="submit" data-el="capture-flicker" data-msg="Log with flicker" disabled>Log with flicker</button>
    <span class="slm__hint" data-el="capture-hint"></span>
  </form>
  <div class="slm__results" data-el="results" hidden>
    <div class="slm__results-bar">
      <span data-el="summary"></span>
      <span class="slm__results-actions">
        <button class="slm__btn slm__btn--ghost slm__btn--sm" type="button" data-el="export">${msg("Download CSV")}</button>
        <button class="slm__btn slm__btn--ghost slm__btn--sm" type="button" data-el="clear">${msg("Clear")}</button>
      </span>
    </div>
    <p class="slm__compare-hint" data-el="compare-hint" hidden>${msg("Select two readings to compare them.")}</p>
    <section class="slm__comparison" aria-labelledby="compare-heading" data-el="comparison" hidden>
      <h3 id="compare-heading">${msg("Compare readings")}</h3>
      <table class="slm__compare-table">
        <thead><tr><th scope="col">${msg("Metric")}</th><th scope="col" data-el="compare-first"></th><th scope="col" data-el="compare-second"></th><th scope="col">${msg("Second − first")}</th></tr></thead>
        <tbody data-el="compare-rows"></tbody>
      </table>
    </section>
    <div class="slm__table-wrap">
      <table class="slm__table">
        <thead><tr><th>${msg("Label")}</th><th>CCT</th><th>${msg("Lux")}</th><th>Duv</th><th>${msg("Tint")}</th><th>Ra</th><th>R9</th><th>EML</th><th>${msg("Flicker")}</th><th>x, y</th><th>${msg("Time")}</th><th></th></tr></thead>
        <tbody data-el="rows"></tbody>
      </table>
    </div>
  </div>
</section>

<footer class="slm__foot">
  <button type="button" class="slm__btn slm__btn--link" data-el="diag-toggle" aria-expanded="false" aria-controls="slm-diagnostics">${msg("Diagnostics")}</button>
  <details>
    <summary class="slm__question" ${msgAttr("aria-label", "Compatibility and credits")}>?</summary>
    <div class="slm__help-panel">
      <p data-el="compatibility"></p>
      <p data-el="credits"></p>
    </div>
  </details>
</footer>

<section class="slm__diag" id="slm-diagnostics" data-el="diag" hidden ${msgAttr("aria-label", "Diagnostics")}>
  <div class="slm__diag-bar">
    <b>${msg("Diagnostics")}</b>
    <span class="slm__diag-actions">
      <label class="slm__check"><input type="checkbox" data-el="diag-verbose"> ${msg("raw frames")}</label>
      <button class="slm__btn slm__btn--ghost slm__btn--sm" type="button" data-el="diag-copy">${msg("Copy log")}</button>
      <button class="slm__btn slm__btn--ghost slm__btn--sm" type="button" data-el="diag-clear">${msg("Clear")}</button>
    </span>
  </div>
  <pre class="slm__diag-log" data-el="diag-log"></pre>
</section>
<div class="slm__toast" data-el="toast" hidden></div>
`;
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

export function mount(root) {
  root.classList.add('slm');
  root.innerHTML = template();
  const els = {};
  root.querySelectorAll('[data-el]').forEach((n) => {
    els[n.dataset.el] = n;
  });
  const params = new URLSearchParams(location.search);
  const language = createLanguage();
  let currentLanguage = language.language;
  const t = (key, values) => uiText(currentLanguage, key, values);
  const translate = ({ key, values }) => {
    const args = typeof values === 'function' ? values(fmt) : values;
    return t(key, args && Object.fromEntries(
      Object.entries(args).map(([name, value]) => [name, value && typeof value === 'object' ? translate(value) : value]),
    ));
  };
  let fmt = displayFormat(currentLanguage);
  let statusMessage = message('Not connected');
  let toastMessage;
  let resetMessages = [];
  let resetListening = false;
  const help = bindMetricHelp(root);

  function renderRaHelp() {
    const method = CRI_METHOD[state.live?.criSource];
    const description = t(METRIC_HELP.ra[1]);
    const text = method ? `${description} ${t(method)}` : description;
    if (help.ra.textContent !== text) help.ra.textContent = text;
  }

  function renderLanguage() {
    currentLanguage = language.language;
    if (root.id === 'light-meter') {
      document.documentElement.lang = currentLanguage;
      document.title = t('Light Meter');
      const description = document.querySelector('meta[name="description"]');
      if (description) description.content = t('Measure illuminance, colour and flicker with an Opple Light Master III or IV over Bluetooth. Save readings and export CSV.');
    }
    root.lang = currentLanguage;
    fmt = displayFormat(currentLanguage);
    els.language.value = language.preference;
    for (const node of root.querySelectorAll('[data-msg]')) node.textContent = t(node.dataset.msg);
    for (const attr of ['aria-label', 'placeholder', 'title']) {
      for (const node of root.querySelectorAll(`[data-msg-${attr}]`)) node.setAttribute(attr, t(node.getAttribute(`data-msg-${attr}`)));
    }
    els.compatibility.innerHTML = t('Opple Light Master 3 and 4 · Chrome, Edge or Android (iPhone: {bluefy})', { bluefy: BLUEFY_LINK });
    els.credits.innerHTML = t("Built on {lm3} (Light Master 3 protocol and maths) and {lm4} (Light Master 4 payloads and the app's coefficients), with notes from {notes}. Not affiliated with Opple.", CREDIT_LINKS);
    els['capture-hint'].textContent = t('Averages {samples} samples, about {seconds} seconds.', { samples: CAPTURE_SAMPLES, seconds: Math.round(CAPTURE_SAMPLES / 2) });
    els['status-text'].textContent = translate(statusMessage);
    if (toastMessage && !els.toast.hidden) els.toast.textContent = translate(toastMessage);
    if (!els.reset.hidden) renderReset();
    renderSupport();
    renderLuxCalChip();
    renderLive(state.live);
    renderFlicker(state.flicker);
    renderReadings();
    renderDiag();
    for (const [key, [name, description]] of Object.entries(METRIC_HELP)) {
      const tip = help[key];
      tip.previousElementSibling.setAttribute('aria-label', t('Help for {metric}', { metric: t(name) }));
      if (key !== 'ra') tip.textContent = t(description);
    }
    if (state.operation) renderProgress(state.operation);
  }

  els.language.addEventListener('change', () => {
    language.select(els.language.value);
    renderLanguage();
  });

  const state = {
    meter: null,
    live: null,
    rawHistory: [],
    capture: null, // { samples: [], resolve, reject }
    flicker: null,
    operation: null,
    latestLux: null,
    readings: store.get(STORAGE.log, []),
    comparedReadings: new Set(),
    luxcal: store.get(STORAGE.luxcal, {}),
    meterKey: null,
    diag: [],
    verbose: params.get('debug') === '2',
  };

  let toastTimer = null;
  function toast(content, isError = false) {
    toastMessage = typeof content === 'string' ? message(content) : content;
    els.toast.textContent = translate(toastMessage);
    els.toast.classList.toggle('slm__toast--error', isError);
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 4200);
  }

  // -- diagnostics ----------------------------------------------------------
  function diag(message, level = 'info', ts = Date.now()) {
    state.diag.push({ ts, level, message });
    if (state.diag.length > DIAG_LINES) state.diag.shift();
    if (!els.diag.hidden) renderDiag(true);
    if (level === 'error' || level === 'warn') console.warn(`[light-meter] ${message}`);
    else if (level !== 'debug') console.info(`[light-meter] ${message}`);
  }

  function diagText() {
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    const head = `Light meter diagnostics · ${new Date().toISOString()} · ${ua}`;
    return [head, ...state.diag.map((l) => `${diagnosticClock(l.ts)} ${l.level.padEnd(5)} ${l.message}`)].join('\n');
  }

  function renderDiag(append = false) {
    const pre = els['diag-log'];
    pre.textContent = state.diag.map((l) => `${diagnosticClock(l.ts)} ${l.level.padEnd(5)} ${l.message}`).join('\n') || t('(nothing yet)');
    if (append) pre.scrollTop = pre.scrollHeight;
  }

  els['diag-toggle'].addEventListener('click', () => {
    els.diag.hidden = !els.diag.hidden;
    els['diag-toggle'].setAttribute('aria-expanded', String(!els.diag.hidden));
    if (!els.diag.hidden) renderDiag(true);
  });
  els['diag-verbose'].checked = state.verbose;
  els['diag-verbose'].addEventListener('change', () => {
    state.verbose = els['diag-verbose'].checked;
    if (state.meter) state.meter.verbose = state.verbose;
  });
  els['diag-clear'].addEventListener('click', () => {
    state.diag = [];
    renderDiag();
  });
  els['diag-copy'].addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(diagText());
      toast('Diagnostics copied');
    } catch (_) {
      const range = document.createRange();
      range.selectNodeContents(els['diag-log']);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      toast('Select-all done - press copy', true);
    }
  });
  if (params.get('debug')) {
    els.diag.hidden = false;
    els['diag-toggle'].setAttribute('aria-expanded', 'true');
  }

  diag(`page loaded · secure=${typeof window !== 'undefined' && window.isSecureContext} · bluetooth API=${typeof navigator !== 'undefined' && !!navigator.bluetooth}`);
  if (typeof navigator !== 'undefined' && navigator.bluetooth && navigator.bluetooth.getAvailability) {
    navigator.bluetooth.getAvailability().then((ok) => diag(`bluetooth adapter available=${ok}`)).catch(() => {});
  }

  // -- support banner -------------------------------------------------------
  const support = bluetoothSupport();
  function renderSupport() {
    if (support.ok) return;
    els.support.hidden = false;
    els.support.innerHTML = t(
      support.reason === 'insecure'
        ? 'Web Bluetooth only runs on secure (https) pages.'
        : 'This browser cannot talk to Bluetooth devices. Open this page in <b>Chrome</b> or <b>Edge</b> on a computer or Android phone, or in the <b>Bluefy</b> browser on iPhone/iPad.');
    els.connect.disabled = true;
    els.help.hidden = true;
  }

  // -- connection -----------------------------------------------------------
  function setStatus(stateName, content) {
    statusMessage = typeof content === 'string' ? message(content) : content;
    els['status-text'].textContent = translate(statusMessage);
    els.dot.className = `slm__dot slm__dot--${stateName}`;
    const connected = stateName === 'connected' || (stateName === 'warning' && state.meter?.connected);
    const busy = stateName === 'reconnecting' || stateName === 'connecting' || stateName === 'calibrating' || stateName === 'requesting';
    els.connect.hidden = connected || busy;
    els.disconnect.hidden = !(connected || busy);
    // The fallbacks only help while disconnected, so the whole "Trouble
    // connecting?" disclosure goes away once a meter is connected or an attempt
    // is in flight. A failed attempt lands back on 'disconnected', which brings
    // it back - still open, so the fallbacks are one click away.
    els.help.hidden = connected || busy || !support.ok;
    if (connected) els.help.open = false;
    updateMeasurementControls(connected);
    if (stateName === 'disconnected') {
      els.battery.hidden = true;
      els.uncal.hidden = true;
      state.meterKey = null;
      renderLuxCal();
    }
  }

  function updateMeasurementControls(connected = state.meter?.connected) {
    const disabled = !connected || Boolean(state.operation);
    for (const name of ['capture', 'capture-flicker', 'flicker-go', 'luxcal-match', 'luxcal-apply', 'luxcal-reset']) {
      els[name].disabled = disabled;
    }
  }

  function interruptMeasurement() {
    state.latestLux = null;
    state.rawHistory = [];
    state.flicker = null;
    if (state.operation) state.operation.interrupted = true;
    finishAverage(new Error('Meter disconnected during measurement'));
    renderFlicker(null);
  }

  // -- lux calibration (per meter, this browser) ------------------------------
  function luxFactor() {
    return state.meterKey ? sanitiseLuxFactor(state.luxcal[state.meterKey]) : 1;
  }

  function renderLuxCalChip() {
    const factor = luxFactor();
    els['luxcal-chip'].hidden = !state.meterKey || factor === 1;
    els['luxcal-chip'].textContent = `${t('lux')} ×${fmt.fixed(factor, 3)}`;
  }

  function renderLuxCal() {
    const f = luxFactor();
    els.luxcal.hidden = !state.meterKey;
    renderLuxCalChip();
    if (document.activeElement !== els['luxcal-factor']) els['luxcal-factor'].value = f.toFixed(3);
  }

  function setLuxFactor(f) {
    if (!state.meterKey) return;
    if (f === 1) delete state.luxcal[state.meterKey];
    else state.luxcal[state.meterKey] = f;
    store.set(STORAGE.luxcal, state.luxcal);
    diag(`lux calibration for ${state.meterKey}: ×${f.toFixed(4)}`);
    renderLuxCal();
    if (state.meter && state.rawHistory.length) {
      updateLive(state.live);
    }
  }

  els['luxcal-match'].addEventListener('click', () => {
    const ref = Number(els['luxcal-ref'].value);
    const live = state.live;
    const uncorrected = live && live.luxFactor ? live.lux / live.luxFactor : null;
    if (!(ref > 0)) return toast('Enter what the reference meter reads, in lux', true);
    if (!(uncorrected > 0.5)) return toast('No light reaching the sensor', true);
    const f = ref / uncorrected;
    if (sanitiseLuxFactor(f) !== f) return toast(message('That needs a factor of {factor} - outside {min}–{max}', (format) => ({ ...luxLimits(format), factor: format.fixed(f, 2) })), true);
    setLuxFactor(f);
    toast(message('Lux calibration set: ×{factor}', (format) => ({ factor: format.fixed(f, 3) })));
  });
  els['luxcal-apply'].addEventListener('click', () => {
    const f = Number(els['luxcal-factor'].value);
    if (sanitiseLuxFactor(f) !== f) return toast(message('Factor must be between {min} and {max}', luxLimits), true);
    setLuxFactor(f);
    toast(f === 1 ? 'Lux calibration cleared' : message('Lux calibration set: ×{factor}', (format) => ({ factor: format.fixed(f, 3) })));
  });
  els['luxcal-reset'].addEventListener('click', () => {
    setLuxFactor(1);
    toast('Lux calibration cleared');
  });

  function attach(meter) {
    if (state.meter && state.meter !== meter) {
      try {
        state.meter.disconnect();
      } catch (_) {
        // ignore
      }
    }
    state.meter = meter;
    state.rawHistory = [];
    state.latestLux = null;
    meter.addEventListener('log', (e) => diag(e.detail.message, e.detail.level, e.detail.ts));
    meter.addEventListener('status', (e) => {
      if (state.meter !== meter) return;
      if (e.detail.state === 'reconnecting') {
        interruptMeasurement();
        state.live = null;
        renderLive(null);
      }
      const content = e.detail.ui ?? message(e.detail.message);
      setStatus(e.detail.state, content);
      if (e.detail.state === 'connected') {
        els.uncal.hidden = !!(meter.calibration && meter.calibration.kSensor);
        els.reset.hidden = true;
        state.meterKey = meterKey(meter.model, meter.device);
        renderLuxCal();
      }
      if (e.detail.state === 'warning') toast(content, true);
    });
    meter.addEventListener('reading', (e) => {
      if (state.meter === meter) onReading(e.detail);
    });
    meter.addEventListener('disconnected', () => {
      if (state.meter !== meter) return;
      state.meter = null;
      state.live = null;
      interruptMeasurement();
      renderLive(null);
    });
  }

  async function connectReal(showAll = false) {
    const meter = new OppleMeter({ verbose: state.verbose });
    attach(meter);
    els.connect.disabled = true;
    els['connect-all'].disabled = true;
    try {
      await meter.connect({ showAll });
      meter.startPolling(500);
    } catch (err) {
      if (state.meter === meter) state.meter = null;
      const cancelled = err && (err.name === 'NotFoundError' || /cancel/i.test(err.message));
      diag(`connect failed: ${err.name || 'Error'}: ${err.message}`, cancelled ? 'info' : 'error');
      setStatus('disconnected', cancelled ? 'No meter chosen' : message('Connection failed - {error}', { error: err.ui ?? message(err.message) }));
      if (!cancelled) toast(message('{error}. Open Diagnostics for details.', { error: err.ui ?? message(err.message) }), true);
    } finally {
      els.connect.disabled = !support.ok;
      els['connect-all'].disabled = !support.ok;
    }
  }

  els.connect.addEventListener('click', () => connectReal(false));
  els['connect-all'].addEventListener('click', () => connectReal(true));
  els.disconnect.addEventListener('click', () => {
    if (state.meter) state.meter.disconnect();
  });

  // -- force disconnect -----------------------------------------------------
  function renderReset() {
    const contents = resetMessages.map(translate).join(' ');
    els.reset.innerHTML = resetListening ? `${contents}<br>${t('Listening for the meter for 6 seconds…')}` : contents;
  }

  async function forceDisconnect() {
    els.force.disabled = true;
    els.reset.hidden = false;
    resetMessages = [message('Releasing…')];
    resetListening = false;
    renderReset();
    diag('force disconnect requested');
    if (state.meter) {
      try {
        state.meter.disconnect();
      } catch (_) {
        // ignore
      }
    }
    const res = await releasePermittedDevices({ forget: true, log: diag });
    const meterLike = res.devices.filter((d) => /sigmesh|opple|master/i.test(d.name));
    const lines = [];
    if (!res.supported) {
      lines.push(message('Released this tab’s own link. This browser cannot list previously allowed meters (in Chrome, <code>chrome://flags/#enable-web-bluetooth-new-permissions-backend</code> turns that on), so anything another tab holds must be closed there.'));
    } else if (res.devices.length === 0) {
      lines.push(message('This site holds no meter permissions, so it is not what has the meter.'));
    } else {
      lines.push(message('Released {devices} and cleared the permission - the next Connect will ask again.', { devices: res.devices.map((d) => esc(d.name)).join(', ') }));
    }
    // Is the meter free now? A connected Light Master does not advertise.
    const probe = meterLike[0] || res.devices[0];
    if (probe && typeof probe.device.watchAdvertisements === 'function') {
      resetMessages = lines;
      resetListening = true;
      renderReset();
      const adv = await advertisingState(probe.device, 6000, diag);
      if (adv === 'seen') lines.push(message('<b>{name} is advertising</b> - it is free. Press Connect.', { name: esc(probe.name) }));
      else if (adv === 'silent') lines.push(message('<b>{name} is not advertising</b> - something still holds it, or it is asleep.', { name: esc(probe.name) }));
      diag(`advertising check: ${adv}`);
    }
    lines.push(
      message('If it still shows as connected or “Paired” in the chooser: <b>1</b> close every other tab with this page, then quit the browser completely (on a Mac, ⌘Q - a stale link lives inside the browser process), <b>2</b> quit the Opple app on your phone, <b>3</b> turn Bluetooth off and on, <b>4</b> hold the meter’s power button to restart it. A web page cannot reach a link held by another app or the meter itself.'),
    );
    resetMessages = lines;
    resetListening = false;
    renderReset();
    els.force.disabled = false;
  }
  els.force.addEventListener('click', () => {
    forceDisconnect().catch((err) => {
      diag(`force disconnect: ${err.message}`, 'error');
      resetListening = false;
      resetMessages = [message('Could not release the meter. Open Diagnostics for details.')];
      renderReset();
      els.force.disabled = false;
    });
  });

  // -- readings -------------------------------------------------------------
  function averageRaw(samples) {
    const n = samples[0].length;
    const out = new Array(n).fill(0);
    for (const s of samples) for (let i = 0; i < n; i++) out[i] += s[i] / samples.length;
    return out;
  }

  function updateLive(reading) {
    const { model, calibration } = state.meter;
    const raw = averageRaw(state.rawHistory);
    const live = processMeasurement({ model, raw, batteryRaw: 0 }, calibration, { luxFactor: luxFactor() });
    state.live = { ...live, battery: reading.battery, temperature: reading.temperature };
    renderLive(state.live);
  }

  function onReading(reading) {
    const meter = state.meter;
    if (!meter) return;
    state.latestLux = reading.lux;
    state.rawHistory.push(reading.raw);
    if (state.rawHistory.length > LIVE_SMOOTHING) state.rawHistory.shift();
    updateLive(reading);

    if (state.capture) {
      state.capture.samples.push(reading.raw);
      const n = state.capture.samples.length;
      setProgress(state.operation, 'Averaging… {done}/{total}', { done: n, total: CAPTURE_SAMPLES });
      if (n >= CAPTURE_SAMPLES) {
        const avg = processMeasurement({ model: reading.model, raw: averageRaw(state.capture.samples), batteryRaw: 0 }, meter.calibration, { luxFactor: luxFactor() });
        finishAverage(null, avg);
      }
    }
  }

  function finishAverage(error, reading) {
    const capture = state.capture;
    if (!capture) return;
    state.capture = null;
    clearTimeout(capture.timer);
    if (error) capture.reject(error);
    else capture.resolve(reading);
  }

  function captureAverage() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finishAverage(new Error('Timed out waiting for photometry samples')), 12000);
      state.capture = { samples: [], resolve, reject, timer };
    });
  }

  // -- live render ----------------------------------------------------------
  function renderLive(r) {
    const lit = r && r.lux > 0.5 && Number.isFinite(r.cct);
    const summary = els['live-summary'];
    summary.hidden = !r;
    summary.textContent = photometrySummary(r, t, fmt);
    els.cct.textContent = lit ? fmt.int(r.cct) : '–';
    els.lux.textContent = r ? fmt.lux(r.lux) : '–';
    els.duv.textContent = lit ? fmt.signed(r.duv, 4) : '–';
    els.tint.textContent = lit ? fmt.signed(r.tint, 0) : '–';
    els.ra.textContent = lit && r.Ra !== null ? fmt.fixed(r.Ra, 1) : '–';
    els.r9.textContent = lit && r.R ? fmt.fixed(r.R[8], 1) : '–';
    els.eml.textContent = lit && r.eml !== null ? fmt.int(r.eml) : '–';
    const marker = cieMarker(lit ? r : null);
    els['cie-marker'].innerHTML = marker;
    els.xy.textContent = marker ? fmt.pair(r.x, r.y) : '–';
    els.uv.textContent = marker ? fmt.pair(r.u, r.v) : '–';
    els['cs-wrap'].hidden = !(r && r.model === 'lm4');
    els.cs.textContent = lit && r.cs !== null ? fmt.fixed(r.cs, 3) : '–';
    els.mode.textContent = r && r.modeName ? `· ${t(r.modeName)}` : '';
    for (let i = 0; i < 14; i++) els[`cri-${i}`].textContent = fmt.fixed(lit ? r.R?.[i] : null);

    if (r && r.battery && r.battery.percent !== null) {
      els.battery.textContent = t('battery {percent}%', { percent: Math.round(r.battery.percent) });
      els.battery.hidden = false;
    }

    renderSpectrum(r);
    renderRaHelp();
  }

  function renderSpectrum(r) {
    els.spectrum.hidden = !r?.bands;
    if (!r?.bands) return;
    const max = Math.max(1e-9, ...r.bands);
    // Bars and labels are separate rows so a bar's percentage height resolves
    // against the full bar track, not the track minus the label.
    const bars = r.bandWavelengths
      .map((wl, i) => {
        const h = Math.max(2, (100 * r.bands[i]) / max);
        return `<div class="slm__band-bar" title="${wl} ${t('nm')}" style="height:${h.toFixed(1)}%;background:${wavelengthToCss(wl)}"></div>`;
      })
      .join('');
    const labels = r.bandWavelengths.map((wl) => `<span>${wl}</span>`).join('');
    els['spectrum-bars'].innerHTML = bars;
    els['spectrum-labels'].innerHTML = labels;
  }

  // -- flicker --------------------------------------------------------------
  function renderProgress(operation) {
    operation.button.textContent = translate(operation.progress);
  }

  function setProgress(operation, key, values) {
    operation.progress = message(key, values);
    renderProgress(operation);
  }

  function assertMeasurementLink(operation) {
    if (operation.interrupted || operation.meter !== state.meter || !operation.meter.connected) {
      throw new Error('Meter disconnected during measurement');
    }
  }

  async function runMeasurement(button, measure) {
    if (state.operation || !state.meter?.connected) return;
    const operation = { meter: state.meter, button, interrupted: false, progress: message(button.dataset.msg) };
    state.operation = operation;
    updateMeasurementControls();
    try {
      await measure(operation);
    } catch (err) {
      const message = operation.interrupted ? 'Meter disconnected during measurement' : err.message;
      diag(message, 'error');
      toast(operation.interrupted ? message : err.ui ?? message, true);
    } finally {
      state.operation = null;
      button.textContent = t(button.dataset.msg);
      updateMeasurementControls();
    }
  }

  async function captureFlicker(operation) {
    assertMeasurementLink(operation);
    let lux = null;
    const result = await operation.meter.measureFlicker({
      onStage: ({ index }) => {
        if (index === 0 && state.latestLux !== null) lux = state.latestLux * luxFactor();
        setProgress(operation, 'Measuring flicker… pass {pass}', { pass: index + 1 });
      },
    });
    assertMeasurementLink(operation);
    state.flicker = { ...result, lux };
    renderFlicker(state.flicker);
    return state.flicker;
  }

  els['flicker-go'].addEventListener('click', () => runMeasurement(els['flicker-go'], async (operation) => {
    await captureFlicker(operation);
    toast('Flicker measurement complete');
  }));

  function renderFlicker(f) {
    els['flicker-body'].hidden = !f;
    if (!f) {
      els['flicker-risk'].hidden = true;
      return;
    }
    // Nothing above the noise floor: say so instead of printing numbers read off
    // noise. The depth becomes an upper bound, which is what it honestly is.
    els['flicker-depth'].textContent = f.detected ? `${fmt.fixed(f.modulationDepth, 2)}%` : t('under {depth}%', { depth: fmt.fixed(Math.max(0.5, f.modulationDepth)) });
    els['flicker-index'].textContent = f.detected ? fmt.fixed(f.flickerIndex, 4) : '–';
    // "No frequency" and "no flicker" are different answers: a capture can have
    // unmistakable depth with no single frequency behind it.
    els['flicker-freq'].textContent = !f.frequencyConfident
      ? f.detected
        ? t('no single peak')
        : t('none found')
      : f.frequency >= 1000
        ? `${fmt.fixed(f.frequency / 1000, 2)} ${t('kHz')}`
        : `${fmt.int(f.frequency)} ${t('Hz')}`;
    els['flicker-kind'].textContent = t(FLICKER_KIND_LABEL[f.kind]);
    els['flicker-zone'].textContent = t(RISK_LABEL[f.risk]);
    els['flicker-risk'].textContent = t(f.saturated ? 'Too much light' : f.detected ? RISK_LABEL[f.risk] : FLICKER_KIND_LABEL.none);
    els['flicker-risk'].hidden = false;
    els['flicker-note'].textContent = flickerSummary(f, t, fmt);
    const passes = flickerPassSummary(f, t);
    els['flicker-passes'].textContent = passes;
    els['flicker-passes'].hidden = !passes;
    const wave = waveformDisplay(f, f.lux);
    els['flicker-wave'].innerHTML = waveformSvg(wave, t);
    for (const key of ['min', 'max', 'mean']) els[`wave-${key}`].textContent = fmt.lux(wave.stats?.[key]);
    els['flicker-chart'].innerHTML = riskChartSvg(f, t);
  }

  // -- reading log ----------------------------------------------------------
  els.form.addEventListener('submit', (e) => {
    e.preventDefault();
    const withFlicker = e.submitter === els['capture-flicker'];
    const button = withFlicker ? els['capture-flicker'] : els.capture;
    void runMeasurement(button, async (operation) => {
      const label = els.label.value.trim() || t('Reading {number}', { number: state.readings.length + 1 });
      const conditions = els.conditions.value.trim();
      setProgress(operation, 'Averaging… {done}/{total}', { done: 0, total: CAPTURE_SAMPLES });
      const r = await captureAverage();
      assertMeasurementLink(operation);
      if (!(r.lux > 0) || !Number.isFinite(r.cct)) throw new Error('No light reaching the sensor');
      const flicker = withFlicker ? await captureFlicker(operation) : null;
      state.readings.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        ts: r.ts,
        label,
        conditions,
        model: r.model,
        cct: r.cct,
        lux: r.lux,
        duv: r.duv,
        tint: r.tint,
        x: r.x,
        y: r.y,
        u: r.u,
        v: r.v,
        Ra: r.Ra,
        R: r.R,
        eml: r.eml,
        cs: r.cs,
        luxFactor: r.luxFactor,
        flicker: flicker ? {
          ts: flicker.ts,
          unusable: Boolean(flicker.saturated || flicker.lowSignal || flicker.pedestalSuspect || flicker.slack),
          detected: flicker.detected,
          kind: flicker.kind,
          modulationDepth: flicker.modulationDepth,
          flickerIndex: flicker.flickerIndex,
          frequency: flicker.frequency,
          risk: flicker.risk,
        } : null,
      });
      store.set(STORAGE.log, state.readings);
      renderReadings();
      els.label.value = '';
      els.conditions.value = '';
      toast(message('Logged {cct} K · {lux} lux', (format) => ({ cct: format.int(r.cct), lux: format.lux(r.lux) })));
    });
  });

  els.clear.addEventListener('click', () => {
    state.readings = [];
    state.comparedReadings.clear();
    store.set(STORAGE.log, state.readings);
    renderReadings();
  });

  els.export.addEventListener('click', () => {
    const cols = ['time', 'label', 'cct_k', 'lux', 'duv', 'tint', 'x', 'y', 'cri_ra', ...Array.from({ length: 14 }, (_, i) => `r${i + 1}`), 'eml', 'cs', 'flicker_detected', 'flicker_pct', 'flicker_index', 'flicker_hz', 'flicker_kind', 'flicker_risk', 'meter', 'lux_factor', 'u', 'v', 'flicker_time', 'conditions'];
    const q = (value) => {
      const s = String(value);
      const prefix = /^[\t\r\n]|^\s*[=+@-]/.test(s) ? "'" : '';
      return `"${prefix}${s.replace(/"/g, '""')}"`;
    };
    const lines = [cols.join(',')];
    for (const c of state.readings) {
      lines.push(
        [
          new Date(c.ts).toISOString(),
          q(c.label),
          c.cct.toFixed(0),
          c.lux.toFixed(1),
          c.duv.toFixed(4),
          Number.isFinite(c.tint) ? c.tint.toFixed(1) : '',
          c.x.toFixed(4),
          c.y.toFixed(4),
          c.Ra === null ? '' : c.Ra.toFixed(1),
          ...Array.from({ length: 14 }, (_, i) => (c.R ? c.R[i].toFixed(1) : '')),
          c.eml === null || c.eml === undefined ? '' : c.eml.toFixed(0),
          c.cs === null || c.cs === undefined ? '' : c.cs.toFixed(3),
          c.flicker && !c.flicker.unusable ? String(c.flicker.detected !== false) : '',
          c.flicker && !c.flicker.unusable && c.flicker.detected !== false ? c.flicker.modulationDepth.toFixed(2) : '',
          c.flicker && !c.flicker.unusable && c.flicker.detected !== false ? c.flicker.flickerIndex.toFixed(4) : '',
          c.flicker && !c.flicker.unusable && c.flicker.detected !== false && c.flicker.frequency > 0 ? c.flicker.frequency.toFixed(0) : '',
          c.flicker && !c.flicker.unusable ? c.flicker.kind || '' : '',
          c.flicker ? c.flicker.risk : '',
          c.model,
          (c.luxFactor ?? 1).toFixed(4),
          Number.isFinite(c.u) ? c.u.toFixed(4) : '',
          Number.isFinite(c.v) ? c.v.toFixed(4) : '',
          Number.isFinite(c.flicker?.ts) ? new Date(c.flicker.ts).toISOString() : '',
          c.conditions ? q(c.conditions) : '',
        ].join(','),
      );
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `light-meter-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 0);
  });

  function readingFlicker(f) {
    if (!f) return '–';
    if (f.unusable) return t('not assessed');
    if (f.detected === false) return t('none found');
    const depth = fmt.fixed(f.modulationDepth);
    if (!(f.frequency > 0)) return t('{depth}% broadband', { depth });
    const frequency = f.frequency >= 1000
      ? `${fmt.fixed(f.frequency / 1000)} ${t('kHz')}`
      : `${fmt.int(f.frequency)} ${t('Hz')}`;
    return `${depth}% @ ${frequency}`;
  }

  function renderComparison() {
    const selected = state.comparedReadings;
    const [first, second] = [...selected].map((id) => state.readings.find((reading) => reading.id === id));
    els['compare-hint'].hidden = state.readings.length < 2 || Boolean(second);
    els.comparison.hidden = !first || !second;
    for (const box of els.rows.querySelectorAll('[data-compare]')) {
      box.disabled = selected.size === 2 && !box.checked;
    }
    if (els.comparison.hidden) return;

    els['compare-first'].textContent = first.label;
    els['compare-second'].textContent = second.label;
    const flickerValue = (r, key) => {
      const f = r.flicker;
      if (!f || f.unusable || f.detected === false) return null;
      if (key === 'frequency' && !(f.frequency > 0)) return null;
      return f[key];
    };
    const metrics = [
      ['Colour temperature', (r) => r.cct, 0, 'K'],
      ['Illuminance', (r) => r.lux, 1, 'lx'],
      ['Duv', (r) => r.duv, 4],
      ['CRI Ra', (r) => r.Ra, 1],
      ['R9', (r) => r.R?.[8], 1],
      ['Modulation', (r) => flickerValue(r, 'modulationDepth'), 2, '%', 'pp'],
      ['Flicker index', (r) => flickerValue(r, 'flickerIndex'), 4],
      ['Frequency', (r) => flickerValue(r, 'frequency'), 0, 'Hz'],
    ];
    const withUnit = (value, unit) => unit ? `${value}${unit === '%' ? '' : ' '}${t(unit)}` : value;
    const row = (label, a, b, delta) => `<tr><th scope="row">${esc(label)}</th><td>${esc(a)}</td><td>${esc(b)}</td><td>${esc(delta)}</td></tr>`;
    const rating = (f) => {
      if (!f) return t('Flicker not measured');
      if (f.unusable) return t(RISK_LABEL.unknown);
      if (f.detected === false) return t('No flicker detected');
      return t(RISK_LABEL[f.risk] ?? RISK_LABEL.unknown);
    };
    const rows = metrics.map(([label, read, digits, unit, deltaUnit = unit]) => {
      const a = read(first);
      const b = read(second);
      const display = (value) => Number.isFinite(value) ? withUnit(fmt.fixed(value, digits), unit) : '–';
      const delta = Number.isFinite(a) && Number.isFinite(b) ? withUnit(fmt.signed(b - a, digits), deltaUnit) : '–';
      return row(t(label), display(a), display(b), delta);
    });
    rows.push(row('IEEE 1789-2015', rating(first.flicker), rating(second.flicker), '–'));
    els['compare-rows'].innerHTML = rows.join('');
  }

  function renderReadings() {
    const rows = state.readings;
    els.results.hidden = rows.length === 0;
    els.rows.innerHTML = rows
      .slice()
      .reverse()
      .map(
        // data-th carries the column name so the narrow-screen card layout can
        // print it with ::before once the header row is hidden.
        (c) => `<tr>
          <td class="slm__label" data-th="${t('Label')}">
            <div class="slm__reading-label">
              <input type="checkbox" data-compare="${esc(c.id)}" aria-label="${esc(t('Compare {label}', { label: c.label }))}"${state.comparedReadings.has(c.id) ? ' checked' : ''}${rows.length < 2 ? ' hidden' : ''}>
              <div><b>${esc(c.label)}</b>${c.conditions ? `<small class="slm__reading-conditions">${esc(c.conditions)}</small>` : ''}</div>
            </div>
          </td>
          <td class="slm__cell--key" data-th="CCT"><b>${fmt.int(c.cct)} ${t('K')}</b></td>
          <td class="slm__cell--key" data-th="${t('Lux')}">${fmt.lux(c.lux)}</td>
          <td data-th="Duv">${fmt.signed(c.duv, 4)}</td>
          <td data-th="${t('Tint')}">${fmt.signed(c.tint, 0)}</td>
          <td data-th="Ra">${fmt.fixed(c.Ra, 1)}</td>
          <td data-th="R9">${c.R ? fmt.fixed(c.R[8], 1) : '–'}</td>
          <td data-th="EML">${fmt.int(c.eml)}</td>
          <td data-th="${t('Flicker')}">${readingFlicker(c.flicker)}</td>
          <td class="slm__muted slm__cell--xy" data-th="x, y">${fmt.pair(c.x, c.y)}</td>
          <td class="slm__muted" data-th="${t('Time')}">${fmt.time(c.ts)}</td>
          <td class="slm__cell--x"><button type="button" class="slm__x" data-remove="${esc(c.id)}" aria-label="${t('Remove')}">×</button></td>
        </tr>`,
      )
      .join('');
    els.rows.querySelectorAll('[data-remove]').forEach((b) => {
      b.addEventListener('click', () => {
        state.readings = state.readings.filter((c) => c.id !== b.dataset.remove);
        state.comparedReadings.delete(b.dataset.remove);
        store.set(STORAGE.log, state.readings);
        renderReadings();
      });
    });
    els.summary.textContent = readingCount(currentLanguage, rows.length);
    renderComparison();
  }

  els.rows.addEventListener('change', (event) => {
    const box = event.target;
    if (!box.matches('[data-compare]')) return;
    const selected = state.comparedReadings;
    if (!box.checked) selected.delete(box.dataset.compare);
    else if (selected.size < 2) selected.add(box.dataset.compare);
    else box.checked = false;
    renderComparison();
  });

  setStatus('disconnected', 'Not connected');
  renderLanguage();
  return { state, diagText };
}

if (typeof window !== 'undefined') {
  window.LightMeter = { mount };
  const auto = document.getElementById('light-meter');
  if (auto) window.LightMeter.app = mount(auto);
}
