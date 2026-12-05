'use strict';
// Command line for the laptop tracker. Exit codes: 0 ok, 1 rule refused or ERROR found, 2 usage or data error.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Tracker, RuleError, DataError } = require('./core');
const { buildSample, SAMPLE_TODAY } = require('./sample');
const { fmt1, padRight, reportJson, todayIso } = require('./util');

class UsageError extends Error {}

// Command table: positional names, and options (key, required, choices, repeat).
const opt = (key, extra = {}) => ({ key, ...extra });
const COMMANDS = {
  init: { pos: [], opts: {} },
  intake: {
    pos: [],
    opts: {
      '--serial': opt('serial', { required: true }), '--model': opt('model', { required: true }),
      '--donor-ref': opt('donorRef'), '--storage': opt('storage', { choices: ['ssd', 'hdd', 'emmc', 'none'] }),
      '--note': opt('note'),
    },
  },
  move: { pos: ['tag', 'state'], opts: { '--note': opt('note') } },
  hold: { pos: ['tag', 'flag'], opts: {}, choices: { flag: ['on', 'off'] } },
  'wipe-record': {
    pos: ['tag'],
    opts: {
      '--tool': opt('tool', { required: true }), '--version': opt('version', { required: true }),
      '--method': opt('method', { required: true }),
      '--result': opt('result', { required: true, choices: ['pass', 'fail'] }),
      '--operator': opt('operator', { required: true }), '--verifier': opt('verifier'),
      '--report-file': opt('reportFile'), '--tool-note': opt('toolNote'),
    },
  },
  'image-record': {
    pos: ['tag'],
    opts: {
      '--image': opt('image', { required: true }), '--version': opt('version', { required: true }),
      '--operator': opt('operator', { required: true }),
    },
  },
  'test-record': {
    pos: ['tag'],
    opts: {
      '--result': opt('result', { required: true, choices: ['pass', 'fail'] }),
      '--operator': opt('operator', { required: true }), '--item': opt('item', { repeat: true }),
    },
  },
  handout: {
    pos: ['tag'],
    opts: { '--recipient-ref': opt('recipientRef', { required: true }), '--operator': opt('operator', { required: true }) },
  },
  show: { pos: ['tag'], opts: {} },
  list: { pos: [], opts: { '--state': opt('state') } },
  report: { pos: [], opts: { '--format': opt('format', { choices: ['text', 'csv', 'json'] }) } },
  check: { pos: [], opts: {} },
  'config-tools': { pos: ['file'], opts: {} },
  sample: { pos: [], opts: { '--out': opt('out', { required: true }) } },
  demo: { pos: [], opts: {} },
};

// Split "--name=value" into two parts.
function splitEq(arg) {
  const i = arg.indexOf('=');
  return arg.startsWith('--') && i > 0 ? [arg.slice(0, i), arg.slice(i + 1)] : [arg, undefined];
}

function parseArgs(argv) {
  const g = { db: './refurb.db', today: null };
  let i = 0;
  // Global options come before the command.
  while (i < argv.length && argv[i].startsWith('--')) {
    const [name, inline] = splitEq(argv[i]);
    if (name !== '--db' && name !== '--today') throw new UsageError(`unknown option: ${name}`);
    const value = inline !== undefined ? inline : argv[i + 1];
    if (value === undefined) throw new UsageError(`${name} needs a value`);
    g[name.slice(2)] = value;
    i += inline !== undefined ? 1 : 2;
  }
  const cmd = argv[i];
  const spec = COMMANDS[cmd];
  if (!spec) throw new UsageError(cmd === undefined ? 'a command is required' : `unknown command: ${cmd}`);
  const args = { ...g, cmd, item: [] };
  const pos = [];
  for (let j = i + 1; j < argv.length; j += 1) {
    const [name, inline] = splitEq(argv[j]);
    if (name.startsWith('--')) {
      const o = spec.opts[name];
      if (!o) throw new UsageError(`unknown option for ${cmd}: ${name}`);
      const value = inline !== undefined ? inline : argv[j + 1];
      if (value === undefined) throw new UsageError(`${name} needs a value`);
      if (inline === undefined) j += 1;
      if (o.choices && !o.choices.includes(value)) {
        throw new UsageError(`${name}: invalid choice '${value}' (choose from ${o.choices.join(', ')})`);
      }
      if (o.repeat) args[o.key].push(value);
      else args[o.key] = value;
    } else {
      pos.push(argv[j]);
    }
  }
  if (pos.length !== spec.pos.length) throw new UsageError(`${cmd} needs: ${spec.pos.join(' ') || 'no positional argument'}`);
  spec.pos.forEach((k, n) => {
    args[k] = pos[n];
    if (spec.choices && spec.choices[k] && !spec.choices[k].includes(pos[n])) {
      throw new UsageError(`${k}: invalid choice '${pos[n]}' (choose from ${spec.choices[k].join(', ')})`);
    }
  });
  for (const [name, o] of Object.entries(spec.opts)) {
    if (o.required && args[o.key] === undefined) throw new UsageError(`${cmd} needs ${name}`);
  }
  if (cmd === 'intake' && args.storage === undefined) args.storage = 'ssd';
  if (cmd === 'report' && args.format === undefined) args.format = 'text';
  return args;
}

