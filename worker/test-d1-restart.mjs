import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const persistPath = fs.mkdtempSync(path.join(os.tmpdir(), 'puzzle140-d1-restart-'));

const make = () => new Miniflare(convertV4MiniflareOptions({
  workers: [{
    name: 'test',
    script: 'export default { fetch() { return new Response() } }',
    modules: true,
    d1Databases: { DB: 'puzzle140-persistence-test' }
  }],
  resourcePersistencePath: persistPath
}));

let first;
let second;

try {
  first = make();
  let db = await first.getD1Database('DB');
  await db.prepare('CREATE TABLE persistence_probe (id INTEGER PRIMARY KEY, marker TEXT NOT NULL)').run();
  await db.prepare('INSERT INTO persistence_probe (id, marker) VALUES (?, ?)').bind(1, 'PUZZLE140_D1_RESTART_OK').run();
  console.log('PASS: FIRST INSTANCE SAVED DATA');

  await first.dispose();
  first = null;

  second = make();
  db = await second.getD1Database('DB');
  const row = await db.prepare('SELECT marker FROM persistence_probe WHERE id = 1').first();

  if (!row || row.marker !== 'PUZZLE140_D1_RESTART_OK') {
    throw new Error('Persisted data missing or incorrect: ' + JSON.stringify(row));
  }

  console.log('PASS: DATA SURVIVED RESTART');
  console.log('MARKER:', row.marker);
  console.log('ALL D1 RESTART TESTS PASSED');
} catch (error) {
  console.error('D1 RESTART TEST FAILED:', error);
  process.exitCode = 1;
} finally {
  if (first) await first.dispose();
  if (second) await second.dispose();
  fs.rmSync(persistPath, { recursive: true, force: true });
}
