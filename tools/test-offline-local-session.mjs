import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const source = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
function extractFunction(name) {
  const re = new RegExp(`function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`, 'm');
  const m = re.exec(source);
  assert.ok(m, `Missing function ${name}`);
  const start = m.index;
  const brace = source.indexOf('{', m.index);
  let depth = 0, quote = null, escape = false, lineComment = false, blockComment = false;
  for (let i = brace; i < source.length; i++) {
    const c = source[i], n = source[i + 1];
    if (lineComment) { if (c === '\n') lineComment = false; continue; }
    if (blockComment) { if (c === '*' && n === '/') { blockComment = false; i++; } continue; }
    if (quote) { if (escape) escape = false; else if (c === '\\') escape = true; else if (c === quote) quote = null; continue; }
    if (c === '/' && n === '/') { lineComment = true; i++; continue; }
    if (c === '/' && n === '*') { blockComment = true; i++; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '{') depth++;
    if (c === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`Unclosed function ${name}`);
}

const validAddr = source.match(/function validAddr\(a\)\s*\{[\s\S]*?\n\}/)?.[0];
assert.ok(validAddr, 'validAddr missing');
const validateSession = extractFunction('validateSession');
const context = { BigInt, Number, Array, Date, Error, RegExp };
vm.createContext(context);
vm.runInContext(`${validAddr}; ${validateSession};`, context);

const payout = 'bc1q' + 'a'.repeat(38);
const base = { fingerprint: 'fp-test', snapshot: null, pending: [], inflightBatch: null, totalJumps: 0, dpCount: 0, savedAt: Date.now() };
assert.equal(context.validateSession({ ...base, mode: 'local', herdId: null, token: null, engineHerdId: 123456, payout: '' }), true);
assert.throws(() => context.validateSession({ ...base, mode: 'local', herdId: null, token: null, payout: '' }), /Invalid saved session credentials/);
assert.equal(context.validateSession({ ...base, herdId: 7, token: 'legacy-token', payout, fingerprint: 'fp-test' }), true);
assert.equal(context.validateSession({ ...base, mode: 'linked', herdId: 7, token: 'linked-token', engineHerdId: 123456, payout }), true);

const startBlock = source.slice(source.indexOf("$('start').onclick"), source.indexOf('\nfunction requestSnapshot()'));
assert.ok(startBlock.includes('createLocalSession()'), 'Start must create a local session');
assert.ok(!startBlock.includes('allocateHerd('), 'Start must not allocate a remote Herd');
assert.ok(!startBlock.includes('fetch('), 'Start must not make a network request');
assert.ok(source.includes("herdId: Number.isSafeInteger(session.engineHerdId) ? session.engineHerdId : herdId"), 'Worker must use stable local engine Herd ID');
assert.ok(source.includes("if (!isLinkedSession()) {"), 'Manual sync must link local sessions');
assert.ok(source.includes("await allocateHerd(addr);"), 'Only explicit sync path may allocate a remote Herd');
const alloc = source.slice(source.indexOf('async function allocateHerd('), source.indexOf('\nfunction updateSyncStatus()'));
assert.ok(!alloc.includes('pending = [];'), 'Linking must preserve queued DPs');
assert.ok(!alloc.includes('totalJumps = 0;'), 'Linking must preserve local jump counter');
assert.ok(alloc.includes('session.engineHerdId') === false, 'Linking must not overwrite the engine seed');

console.log('PASS: local-only session validates without remote credentials');
console.log('PASS: legacy and linked server sessions remain valid');
console.log('PASS: Start creates local state and contains no Herd allocation or fetch');
console.log('PASS: Worker receives stable engineHerdId independent of server Herd ID');
console.log('PASS: explicit Sync path performs remote linking while preserving local work');
