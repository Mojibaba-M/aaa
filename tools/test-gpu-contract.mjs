import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const shader = readFileSync(new URL('../web/engine/kangaroo.wgsl', import.meta.url), 'utf8');
const diagnostic = readFileSync(new URL('../web/gpu-kernel-e2e.html', import.meta.url), 'utf8');
const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');

assert.match(shader, /@binding\(5\).*dpCount:\s*atomic<u32>/, 'DP counter must be atomic');
assert.match(shader, /atomicOr\(&dpCount,\s*0x80000000u\)/, '192-bit arithmetic overflow must set the sticky high bit');
assert.match(shader, /if\s*\(slot\s*<\s*params\.maxDps\)/, 'DP writes must be capacity guarded');
assert.match(shader, /fn\s+isZeroFe\s*\(/, 'zero denominator detection must exist');
assert.match(shader, /offset\s*<\s*JUMP_COUNT\s*&&\s*isZeroFe\(d\)/, 'zero denominator must scan alternative jumps');
assert.match(diagnostic, /rawDpCount\s*&\s*0x80000000/, 'host must inspect arithmetic overflow flag');
assert.match(diagnostic, /ARITHMETIC_OVERFLOW/, 'host must reject arithmetic overflow');
assert.match(diagnostic, /pointMismatches/, 'diagnostic must compare point records');
assert.match(diagnostic, /distanceMismatches/, 'diagnostic must compare distance records');
assert.match(diagnostic, /report\.result=.*'PASS'/, 'diagnostic must report successful CPU/GPU parity');
assert.doesNotMatch(app, /kangaroo\.wgsl|navigator\.gpu/, 'production app must remain CPU-only');

console.log('PASS: atomic DP counter and overflow flag');
console.log('PASS: bounded DP output');
console.log('PASS: zero-denominator fallback');
console.log('PASS: host overflow rejection and CPU/GPU parity checks');
console.log('PASS: production app remains CPU-only');
console.log('ALL GPU CONTRACT TESTS PASSED (static checks only)');

