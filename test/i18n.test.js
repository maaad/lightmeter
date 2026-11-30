import assert from 'node:assert/strict';
import test from 'node:test';
import { createLanguage, METRIC_HELP, readingCount, uiText } from '../src/i18n.js';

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