function reportText(r) {
  const lines = [`Report for ${r.today}: ${r.total} laptops`, 'Counts by state:'];
  for (const [s, n] of Object.entries(r.by_state)) lines.push(`  ${padRight(s, 13)}${n}`);
  lines.push(`No storage (drive removed): ${r.no_storage}`);
  lines.push(`Open: ${r.open.count}, average days in process: ${fmt1(r.open.avg_days)}`);
  lines.push(`Finished: ${r.finished.count}, average days in process: ${fmt1(r.finished.avg_days)}`);
  lines.push(`Wipe records: ${r.wipe.pass} pass, ${r.wipe.fail} fail`);
  lines.push(`Test records: ${r.test.pass} pass, ${r.test.fail} fail`);
  return lines.join('\n');
}

function reportCsv(r) {
  const rows = [['section', 'key', 'value']];
  for (const [s, n] of Object.entries(r.by_state)) rows.push(['state', s, n]);
  rows.push(['storage', 'no_storage', r.no_storage]);
  for (const grp of ['open', 'finished']) {
    rows.push([grp, 'count', r[grp].count]);
    rows.push([grp, 'avg_days', r[grp].avg_days === null ? '' : fmt1(r[grp].avg_days)]);
  }
  for (const grp of ['wipe', 'test']) {
    rows.push([grp, 'pass', r[grp].pass]);
    rows.push([grp, 'fail', r[grp].fail]);
  }
  // Values hold no comma or quote, so no CSV quoting is needed.
  return rows.map((row) => row.join(',')).join('\n');
}

const formatCheck = (found) => found.map(([lvl, code, tag, text]) => `${padRight(lvl, 5)} ${code} ${tag}: ${text}`);

function formatShow(d) {
  const lt = d.laptop;
  const lines = [
    `${lt.tag}  ${lt.model}  serial ${lt.serial}  storage ${lt.storage}`,
    `  state ${lt.state}  hold ${lt.hold ? 'yes' : 'no'}  received ${lt.received}  updated ${lt.updated}`,
  ];
  for (const w of d.wipe) {
    lines.push(`  wipe record ${w.at}: ${w.tool} ${w.version} ${w.method} -> ${w.result}; `
      + `operator ${w.operator}, verifier ${w.verifier || '-'}, report ${w.report_name || '-'}`);
  }
  for (const i of d.image) lines.push(`  image record ${i.at}: ${i.image} ${i.version} by ${i.operator}`);
  for (const x of d.test) lines.push(`  test record ${x.at}: ${x.result} ${x.items_json} by ${x.operator}`);
  for (const h of d.handout) lines.push(`  hand-out ${h.at}: ${h.recipient_ref} by ${h.operator}`);
  lines.push('  events:');
  for (const e of d.event) {
    lines.push(`    ${e.at} ${e.action} ${e.from_state || '-'} -> ${e.to_state} ${e.note || ''}`.trimEnd());
  }
  return lines.join('\n');
}

