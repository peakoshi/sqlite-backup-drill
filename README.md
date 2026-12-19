# @peakoshi/sqlite-backup-drill

[![CI](https://github.com/peakoshi/sqlite-backup-drill/actions/workflows/ci.yml/badge.svg)](https://github.com/peakoshi/sqlite-backup-drill/actions/workflows/ci.yml)

Take a consistent SQLite snapshot with `VACUUM INTO` and rehearse recovering it in a fresh scratch directory. A drill checks `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, required tables, read-only application SQL assertions, backup freshness, and optional companion `.tar.gz` archives. Runs on Node.js 24+ using built-in `node:sqlite` with zero dependencies or external executables.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/restore-drill-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/restore-drill-light.png">
  <img alt="SQLite integrity checks passing an empty orders table while application rules catch the missing row in sqlite-backup-drill" src="docs/restore-drill-light.png" width="100%">
</picture>

## Why integrity checks alone are not enough

A snapshot of a database whose `orders` table is empty passes `PRAGMA integrity_check` and `PRAGMA foreign_key_check` (`ok: true`, exit `0`). Adding an application rule that asserts expected rows turns that same snapshot into a failed drill (`ok: false`, exit `1`) before you ever rely on it in an outage.

## Install

Install the [GitHub release](https://github.com/peakoshi/sqlite-backup-drill/releases/tag/v0.1.0) on Node.js 24 or later. Replace `inventory.db` with the path to an existing SQLite database.

```sh
npm install --global https://github.com/peakoshi/sqlite-backup-drill/releases/download/v0.1.0/peakoshi-sqlite-backup-drill-0.1.0.tgz
sqlite-backup-drill backup inventory.db --out backups
sqlite-backup-drill drill --backup-dir backups --json
```

## Try a sample database

From a local checkout, create a small synthetic inventory database and take an atomic snapshot:

```sh
node --input-type=module <<'NODE'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('inventory.db');
db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1, 'widget');");
db.close();
NODE

node bin/sqlite-backup-drill.mjs backup inventory.db --out backups
```

Create a companion archive with `tar`. If you use Python's `tarfile.open`, set `format=tarfile.USTAR_FORMAT` because the default PAX headers are unsupported.

```sh
mkdir -p companion
printf '# Stock guide\n' > companion/stock.md
tar --format ustar -czf backups/manual.tar.gz -C companion .
```

Save these checks as `rules.json`:

```json
{
  "requiredTables": ["items"],
  "assertions": [
    { "name": "one inventory item", "sql": "SELECT count(*) FROM items", "equals": 1 }
  ],
  "maxAgeHours": 24,
  "companionArchive": "manual.tar.gz"
}
```

```sh
node bin/sqlite-backup-drill.mjs drill --backup-dir backups --rules rules.json --json
```

## Commands

```text
sqlite-backup-drill backup <database> --out <directory> [--json]
sqlite-backup-drill drill <snapshot> [--rules <file>] [--json]
sqlite-backup-drill drill --backup-dir <directory> [--rules <file>] [--json]
```

`snapshot` is an alias for `backup`. `verify` is an alias for `drill`.

`backup` uses SQLite's `VACUUM INTO` on a read-only connection. It writes a uniquely named `.sqlite` file and publishes it by atomic rename after the write completes. Committed WAL data is included.

`drill` copies a standalone snapshot into fresh scratch space and removes the scratch directory when it finishes. A snapshot beside a `-wal` or `-journal` file fails the drill. With `--backup-dir`, the newest regular `.db`, `.sqlite`, or `.sqlite3` file wins by filesystem modification time. Ties go to the lexically last filename. A corrupt newest snapshot fails the drill even if older copies are healthy.

Keep backups in a directory separate from the live database. If the live file is newer, `--backup-dir` can select it and return a passing result without checking a backup. To test a particular snapshot, pass its path directly to `drill`.

## Rules

All fields are optional. Without a rules file, the drill runs `PRAGMA integrity_check` and `PRAGMA foreign_key_check`.

- `requiredTables` lists tables that must exist. Names use SQLite's ASCII case-insensitive matching.
- `assertions` lists named SQL queries and their expected results. Each query must be a single read-only `SELECT`, `WITH`, or `VALUES` statement yielding exactly one row and one column. `equals` accepts a JSON string, number, or `null`. Integers must be within JavaScript's safe integer range. String and number comparisons preserve types.
- `maxAgeHours` is a positive threshold measured from the snapshot's filesystem modification time (`mtime`). A future modification time also fails this check.
- `companionArchive` takes a `.tar.gz` path relative to the selected snapshot's directory, or an absolute path. Set it to `true` to require `<snapshot-stem>.tar.gz` beside the selected snapshot. A missing configured archive fails the drill. Companion extraction verifies archive structure and limits; it does not establish application-level recovery on its own.

Companion archives may contain regular files and directories in ustar or GNU tar format with UTF-8 paths. The drill rejects links, unsafe paths, duplicate files, special entries, and PAX or GNU long-name extensions. Limits are 10,000 entries and 512 MiB of expanded tar data. The archive's permissions and ownership are ignored.

## Output

The CLI prints a human summary. With `--json`, stdout contains one JSON receipt and the summary goes to stderr. Exit status is `0` on success, `1` when a check or operation fails, and `2` for invalid arguments. In a drill receipt, `skip` marks an unconfigured check or one whose prerequisite failed.

```json
{
  "version": 1,
  "ok": true,
  "checkedAt": "2026-12-01T12:00:18.000Z",
  "snapshot": {
    "file": "/demo/backups/2026-12-01T12-00-00.000Z-0f2a76fb-a747-4a73-852e-6782cd071f0f.sqlite",
    "modifiedAt": "2026-12-01T12:00:00.000Z"
  },
  "checks": [
    { "id": "rules", "status": "pass" },
    { "id": "selection", "status": "pass" },
    { "id": "freshness", "ageHours": 0.005, "maxAgeHours": 24, "status": "pass" },
    { "id": "restore", "status": "pass" },
    { "id": "integrity_check", "status": "pass" },
    { "id": "foreign_key_check", "violations": 0, "status": "pass" },
    { "id": "required_table", "name": "items", "status": "pass" },
    { "id": "assertion", "name": "one inventory item", "status": "pass" },
    { "id": "companion_archive", "file": "/demo/backups/manual.tar.gz", "status": "pass", "files": 1, "directories": 0, "bytes": 14 },
    { "id": "cleanup", "status": "pass" }
  ]
}
```

Run the test suite with `node --test`. Licensed under [MIT](LICENSE).
