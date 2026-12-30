// 静态防复发闸门 ①l：战斗效果归因 / 硬编码阶段 / 幽灵字段 / 空数组 / 小整数异常 / pendingFaint 扣血旁路
// 覆盖 C 组全族结构性缺陷防复发（I5，双挂 build/make.py 与 build64/make64.py）。
//
// 8 条规则：
//   R1 (仅 _settleSkill 体)：gainStat({ atkId }) 与 featureFxEffect(..., atkId) 不得将非行动者变量传作 atkId
//   R2 (非 phase=7 块)     ：effect 字面量 atk_servant_id 不得出现 res.receiver.id / kRes.receiver.id
//   R3 (fight_core.js)     ：禁止硬编码 effect_phase: 2/3/4（必须跟 actIndex 或用 phase 变量）
//   R4 (server/data/*.js)  ：禁止幽灵属性 cfg.kind
//   R5 (fight_core.js)     ：change_type: 0 且 tar_servant_ids 非空时禁止 change_value: []
//   R6 (fight_core.js)     ：禁止小整数异常 Buff ID 字面量 [1, 2, 3, 5, 6]
//   R7 (_settleSkill / _settleRoundEndTicks)：禁止绕过 applyHpDamageRespectPending 的 hp = Math.max([01], ... - ...) 直写
//   R8 (fight_core.js 非 gainStat 体)：禁止绕过 gainStat() 的负向 statLevels 直写（白名单注释 R8-allow 除外）及死变量 hasVaisravana
//
// 用法：
//   node gates/audit_combat_effect_wire.js            # 扫描并报告
//   node gates/audit_combat_effect_wire.js --fail     # 有违规即 exit 1（挂 make.py/make64.py）
//   node gates/audit_combat_effect_wire.js --selftest # 运行内置正/反自测（验证每条规则真能拦截）
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FIGHT_CORE = path.join(ROOT, 'server', 'data', 'fight_core.js');
const DATA_DIR = path.join(ROOT, 'server', 'data');

function stripLineComment(line) {
  let inStr = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '/' && line[i + 1] === '/') return line.slice(0, i);
  }
  return line;
}

function findFuncRange(lines, funcName) {
  const re = new RegExp('^function\\s+' + funcName + '\\b');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) { start = i; break; }
  }
  if (start < 0) return null;
  let depth = 0, opened = false;
  for (let i = start; i < lines.length; i++) {
    const code = stripLineComment(lines[i]);
    for (const ch of code) {
      if (ch === '{') { depth++; opened = true; }
      else if (ch === '}') { depth--; }
    }
    if (opened && depth <= 0) return { start, end: i };
  }
  return { start, end: lines.length - 1 };
}

