import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const persistPath = fs.mkdtempSync(path.join(os.tmpdir(), 'puzzle140-full-persistence-'));
const migrationFiles = [
  path.join(here, 'migrations', '0001_initial_schema.sql'),
  path.join(here, 'migrations', '0002_dp_batch_idempotency.sql'),
];

const makeMiniflare = () => new Miniflare(convertV4MiniflareOptions({
  workers: [{
    name: 'puzzle140-persistence-test',
    script: 'export default { fetch() { return new Response(); } };',
    modules: true,
    d1Databases: { DB: 'puzzle140-full-persistence-test' }
  }],
  resourcePersistencePath: persistPath
}));

function sqlStatements(file) {
  return fs.readFileSync(file, 'utf8')
    .replace(/--.*$/gm, '')
    .split(';')
    .map(s => s.trim())
    .filter(Boolean);
}

let first;
let second;
try {
  first = makeMiniflare();
  let db = await first.getD1Database('DB');

  for (const file of migrationFiles) {
    for (const statement of sqlStatements(file)) {
      await db.prepare(statement).run();
    }
  }
  console.log('PASS: BOTH CANONICAL VERSIONED MIGRATIONS APPLIED');

  await db.prepare("INSERT INTO herds (id,token,payout_addr,created_at,last_seen,dp_count,jumps,bad_dps,banned,label) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .bind(91001,'TEST_TOKEN_ONLY','bc1qtestaddress000000000000000000000000000',1700000000,1700000001,3,777,0,0,'PERSISTENCE_SENTINEL').run();

  await db.prepare("INSERT INTO dps (xkey,tame,herd,idx,dist,ts) VALUES (?,?,?,?,?,?)")
    .bind(new Uint8Array(16).fill(0x5a),1,91001,0,'12345678901234567890',1700000002).run();

  await db.prepare("INSERT INTO pending_claims (id,created_at,tame_herd,wild_herd,candidates,state,processing_token,processing_lease_until,processing_attempts) VALUES (1,?,?,?,?,?,?,?,?)")
    .bind(1700000003,91001,91002,'TEST_CANDIDATE_NOT_A_PRIVATE_KEY','pending','TEST_PROCESS_TOKEN',1700000100,2).run();

  await db.prepare("INSERT INTO solution (id,found_at,privkey_hex,tame_herd,wild_herd,claim_txid,claim_status,raw_hex,claim_token,claim_lease_until,claim_attempts) VALUES (1,?,?,?,?,?,?,?,?,?,?)")
    .bind(1700000004,'0'.repeat(64),91001,91002,null,'KEY_FOUND',null,'TEST_CLAIM_TOKEN',1700000200,4).run();

  await db.prepare("UPDATE counters SET value=? WHERE name='herd_next'").bind(91002).run();
  await db.prepare("UPDATE counters SET value=? WHERE name='jumps_total'").bind(777).run();

  console.log('PASS: SENTINEL DATA WRITTEN TO ALL FIVE TABLES');
  await first.dispose();
  first = null;

  second = makeMiniflare();
  db = await second.getD1Database('DB');

  const checks = [];
  const counter = await db.prepare("SELECT value FROM counters WHERE name='herd_next'").first();
  checks.push(['counter herd_next', counter?.value === 91002]);

  const herd = await db.prepare("SELECT token,dp_count,jumps,label FROM herds WHERE id=91001").first();
  checks.push(['herds row', herd?.token === 'TEST_TOKEN_ONLY' && herd.dp_count === 3 && herd.jumps === 777 && herd.label === 'PERSISTENCE_SENTINEL']);

  const dp = await db.prepare("SELECT hex(xkey) AS xkey,tame,herd,dist FROM dps WHERE herd=91001").first();
  checks.push(['dps row', dp?.xkey === '5A'.repeat(16) && dp.tame === 1 && dp.herd === 91001 && dp.dist === '12345678901234567890']);

  const pending = await db.prepare("SELECT candidates,state,processing_token,processing_attempts FROM pending_claims WHERE id=1").first();
  checks.push(['pending_claims row and migration columns', pending?.candidates === 'TEST_CANDIDATE_NOT_A_PRIVATE_KEY' && pending.state === 'pending' && pending.processing_token === 'TEST_PROCESS_TOKEN' && pending.processing_attempts === 2]);

  const solution = await db.prepare("SELECT privkey_hex,claim_status,claim_token,claim_attempts FROM solution WHERE id=1").first();
  checks.push(['solution row and migration columns', solution?.privkey_hex === '0'.repeat(64) && solution.claim_status === 'KEY_FOUND' && solution.claim_token === 'TEST_CLAIM_TOKEN' && solution.claim_attempts === 4]);

  const jumps = await db.prepare("SELECT value FROM counters WHERE name='jumps_total'").first();
  checks.push(['counter jumps_total', jumps?.value === 777]);

  for (const [name, passed] of checks) console.log((passed ? 'PASS: ' : 'FAIL: ') + name);
  const failed = checks.filter(([, passed]) => !passed);
  if (failed.length) throw new Error(failed.length + ' persistence checks failed');

  console.log('PASS: ALL CORE TABLES AND MIGRATION COLUMNS SURVIVED RESTART');
  console.log('ALL FULL D1 PERSISTENCE TESTS PASSED');
} catch (error) {
  console.error('FULL D1 PERSISTENCE TEST FAILED:', error);
  process.exitCode = 1;
} finally {
  if (first) await first.dispose();
  if (second) await second.dispose();
  fs.rmSync(persistPath, { recursive: true, force: true });
}
