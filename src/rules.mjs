import { readFileSync } from 'node:fs';

function objectWithKeys(value, keys, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(label + ' must be an object');
  }
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw new Error('Unknown ' + label + ' field: ' + JSON.stringify(unknown));
}

function nonemptyText(value) {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

function uniqueList(list, label) {
  if (!Array.isArray(list) || !list.every(nonemptyText)) {
    throw new Error(label + ' must be an array of nonempty strings');
  }
  if (new Set(list).size !== list.length) throw new Error(label + ' must be unique');
}

export function readRules(file) {
  const input = file === undefined ? {} : JSON.parse(readFileSync(file, 'utf8'));
  objectWithKeys(input, ['requiredTables', 'assertions', 'maxAgeHours', 'companionArchive'], 'rules');
  const { requiredTables = [], assertions = [], maxAgeHours, companionArchive } = input;
  uniqueList(requiredTables, 'Required table names');
  if (!Array.isArray(assertions)) throw new Error('assertions must be an array');
  for (const assertion of assertions) {
    objectWithKeys(assertion, ['name', 'sql', 'equals'], 'assertion');
    const { sql, equals } = assertion;
    const scalar = equals === null || typeof equals === 'string' || Number.isFinite(equals);
    const safeNumber = !Number.isInteger(equals) || Number.isSafeInteger(equals);
    if (!nonemptyText(sql) || !scalar || !safeNumber) {
      throw new Error('Each assertion needs SQL and an equals value that is null, a string, or a supported number');
    }
  }
  uniqueList(assertions.map(({ name }) => name), 'Assertion names');
  if (maxAgeHours !== undefined && (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0)) {
    throw new Error('maxAgeHours must be a positive finite number');
  }
  if (companionArchive !== undefined && companionArchive !== true &&
      (!nonemptyText(companionArchive) || !companionArchive.toLowerCase().endsWith('.tar.gz'))) {
    throw new Error('companionArchive must be true or a .tar.gz path');
  }
  return { requiredTables, assertions, maxAgeHours, companionArchive };
}

const sqlTrivia = /^(?:[\t\n\f\r ]+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;

export function checkAssertion(db, { sql, equals }) {
  const start = sql.replace(sqlTrivia, '');
  if (!/^(select|with|values)\b/i.test(start)) {
    throw new Error('Assertion must be a read-only SELECT, WITH, or VALUES query');
  }

  const rows = [];
  try {
    const statement = db.prepare(sql);
    // SQLite prepares only the first statement. Check what it consumed.
    if (sql.slice(statement.sourceSQL.length).replace(sqlTrivia, '') !== '') {
      throw new Error('Assertion must contain one statement');
    }
    statement.setReturnArrays(true);
    statement.setReadBigInts(true);
    for (const row of statement.iterate()) {
      rows.push(row);
      if (rows.length === 2) break;
    }
  } catch (error) {
    if (error.errstr) throw new Error('SQLite could not run the assertion (' + error.errstr + ')');
    throw error;
  }

  if (rows.length !== 1 || rows[0].length !== 1) {
    throw new Error('Assertion must return exactly one row and one column');
  }
  const [actual] = rows[0];
  const expected = typeof actual === 'bigint' && Number.isSafeInteger(equals) ? BigInt(equals) : equals;
  if (actual !== expected) throw new Error('Scalar result did not equal the configured value');
}
