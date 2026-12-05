'use strict';
// Core of the laptop tracker: schema, rules, queries.
// The tracker only records what people report. It never touches a disk or device.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { RuleError, DataError, daysBetween, dayNumber, avg1, pyDumpsSorted } = require('./util');

const STATES = ['INTAKE', 'TRIAGE', 'WIPE_PENDING', 'WIPED', 'IMAGED', 'TESTED',
  'READY', 'HANDED_OUT', 'RECYCLE'];
const FINAL = ['HANDED_OUT', 'RECYCLE'];
const STORAGE = ['ssd', 'hdd', 'emmc', 'none'];
const CHAIN = STATES.slice(0, 8);

// Allowed next states for each state (rule LAP001).
const ALLOWED = Object.fromEntries(STATES.map((s) => [s, []]));
CHAIN.slice(0, -1).forEach((s, i) => ALLOWED[s].push(CHAIN[i + 1]));
ALLOWED.TESTED.push('IMAGED');
STATES.filter((s) => !FINAL.includes(s)).forEach((s) => ALLOWED[s].push('RECYCLE'));

const SCHEMA = `
CREATE TABLE laptop(tag TEXT PRIMARY KEY, serial TEXT, model TEXT, donor_ref TEXT,
  storage TEXT, state TEXT, received TEXT, updated TEXT, hold INTEGER DEFAULT 0);
CREATE TABLE event(id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT, at TEXT, action TEXT,
  from_state TEXT, to_state TEXT, operator TEXT, note TEXT);
CREATE TABLE wipe(id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT, at TEXT, tool TEXT,
  version TEXT, method TEXT, result TEXT, operator TEXT, verifier TEXT,
  report_name TEXT, report_sha256 TEXT, tool_note TEXT);
CREATE TABLE image(id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT, at TEXT, image TEXT,
  version TEXT, operator TEXT);
CREATE TABLE test(id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT, at TEXT, result TEXT,
  operator TEXT, items_json TEXT);
CREATE TABLE handout(id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT, at TEXT,
  recipient_ref TEXT, operator TEXT);
CREATE TABLE config(key TEXT PRIMARY KEY, value TEXT);
CREATE TRIGGER event_no_update BEFORE UPDATE ON event
BEGIN SELECT RAISE(ABORT, 'event log is append-only'); END;
CREATE TRIGGER event_no_delete BEFORE DELETE ON event
BEGIN SELECT RAISE(ABORT, 'event log is append-only'); END;
`;

// Numeric dot parts of a version text, as BigInt so long numbers stay exact.
function versionParts(text) {
  return (String(text).match(/\d+/g) || []).map((p) => BigInt(p));
}

