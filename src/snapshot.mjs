import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const sqliteHeader = Buffer.from('SQLite format 3\0');

export function requireSQLiteHeader(file) {
  const fd = openSync(file, 'r');
  try {
    const header = Buffer.alloc(sqliteHeader.length);
    if (readSync(fd, header) !== header.length || !header.equals(sqliteHeader)) {
      throw new Error('File is missing the SQLite database header');
    }
  } finally {
    closeSync(fd);
  }
}

export function backup(source, directory) {
  const database = realpathSync(source);
  if (!statSync(database).isFile()) throw new Error('Source must be a regular file');
  requireSQLiteHeader(database);

  const out = resolve(directory);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(out, '.snapshot-'));
  const temporary = join(staging, 'snapshot.sqlite');
  try {
    const db = new DatabaseSync(database, { readOnly: true, timeout: 5000 });
    try {
      db.exec('PRAGMA trusted_schema = OFF');
      db.prepare('VACUUM INTO ?').run(temporary);
    } finally {
      db.close();
    }

    chmodSync(temporary, 0o600);
    const fd = openSync(temporary, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const timestamp = new Date().toISOString().replaceAll(':', '-');
    const file = join(out, timestamp + '-' + randomUUID() + '.sqlite');
    renameSync(temporary, file);
    return { version: 1, ok: true, snapshot: { file } };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function selectSnapshot(file, directory) {
  if (file !== undefined) {
    const path = resolve(file);
    const info = lstatSync(path);
    if (!info.isFile()) throw new Error('Snapshot must be a regular file');
    return { file: path, modifiedAtMs: info.mtimeMs };
  }

  const root = resolve(directory);
  let newest;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:db|sqlite|sqlite3)$/i.test(entry.name)) continue;
    const path = join(root, entry.name);
    const info = lstatSync(path);
    if (!info.isFile()) continue;
    if (!newest || info.mtimeMs > newest.modifiedAtMs ||
        (info.mtimeMs === newest.modifiedAtMs && path > newest.file)) {
      newest = { file: path, modifiedAtMs: info.mtimeMs };
    }
  }
  if (!newest) throw new Error('No SQLite snapshots found in ' + root);
  return newest;
}
