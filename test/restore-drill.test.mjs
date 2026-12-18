import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { extractArchive } from '../src/archive.mjs';

const cli = fileURLToPath(new URL('../bin/sqlite-backup-drill.mjs', import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'restore-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scratch = join(root, 'scratch');
  mkdirSync(scratch);
  const path = (...parts) => join(root, ...parts);
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
      timeout: 15_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.signal, null);
    return result;
  };
  const rules = (configuration) => {
    const file = path('rules.json');
    writeFileSync(file, JSON.stringify(configuration));
    return file;
  };
  const createDatabase = (file = path('inventory.db')) => {
    const db = new DatabaseSync(file);
    try {
      db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1, 'widget');");
    } finally {
      db.close();
    }
    return file;
  };
  return { scratch, path, run, rules, createDatabase };
}

function receipt(result, code = 0) {
  assert.equal(result.status, code, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.version, 1);
  assert.equal(value.ok, code === 0);
  assert.match(result.stderr, code === 0 ? /passed/ : /failed/);
  return value;
}

function findCheck(result, id, status, name) {
  const check = result.checks.find((item) => item.id === id && item.name === name);
  assert.equal(check?.status, status, JSON.stringify(result));
  return check;
}

function tarMember({ name, data = '', type = '0', link = '', prefix = '' }) {
  const contents = Buffer.from(data);
  const header = Buffer.alloc(512);
  assert.ok(Buffer.byteLength(name) <= 100);
  header.write(name, 0, 100);
  header.write('0000600\0', 100);
  header.write(contents.length.toString(8).padStart(11, '0') + '\0', 124);
  header.fill(' ', 148, 156);
  header.write(type, 156, 1);
  header.write(link, 157, 100);
  header.write('ustar\0' + '00', 257);
  header.write(prefix, 345, 155);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([header, contents, Buffer.alloc((512 - contents.length % 512) % 512)]);
}

function archive(...members) {
  return gzipSync(Buffer.concat([...members.map(tarMember), Buffer.alloc(1024)]));
}

test('backup publishes separate snapshots with committed WAL data and cleans staging', (t) => {
  const f = fixture(t);
  const dbName = f.createDatabase(f.path("inventory's source.db"));
  const writer = new DatabaseSync(dbName);
  try {
    writer.exec("PRAGMA journal_mode = WAL; INSERT INTO items VALUES (2, 'bolt'); BEGIN; INSERT INTO items VALUES (3, 'nut');");

    const out = f.path("snapshot's output");
    const first = receipt(f.run('backup', dbName, '--out', out, '--json')).snapshot.file;
    const second = receipt(f.run('snapshot', dbName, '--out', out, '--json')).snapshot.file;
    assert.notEqual(second, first);
    assert.equal(readdirSync(out).length, 2);
    if (process.platform !== 'win32') assert.equal(statSync(first).mode & 0o777, 0o600);
    const copy = new DatabaseSync(first, { readOnly: true });
    try {
      assert.deepEqual(copy.prepare('SELECT label FROM items ORDER BY id').all().map(({ label }) => label),
        ['widget', 'bolt']);
    } finally {
      copy.close();
    }
    assert.equal(writer.prepare('SELECT count(*) AS total FROM items').get().total, 3);
    writer.exec('ROLLBACK');
  } finally {
    writer.close();
  }
});

test('failed VACUUM leaves no staged or published file', (t) => {
  const f = fixture(t);
  const file = f.createDatabase();
  const bytes = readFileSync(file);
  bytes[100] = 0;
  writeFileSync(file, bytes);
  const out = f.path('out');
  receipt(f.run('backup', file, '--out', out, '--json'), 1);
  assert.deepEqual(readdirSync(out), []);
});

test('verify rehearses a database and its paired companion in scratch and emits JSON and a summary', (t) => {
  const f = fixture(t);
  const dir = f.path('backups');
  const { file } = receipt(f.run('backup', f.createDatabase(), '--out', dir, '--json')).snapshot;
  writeFileSync(file.replace(/\.sqlite$/, '.tar.gz'), archive(
    { name: './', type: '5' },
    { name: './manual/', type: '5' },
    { name: './manual/stock.md', data: '# Stock\n' },
  ));
  const config = f.rules({
    requiredTables: ['ITEMS'],
    assertions: [
      { name: 'one item', sql: 'SELECT count(*) FROM items;', equals: 1 },
      { name: 'scalar text', sql: "/* note */ WITH v(x) AS (VALUES ('a;b')) SELECT x FROM v; -- end", equals: 'a;b' },
      { name: 'null supported', sql: 'VALUES (NULL)', equals: null },
    ],
    maxAgeHours: 24,
    companionArchive: true,
  });
  const result = receipt(f.run('verify', '--backup-dir', dir, '--rules', config, '--json'));
  assert.equal(result.snapshot.file, file);
  for (const id of ['rules', 'selection', 'freshness', 'restore', 'integrity_check', 'foreign_key_check', 'cleanup']) {
    findCheck(result, id, 'pass');
  }
  findCheck(result, 'required_table', 'pass', 'ITEMS');
  for (const name of ['one item', 'scalar text', 'null supported']) findCheck(result, 'assertion', 'pass', name);
  const { files, directories, bytes } = findCheck(result, 'companion_archive', 'pass');
  assert.deepEqual({ files, directories, bytes }, { files: 1, directories: 1, bytes: 8 });
  assert.deepEqual(readdirSync(f.scratch), []);
  assert.equal(existsSync(join(dir, 'manual')), false);
});