function splitTopLevelArgs(argStr) {
  const out = [];
  let cur = '', depth = 0, inStr = null;
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i];
    if (inStr) {
      cur += ch;
      if (ch === '\\' && i + 1 < argStr.length) { cur += argStr[++i]; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function collectCallStmts(lines, start, end, fnName) {
  const out = [];
  const re = new RegExp('\\b' + fnName + '\\(');
  for (let i = start; i <= end; i++) {
    const code0 = stripLineComment(lines[i]);
    const m = re.exec(code0);
    if (!m) continue;
    if (new RegExp('^\\s*function\\s+' + fnName + '\\b').test(code0)) continue;
    let depth = 0, started = false, stmt = '';
    for (let j = i; j <= Math.min(end, i + 12); j++) {
      const part = j === i ? code0.slice(m.index) : stripLineComment(lines[j]);
      for (let k = 0; k < part.length; k++) {
        const ch = part[k];
        stmt += ch;
        if (ch === '(') { depth++; started = true; }
        else if (ch === ')') { depth--; if (started && depth === 0) break; }
      }
      if (started && depth === 0) break;
      stmt += ' ';
    }
    out.push({ line: i + 1, stmt });
  }
  return out;
}

function scanFightCoreSource(src, relName) {
  const lines = src.split(/\r?\n/);
  const errs = [];
  const pushErr = (rule, line, msg) => errs.push({ rule, file: relName, line, msg });

  // R1：_settleSkill（若未拆分则 settleSkill）内的 gainStat / featureFxEffect atkId 检查
  const settleRange = findFuncRange(lines, '_settleSkill') || findFuncRange(lines, 'settleSkill');
  if (settleRange) {
    const BAD_ATK = /^(t|ally|owner|tamagoyaki|heir|victim|u|a|f|lc|th|l|cap|tm|v|o)\.id$/;
    for (const c of collectCallStmts(lines, settleRange.start, settleRange.end, 'gainStat')) {
      const am = c.stmt.match(/\batkId:\s*([^,}\s]+)/);
      if (am && BAD_ATK.test(am[1].trim())) {
        pushErr('R1', c.line, `settleSkill 内 gainStat 的 atkId=${am[1].trim()} 非行动者 actor.id`);
      }
    }
    for (const c of collectCallStmts(lines, settleRange.start, settleRange.end, 'featureFxEffect')) {
      const inner = c.stmt.slice(c.stmt.indexOf('(') + 1, c.stmt.lastIndexOf(')'));
      const args = splitTopLevelArgs(inner);
      if (args.length < 8 || args[7] !== 'actor.id') {
        pushErr('R1', c.line, `settleSkill 内 featureFxEffect 第 8 参 atkId=${args[7] || '<omitted>'} 必须显式传 actor.id`);
      }
    }
  }

  // R2 & R5：扫描所有 push({ ... }) 块
  for (let i = 0; i < lines.length; i++) {
    const c0 = stripLineComment(lines[i]);
    if (!/\.(push|fxPush)\(\{|\beffects\.push\(\{|\bwakeEffects\.push\(\{/.test(c0)) continue;
    let end = i;
    for (let j = i; j < Math.min(lines.length, i + 30); j++) {
      if (/\}\);/.test(stripLineComment(lines[j]))) { end = j; break; }
    }
    const block = lines.slice(i, end + 1).map(stripLineComment).join('\n');
    const pm = block.match(/effect_phase:\s*([^,\n}]+)/);
    const phaseExpr = pm ? pm[1].trim() : '';
    const isRoundEnd = phaseExpr === '7';

    // R2：非 phase=7 禁止 atk_servant_id 出现 receiver.id
    const am = block.match(/atk_servant_id:\s*([^,\n}]+)/);
    if (am && !isRoundEnd && /\breceiver\.id\b/.test(am[1])) {
      pushErr('R2', i + 1, `非回合末(phase=${phaseExpr || '?'}) effect 的 atk_servant_id 禁止使用 ${am[1].trim()}`);
    }

    // R5：change_type: 0 且 tar_servant_ids 非空时禁止 change_value: []
    if (/change_type:\s*0\b/.test(block) && /change_value:\s*\[\s*\]/.test(block)) {
      const tm = block.match(/tar_servant_ids:\s*\[([^\]]*)\]/);
      if (tm && tm[1].trim().length > 0) {
        pushErr('R5', i + 1, `change_type:0 且 tar_servant_ids=[${tm[1].trim()}] 非空时禁止 change_value: []`);
      }
    }
  }

  // R3 & R6：逐行代码检查
  for (let i = 0; i < lines.length; i++) {
    const code = stripLineComment(lines[i]);
    if (/\beffect_phase:\s*[234]\b/.test(code)) {
      pushErr('R3', i + 1, `禁止字面量硬编码 ${code.match(/\beffect_phase:\s*[234]\b/)[0]}（须按 actIndex*100+N 或使用 phase）`);
    }
    if (/\[\s*1\s*,\s*2\s*,\s*3\s*,\s*5\s*,\s*6\s*\]/.test(code)) {
      pushErr('R6', i + 1, '禁止小整数异常 Buff ID 字面量 [1, 2, 3, 5, 6]（请用 50002..50007 / isPercivalImmune）');
    }
  }

  // R7：_settleSkill（主伤落账后）与 _settleRoundEndTicks（奥西里斯力尽终段前）禁止负向 hp = Math.max([01], ... - ...) 直写
  if (settleRange) {
    let afterAnchor = settleRange.start;
    for (let i = settleRange.start; i <= settleRange.end; i++) {
      if (/let\s+after\s*=\s*Math\.max\(\s*0\s*,\s*t\.hp\s*-\s*hurt\s*\)/.test(stripLineComment(lines[i]))) {
        afterAnchor = i + 1;
        break;
      }
    }
    for (let i = afterAnchor; i <= settleRange.end; i++) {
      const code = stripLineComment(lines[i]);
      if (/\.hp\s*=\s*Math\.max\(\s*[01]\s*,[^)]*-/.test(code)) {
        pushErr('R7', i + 1, `settleSkill 负向扣血绕过 applyHpDamageRespectPending: ${code.trim()}`);
      }
    }
  }
  const endRange = findFuncRange(lines, '_settleRoundEndTicks') || findFuncRange(lines, 'settleRoundEndTicks');
  if (endRange) {
    let osirisTail = endRange.end;
    for (let i = endRange.start; i <= endRange.end; i++) {
      if (/if\s*\(\s*u\s*&&\s*u\.pendingFaint\s*\)/.test(stripLineComment(lines[i]))) {
        osirisTail = i;
        break;
      }
    }
    for (let i = endRange.start; i < osirisTail; i++) {
      const code = stripLineComment(lines[i]);
      if (/\.hp\s*=\s*Math\.max\(\s*[01]\s*,[^)]*-/.test(code)) {
        pushErr('R7', i + 1, `settleRoundEndTicks 负向扣血绕过 applyHpDamageRespectPending: ${code.trim()}`);
      }
    }
  }

  // R8（G 组 R112）：禁止在 gainStat 体外绕过 gainStat() 做负向 statLevels 直写（会击穿多闻天 22290 / 后土 22670 / 免疫 / 反转），
  // 并禁止死变量 const hasVaisravana 残留；清零/转移/重置型需显式标注 /* R8-allow: ... */。
  const gainStatRange = findFuncRange(lines, 'gainStat');
  const inGainStat = idx => !!(gainStatRange && idx >= gainStatRange.start && idx <= gainStatRange.end);
  for (let i = 0; i < lines.length; i++) {
    if (inGainStat(i)) continue;
    const rawLine = lines[i];
    const code = stripLineComment(rawLine);
    if (/\bconst\s+hasVaisravana\b/.test(code)) {
      pushErr('R8', i + 1, '禁止死变量 const hasVaisravana（多闻天 22290 已统一收口至 gainStat）');
    }
    if (/\.statLevels\[[^\]]+\]\s*=/.test(code)) {
      const ctxWin = lines.slice(Math.max(0, i - 5), i + 1);
      if (ctxWin.some(l => /R8-allow\b/.test(l))) continue;
      const rhsNeg = /\.statLevels\[[^\]]+\]\s*=\s*[^;]*-\s*(\d+|give|delta|drop)\b/.test(code);
      const prevNeg = ctxWin.slice(0, -1).some(l => {
        const c = stripLineComment(l);
        return /Math\.max\(\s*-6\b[^)]*-/.test(c) || /\bconst\s+delta\s*=\s*[^;]*-\s*[123456]\b/.test(c);
      });
      if (rhsNeg || prevNeg) {
        pushErr('R8', i + 1, `禁止绕过 gainStat() 的负向 statLevels 直写: ${code.trim()}`);
      }
    }
  }

  return errs;
}

