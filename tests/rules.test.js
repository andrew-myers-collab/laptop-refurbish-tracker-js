'use strict';
// Rule tests: each rule ID fires and does not fire.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { RuleError, DataError, versionAtLeast, STATES } = require('../src/core');
const { avg1, reportJson } = require('../src/util');
const { TODAY, GOOD, makeTracker, laptop } = require('./helpers');

// Run fn with a fresh tracker and clean up after it.
function withTracker(fn) {
  const ctx = makeTracker();
  try {
    return fn(ctx.t, ctx);
  } finally {
    ctx.cleanup();
  }
}

const refused = (code) => (e) => e instanceof RuleError && e.code === code;
const codes = (t) => t.check().map((f) => f[1]).sort();

test('LAP001: a move that skips a step is refused', () => withTracker((t) => {
  const tag = laptop(t, 'INTAKE');
  assert.throws(() => t.move(tag, 'WIPED'), refused('LAP001'));
  assert.equal(t.get(tag).state, 'INTAKE');
}));

test('LAP001: a valid chain reaches HANDED_OUT; final states have no exit', () => withTracker((t) => {
  const tag = laptop(t, 'HANDED_OUT');
  assert.equal(t.get(tag).state, 'HANDED_OUT');
  assert.throws(() => t.move(tag, 'RECYCLE'), refused('LAP001'));
  const r = laptop(t, 'RECYCLE');
  assert.throws(() => t.move(r, 'TRIAGE'), refused('LAP001'));
}));

test('LAP001: RECYCLE is allowed from every state before the final ones', () => withTracker((t) => {
  for (const s of STATES.filter((x) => x !== 'HANDED_OUT' && x !== 'RECYCLE')) {
    const tag = laptop(t, s);
    t.move(tag, 'RECYCLE');
    assert.equal(t.get(tag).state, 'RECYCLE');
  }
}));

test('LAP001: TESTED can go back to IMAGED', () => withTracker((t) => {
  const tag = laptop(t, 'TESTED');
  t.move(tag, 'IMAGED');
  assert.equal(t.get(tag).state, 'IMAGED');
}));

test('LAP002: move to WIPED needs a passing wipe record; a record in the wrong state is refused', () => withTracker((t) => {
  const tag = laptop(t, 'WIPE_PENDING');
  assert.throws(() => t.move(tag, 'WIPED'), refused('LAP002'));
  const other = laptop(t, 'TRIAGE');
  assert.throws(() => t.wipeRecord(other, GOOD), refused('LAP002'));
  t.wipeRecord(tag, GOOD);
  assert.equal(t.get(tag).state, 'WIPED');
}));

test('LAP003: tool, version, and method are checked against the list', () => withTracker((t) => {
  const tag = laptop(t, 'WIPE_PENDING');
  assert.throws(() => t.wipeRecord(tag, { ...GOOD, tool: 'Other' }), /LAP003 LT-0001: tool 'Other' is not on the approved list/);
  assert.throws(() => t.wipeRecord(tag, { ...GOOD, version: '0.9' }), /below minimum 1.0/);
  assert.throws(() => t.wipeRecord(tag, { ...GOOD, method: 'zero' }), /method 'zero' is not approved/);
  assert.equal(t.wipeRecord(tag, { ...GOOD, version: '1.0' }), 'pass');
}));

test('LAP003: an empty tool list refuses every record', () => withTracker((t, ctx) => {
  const f = path.join(ctx.dir, 'empty.json');
  fs.writeFileSync(f, JSON.stringify({ tools: [], two_person: true }));
  t.configTools(f);
  const tag = laptop(t, 'WIPE_PENDING');
  assert.throws(() => t.wipeRecord(tag, GOOD), refused('LAP003'));
}));

test('LAP003: version compare uses numeric dot parts', () => {
  assert.equal(versionAtLeast('1.10', '1.9'), true);
  assert.equal(versionAtLeast('1', '1.0.0'), true);
  assert.equal(versionAtLeast('1.0', '1.0.1'), false);
  assert.equal(versionAtLeast('abc', '1.0'), false);
  assert.equal(versionAtLeast('12345678901234567890', '12345678901234567891'), false);
});

test('LAP004: the verifier is required and differs from the operator', () => withTracker((t) => {
  const tag = laptop(t, 'WIPE_PENDING');
  assert.throws(() => t.wipeRecord(tag, { ...GOOD, verifier: undefined }), /a verifier is required/);
  assert.throws(() => t.wipeRecord(tag, { ...GOOD, verifier: 'V-01' }), /verifier must differ from operator/);
  assert.equal(t.wipeRecord(tag, GOOD), 'pass');
}));

test('LAP004: two_person false does not need a verifier', () => withTracker((t, ctx) => {
  const f = path.join(ctx.dir, 'one.json');
  fs.writeFileSync(f, JSON.stringify({ ...require('./helpers').TOOLS, two_person: false }));
  t.configTools(f);
  const tag = laptop(t, 'WIPE_PENDING');
  assert.equal(t.wipeRecord(tag, { ...GOOD, verifier: undefined }), 'pass');
}));

