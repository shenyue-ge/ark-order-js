#!/usr/bin/env node
// Static audit gate 1m: forbid ICU-dependent date/time formatting in server/
// (prevents Android embedded Node small-icu fallback where
//  new Date().toLocaleDateString('sv') returns "MM/DD/YYYY" instead of "YYYY-MM-DD").
//
// Rules:
//   1. Unconditionally reject .toLocaleDateString( and .toLocaleTimeString( under server/.
//   2. Reject non-safe .toLocaleString( calls; allow explicit numeric grouping
//      Number(...).toLocaleString('en-US') (or no args).
//   3. Ignore line/block comments and support `--dir <path>` for fault-injection tests.
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const customDirIdx = args.indexOf('--dir');
const SCAN_DIR = customDirIdx >= 0 && args[customDirIdx + 1]
  ? path.resolve(args[customDirIdx + 1])
  : path.join(ROOT, 'server');

function walkJs(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === 'saves') continue;
      walkJs(full, out);
    } else if (ent.isFile() && ent.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

// Strip comments while preserving newlines (for line numbers) and string literals.
function stripCommentsKeepLines(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let str = null;
  while (i < n) {
    const ch = src[i];
    const nx = src[i + 1];
    if (str) {
      out += ch;
      if (ch === '\\' && i + 1 < n) { out += nx; i += 2; continue; }
      if (ch === str) str = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      str = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && nx === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && nx === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// Allow explicit numeric grouping: Number(...).toLocaleString('en-US' | '')
function isSafeNumberLocaleString(line, matchIdx) {
  const before = line.slice(0, matchIdx);
  const after = line.slice(matchIdx);
  const argM = /^\.toLocaleString\s*\(([^)]*)\)/.exec(after);
  if (!argM) return false;
  const arg = argM[1].trim();
  const isSafeArg = arg === '' || arg === "'en-US'" || arg === '"en-US"';
  if (!isSafeArg) return false;
  return /\bNumber\s*\([^)]*\)\s*$/.test(before);
}

const hits = [];
const files = walkJs(SCAN_DIR);
for (const fp of files) {
  const raw = fs.readFileSync(fp, 'utf8');
  const clean = stripCommentsKeepLines(raw);
  const lines = clean.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const reDate = /\.toLocale(?:Date|Time)String\s*\(/g;
    let m;
    while ((m = reDate.exec(line))) {
      hits.push({
        file: path.relative(ROOT, fp).replace(/\\/g, '/'),
        line: idx + 1,
        kind: m[0].slice(1, -1),
        snippet: line.trim(),
      });
    }
    const reAny = /\.toLocaleString\s*\(/g;
    while ((m = reAny.exec(line))) {
      if (!isSafeNumberLocaleString(line, m.index)) {
        hits.push({
          file: path.relative(ROOT, fp).replace(/\\/g, '/'),
          line: idx + 1,
          kind: 'toLocaleString',
          snippet: line.trim(),
        });
      }
    }
  }
}

console.log(`[audit_no_locale_date] scanned ${files.length} JS files (${path.relative(ROOT, SCAN_DIR) || '.'})`);
if (hits.length) {
  console.error(`[audit_no_locale_date] FAIL: found ${hits.length} forbidden toLocale* date/unsafe call(s) (use L.localDayKey() / L.localWeekKey()):`);
  for (const h of hits) {
    console.error(`  ${h.file}:${h.line} [${h.kind}] ${h.snippet}`);
  }
  process.exit(1);
}
console.log("[audit_no_locale_date] PASS: 0 forbidden toLocale* date/unsafe calls (safe Number(...).toLocaleString('en-US') allowed)");
