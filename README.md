> **This tool only records. It never erases a disk. Use an established, maintained wipe tool, follow the drive maker's method for the drive type, and keep the tool's own report.**

# laptop-refurbish-tracker-js

[![ci](https://github.com/andrew-myers-collab/laptop-refurbish-tracker-js/actions/workflows/ci.yml/badge.svg)](https://github.com/andrew-myers-collab/laptop-refurbish-tracker-js/actions/workflows/ci.yml)

Charities that refurbish donated laptops need to show, for each machine, that the old data was removed before it went to a new user. Too often the proof is a note on a sticky label. This tool tracks each laptop from intake to hand-out in a local SQLite database. It blocks the next step until the wipe, which an external tool performed, is recorded with who did it and who checked it. This is a JavaScript port of `laptop-refurbish-tracker` (Python) with the same rules, rule IDs, messages, and exit codes. Node 22.13 or later, no npm dependency.

## Quick start

```
node bin/cli.js demo
```

The demo builds a synthetic sample in a temp folder, prints the report, two refused actions, the exception list, and one laptop. It ends with `exit code 1` because the sample holds planted errors. That is expected.

Tests: `node --test` (or `npm test`). Demo: `npm run demo`.

Own database:

```
node bin/cli.js --db refurb.db init
node bin/cli.js --db refurb.db config-tools samples/tools.json
node bin/cli.js --db refurb.db intake --serial SN-1 --model "ModelA 14" --donor-ref D-0001
node bin/cli.js --db refurb.db move LT-0001 TRIAGE
node bin/cli.js --db refurb.db move LT-0001 WIPE_PENDING
node bin/cli.js --db refurb.db wipe-record LT-0001 --tool ExampleWipeTool --version 1.2 --method overwrite --result pass --operator V-01 --verifier V-02
```

Commands: `init`, `intake`, `move`, `wipe-record`, `image-record`, `test-record`, `handout`, `show`, `list`, `report` (`--format text|csv|json`), `check`, `config-tools`, `sample --out DIR`, `demo`, and `hold TAG on|off` (sets the hold flag that rules LAP008 and LAP009 read). Global options, placed before the command: `--db FILE` (default `./refurb.db`), `--today YYYY-MM-DD`.
Exit codes: 0 ok; 1 a rule refused the action or `check` found an ERROR; 2 usage, file, or data error. Errors print `LAPnnn <TAG>: <text>` to stderr.

`samples/tools.json` ships as a placeholder. Replace it with the tool your program chose and the versions and methods you approve. An empty list refuses every wipe record. The tracker never picks a tool for you.

## Sample output

Output of `node bin/cli.js demo` (shortened):

```
Report for 2026-03-01: 40 laptops
Counts by state:
  INTAKE       2
  TRIAGE       4
  WIPE_PENDING 6
  WIPED        4
  IMAGED       5
  TESTED       4
  READY        6
  HANDED_OUT   8
  RECYCLE      1

Refused actions:
$ wipe-record LT-0028 --tool OtherTool --version 1.0 --method overwrite --result pass --operator V-01 --verifier V-02
LAP003 LT-0028: tool 'OtherTool' is not on the approved list
$ wipe-record LT-0028 --tool ExampleWipeTool --version 1.2 --method overwrite --result pass --operator V-01 --verifier V-01
LAP004 LT-0028: verifier must differ from operator

Check list:
ERROR LAP011 LT-0021: state IMAGED with no passing wipe record
ERROR LAP011 LT-0022: state IMAGED with no passing wipe record
ERROR LAP010 LT-0023: wipe record is dated after the image record
WARN  LAP014 LT-0032: in WIPE_PENDING for 9 days
WARN  LAP013 LT-0036: in state TRIAGE for 45 days
ERROR LAP012 LT-0040: 3 failed wipe records
4 ERROR, 2 WARN
...
exit code 1
```

## Workflow

```mermaid
stateDiagram-v2
    [*] --> INTAKE
    INTAKE --> TRIAGE
    TRIAGE --> WIPE_PENDING
    WIPE_PENDING --> WIPED: wipe record, pass
    WIPED --> IMAGED: image record
    IMAGED --> TESTED: test record, pass
    TESTED --> IMAGED: re-image
    TESTED --> READY: no hold
    READY --> HANDED_OUT: recipient ref
    INTAKE --> RECYCLE
    TRIAGE --> RECYCLE
    WIPE_PENDING --> RECYCLE
    WIPED --> RECYCLE
    IMAGED --> RECYCLE
    TESTED --> RECYCLE
    READY --> RECYCLE
    HANDED_OUT --> [*]
    RECYCLE --> [*]
```

`hold` is a flag, not a state.

## Rules

| Code | Rule |
|---|---|
| LAP001 | Transition not allowed. Nothing changes. |
| LAP002 | Entry to WIPED needs a passing wipe record. |
| LAP003 | Tool not on the approved list, version below the minimum, or method not listed. An empty list refuses all. |
| LAP004 | Two-person check: the verifier is required and differs from the operator. |
| LAP005 | `storage none` (drive removed): no wipe record; `move TAG WIPED --note` instead. |
| LAP006 | Entry to IMAGED needs state WIPED and an image record. |
| LAP007 | Entry to TESTED needs a passing test record. |
| LAP008 | Entry to READY needs no hold. |
| LAP009 | Hand-out needs state READY, a recipient ref, and no hold. |
| LAP010 | `check` ERROR: a wipe record is dated after an image record of the same laptop. |
| LAP011 | `check` ERROR: IMAGED, TESTED, READY, or HANDED_OUT with no passing wipe record and storage not none. |
| LAP012 | `check` ERROR: three failed wipe records while still WIPE_PENDING. |
| LAP013 | `check` WARN: same state for over 30 days. |
| LAP014 | `check` WARN: WIPE_PENDING for over 7 days. |
| LAP015 | `check` WARN: passing wipe record with an empty report name. |
| LAP016-LAP019 | Not used. |
| LAP020 | An ID with `@` or a space is rejected everywhere. |

## What a wipe record holds

`tag`, date, `tool`, `version`, `method`, `result` (`pass` or `fail`, as the external tool reported), `operator`, `verifier`, `report_name`, `report_sha256`, `tool_note`. With `--report-file` the tracker stores only the file name and its SHA-256, never the content. Keep the tool's own report where your program keeps records.

## Two-person check

When the tool list sets `"two_person": true` (the default), every wipe record needs a verifier, and the verifier must differ from the operator. IDs are short codes such as `V-07`. No names or email addresses are stored.

## Design notes

- Built-in `node:sqlite`. One file holds laptops, events, and records. The schema is the same as in the original.
- The `event` table is append-only. A SQLite trigger aborts any UPDATE or DELETE on it, and the code never issues one. A test checks the trigger.
- Dates are ISO strings from `--today`, so reports are repeatable. Date math uses UTC day numbers.
- `src/core.js` holds the rules and queries, `src/cli.js` the command table and the output text, `src/sample.js` the synthetic sample, `src/util.js` the number and JSON text helpers.
- Each write command runs in one transaction. A refused action writes nothing.
- The port matches Python output details: averages round to one decimal with ties to even (computed with integers), `12.0` keeps its decimal in text, CSV, and JSON, and test items are stored as sorted JSON with Python spacing.
- A source-scan test fails the build if the code contains process, device, or raw-write calls.
- Golden files in `golden/` come from the Python original. The tests replay them and compare stdout, exit code, and the database content. The sample database built by the port equals the sample database of the original, row for row.
- Reference: NIST SP 800-88 Rev. 2, Guidelines for Media Sanitization (September 2025, supersedes Rev. 1). The tool takes one idea from it: sanitization is a documented, verified step. It records method, tool, operator, verifier, and result. It does not implement or check any method. ISO/IEC 27040:2024 is related guidance on storage security (confirm the edition before you cite it). No compliance claim.

## Differences from the original

- Language: JavaScript (Node 22, CommonJS) in place of Python. SQLite comes from `node:sqlite`, which is marked experimental by Node. The CLI hides its warning. The CI matrix runs Node 22 only, because Node 20 has no `node:sqlite`.
- Command line parser: written by hand, not `argparse`. It gives exit code 2 for a usage error, but the text on stderr differs (`usage error: ...` in place of the argparse usage text). Short forms of long options (argparse accepts `--ser` for `--serial`) and `-h` are not supported.
- Messages that come from Python itself differ in wording, with the same exit code 2: a bad `--today` value, an unreadable or invalid tool list file. The port takes only `YYYY-MM-DD` for `--today`.
- `config-tools` checks that each tool has `name`, `min_version`, and a `methods` list. The original accepts a few more odd types.
- Version parts use `BigInt`, so very long numbers compare exactly, as in Python.
- The original has no files that the port omits: it has no HTML, SVG, or web page output. The Python unit tests are not copied. The port has its own tests and the golden files.

## Limits

- The tracker cannot know whether a wipe really happened. It records what people report.
- It issues no certificate and makes no claim of compliance with any standard.
- It stores no donor or recipient personal data, only short reference codes.
- The version check compares numeric dot parts only.
- Single user, local file. No locking beyond SQLite's own.
- Needs Node 22.13 or later (the first 22.x release with `node:sqlite` without a flag).

## Tests

```
node --test
```

All data is synthetic.

## License

MIT. See `LICENSE`.
