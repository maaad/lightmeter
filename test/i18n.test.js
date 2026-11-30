import assert from 'node:assert/strict';
import test from 'node:test';
import { createLanguage, METRIC_HELP, readingCount, uiText } from '../src/i18n.js';
import { flickerPassSummary, flickerSummary, photometrySummary } from '../src/app.js';
import { FLICKER_PERIODS } from '../src/flicker.js';

function memoryStorage(initial = null) {
  let value = initial;
  return () => ({
    getItem: () => value,
    setItem: (_key, next) => { value = next; },
    removeItem: () => { value = null; },
  });
}

test('automatic language follows browser preference order and uses the base tag', () => {
  assert.equal(createLanguage({ languages: ['be-BY', 'RU-ru', 'en-US'] }, memoryStorage()).language, 'ru');
  assert.equal(createLanguage({ languages: ['en-US', 'ru-RU'] }, memoryStorage()).language, 'en');
  assert.equal(createLanguage({ language: 'ru-BY' }, memoryStorage()).language, 'ru');
  assert.equal(createLanguage({ languages: ['de-DE'] }, memoryStorage('invalid')).language, 'en');
});

test('an explicit language survives a reload and automatic mode clears it', () => {
  const browser = { languages: ['ru-RU'] };
  const storage = memoryStorage();
  const choice = createLanguage(browser, storage);
  assert.equal(choice.preference, 'auto');
  choice.select('en');
  assert.equal(createLanguage(browser, storage).language, 'en');
  choice.select('auto');
  const reloaded = createLanguage(browser, storage);
  assert.equal(reloaded.preference, 'auto');
  assert.equal(reloaded.language, 'ru');
});

test('selection works in memory when storage access or writes are blocked', () => {
  const browser = { language: 'ru-RU' };
  for (const storage of [
    () => { throw new Error('storage access blocked'); },
    () => ({ getItem: () => null, setItem() { throw new Error('write blocked'); } }),
  ]) {
    const choice = createLanguage(browser, storage);
    assert.equal(choice.language, 'ru');
    choice.select('en');
    assert.equal(choice.language, 'en');
    choice.select('unsupported');
    assert.equal(choice.language, 'en');
    choice.select('auto');
    assert.equal(choice.language, 'ru');
  }
});

test('metric help is translated and readings use the correct plural form', () => {
  for (const [, description] of Object.values(METRIC_HELP)) {
    assert.equal(uiText('en', description), description);
    assert.notEqual(uiText('ru', description), description);
  }
  assert.equal(uiText('ru', 'Connecting to {name}', { name: 'LightMaster {model}' }), 'Подключение к LightMaster {model}');
  assert.match(readingCount('en', 1), /^1 reading /);
  assert.match(readingCount('en', 2), /^2 readings /);
  assert.match(readingCount('ru', 21), /^21 замер сохранён /);
  assert.match(readingCount('ru', 22), /^22 замера сохранено /);
  assert.match(readingCount('ru', 11), /^11 замеров сохранено /);
});

test('the photometry summary explains warm light and weaker red rendering in the selected language', () => {
  const reading = { cct: 2853, lux: 70.5, duv: 0.001, Ra: 90.3, R: [...Array(8).fill(90), 45.5] };
  const format = { lux: (lux) => String(lux).replace('.', ',') };
  const ru = (message, values) => uiText('ru', message, values);
  assert.match(photometrySummary(reading, ru, format), /Тёплый белый свет.*70,5 лк.*Насыщенный красный передаётся хуже/);
  assert.doesNotMatch(photometrySummary(reading, ru, format), /зелёного/);
  assert.match(photometrySummary({ ...reading, cct: 5000, duv: -0.004 }, uiText.bind(null, 'en'), format), /Cool white light.*leans pink/);
  assert.equal(photometrySummary(null, ru, format), '');
});

test('the flicker summary distinguishes unavailable ratings from detection and assessed zones', () => {
  const ru = uiText.bind(null, 'ru');
  const describe = (result) => flickerSummary(result, ru, {});
  const measured = { detected: true, frequencyConfident: true, risk: 'low-risk' };
  assert.match(describe({ ...measured, frequencyConfident: false, risk: 'unknown' }), /записал колебания.*частоту не удалось.*оценки по IEEE/);
  assert.match(describe({ detected: false }), /не обнаружил мерцания выше порога/);
  assert.match(describe({ ...measured, lowSignal: true }), /мало для надёжного замера/);
  assert.match(describe(measured), /укладывается в предел низкого риска/);
  assert.match(describe({ ...measured, risk: 'high-risk' }), /превышает предел низкого риска/);
});

test('the pass summary identifies the displayed result and reports an unfinished pass', () => {
  const { broad, fine } = FLICKER_PERIODS;
  const ru = uiText.bind(null, 'ru');
  const result = { attemptedPeriods: [broad, fine], period: broad, passes: { [broad]: {} } };
  assert.equal(flickerPassSummary(result, ru), 'Проходы замера: короткий (результат на экране) · длинный (150 мс) (не завершился)');
  const complete = { ...result, period: fine, passes: { ...result.passes, [fine]: {} } };
  assert.equal(flickerPassSummary(complete, ru), 'Проходы замера: короткий · длинный (150 мс) (результат на экране)');
});
