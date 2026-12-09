import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rules = [
  {
    source: 'prototype/lib/pipeline-gate.js',
    target: 'app/src/rules/pipeline-gate.mjs',
    exports: ['pgDecide', 'pgInitMarks', 'pgMarkComplete', 'pgMarkFailed', 'pgSafeReason', 'pgUnrecognizedCallFact'],
  },
  {
    source: 'prototype/lib/data-sufficiency.js',
    target: 'app/src/rules/data-sufficiency.mjs',
    exports: ['dsEvaluate', 'dsInsufficientJudge'],
    currentPolicy: true,
  },
  {
    source: 'prototype/lib/nightly-retry.js',
    target: 'app/src/rules/nightly-retry.mjs',
    exports: ['NIGHTLY_FRESH_DAYS', 'NIGHTLY_MAX_DEALS', 'nightlyIsFresh', 'nightlyBatches', 'manualBatch'],
  },
];
const check = process.argv.includes('--check');
const onlyAt = process.argv.indexOf('--only');
const only = onlyAt < 0 ? null : process.argv[onlyAt + 1];
if (onlyAt >= 0 && !rules.some(rule => rule.target === only)) throw new Error('Неизвестный модуль --only');
let different = false;

for (const rule of rules) {
  if (only && rule.target !== only) continue;
  let source = await readFile(resolve(root, rule.source), 'utf8');
  // Исторический источник n8n сохраняет свою версию; приложение всегда
  // использует общую константу, чтобы новая версия не включала старый гейт.
  if (rule.currentPolicy) source = "import { CLOSURE_POLICY_VERSION } from './closure-policy.mjs';\n"
    + source.replaceAll("'v3.0-20261208'", 'CLOSURE_POLICY_VERSION');
  const generated = `// Создано bench/build-restore-rules.mjs из ${rule.source}.\n${source.replace(/\r\n/g, '\n').trimEnd()}\n\nexport { ${rule.exports.join(', ')} };\n`;
  const target = resolve(root, rule.target);
  if (check) {
    const actual = await readFile(target, 'utf8').catch(() => '');
    if (actual.replace(/\r\n/g, '\n') !== generated) {
      console.error(`Код расходится с источником: ${rule.target}`);
      different = true;
    }
  } else {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, generated, 'utf8');
  }
}

if (different) process.exitCode = 1;
else console.log(check ? 'Правила совпадают с источниками' : 'Правила собраны из источников');