test('backup-dir checks the newest snapshot even when it is corrupt', (t) => {
  const f = fixture(t);
  const dir = f.path('backups');
  mkdirSync(dir);
  const old = f.createDatabase(join(dir, 'older.db'));
  const latest = f.createDatabase(join(dir, 'latest.sqlite'));
  const bytes = readFileSync(latest);
  bytes[100] = 0;
  writeFileSync(latest, bytes);
  const yesterday = Date.now() / 1000 - 86_400;
  utimesSync(old, yesterday, yesterday);

  const result = receipt(f.run('drill', '--backup-dir', dir, '--json'), 1);
  assert.equal(result.snapshot.file, latest);
  findCheck(result, 'integrity_check', 'fail');
  findCheck(result, 'foreign_key_check', 'skip');
  assert.deepEqual(readdirSync(f.scratch), []);
});

test('a zero-byte file is rejected as a snapshot', (t) => {
  const f = fixture(t);
  const file = f.path('empty.sqlite');
  writeFileSync(file, '');
  const result = receipt(f.run('drill', file, '--json'), 1);
  assert.match(findCheck(result, 'restore', 'fail').message, /SQLite database header/);
  findCheck(result, 'integrity_check', 'skip');
});

test('a main database with a SQLite side file is rejected', (t) => {
  const f = fixture(t);
  const file = f.createDatabase();
  writeFileSync(file + '-journal', '');
  const result = receipt(f.run('drill', file, '--json'), 1);
  assert.match(findCheck(result, 'restore', 'fail').message, /journal side file/);
});

test('foreign key violations fail separately from database integrity', (t) => {
  const f = fixture(t);
  const file = f.createDatabase();
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: false });
  try {
    db.exec('CREATE TABLE child (parent REFERENCES items(id)); INSERT INTO child VALUES (99)');
  } finally {
    db.close();
  }
  const result = receipt(f.run('drill', file, '--json'), 1);
  findCheck(result, 'integrity_check', 'pass');
  assert.equal(findCheck(result, 'foreign_key_check', 'fail').violations, 1);
});

test('missing table and failed scalar equality are both reported', (t) => {
  const f = fixture(t);
  const file = f.createDatabase();
  const rules = f.rules({
    requiredTables: ['inventory_lots'],
    assertions: [{ name: 'two items', sql: 'SELECT count(*) FROM items', equals: 2 }],
  });
  const result = receipt(f.run('drill', file, '--rules', rules, '--json'), 1);
  assert.match(findCheck(result, 'required_table', 'fail', 'inventory_lots').message, /missing/);
  assert.match(findCheck(result, 'assertion', 'fail', 'two items').message, /did not equal/);
});

test('assertions reject writes, multiple statements, and non-scalar results', (t) => {
  const f = fixture(t);
  const file = f.createDatabase();
  const rules = f.rules({ assertions: [
    { name: 'write', sql: 'DELETE FROM items RETURNING 1', equals: 1 },
    { name: 'write with CTE', sql: 'WITH c AS (VALUES (1)) DELETE FROM items WHERE id IN c RETURNING 1', equals: 1 },
    { name: 'second statement', sql: 'SELECT 1; SELECT 2', equals: 1 },
    { name: 'too many rows', sql: 'VALUES (1), (2)', equals: 1 },
    { name: 'too many columns', sql: 'SELECT 1 AS value, 2 AS value', equals: 1 },
    { name: 'zero rows', sql: 'SELECT 1 WHERE 0', equals: 1 },
    { name: 'wide integer', sql: 'SELECT 9223372036854775807', equals: 1 },
    { name: 'unchanged rows', sql: 'SELECT count(*) FROM items', equals: 1 },
  ] });
  const result = receipt(f.run('drill', file, '--rules', rules, '--json'), 1);
  assert.match(findCheck(result, 'assertion', 'fail', 'write').message, /read-only/);
  assert.match(findCheck(result, 'assertion', 'fail', 'write with CTE').message, /SQLite could not run/);
  assert.match(findCheck(result, 'assertion', 'fail', 'second statement').message, /one statement/);
  for (const name of ['too many rows', 'too many columns', 'zero rows']) {
    assert.match(findCheck(result, 'assertion', 'fail', name).message, /one row and one column/);
  }
  assert.match(findCheck(result, 'assertion', 'fail', 'wide integer').message, /did not equal/);
  findCheck(result, 'assertion', 'pass', 'unchanged rows');
});