function scanDataDirForCfgKind(files) {
  const errs = [];
  for (const { rel, src } of files) {
    const lines = src.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const code = stripLineComment(lines[i]);
      if (/\bcfg\.kind\b/.test(code)) {
        errs.push({ rule: 'R4', file: rel, line: i + 1, msg: `禁止幽灵属性 cfg.kind: ${code.trim()}` });
      }
    }
  }
  return errs;
}

function runSelftest() {
  const assert = require('assert');
  const badSample = [
    'function _settleSkill(actor, cfg, targets, allUnits, rng, actIndex, battleState) {',
    '  const preLandHp = t.hp;',
    '  let after = Math.max(0, t.hp - hurt);',
    '  gainStat(t, 101, 1, { effects: wakeEffects, srcId: 22650, atkId: t.id, phase });',
    '  wakeEffects.push(featureFxEffect(t, 23090, 230901, 200000, [-5], [actor.id], phase));',
    '  wakeEffects.push({ atk_servant_id: res.receiver.id, effect_phase: phase, change_type: 200000, change_value: [10], tar_servant_ids: [res.receiver.id] });',
    '  wakeEffects.push({ atk_servant_id: actor.id, effect_phase: 2, change_type: 0, change_value: [], tar_servant_ids: [t.id] });',
    '  if ([1, 2, 3, 5, 6].includes(bid)) return;',
    '  o.hp = Math.max(0, o.hp - dmg);',
    '  actor.hp = Math.max(1, actor.hp - cost);',
    '}',
    'function _settleRoundEndTicks(units, battleState) {',
    '  u.hp = Math.max(0, u.hp - dmg);',
    '  u.hp = Math.max(1, u.hp - loss);',
    '  const hasVaisravana = true;',
    '  const newLv = Math.max(-6, oldLv - 2);',
    '  u.statLevels[101] = newLv;',
    '  if (u && u.pendingFaint) { u.hp = 0; }',
    '}',
  ].join('\n');
  const found = scanFightCoreSource(badSample, 'selftest.js');
  const rulesHit = new Set(found.map(e => e.rule));
  for (const r of ['R1', 'R2', 'R3', 'R5', 'R6', 'R7', 'R8']) {
    assert(rulesHit.has(r), `selftest: expected ${r} to fire on badSample, got ${[...rulesHit]}`);
  }
  assert.strictEqual(found.filter(e => e.rule === 'R1').length, 2, 'selftest: R1 catches both gainStat and featureFxEffect');
  assert.strictEqual(found.filter(e => e.rule === 'R7').length, 4, 'selftest: R7 catches both Math.max(0,...) and Math.max(1,...) in settleSkill & roundEnd');
  assert.strictEqual(found.filter(e => e.rule === 'R8').length, 2, 'selftest: R8 catches both hasVaisravana and direct negative statLevels write');

  const r4Hit = scanDataDirForCfgKind([{ rel: 'selftest.js', src: 'if (cfg.kind === 3) {}' }]);
  assert.strictEqual(r4Hit.length, 1, 'selftest: R4 catches cfg.kind');

  const goodSample = [
    'function _settleSkill(actor, cfg, targets, allUnits, rng, actIndex, battleState) {',
    '  let after = Math.max(0, t.hp - hurt);',
    '  gainStat(t, 101, 1, { effects: wakeEffects, srcId: 22650, atkId: actor.id, phase });',
    '  wakeEffects.push(featureFxEffect(t, 23090, 230901, 200000, [-5], [actor.id], phase, actor.id));',
    '  wakeEffects.push({ atk_servant_id: actor.id, effect_phase: phase, change_type: 0, change_value: [0], tar_servant_ids: [t.id] });',
    '  wakeEffects.push({ atk_servant_id: actor.id, effect_phase: phase, change_type: 0, change_value: [], tar_servant_ids: [] });',
    '  const dealt = applyHpDamageRespectPending(o, dmg);',
    '}',
    'function gainStat(unit, prop, delta, ctx) {',
    '  const newLv = Math.max(-6, Math.min(6, oldLv + d));',
    '  unit.statLevels[prop] = newLv;',
    '}',
    'function _settleRoundEndTicks(units, battleState) {',
    '  effects.push({ atk_servant_id: res.receiver.id, effect_phase: 7, change_type: 200000, change_value: [10], tar_servant_ids: [res.receiver.id] });',
    '  const dealt = applyHpDamageRespectPending(u, dmg, { floor: 1 });',
    '  u.statLevels[101] = curLv - give; /* R8-allow: reset/transfer */',
    '  if (u && u.pendingFaint) { u.hp = 0; }',
    '}',
  ].join('\n');
  const goodFound = scanFightCoreSource(goodSample, 'good.js');
  assert.strictEqual(goodFound.length, 0, `selftest: goodSample should have 0 errors, got ${JSON.stringify(goodFound)}`);
  const r4Good = scanDataDirForCfgKind([{ rel: 'good.js', src: '// cfg.kind comment\nif (cfg.type === 3) {}' }]);
  assert.strictEqual(r4Good.length, 0, 'selftest: R4 ignores comment');
  console.log('[audit_combat_effect_wire] selftest PASS (R1..R8 negative & positive cases verified)');
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--selftest')) {
    runSelftest();
    if (!args.has('--fail')) return;
  }
  const fcSrc = fs.readFileSync(FIGHT_CORE, 'utf8');
  const errs = scanFightCoreSource(fcSrc, 'server/data/fight_core.js');
  const dataFiles = fs.readdirSync(DATA_DIR)
    .filter(f => f.endsWith('.js'))
    .map(f => ({ rel: 'server/data/' + f, src: fs.readFileSync(path.join(DATA_DIR, f), 'utf8') }));
  errs.push(...scanDataDirForCfgKind(dataFiles));

  if (errs.length === 0) {
    console.log('[audit_combat_effect_wire] PASS — 0 violations across R1..R8');
    process.exit(0);
  }
  console.error(`[audit_combat_effect_wire] FAIL — ${errs.length} violation(s):`);
  for (const e of errs) {
    console.error(`  [${e.rule}] ${e.file}:${e.line} ${e.msg}`);
  }
  process.exit(args.has('--fail') ? 1 : 0);
}

main();