function versionAtLeast(version, minimum) {
  const a = versionParts(version);
  const b = versionParts(minimum);
  if (a.length === 0) return false;
  const n = Math.max(a.length, b.length);
  while (a.length < n) a.push(0n);
  while (b.length < n) b.push(0n);
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

// Reject an empty ID, an ID with a space, or one that looks like an email (LAP020).
function checkId(value, label, tag = '-') {
  if (value === null || value === undefined || value === '' || value.includes('@') || /\s/.test(value)) {
    throw new RuleError('LAP020', tag, `${label} must be a short code without '@' or spaces`);
  }
  return value;
}

class Tracker {
  constructor(file, today) {
    dayNumber(today);
    this.today = today;
    this.db = new DatabaseSync(String(file));
  }

  static create(file, today) {
    if (fs.existsSync(file)) throw new DataError(`file exists: ${file}`);
    const t = new Tracker(file, today);
    t.db.exec(SCHEMA);
    return t;
  }

  static open(file, today) {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw new DataError(`database not found: ${file}`);
    }
    return new Tracker(file, today);
  }

  close() {
    this.db.close();
  }

  // ---- helpers ----
  one(sql, ...args) {
    return this.db.prepare(sql).get(...args);
  }

  all(sql, ...args) {
    return this.db.prepare(sql).all(...args).map((r) => ({ ...r }));
  }

  run(sql, ...args) {
    return this.db.prepare(sql).run(...args);
  }

  // Run fn as one transaction. An error rolls back every write of fn.
  tx(fn) {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  get(tag) {
    const row = this.one('SELECT * FROM laptop WHERE tag=?', tag);
    if (!row) throw new DataError(`${tag}: laptop not found`);
    return { ...row };
  }

  addEvent(tag, action, from, to, operator = '', note = '') {
    this.run(
      'INSERT INTO event(tag,at,action,from_state,to_state,operator,note) VALUES(?,?,?,?,?,?,?)',
      tag, this.today, action, from, to, operator, note || '');
  }

  setState(tag, to) {
    this.run('UPDATE laptop SET state=?, updated=? WHERE tag=?', to, this.today, tag);
  }

  passingWipe(tag) {
    return Boolean(this.one("SELECT 1 FROM wipe WHERE tag=? AND result='pass'", tag));
  }

  toolConfig() {
    const row = this.one("SELECT value FROM config WHERE key='tools'");
    return row ? JSON.parse(row.value) : { tools: [], two_person: true };
  }

  // ---- commands ----
  configTools(file) {
    let tools;
    let two;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      tools = data.tools;
      if (!Array.isArray(tools)) throw new TypeError('tools must be a list');
      for (const t of tools) {
        if (t === null || typeof t !== 'object' || t.name === undefined || t.min_version === undefined
            || !Array.isArray(t.methods)) {
          throw new TypeError('each tool needs name, min_version, and methods');
        }
      }
      two = data.two_person === undefined ? true : Boolean(data.two_person);
    } catch (exc) {
      throw new DataError(`bad tool list: ${exc.message}`);
    }
    this.run("INSERT OR REPLACE INTO config VALUES('tools',?)", JSON.stringify({ tools, two_person: two }));
    return tools.length;
  }

  intake(serial, model, donorRef = null, storage = 'ssd', note = null) {
    if (!STORAGE.includes(storage)) throw new DataError(`storage must be one of ${STORAGE.join(', ')}`);
    if (donorRef !== null && donorRef !== undefined) checkId(donorRef, 'donor ref');
    return this.tx(() => {
      const n = this.one('SELECT COUNT(*) AS n FROM laptop').n + 1;
      const tag = `LT-${String(n).padStart(4, '0')}`;
      this.run('INSERT INTO laptop VALUES(?,?,?,?,?,?,?,?,0)',
        tag, serial, model, donorRef ?? null, storage, 'INTAKE', this.today, this.today);
      this.addEvent(tag, 'intake', null, 'INTAKE', '', note);
      return tag;
    });
  }

  gate(lt, to, note) {
    const tag = lt.tag;
    if (to === 'WIPED') {
      if (lt.storage === 'none') {
        if (!note) throw new RuleError('LAP005', tag, 'storage is none: give --note to move to WIPED');
      } else if (!this.passingWipe(tag)) {
        throw new RuleError('LAP002', tag, 'no passing wipe record');
      }
    } else if (to === 'IMAGED') {
      if (!this.one('SELECT 1 FROM image WHERE tag=?', tag)) throw new RuleError('LAP006', tag, 'no image record');
    } else if (to === 'TESTED') {
      const row = this.one('SELECT result FROM test WHERE tag=? ORDER BY id DESC LIMIT 1', tag);
      if (!row || row.result !== 'pass') throw new RuleError('LAP007', tag, 'no passing test record');
    } else if (to === 'READY' && lt.hold) {
      throw new RuleError('LAP008', tag, 'laptop is on hold');
    }
  }

  move(tag, to, note = null) {
    const lt = this.get(tag);
    if (!STATES.includes(to)) throw new DataError(`unknown state: ${to}`);
    if (!ALLOWED[lt.state].includes(to)) {
      throw new RuleError('LAP001', tag, `move ${lt.state} to ${to} is not allowed`);
    }
    this.gate(lt, to, note);
    this.tx(() => {
      this.setState(tag, to);
      this.addEvent(tag, 'move', lt.state, to, '', note);
    });
    return [lt.state, to];
  }

  hold(tag, on) {
    const lt = this.get(tag);
    this.tx(() => {
      this.run('UPDATE laptop SET hold=? WHERE tag=?', on ? 1 : 0, tag);
      this.addEvent(tag, on ? 'hold-on' : 'hold-off', lt.state, lt.state);
    });
  }

  wipeRecord(tag, o) {
    const lt = this.get(tag);
    checkId(o.operator, 'operator', tag);
    if (o.verifier !== undefined && o.verifier !== null) checkId(o.verifier, 'verifier', tag);
    if (o.result !== 'pass' && o.result !== 'fail') throw new DataError('result must be pass or fail');
    if (lt.storage === 'none') {
      throw new RuleError('LAP005', tag, 'storage is none: no wipe record; use move WIPED with --note');
    }
    if (lt.state !== 'WIPE_PENDING') {
      throw new RuleError('LAP002', tag, `wipe record needs state WIPE_PENDING, not ${lt.state}`);
    }
    const cfg = this.toolConfig();
    const entry = cfg.tools.find((t) => t.name === o.tool);
    if (!entry) throw new RuleError('LAP003', tag, `tool '${o.tool}' is not on the approved list`);
    if (!versionAtLeast(o.version, entry.min_version)) {
      throw new RuleError('LAP003', tag, `version ${o.version} is below minimum ${entry.min_version}`);
    }
    if (!entry.methods.includes(o.method)) {
      throw new RuleError('LAP003', tag, `method '${o.method}' is not approved for ${o.tool}`);
    }
    if (cfg.two_person) {
      if (!o.verifier) throw new RuleError('LAP004', tag, 'a verifier is required');
      if (o.verifier === o.operator) throw new RuleError('LAP004', tag, 'verifier must differ from operator');
    }
    let name = '';
    let sha = '';
    if (o.reportFile) {
      if (!fs.existsSync(o.reportFile) || !fs.statSync(o.reportFile).isFile()) {
        throw new DataError(`report file not found: ${o.reportFile}`);
      }
      name = path.basename(o.reportFile);
      sha = crypto.createHash('sha256').update(fs.readFileSync(o.reportFile)).digest('hex');
    }
    this.tx(() => {
      this.run(
        'INSERT INTO wipe(tag,at,tool,version,method,result,operator,verifier,report_name,report_sha256,tool_note)'
        + ' VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        tag, this.today, o.tool, o.version, o.method, o.result, o.operator, o.verifier || '', name, sha, o.toolNote || '');
      if (o.result === 'pass') {
        this.setState(tag, 'WIPED');
        this.addEvent(tag, 'wipe-record', 'WIPE_PENDING', 'WIPED', o.operator, o.toolNote);
      } else {
        this.run('UPDATE laptop SET updated=? WHERE tag=?', this.today, tag);
        this.addEvent(tag, 'wipe-record-fail', 'WIPE_PENDING', 'WIPE_PENDING', o.operator,
          o.toolNote || 'tool reported fail');
      }
    });
    return o.result;
  }

  imageRecord(tag, image, version, operator) {
    const lt = this.get(tag);
    checkId(operator, 'operator', tag);
    if (!['WIPED', 'TESTED'].includes(lt.state)) {
      throw new RuleError('LAP006', tag, `image record needs a recorded wipe (state WIPED), not ${lt.state}`);
    }
    this.tx(() => {
      this.run('INSERT INTO image(tag,at,image,version,operator) VALUES(?,?,?,?,?)',
        tag, this.today, image, version, operator);
      this.addEvent(tag, 'image-record', lt.state, lt.state, operator, image);
    });
  }

  testRecord(tag, result, operator, items = []) {
    const lt = this.get(tag);
    checkId(operator, 'operator', tag);
    if (result !== 'pass' && result !== 'fail') throw new DataError('result must be pass or fail');
    const d = {};
    for (const it of items) {
      const i = it.indexOf('=');
      if (i <= 0) throw new DataError(`item must be name=value: ${it}`);
      d[it.slice(0, i)] = it.slice(i + 1);
    }
    if (!['IMAGED', 'TESTED'].includes(lt.state)) {
      throw new RuleError('LAP007', tag, `test record needs state IMAGED, not ${lt.state}`);
    }
    this.tx(() => {
      this.run('INSERT INTO test(tag,at,result,operator,items_json) VALUES(?,?,?,?,?)',
        tag, this.today, result, operator, pyDumpsSorted(d));
      this.addEvent(tag, 'test-record', lt.state, lt.state, operator, `test ${result}`);
    });
  }

  handout(tag, recipientRef, operator) {
    const lt = this.get(tag);
    checkId(operator, 'operator', tag);
    if (!recipientRef) throw new RuleError('LAP009', tag, 'recipient ref is required');
    checkId(recipientRef, 'recipient ref', tag);
    if (lt.state !== 'READY') throw new RuleError('LAP009', tag, `hand-out needs state READY, not ${lt.state}`);
    if (lt.hold) throw new RuleError('LAP009', tag, 'laptop is on hold');
    this.tx(() => {
      this.run('INSERT INTO handout(tag,at,recipient_ref,operator) VALUES(?,?,?,?)',
        tag, this.today, recipientRef, operator);
      this.setState(tag, 'HANDED_OUT');
      this.addEvent(tag, 'handout', 'READY', 'HANDED_OUT', operator, recipientRef);
    });
  }

  // ---- queries ----
  show(tag) {
    const out = { laptop: this.get(tag) };
    for (const tbl of ['event', 'wipe', 'image', 'test', 'handout']) {
      out[tbl] = this.all(`SELECT * FROM ${tbl} WHERE tag=? ORDER BY id`, tag);
    }
    return out;
  }

  list(state = null) {
    if (state && !STATES.includes(state)) throw new DataError(`unknown state: ${state}`);
    return state
      ? this.all('SELECT * FROM laptop WHERE state=? ORDER BY tag', state)
      : this.all('SELECT * FROM laptop ORDER BY tag');
  }

  report() {
    const rows = this.all('SELECT * FROM laptop');
    const byState = Object.fromEntries(STATES.map((s) => [s, 0]));
    const openDays = [];
    const doneDays = [];
    for (const r of rows) {
      byState[r.state] += 1;
      if (r.state === 'HANDED_OUT') {
        const h = this.one('SELECT at FROM handout WHERE tag=? ORDER BY id DESC LIMIT 1', r.tag);
        doneDays.push(daysBetween(h ? h.at : r.updated, r.received));
      } else if (r.state === 'RECYCLE') {
        doneDays.push(daysBetween(r.updated, r.received));
      } else {
        openDays.push(daysBetween(this.today, r.received));
      }
    }
    const count = (tbl, res) => this.one(`SELECT COUNT(*) AS n FROM ${tbl} WHERE result=?`, res).n;
    return {
      today: this.today,
      total: rows.length,
      by_state: byState,
      no_storage: rows.filter((r) => r.storage === 'none').length,
      open: { count: openDays.length, avg_days: avg1(openDays) },
      finished: { count: doneDays.length, avg_days: avg1(doneDays) },
      wipe: { pass: count('wipe', 'pass'), fail: count('wipe', 'fail') },
      test: { pass: count('test', 'pass'), fail: count('test', 'fail') },
    };
  }

  // Each finding is [level, code, tag, text]. Order: by tag, then rule order.
  check() {
    const found = [];
    for (const lt of this.all('SELECT * FROM laptop ORDER BY tag')) {
      const { tag, state } = lt;
      const wipes = this.all('SELECT * FROM wipe WHERE tag=?', tag);
      const images = this.all('SELECT * FROM image WHERE tag=?', tag);
      if (wipes.some((w) => images.some((i) => w.at > i.at))) {
        found.push(['ERROR', 'LAP010', tag, 'wipe record is dated after the image record']);
      }
      if (['IMAGED', 'TESTED', 'READY', 'HANDED_OUT'].includes(state) && lt.storage !== 'none'
          && !wipes.some((w) => w.result === 'pass')) {
        found.push(['ERROR', 'LAP011', tag, `state ${state} with no passing wipe record`]);
      }
      const fails = wipes.filter((w) => w.result === 'fail').length;
      if (state === 'WIPE_PENDING' && fails >= 3) {
        found.push(['ERROR', 'LAP012', tag, `${fails} failed wipe records`]);
      }
      const age = daysBetween(this.today, lt.updated);
      if (!FINAL.includes(state) && age > 30) found.push(['WARN', 'LAP013', tag, `in state ${state} for ${age} days`]);
      if (state === 'WIPE_PENDING' && age > 7) found.push(['WARN', 'LAP014', tag, `in WIPE_PENDING for ${age} days`]);
      if (wipes.some((w) => w.result === 'pass' && !w.report_name)) {
        found.push(['WARN', 'LAP015', tag, 'passing wipe record has no report name']);
      }
    }
    return found;
  }
}

module.exports = {
  Tracker, RuleError, DataError, STATES, CHAIN, ALLOWED, versionAtLeast, checkId,
};
