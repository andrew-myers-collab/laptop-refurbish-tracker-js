'use strict';
// Golden tests: replay the steps that the original tool recorded and compare every result.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { buildSample } = require('../src/sample');
const { TOOLS, tmpDir, cli } = require('./helpers');

const GOLDEN = path.join(__dirname, '..', 'golden');
const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const load = (name) => JSON.parse(fs.readFileSync(path.join(GOLDEN, name), 'utf8'));

// Messages that come from Python itself (argparse, json, isoformat) cannot match word for word.
const PYTHON_TEXT = /^usage:|Errno|Expecting|isoformat|must be in range/;

function dumpDb(file) {
  const db = new DatabaseSync(file);
  const out = {};
  for (const t of ['laptop', 'event', 'wipe', 'image', 'test', 'handout']) {
    const order = t === 'laptop' ? 'tag' : 'id';
    out[t] = db.prepare(`SELECT * FROM ${t} ORDER BY ${order}`).all().map((r) => ({ ...r }));
  }
  db.close();
  return out;
}

function replay(name) {
  const sc = load(name);
  const dir = tmpDir();
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    fs.writeFileSync('tools.json', JSON.stringify(TOOLS));
    fs.writeFileSync('tools-empty.json', JSON.stringify({ tools: [], two_person: true }));
    fs.writeFileSync('bad.json', '{not json');
    fs.writeFileSync('report.txt', 'synthetic wipe report\n');
    if (sc.setup === 'sample') buildSample('.');
    sc.steps.forEach((s, n) => {
      const argv = s.args[0] === '--today' ? ['--db', 'refurb.db', ...s.args]
        : ['--db', 'refurb.db', '--today', sc.today, ...s.args];
      const r = cli(argv);
      const label = `${sc.name} step ${n + 1}: ${s.args.join(' ')}`;
      assert.equal(r.code, s.exit, `${label}: exit code`);
      assert.equal(r.out + (r.out ? '\n' : ''), s.stdout, `${label}: stdout`);
      if (PYTHON_TEXT.test(s.stderr)) assert.ok(r.err.length > 0, `${label}: stderr not empty`);
      else assert.equal(r.err + (r.err ? '\n' : ''), s.stderr, `${label}: stderr`);
    });
    if (sc.db) assert.deepEqual(dumpDb('refurb.db'), sc.db, `${sc.name}: database content`);
    return sc;
  } finally {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('golden: clean workflow gives no findings and exit 0', () => {
  const sc = replay('clean-workflow.json');
  const check = sc.steps.find((s) => s.args[0] === 'check');
  assert.equal(check.stdout, 'no findings\n');
  assert.equal(check.exit, 0);
});

test('golden: sample with planted defects', () => {
  const sc = replay('sample-planted.json');
  const check = sc.steps.find((s) => s.args[0] === 'check');
  assert.match(check.stdout, /LAP010 LT-0023/);
  assert.match(check.stdout, /4 ERROR|LAP012 LT-0040/);
});

test('golden: sample at a later date (age warnings change)', () => {
  replay('sample-later-date.json');
});

test('golden: edge cases of every rule', () => {
  replay('edge-rules.json');
});

test('golden: input and usage errors', () => {
  const sc = replay('input-errors.json');
  assert.ok(sc.steps.some((s) => s.exit === 2));
});

test('golden: the sample database equals the database of the original', () => {
  const dir = tmpDir();
  try {
    buildSample(dir);
    assert.deepEqual(dumpDb(path.join(dir, 'refurb.db')), load('sample-later-date.json').db);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('golden: demo output and exit code equal the original', () => {
  const r = spawnSync(process.execPath, [CLI, 'demo'], { encoding: 'utf8' });
  assert.equal(r.status, Number(fs.readFileSync(path.join(GOLDEN, 'demo.exit'), 'utf8')));
  assert.equal(r.stdout, fs.readFileSync(path.join(GOLDEN, 'demo.txt'), 'utf8').replaceAll('\r\n', '\n'));
});
