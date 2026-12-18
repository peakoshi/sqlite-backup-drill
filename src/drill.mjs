import { copyFileSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractArchive } from './archive.mjs';
import { checkAssertion, readRules } from './rules.mjs';
import { requireSQLiteHeader, selectSnapshot } from './snapshot.mjs';

const hourMs = 3_600_000;

function record(checks, id, run, fields = {}) {
  const check = { id, ...fields };
  checks.push(check);
  try {
    Object.assign(check, run(), { status: 'pass' });
    return true;
  } catch (error) {
    Object.assign(check, { status: 'fail', message: error.message });
    return false;
  }
}

function skip(checks, id, message, fields = {}) {
  checks.push({ id, ...fields, status: 'skip', message });
}

function checkDatabase(checks, db, rules) {
  const intact = db && record(checks, 'integrity_check', () => {
    const findings = db.prepare('PRAGMA integrity_check').all();
    if (findings.length !== 1 || findings[0].integrity_check !== 'ok') {
      throw new Error('SQLite reported ' + findings.length + ' integrity finding(s)');
    }
  });
  if (!db) skip(checks, 'integrity_check', 'Snapshot could not be opened');
  if (!intact) {
    const message = 'Integrity check did not pass';
    skip(checks, 'foreign_key_check', message);
    for (const name of rules.requiredTables) skip(checks, 'required_table', message, { name });
    for (const { name } of rules.assertions) skip(checks, 'assertion', message, { name });
    return;
  }

  let violations = 0;
  const keysOk = record(checks, 'foreign_key_check', () => {
    const statement = db.prepare('PRAGMA foreign_key_check');
    statement.setReadBigInts(true);
    for (const _ of statement.iterate()) violations += 1;
    if (violations > 0) throw new Error('SQLite reported ' + violations + ' foreign key violation(s)');
    return { violations };
  });
  if (!keysOk && violations > 0) checks.at(-1).violations = violations;
  for (const name of rules.requiredTables) {
    record(checks, 'required_table', () => {
      const table = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ? COLLATE NOCASE");
      if (!table.get(name)) throw new Error('Required table is missing');
    }, { name });
  }
  for (const assertion of rules.assertions) {
    record(checks, 'assertion', () => checkAssertion(db, assertion), { name: assertion.name });
  }
}

function checkFreshness(checks, maxAgeHours, now, modified) {
  if (maxAgeHours === undefined) {
    skip(checks, 'freshness', 'No maxAgeHours configured');
    return;
  }
  const ageHours = (now - modified) / hourMs;
  record(checks, 'freshness', () => {
    if (ageHours < 0) throw new Error('Snapshot modification time is in the future');
    if (ageHours > maxAgeHours) throw new Error('Snapshot is older than maxAgeHours');
  }, { ageHours, maxAgeHours });
}

async function checkCompanion(checks, companionArchive, snapshot, scratch) {
  if (companionArchive === undefined) {
    skip(checks, 'companion_archive', 'No companion archive configured');
    return;
  }
  const file = companionArchive === true
    ? snapshot.slice(0, snapshot.length - extname(snapshot).length) + '.tar.gz'
    : resolve(dirname(snapshot), companionArchive);
  try {
    const counts = await extractArchive(file, join(scratch, 'companion'));
    checks.push({ id: 'companion_archive', file, status: 'pass', ...counts });
  } catch (error) {
    checks.push({ id: 'companion_archive', file, status: 'fail', message: error.message });
  }
}

export async function drill({ snapshot, backupDir, rulesFile }) {
  const now = Date.now();
  const receipt = { version: 1, ok: false, checkedAt: new Date(now).toISOString(), snapshot: null, checks: [] };
  const { checks } = receipt;
  let rules;
  let selected;
  const validRules = record(checks, 'rules', () => { rules = readRules(rulesFile); });
  const selectedSnapshot = record(checks, 'selection', () => { selected = selectSnapshot(snapshot, backupDir); });
  if (selectedSnapshot) {
    receipt.snapshot = { file: selected.file, modifiedAt: new Date(selected.modifiedAtMs).toISOString() };
  }
  if (!validRules || !selectedSnapshot) return receipt;

  const { file, modifiedAtMs } = selected;
  checkFreshness(checks, rules.maxAgeHours, Date.now(), modifiedAtMs);
  let scratch;
  let db;
  try {
    record(checks, 'restore', () => {
      scratch = mkdtempSync(join(tmpdir(), 'sqlite-backup-drill-'));
      for (const suffix of ['-wal', '-journal']) {
        if (lstatSync(file + suffix, { throwIfNoEntry: false })) {
          throw new Error('Snapshot has a SQLite ' + suffix.slice(1) + ' side file; use a standalone backup');
        }
      }
      const restored = join(scratch, 'restored.sqlite');
      copyFileSync(file, restored);
      requireSQLiteHeader(restored);
      const connection = new DatabaseSync(restored, { readOnly: true });
      try {
        connection.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON');
        db = connection;
      } catch (error) {
        connection.close();
        throw error;
      }
    });
    try {
      checkDatabase(checks, db, rules);
    } finally {
      db?.close();
    }
    if (scratch) await checkCompanion(checks, rules.companionArchive, file, scratch);
    else skip(checks, 'companion_archive', 'Scratch directory is unavailable');
  } finally {
    if (scratch) record(checks, 'cleanup', () => { rmSync(scratch, { recursive: true, force: true }); });
  }
  receipt.ok = checks.every(({ status }) => status !== 'fail');
  return receipt;
}
