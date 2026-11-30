// Inlines the ES modules and stylesheet into dist/index.html.
// No dependencies: modules are concatenated in dependency order with their
// import/export statements stripped, so every top-level name must be unique.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

const ORDER = ['src/cie-data.js', 'src/lm4-model-data.js', 'src/lm3-recon-data.js', 'src/colour.js', 'src/protocol.js', 'src/lm3.js', 'src/lm4.js', 'src/flicker.js', 'src/charts.js', 'src/meter.js', 'src/i18n.js', 'src/help.js', 'src/app.js'];

const seen = new Map();
const parts = ORDER.map((file) => {
  let src = read(file);
  src = src.replace(/^import\s[\s\S]*?from\s+'[^']+';\s*$/gm, '');
  src = src.replace(/^export\s+(const|let|var|function|class|async function)\s/gm, '$1 ');
  if (/^export\s/m.test(src)) throw new Error(`${file}: unsupported export form left after stripping`);
  for (const m of src.matchAll(/^(?:const|let|var|function|class|async function)\s+([A-Za-z_$][\w$]*)/gm)) {
    const name = m[1];
    if (seen.has(name)) throw new Error(`top-level name "${name}" declared in both ${seen.get(name)} and ${file}`);
    seen.set(name, file);
  }
  return `// ---- ${file} ----\n${src.trim()}\n`;
});
const bundle = parts.join('\n');
const css = read('src/style.css');

if (/<\/script/i.test(bundle)) throw new Error('bundle contains a closing script tag');

// Standalone page
const html = read('index.html')
  .replace('<link rel="stylesheet" href="src/style.css">', `<style>\n${css}\n</style>`)
  .replace('<script type="module" src="src/app.js"></script>', `<script type="module">\n${bundle}\n</script>`);

mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist', 'index.html'), html);
console.log(`dist/index.html ${(html.length / 1024).toFixed(1)} KB`);
