'use strict';
// Input tests, exit codes, the demo, and the source scan.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tmpDir, cli, TOOLS, TODAY } = require('./helpers');
const { parseArgs } = require('../src/cli');
const { pyDumpsSorted } = require('../src/util');

const BIN = path.join(__dirname, '..', 'bin', 'cli.js');
const SRC = path.join(__dirname, '..', 'src');

// Prepare a folder with an initialised database and the tool list.
function setup() {
  const dir = tmpDir();
  const db = path.join(dir, 'r.db');
  const tools = path.join(dir, 'tools.json');
  fs.writeFileSync(tools, JSON.stringify(TOOLS));
  const run = (...a) => cli(['--db', db, '--today', TODAY, ...a]);
  assert.equal(run('init').code, 0);
  assert.equal(run('config-tools', tools).code, 0);
  return { dir, db, tools, run, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('input: missing database gives exit 2', () => {
  const r = cli(['--db', path.join(tmpDir(), 'none.db'), 'list']);
  assert.equal(r.code, 2);
  assert.match(r.err, /^ERR: database not found/);
});

test('input: init refuses an existing file with exit 2', () => {
  const s = setup();
  try {
    const r = s.run('init');
    assert.equal(r.code, 2);
    assert.match(r.err, /file exists/);
  } finally { s.done(); }
});

test('input: empty tool file gives exit 2', () => {
  const s = setup();
  try {
    const f = path.join(s.dir, 'empty.json');
    fs.writeFileSync(f, '');
    assert.equal(s.run('config-tools', f).code, 2);
    assert.equal(s.run('config-tools', path.join(s.dir, 'missing.json')).code, 2);
  } finally { s.done(); }
});

test('input: a database file that is not SQLite gives exit 2', () => {
  const dir = tmpDir();
  try {
    const f = path.join(dir, 'bad.db');
    fs.writeFileSync(f, 'this is not a database file at all');
    assert.equal(cli(['--db', f, 'list']).code, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('input: bad values give exit 2', () => {
  const s = setup();
  try {
    assert.equal(s.run('intake', '--serial', 'S', '--model', 'M').out, 'LT-0001');
    assert.equal(s.run('move', 'LT-0001', 'BOGUS').code, 2);
    assert.equal(s.run('move', 'LT-9999', 'TRIAGE').code, 2);
    assert.equal(s.run('list', '--state', 'BOGUS').code, 2);
    assert.equal(s.run('test-record', 'LT-0001', '--result', 'pass', '--operator', 'V-01', '--item', 'novalue').code, 2);
    assert.equal(cli(['--db', s.db, '--today', '2026-13-01', 'report']).code, 2);
  } finally { s.done(); }
});

test('input: wrong options give exit 2', () => {
  assert.equal(cli(['bogus']).code, 2);
  assert.equal(cli([]).code, 2);
  assert.equal(cli(['report', '--format', 'xml']).code, 2);
  assert.equal(cli(['intake', '--serial', 'S']).code, 2);
  assert.equal(cli(['intake', '--serial', 'S', '--model', 'M', '--storage', 'tape']).code, 2);
  assert.equal(cli(['hold', 'LT-0001', 'maybe']).code, 2);
  assert.equal(cli(['report', '--nope']).code, 2);
});

test('exit code 1: a rule refusal prints the rule ID on stderr', () => {
  const s = setup();
  try {
    s.run('intake', '--serial', 'S', '--model', 'M');
    const r = s.run('move', 'LT-0001', 'WIPED');
    assert.equal(r.code, 1);
    assert.equal(r.err, 'LAP001 LT-0001: move INTAKE to WIPED is not allowed');
  } finally { s.done(); }
});

test('exit code: check gives 1 on an ERROR, 0 on WARN only, 0 with no findings', () => {
  const s = setup();
  try {
    assert.deepEqual([s.run('check').code, s.run('check').out], [0, 'no findings']);
    s.run('intake', '--serial', 'S', '--model', 'M');
    s.run('move', 'LT-0001', 'TRIAGE');
    const old = s.run('--today', '2026-06-01');
    assert.equal(old.code, 2);
    const warn = cli(['--db', s.db, '--today', '2026-06-01', 'check']);
    assert.equal(warn.code, 0);
    assert.match(warn.out, /^WARN  LAP013 LT-0001: in state TRIAGE for 92 days$/);
  } finally { s.done(); }
});

test('report formats: text, csv rows, and json keys', () => {
  const s = setup();
  try {
    s.run('intake', '--serial', 'S', '--model', 'M');
    const csv = s.run('report', '--format', 'csv').out.split('\n');
    assert.equal(csv[0], 'section,key,value');
    assert.equal(csv.length - 1, 9 + 1 + 4 + 4);
    assert.ok(csv.includes('finished,avg_days,'));
    const j = JSON.parse(s.run('report', '--format', 'json').out);
    assert.equal(j.total, 1);
    assert.equal(j.finished.avg_days, null);
    assert.match(s.run('report').out, /^Report for 2026-03-01: 1 laptops\nCounts by state:\n  INTAKE       1\n/);
  } finally { s.done(); }
});

test('sample command writes the database and tool list; a second run exits 2', () => {
  const dir = tmpDir();
  try {
    const out = path.join(dir, 'sub');
    assert.equal(cli(['sample', '--out', out]).code, 0);
    assert.ok(fs.existsSync(path.join(out, 'refurb.db')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'tools.json'), 'utf8')), TOOLS);
    assert.equal(cli(['sample', '--out', out]).code, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('parser: --name=value form and option position', () => {
  const a = parseArgs(['--db=x.db', '--today=2026-03-01', 'move', 'LT-0001', 'TRIAGE', '--note=n']);
  assert.deepEqual([a.db, a.today, a.tag, a.state, a.note], ['x.db', '2026-03-01', 'LT-0001', 'TRIAGE', 'n']);
  assert.deepEqual(parseArgs(['test-record', 'LT-1', '--item', 'a=1', '--result', 'pass', '--operator', 'V-1', '--item', 'b=2']).item, ['a=1', 'b=2']);
});

test('items are stored as sorted JSON text with Python spacing', () => {
  assert.equal(pyDumpsSorted({ b: '2', a: '1' }), '{"a": "1", "b": "2"}');
  assert.equal(pyDumpsSorted({}), '{}');
  assert.equal(pyDumpsSorted({ k: 'café' }), '{"k": "caf\\u00e9"}');
});

test('demo: exits 1 by design and ends with "exit code 1"', () => {
  const r = spawnSync(process.execPath, [BIN, 'demo'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim().split('\n').pop(), 'exit code 1');
  assert.match(r.stdout, /4 ERROR, 2 WARN/);
  assert.equal(r.stderr, '');
});

test('source scan: no device, process, or raw-write code', () => {
  const files = fs.readdirSync(SRC).filter((f) => f.endsWith('.js'));
  assert.ok(files.length >= 4);
  const banned = ['child_process', 'spawn', 'execSync', 'execFile', 'PhysicalDrive', '/dev/', 'shred', 'unlink', 'openSync', 'writeSync'];
  for (const f of files) {
    const text = fs.readFileSync(path.join(SRC, f), 'utf8');
    for (const w of banned) assert.ok(!text.includes(w), `${w} in ${f}`);
    assert.ok(!/(?<![A-Za-z])dd /.test(text), `'dd ' in ${f}`);
  }
});

test('source scan: wipe words only in record names and quoted sample data', () => {
  const bad = /(function\s+|^\s+)(?!wipeRecord\b|passingWipe\b)\w*(wipe|erase|overwrite|sanitize)\w*\(/i;
  for (const f of fs.readdirSync(SRC).filter((x) => x.endsWith('.js'))) {
    fs.readFileSync(path.join(SRC, f), 'utf8').split('\n').forEach((line, n) => {
      assert.ok(!bad.test(line), `${f}:${n + 1}`);
      if (/erase|overwrite/i.test(line)) assert.ok(/['"`]/.test(line), `${f}:${n + 1}`);
    });
  }
});
