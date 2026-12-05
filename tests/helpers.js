'use strict';
// Shared test helpers.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Tracker } = require('../src/core');
const { main } = require('../src/cli');

const TODAY = '2026-03-01';
const TOOLS = {
  tools: [{ name: 'ExampleWipeTool', min_version: '1.0', methods: ['overwrite', 'firmware-erase'] }],
  two_person: true,
};
const GOOD = {
  tool: 'ExampleWipeTool', version: '1.2', method: 'overwrite', result: 'pass', operator: 'V-01', verifier: 'V-02',
};

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lrt-test-'));
}

// A tracker with the sample tool list. Call cleanup() when done.
function makeTracker(today = TODAY) {
  const dir = tmpDir();
  const t = Tracker.create(path.join(dir, 't.db'), today);
  const tf = path.join(dir, 'tools.json');
  fs.writeFileSync(tf, JSON.stringify(TOOLS));
  t.configTools(tf);
  const cleanup = () => {
    t.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { t, dir, cleanup };
}

// Make a laptop and walk it to state through valid actions.
function laptop(t, state = 'INTAKE', storage = 'ssd') {
  const tag = t.intake('SN-X', 'ModelA 14', null, storage);
  if (state === 'RECYCLE') {
    t.move(tag, 'RECYCLE');
    return tag;
  }
  const order = ['INTAKE', 'TRIAGE', 'WIPE_PENDING', 'WIPED', 'IMAGED', 'TESTED', 'READY', 'HANDED_OUT'];
  for (const s of order.slice(1, order.indexOf(state) + 1)) {
    if (s === 'WIPED') {
      if (storage === 'none') t.move(tag, s, 'drive removed');
      else t.wipeRecord(tag, GOOD);
    } else if (s === 'IMAGED') {
      t.imageRecord(tag, 'Img', '1', 'V-01');
      t.move(tag, s);
    } else if (s === 'TESTED') {
      t.testRecord(tag, 'pass', 'V-01');
      t.move(tag, s);
    } else if (s === 'HANDED_OUT') {
      t.handout(tag, 'R-0001', 'V-01');
    } else {
      t.move(tag, s);
    }
  }
  return tag;
}

// Run the CLI in process. Returns the exit code and the captured text.
function cli(argv) {
  const out = [];
  const err = [];
  const code = main(argv, (s) => out.push(s), (s) => err.push(s));
  return { code, out: out.join('\n'), err: err.join('\n') };
}

module.exports = { TODAY, TOOLS, GOOD, tmpDir, makeTracker, laptop, cli };
