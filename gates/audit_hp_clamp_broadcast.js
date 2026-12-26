// 静态审计闸门 ①k（R83 防复发，I5 工具化）：
//   扫描 server/data/fight_core.js 与 server/handlers/*.js 中全部保底 1 HP 扣血：
//     `<obj>.hp = Math.max(1, <obj>.hp - <deductVar>)`
//   检查两条红线，杜绝“服务端锁 1 血但客户端扣到 0 死亡 → 报错 23 / 死者隐形放技”或“静默扣血不同步”：
//     1) 同一作用域后续窗口内必须有 change_type: 200000 广播（不允许静默扣血，如原 10372 专属）
//     2) 广播的 change_value 不得直接使用未截断的扣血原变量 `[-<deductVar>]`（必须用 before - after 差值）
//
// 用法：
//   node gates/audit_hp_clamp_broadcast.js
//   node gates/audit_hp_clamp_broadcast.js --fail
//   node gates/audit_hp_clamp_broadcast.js --selftest
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TARGETS = [
  path.join(ROOT, 'server', 'data', 'fight_core.js'),
  ...fs.readdirSync(path.join(ROOT, 'server', 'handlers'))
    .filter(f => f.endsWith('.js'))
    .map(f => path.join(ROOT, 'server', 'handlers', f)),
];

function auditSource(src, relName) {
  const lines = src.split(/\r?\n/);
  const issues = [];
  let checked = 0;

  // 匹配保底 1 HP 扣血：<obj>.hp = Math.max(1, <obj>.hp - <varOrExpr>)
  const reClampSub = /\b([A-Za-z_$][\w$]*)\.hp\s*=\s*Math\.max\(\s*1\s*,\s*\1\.hp\s*-\s*([A-Za-z_$][\w$]*)\s*\)/;
  const reClampAny = /\b([A-Za-z_$][\w$]*)\.hp\s*=\s*Math\.max\(\s*1\s*,\s*\1\.hp\s*-/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\/\//.test(line)) continue;
    if (!reClampAny.test(line)) continue;
    checked++;
    const mVar = reClampSub.exec(line);
    const rawVar = mVar ? mVar[2] : null;
    const win = lines.slice(i, Math.min(lines.length, i + 20)).join('\n');

    if (!/change_type\s*:\s*200000/.test(win)) {
      issues.push({ file: relName, line: i + 1, kind: 'MISSING_200000', text: line.trim() });
      continue;
    }
    if (rawVar) {
      const reRawBroadcast = new RegExp(`change_value\\s*:\\s*\\[\\s*-\\s*${rawVar}\\s*\\]`);
      if (reRawBroadcast.test(win)) {
        issues.push({ file: relName, line: i + 1, kind: 'UNCLAMPED_BROADCAST', rawVar, text: line.trim() });
      }
    }
  }
  return { checked, issues };
}

if (process.argv.includes('--selftest')) {
  const bad1 = `
    const cost = 50;
    actor.hp = Math.max(1, actor.hp - cost);
    actor.flag = true;
  `;
  const bad2 = `
    const hurtVal = 50;
    foe.hp = Math.max(1, foe.hp - hurtVal);
    effects.push({ change_type: 200000, change_value: [-hurtVal] });
  `;
  const good = `
    const cost = 50;
    const before = actor.hp;
    actor.hp = Math.max(1, actor.hp - cost);
    const dealt = before - actor.hp;
    if (dealt > 0) effects.push({ change_type: 200000, change_value: [-dealt] });
  `;
  const r1 = auditSource(bad1, 'selftest_bad1');
  const r2 = auditSource(bad2, 'selftest_bad2');
  const r3 = auditSource(good, 'selftest_good');
  const ok = r1.issues.length === 1 && r1.issues[0].kind === 'MISSING_200000'
    && r2.issues.length === 1 && r2.issues[0].kind === 'UNCLAMPED_BROADCAST'
    && r3.issues.length === 0;
  if (!ok) {
    console.error('[selftest] FAIL:', { r1, r2, r3 });
    process.exit(1);
  }
  console.log('[selftest] PASS（成功拦住静默扣血与未截断广播，放行合法截断写法）');
  process.exit(0);
}

let totalChecked = 0;
const allIssues = [];
for (const f of TARGETS) {
  const rel = path.relative(ROOT, f).replace(/\\/g, '/');
  const { checked, issues } = auditSource(fs.readFileSync(f, 'utf8'), rel);
  totalChecked += checked;
  allIssues.push(...issues);
}

if (allIssues.length) {
  console.error(`[audit_hp_clamp_broadcast] FAIL：检出 ${allIssues.length} 处违规（共扫 ${totalChecked} 处保底 1 HP 扣血）：`);
  for (const it of allIssues) {
    console.error(`  ${it.file}:${it.line} [${it.kind}] ${it.text}`);
  }
  if (process.argv.includes('--fail')) process.exit(1);
} else {
  console.log(`[audit_hp_clamp_broadcast] PASS：共扫 ${totalChecked} 处保底 1 HP 扣血，0 处静默/未截断广播`);
}