// Print one line to stdout (out) as the original does.
function runDemo(out) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'refurb-demo-'));
  let nErr;
  try {
    const [db, tools] = buildSample(tmp);
    const t = Tracker.open(db, SAMPLE_TODAY);
    try {
      t.configTools(tools);
      out(`Demo on a synthetic sample (today ${SAMPLE_TODAY}).\n`);
      out(reportText(t.report()));
      const target = t.list('WIPE_PENDING').map((r) => r.tag).find((tag) => tag === 'LT-0028');
      out('\nRefused actions:');
      const attempts = [
        ['OtherTool', 'V-02'],
        ['ExampleWipeTool', 'V-01'],
      ];
      for (const [tool, verifier] of attempts) {
        out(`$ wipe-record ${target} --tool ${tool} --version ${tool === 'OtherTool' ? '1.0' : '1.2'} `
          + `--method overwrite --result pass --operator V-01 --verifier ${verifier}`);
        try {
          t.wipeRecord(target, {
            tool, version: tool === 'OtherTool' ? '1.0' : '1.2', method: 'overwrite', result: 'pass',
            operator: 'V-01', verifier,
          });
        } catch (e) {
          if (!(e instanceof RuleError)) throw e;
          out(e.message);
        }
      }
      const found = t.check();
      out('\nCheck list:');
      out(formatCheck(found).join('\n'));
      nErr = found.filter((f) => f[0] === 'ERROR').length;
      out(`${nErr} ERROR, ${found.length - nErr} WARN`);
      out('\nShow LT-0001:');
      out(formatShow(t.show('LT-0001')));
    } finally {
      t.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const code = nErr ? 1 : 0;
  out(`exit code ${code}`);
  return code;
}

function run(args, out) {
  const today = () => args.today || todayIso();
  if (args.cmd === 'init') {
    Tracker.create(args.db, today()).close();
    out(`created ${args.db}`);
    return 0;
  }
  if (args.cmd === 'sample') {
    const [db, tools] = buildSample(args.out);
    out(`wrote ${db} and ${tools}`);
    return 0;
  }
  if (args.cmd === 'demo') return runDemo(out);
  const t = Tracker.open(args.db, today());
  try {
    switch (args.cmd) {
      case 'intake':
        out(t.intake(args.serial, args.model, args.donorRef ?? null, args.storage, args.note));
        break;
      case 'move':
        out(`${args.tag} ${t.move(args.tag, args.state, args.note).join(' -> ')}`);
        break;
      case 'hold':
        t.hold(args.tag, args.flag === 'on');
        out(`${args.tag} hold ${args.flag}`);
        break;
      case 'wipe-record':
        out(`${args.tag} wipe recorded: ${t.wipeRecord(args.tag, args)}`);
        break;
      case 'image-record':
        t.imageRecord(args.tag, args.image, args.version, args.operator);
        out(`${args.tag} image recorded`);
        break;
      case 'test-record':
        t.testRecord(args.tag, args.result, args.operator, args.item);
        out(`${args.tag} test recorded: ${args.result}`);
        break;
      case 'handout':
        t.handout(args.tag, args.recipientRef, args.operator);
        out(`${args.tag} handed out to ${args.recipientRef}`);
        break;
      case 'show':
        out(formatShow(t.show(args.tag)));
        break;
      case 'list':
        for (const r of t.list(args.state)) out(`${r.tag}  ${padRight(r.state, 13)}${r.model}  ${r.serial}`);
        break;
      case 'report': {
        const r = t.report();
        out({ text: reportText, csv: reportCsv, json: reportJson }[args.format](r));
        break;
      }
      case 'check': {
        const found = t.check();
        out(formatCheck(found).join('\n') || 'no findings');
        return found.some((f) => f[0] === 'ERROR') ? 1 : 0;
      }
      case 'config-tools':
        out(`loaded ${t.configTools(args.file)} approved tool(s)`);
        break;
      default:
        break;
    }
    return 0;
  } finally {
    t.close();
  }
}

// Run the CLI with argv (without node and script). Returns the exit code.
function main(argv, out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(`usage error: ${e.message}`);
    return 2;
  }
  try {
    return run(args, out);
  } catch (e) {
    if (e instanceof RuleError) {
      err(e.message);
      return 1;
    }
    if (e instanceof DataError || e.code === 'ERR_SQLITE_ERROR' || e.syscall) {
      err(`ERR: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

module.exports = { main, parseArgs, reportText, reportCsv, formatShow, formatCheck, runDemo };