test('stale and future timestamps fail the configured freshness threshold', (t) => {
  const f = fixture(t);
  const file = f.createDatabase();
  const now = Date.now() / 1000;
  const config = f.rules({ maxAgeHours: 24 });
  for (const [offset, message] of [[-172_800, /older/], [3_600, /future/]]) {
    utimesSync(file, now + offset, now + offset);
    const result = receipt(f.run('drill', file, '--rules', config, '--json'), 1);
    const check = findCheck(result, 'freshness', 'fail');
    assert.match(check.message, message);
    assert.equal(check.maxAgeHours, 24);
    assert.equal(Math.sign(check.ageHours), -Math.sign(offset));
  }
});

test('a missing configured companion fails even when SQLite checks pass', (t) => {
  const f = fixture(t);
  const file = f.createDatabase();
  const config = f.rules({ companionArchive: 'manual.tar.gz' });
  const result = receipt(f.run('drill', file, '--rules', config, '--json'), 1);
  findCheck(result, 'integrity_check', 'pass');
  assert.equal(findCheck(result, 'companion_archive', 'fail').file, f.path('manual.tar.gz'));
});

test('setup failures return a failed receipt and bad CLI arguments return exit 2', (t) => {
  const f = fixture(t);
  const directory = f.path('empty');
  mkdirSync(directory);
  const result = receipt(f.run('drill', '--backup-dir', directory, '--rules', f.rules({ maxAgeHour: 1 }), '--json'), 1);
  findCheck(result, 'rules', 'fail');
  findCheck(result, 'selection', 'fail');
  assert.equal(result.snapshot, null);
  assert.equal(f.run('drill', '--json').status, 2);
  assert.equal(f.run('help').status, 0);
});

test('extracts exact bytes from a multi-chunk ustar file with a pathname prefix', async (t) => {
  const f = fixture(t);
  const data = Buffer.from(Array.from({ length: 85_000 }, (_, index) => index % 251));
  const file = f.path('manual.tar.gz');
  writeFileSync(file, archive({ name: 'stock.bin', prefix: 'manual/sections', data }));
  const destination = f.path('output');
  assert.deepEqual(await extractArchive(file, destination), { files: 1, directories: 0, bytes: data.length });
  assert.deepEqual(readFileSync(join(destination, 'manual', 'sections', 'stock.bin')), data);
});

test('drill rejects tar path traversal and symlinks and cleans scratch after rejection', (t) => {
  const f = fixture(t);
  const file = f.createDatabase();
  const config = f.rules({ companionArchive: 'manual.tar.gz' });
  for (const [member, reason] of [
    [{ name: '../../outside.md', data: 'outside' }, /Unsafe tar path/],
    [{ name: 'manual-link', type: '2', link: 'stock.md' }, /Tar links/],
  ]) {
    writeFileSync(f.path('manual.tar.gz'), archive({ name: 'stock.md', data: 'inside' }, member));
    const result = receipt(f.run('drill', file, '--rules', config, '--json'), 1);
    assert.match(findCheck(result, 'companion_archive', 'fail').message, reason);
    findCheck(result, 'cleanup', 'pass');
    assert.equal(existsSync(join(f.scratch, 'outside.md')), false);
    assert.deepEqual(readdirSync(f.scratch), []);
  }
});

test('tar rejects absolute, Windows, and link paths, special members, and overwrites', async (t) => {
  for (const [label, members, reason] of [
    ['absolute', [{ name: '/outside' }], /Unsafe tar path/],
    ['Windows drive', [{ name: 'C:/outside' }], /Unsafe tar path/],
    ['Windows separator', [{ name: 'manual\\outside' }], /Unsafe tar path/],
    ['Windows device', [{ name: './NUL.txt' }], /Unsafe tar path/],
    ['prefixed traversal', [{ name: 'outside.md', prefix: 'manual/..' }], /Unsafe tar path/],
    ['hardlink', [{ name: 'alias', type: '1', link: 'file' }], /Tar links/],
    ['PAX', [{ name: 'path-metadata', type: 'x' }], /not a regular file or directory/],
    ['duplicate file', [{ name: 'file' }, { name: './file' }], { code: 'EEXIST' }],
  ]) {
    await t.test(label, async (subtest) => {
      const f = fixture(subtest);
      const file = f.path('manual.tar.gz');
      writeFileSync(file, archive(...members));
      await assert.rejects(extractArchive(file, f.path('output')), reason);
    });
  }
});

test('tar requires both a complete tar stream and a valid gzip trailer', async (t) => {
  const f = fixture(t);
  const file = f.path('manual.tar.gz');
  writeFileSync(file, gzipSync(tarMember({ name: 'file', data: 'data' })));
  await assert.rejects(extractArchive(file, f.path('no-end')), /Truncated tar archive/);

  const bytes = archive({ name: 'file', data: 'data' });
  bytes[bytes.length - 8] ^= 0xff;
  writeFileSync(file, bytes);
  await assert.rejects(extractArchive(file, f.path('bad-gzip')), { code: 'Z_DATA_ERROR' });
});
