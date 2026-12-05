'use strict';
// Small helpers: dates, number formats, and Python-style JSON text.

class RuleError extends Error {
  // A rule refused the action (exit code 1).
  constructor(code, tag, text) {
    super(`${code} ${tag}: ${text}`);
    this.code = code;
    this.tag = tag;
    this.text = text;
  }
}

class DataError extends Error {
  // Usage, file, or data error (exit code 2).
}

function dayNumber(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso));
  if (!m) throw new DataError(`Invalid isoformat string: '${iso}'`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) {
    throw new DataError(`Invalid date: '${iso}'`);
  }
  return ms / 86400000;
}

function daysBetween(later, earlier) {
  return dayNumber(later) - dayNumber(earlier);
}

function addDays(iso, n) {
  return new Date((dayNumber(iso) + n) * 86400000).toISOString().slice(0, 10);
}

function todayIso() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Average rounded to one decimal, ties to even, from exact integer arithmetic.
// This matches Python round(sum / n, 1). It returns null for an empty list.
function avg1(xs) {
  if (xs.length === 0) return null;
  const sum = xs.reduce((a, b) => a + b, 0);
  const n = xs.length;
  const num = sum * 10;
  const neg = num < 0;
  const a = Math.abs(num);
  let q = Math.floor(a / n);
  const rem2 = 2 * (a - q * n);
  if (rem2 > n || (rem2 === n && q % 2 === 1)) q += 1;
  return (neg ? -q : q) / 10;
}

// Python prints a float with at least one decimal (12.0, not 12).
function fmt1(x) {
  return x === null ? 'None' : x.toFixed(1);
}

// Pad on the right, like Python "{:<n}".
function padRight(s, n) {
  return String(s).padEnd(n);
}

function pyString(s) {
  // json.dumps with ensure_ascii: escape every non-ASCII character.
  return JSON.stringify(s).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

// json.dumps(obj, sort_keys=True) for a flat object of strings.
function pyDumpsSorted(obj) {
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => `${pyString(k)}: ${pyString(obj[k])}`).join(', ') + '}';
}

// JSON text for the report: indent 2, and averages keep one decimal (12.0).
function reportJson(report) {
  const marks = [];
  const text = JSON.stringify(report, (k, v) => {
    if (k === 'avg_days' && typeof v === 'number') {
      marks.push(v.toFixed(1));
      return `@@${marks.length - 1}@@`;
    }
    return v;
  }, 2);
  return text.replace(/"@@(\d+)@@"/g, (_, i) => marks[Number(i)]);
}

module.exports = {
  RuleError, DataError, daysBetween, addDays, todayIso, dayNumber,
  avg1, fmt1, padRight, pyDumpsSorted, reportJson,
};