test('LAP005: storage none needs a note and takes no wipe record', () => withTracker((t) => {
  const tag = t.intake('S', 'M', null, 'none');
  t.move(tag, 'TRIAGE');
  t.move(tag, 'WIPE_PENDING');
  assert.throws(() => t.move(tag, 'WIPED'), refused('LAP005'));
  assert.throws(() => t.wipeRecord(tag, GOOD), refused('LAP005'));
  t.move(tag, 'WIPED', 'drive removed');
  assert.equal(t.get(tag).state, 'WIPED');
}));

test('LAP006: IMAGED needs an image record, and an image record needs a wipe', () => withTracker((t) => {
  const tag = laptop(t, 'WIPED');
  assert.throws(() => t.move(tag, 'IMAGED'), refused('LAP006'));
  const early = laptop(t, 'TRIAGE');
  assert.throws(() => t.imageRecord(early, 'Img', '1', 'V-01'), refused('LAP006'));
  t.imageRecord(tag, 'Img', '1', 'V-01');
  t.move(tag, 'IMAGED');
}));

test('LAP007: TESTED needs a passing test record; the last record counts', () => withTracker((t) => {
  const tag = laptop(t, 'IMAGED');
  assert.throws(() => t.move(tag, 'TESTED'), refused('LAP007'));
  t.testRecord(tag, 'fail', 'V-01', ['fan=noisy']);
  assert.throws(() => t.move(tag, 'TESTED'), refused('LAP007'));
  t.testRecord(tag, 'pass', 'V-01');
  t.move(tag, 'TESTED');
  const wipedTag = laptop(t, 'WIPED');
  assert.throws(() => t.testRecord(wipedTag, 'pass', 'V-01'), refused('LAP007'));
}));

test('LAP008: a hold blocks READY; release lets it pass', () => withTracker((t) => {
  const tag = laptop(t, 'TESTED');
  t.hold(tag, true);
  assert.throws(() => t.move(tag, 'READY'), refused('LAP008'));
  t.hold(tag, false);
  t.move(tag, 'READY');
}));

test('LAP009: hand-out needs READY, a recipient ref, and no hold', () => withTracker((t) => {
  const tag = laptop(t, 'TESTED');
  assert.throws(() => t.handout(tag, 'R-1', 'V-01'), /needs state READY, not TESTED/);
  t.move(tag, 'READY');
  assert.throws(() => t.handout(tag, '', 'V-01'), /recipient ref is required/);
  t.hold(tag, true);
  assert.throws(() => t.handout(tag, 'R-1', 'V-01'), /laptop is on hold/);
  t.hold(tag, false);
  t.handout(tag, 'R-1', 'V-01');
  assert.equal(t.get(tag).state, 'HANDED_OUT');
}));

test('LAP010: a wipe record dated after the image record is an ERROR', () => withTracker((t) => {
  const tag = laptop(t, 'IMAGED');
  assert.ok(!codes(t).includes('LAP010'));
  t.run("UPDATE wipe SET at='2026-03-01' WHERE tag=?", tag);
  t.run("UPDATE image SET at='2026-02-20' WHERE tag=?", tag);
  assert.ok(codes(t).includes('LAP010'));
}));

test('LAP011: a late state with no passing wipe is an ERROR, unless storage is none', () => withTracker((t) => {
  const tag = laptop(t, 'IMAGED');
  t.run('DELETE FROM wipe WHERE tag=?', tag);
  assert.deepEqual(codes(t), ['LAP011']);
  t.run("UPDATE laptop SET storage='none' WHERE tag=?", tag);
  assert.deepEqual(codes(t), []);
}));

test('LAP012: three failed wipe records while WIPE_PENDING is an ERROR', () => withTracker((t) => {
  const tag = laptop(t, 'WIPE_PENDING');
  for (let i = 0; i < 2; i += 1) t.wipeRecord(tag, { ...GOOD, result: 'fail' });
  assert.deepEqual(codes(t), []);
  t.wipeRecord(tag, { ...GOOD, result: 'fail' });
  assert.deepEqual(codes(t), ['LAP012']);
  assert.equal(t.get(tag).state, 'WIPE_PENDING');
}));

test('LAP013: more than 30 days in one state is a WARN; exactly 30 is not', () => withTracker((t) => {
  const tag = laptop(t, 'TRIAGE');
  t.run("UPDATE laptop SET updated='2026-01-15' WHERE tag=?", tag);
  assert.deepEqual(codes(t), ['LAP013']);
  t.run("UPDATE laptop SET updated='2026-01-30' WHERE tag=?", tag);
  assert.deepEqual(codes(t), []);
}));

test('LAP014: more than 7 days in WIPE_PENDING is a WARN; exactly 7 is not', () => withTracker((t) => {
  const tag = laptop(t, 'WIPE_PENDING');
  t.run("UPDATE laptop SET updated='2026-02-20' WHERE tag=?", tag);
  assert.deepEqual(codes(t), ['LAP014']);
  t.run("UPDATE laptop SET updated='2026-02-22' WHERE tag=?", tag);
  assert.deepEqual(codes(t), []);
}));

