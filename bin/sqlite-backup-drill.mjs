#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { drill } from '../src/drill.mjs';
import { backup } from '../src/snapshot.mjs';

const usage = [
  'Usage:',
  '  sqlite-backup-drill backup <database> --out <directory> [--json]',
  '  sqlite-backup-drill drill <snapshot> [--rules <file>] [--json]',
  '  sqlite-backup-drill drill --backup-dir <directory> [--rules <file>] [--json]',
  '',
  'Aliases: snapshot for backup, verify for drill.',
].join('\n');

function parse(argv) {
  const [command, ...args] = argv;
  if ((argv.length === 1 && ['--help', '-h', 'help'].includes(command)) ||
      (['backup', 'snapshot', 'drill', 'verify'].includes(command) && args.length === 1 && args[0] === '--help')) {
    return { help: true };
  }
  const isBackup = command === 'backup' || command === 'snapshot';
  if (!isBackup && command !== 'drill' && command !== 'verify') {
    throw new Error('Expected backup or drill');
  }
  const pathOption = { type: 'string' };
  const { positionals, values, tokens } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      json: { type: 'boolean' },
      ...(isBackup ? { out: pathOption } : { 'backup-dir': pathOption, rules: pathOption }),
    },
  });
  const flags = tokens.filter(({ kind }) => kind === 'option').map(({ name }) => name);
  if (new Set(flags).size !== flags.length) throw new Error('Options may only be supplied once');
  if (Object.values(values).includes('') || positionals.includes('')) throw new Error('Paths cannot be empty');
  if (isBackup && (positionals.length !== 1 || values.out === undefined)) {
    throw new Error('Provide a database and --out <directory>');
  }
  if (!isBackup && positionals.length !== (values['backup-dir'] === undefined ? 1 : 0)) {
    throw new Error('Provide one snapshot path or --backup-dir <directory>');
  }
  return { isBackup, file: positionals[0], values };
}

function printSummary(receipt, isBackup, print) {
  const snapshot = receipt.snapshot ? ' ' + JSON.stringify(receipt.snapshot.file) : '';
  const action = isBackup ? 'Backup' : 'Restore drill';
  print(action + (receipt.ok ? ' passed' : ' failed') + snapshot);
  if (receipt.message) print('  ' + JSON.stringify(receipt.message));
  for (const check of receipt.checks ?? []) {
    const name = check.name === undefined ? '' : ' ' + JSON.stringify(check.name);
    const message = check.message ? ' (' + JSON.stringify(check.message) + ')' : '';
    print('  ' + check.status.toUpperCase() + ' ' + check.id + name + message);
  }
}

async function main(argv) {
  let options;
  try {
    options = parse(argv);
  } catch (error) {
    console.error(error.message + '\n\n' + usage);
    return 2;
  }
  if (options.help) {
    console.log(usage);
    return 0;
  }
  const { isBackup, file, values } = options;
  let receipt;
  try {
    receipt = isBackup
      ? backup(file, values.out)
      : await drill({ snapshot: file, backupDir: values['backup-dir'], rulesFile: values.rules });
  } catch (error) {
    receipt = { version: 1, ok: false, message: error.message };
  }
  if (values.json) console.log(JSON.stringify(receipt, null, 2));
  printSummary(receipt, isBackup, values.json ? console.error : console.log);
  return receipt.ok ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));
