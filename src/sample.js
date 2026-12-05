'use strict';
// Write a synthetic sample database and tool list. All data is invented.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Tracker, CHAIN, DataError } = require('./core');
const { addDays } = require('./util');

const SAMPLE_TODAY = '2026-03-01';
const TOOLS = {
  tools: [{ name: 'ExampleWipeTool', min_version: '1.0', methods: ['overwrite', 'firmware-erase'] }],
  two_person: true,
};

// Final state of sample laptop i (1 to 40).
function finalState(i) {
  if (i <= 8) return 'HANDED_OUT';
  const bands = [[14, 'READY'], [18, 'TESTED'], [23, 'IMAGED'], [27, 'WIPED'], [32, 'WIPE_PENDING'],
    [36, 'TRIAGE'], [38, 'INTAKE'], [39, 'RECYCLE']];
  const hit = bands.find(([last]) => i <= last);
  return hit ? hit[1] : 'WIPE_PENDING'; // laptop 40
}

// Date of the last update of sample laptop i.
function updated(i) {
  if (i <= 8) return addDays('2026-02-20', i % 8);
  if (i === 32) return '2026-02-20'; // planted: WIPE_PENDING for 9 days
  if (i === 36) return '2026-01-15'; // planted: TRIAGE for 45 days
  if (i === 40) return '2026-02-27'; // planted: three failed wipe records
  if (i >= 28 && i <= 31) return addDays('2026-02-25', (i - 28) % 4);
  return addDays('2026-02-22', i % 7);
}

const WIPE_SQL = 'INSERT INTO wipe(tag,at,tool,version,method,result,operator,verifier,report_name,'
  + 'report_sha256,tool_note) VALUES(?,?,?,?,?,?,?,?,?,?,?)';
const EVENT_SQL = 'INSERT INTO event(tag,at,action,from_state,to_state,operator,note) VALUES(?,?,?,?,?,?,?)';

function buildSample(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const dbPath = path.join(outDir, 'refurb.db');
  if (fs.existsSync(dbPath)) throw new DataError(`file exists: ${dbPath}`);
  const t = Tracker.create(dbPath, SAMPLE_TODAY);
  t.tx(() => {
    for (let i = 1; i <= 40; i += 1) {
      const tag = `LT-${String(i).padStart(4, '0')}`;
      const storage = i === 13 || i === 26 ? 'none' : ['ssd', 'hdd', 'emmc'][i % 3];
      const final = finalState(i);
      const steps = final === 'RECYCLE' ? ['INTAKE', 'TRIAGE', 'RECYCLE'] : CHAIN.slice(0, CHAIN.indexOf(final) + 1);
      const end = updated(i);
      const day = (j) => addDays(end, -(steps.length - 1 - j));
      const op = `V-${String((i % 5) + 1).padStart(2, '0')}`;
      const ver = `V-${String(((i + 1) % 5) + 6).padStart(2, '0')}`;
      t.run('INSERT INTO laptop VALUES(?,?,?,?,?,?,?,?,?)',
        tag, `SN-DEMO-${String(i).padStart(4, '0')}`, ['ModelA 14', 'ModelB 15'][i % 2],
        `D-${String(i).padStart(4, '0')}`, storage, final, day(0), end, i === 12 ? 1 : 0);
      t.run(EVENT_SQL, tag, day(0), 'intake', null, 'INTAKE', '', '');
      for (let j = 1; j < steps.length; j += 1) {
        const at = day(j);
        const to = steps[j];
        const note = to === 'WIPED' && storage === 'none' ? 'drive removed' : '';
        t.run(EVENT_SQL, tag, at, 'move', steps[j - 1], to, op, note);
        if (to === 'WIPED' && storage !== 'none' && i !== 21 && i !== 22) {
          t.run(WIPE_SQL, tag, at, 'ExampleWipeTool', '1.2', 'overwrite', 'pass', op, ver,
            `report-${tag}.txt`, crypto.createHash('sha256').update(tag).digest('hex'), '');
        } else if (to === 'IMAGED') {
          t.run('INSERT INTO image(tag,at,image,version,operator) VALUES(?,?,?,?,?)',
            tag, at, 'ExampleImage', '3.1', op);
        } else if (to === 'TESTED') {
          t.run('INSERT INTO test(tag,at,result,operator,items_json) VALUES(?,?,?,?,?)',
            tag, at, 'pass', op, '{"battery": "ok", "keyboard": "ok"}');
        } else if (to === 'HANDED_OUT') {
          t.run('INSERT INTO handout(tag,at,recipient_ref,operator) VALUES(?,?,?,?)',
            tag, at, `R-${String(i).padStart(4, '0')}`, op);
        }
      }
    }
    // Planted problems.
    const imgAt = t.one("SELECT at FROM image WHERE tag='LT-0023'").at;
    t.run("UPDATE wipe SET at=? WHERE tag='LT-0023'", addDays(imgAt, 2)); // LAP010
    for (let k = 0; k < 3; k += 1) { // LAP012
      t.run(WIPE_SQL, 'LT-0040', `2026-02-${25 + k}`, 'ExampleWipeTool', '1.2', 'overwrite', 'fail',
        'V-01', 'V-07', '', '', 'tool reported fail');
    }
  });
  t.close();
  const toolsPath = path.join(outDir, 'tools.json');
  fs.writeFileSync(toolsPath, `${JSON.stringify(TOOLS, null, 2)}\n`, 'utf8');
  return [dbPath, toolsPath];
}

module.exports = { buildSample, SAMPLE_TODAY, TOOLS };
