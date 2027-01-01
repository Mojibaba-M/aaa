import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engineDir = path.join(root, 'web', 'engine');
const shaderNames = (await readdir(engineDir)).filter(x => x.endsWith('.wgsl')).sort();
const shaderFiles = [];
for (const name of shaderNames) {
  const src = await readFile(path.join(engineDir, name), 'utf8');
  if (/fn\s+add192\s*\(/.test(src)) shaderFiles.push({ name, src });
}
const failures = [];
for (const { name, src } of shaderFiles) {
  const start = src.indexOf('fn add192');
  const end = src.indexOf('\n}', start) + 2;
  const add192 = src.slice(start, end);
  if (!/if\s*\(carry\s*!=\s*0u\)\s*\{\s*atomicOr\(&dpCount,\s*0x80000000u\);\s*\}/s.test(add192)) {
    failures.push(`${name}: carry-out beyond bit 191 is not flagged`);
  }
  if (!/if\s*\(slot\s*<\s*params\.maxDps\)/.test(src)) {
    failures.push(`${name}: DP output write is not capacity-guarded`);
  }
}
if (shaderFiles.length !== 15) failures.push(`expected 14 distance shaders, found ${shaderFiles.length}`);

const htmlNames = (await readdir(path.join(root, 'web'))).filter(x => /^wgsl-validation-v\d+\.html$/.test(x));
for (const name of htmlNames) {
  const html = await readFile(path.join(root, 'web', name), 'utf8');
  // Legacy harnesses reject the raw count when the sticky high bit is set
  // because it necessarily exceeds their bounded DP capacity. V13 decodes
  // the flag explicitly and rejects it in the parity result.
  const explicitFlag = /rawDpCount\s*&\s*0x80000000/.test(html) && /!gpu\.arithmeticOverflow/.test(html);
  const rejectsRawCount = /if\s*\([^)]*(?:count|dpCount)[^)]*>\s*maxDps\)/.test(html);
  if (!explicitFlag && !rejectsRawCount) failures.push(`${name}: host harness does not reject overflow-marked/raw DP count`);
}

const e2e = await readFile(path.join(root, 'web', 'gpu-kernel-e2e.html'), 'utf8');
if (!/rawDpCount\s*&\s*0x80000000/.test(e2e) || !/ARITHMETIC_OVERFLOW/.test(e2e)) {
  failures.push('gpu-kernel-e2e.html: explicit arithmetic overflow rejection missing');
}

if (failures.length) {
  console.error('GPU OVERFLOW CONTRACT: FAIL');
  for (const f of failures) console.error(' - ' + f);
  process.exitCode = 1;
} else {
  console.log(`GPU OVERFLOW CONTRACT: PASS (${shaderFiles.length} shaders, ${htmlNames.length} validation harnesses, DP bounds and explicit E2E rejection)`);
  console.log('NOTE: Source-contract test only. It does not compile WGSL or execute WebGPU.');
}