test('LAP015: a passing wipe record with an empty report name is a WARN', () => withTracker((t) => {
  const tag = laptop(t, 'WIPED');
  assert.deepEqual(codes(t), ['LAP015']);
  t.run("UPDATE wipe SET report_name='r.txt' WHERE tag=?", tag);
  assert.deepEqual(codes(t), []);
}));

test('LAP020: an ID with @ or a space is refused everywhere', () => withTracker((t) => {
  assert.throws(() => t.intake('S', 'M', 'a@b'), refused('LAP020'));
  const tag = laptop(t, 'WIPE_PENDING');
  assert.throws(() => t.wipeRecord(tag, { ...GOOD, operator: 'V 01' }), refused('LAP020'));
  assert.throws(() => t.wipeRecord(tag, { ...GOOD, verifier: 'x@y' }), refused('LAP020'));
  const ready = laptop(t, 'READY');
  assert.throws(() => t.handout(ready, 'R 1', 'V-01'), refused('LAP020'));
  assert.throws(() => t.imageRecord(laptop(t, 'WIPED'), 'I', '1', ''), refused('LAP020'));
  assert.equal(t.intake('S', 'M', 'D-0009') !== undefined, true);
}));

test('the event log is append-only (trigger)', () => withTracker((t) => {
  const tag = laptop(t, 'TRIAGE');
  assert.throws(() => t.run("UPDATE event SET note='x' WHERE tag=?", tag), /append-only/);
  assert.throws(() => t.run('DELETE FROM event WHERE tag=?', tag), /append-only/);
}));

test('a refused action changes nothing and writes no event', () => withTracker((t) => {
  const tag = laptop(t, 'WIPE_PENDING');
  const before = t.show(tag).event.length;
  assert.throws(() => t.wipeRecord(tag, { ...GOOD, tool: 'Other' }));
  assert.equal(t.show(tag).event.length, before);
  assert.equal(t.show(tag).wipe.length, 0);
}));

test('a report file stores the name and the SHA-256, never the content', () => withTracker((t, ctx) => {
  const f = path.join(ctx.dir, 'rep.txt');
  fs.writeFileSync(f, 'abc');
  const tag = laptop(t, 'WIPE_PENDING');
  t.wipeRecord(tag, { ...GOOD, reportFile: f });
  const w = t.show(tag).wipe[0];
  assert.equal(w.report_name, 'rep.txt');
  assert.equal(w.report_sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.throws(() => t.wipeRecord(laptop(t, 'WIPE_PENDING'), { ...GOOD, reportFile: path.join(ctx.dir, 'none') }), DataError);
}));

test('report: counts by state add up to the total', () => withTracker((t) => {
  laptop(t, 'TRIAGE');
  laptop(t, 'TRIAGE');
  laptop(t, 'READY');
  const r = t.report();
  assert.equal(r.by_state.TRIAGE, 2);
  assert.equal(r.by_state.READY, 1);
  assert.equal(Object.values(r.by_state).reduce((a, b) => a + b, 0), r.total);
  assert.deepEqual(Object.keys(r), ['today', 'total', 'by_state', 'no_storage', 'open', 'finished', 'wipe', 'test']);
}));

test('report: days in process for open and finished laptops', () => withTracker((t) => {
  const a = laptop(t, 'TRIAGE');
  const b = laptop(t, 'HANDED_OUT');
  t.run("UPDATE laptop SET received='2026-02-20' WHERE tag=?", a);
  t.run("UPDATE laptop SET received='2026-02-24' WHERE tag=?", b);
  t.run("UPDATE handout SET at='2026-02-28' WHERE tag=?", b);
  const r = t.report();
  assert.deepEqual(r.open, { count: 1, avg_days: 9 });
  assert.deepEqual(r.finished, { count: 1, avg_days: 4 });
  assert.match(reportJson(r), /"avg_days": 9\.0/);
}));

test('report: an average rounds like Python (ties to even)', () => {
  assert.equal(avg1([]), null);
  assert.equal(avg1([0, 0, 0, 1]), 0.2); // 0.25 -> 0.2
  assert.equal(avg1([0, 0, 0, 3]), 0.8); // 0.75 -> 0.8
  assert.equal(avg1([1, 2]), 1.5);
  assert.equal(avg1([1, 1, 2]), 1.3); // 1.333 -> 1.3
  assert.equal(avg1([5]), 5);
});

test('check: findings are ordered by tag, then by rule', () => withTracker((t) => {
  const a = laptop(t, 'WIPE_PENDING');
  const b = laptop(t, 'IMAGED');
  t.run("UPDATE laptop SET updated='2026-01-01' WHERE tag=?", a);
  t.run('DELETE FROM wipe WHERE tag=?', b);
  assert.deepEqual(t.check().map((f) => `${f[2]}:${f[1]}`), ['LT-0001:LAP013', 'LT-0001:LAP014', 'LT-0002:LAP011']);
}));

test('today must be an ISO date', () => {
  assert.throws(() => makeTracker('2026-02-30'), DataError);
  assert.equal(TODAY, '2026-03-01');
});
