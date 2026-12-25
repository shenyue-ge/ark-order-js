#!/usr/bin/env node
// ①j 闸门：全仓敌方誓灵 type 合法性 + 结算 servant_exp 非空静态审计（R58 / R84 防复发）
//
// 审计范围（全部按数据模块精确字段提取，不做无目标数字递归扫描）：
//   1. ark_data      ：GRUNT_TYPES / ELITE_POOLS[lv]（含池内唯一性）/ CARDS 召唤卡(rangeType>=990000000)
//   2. tower_data    ：makeWave(1..600) 实际下发的 e.type
//   3. dare_data     ：BOSS_LIST[].servantType + DARE_MAP_CONFIGS[].waves[*][*][*].type
//   4. map_configs   ：主线/引导等非合成关卡（排除 dailyCopy/dareCopy/collab/mazeCopy/ex 避免重复计账）waves[*][*][*].type
//   5. map_configs_ex：EX_MAP_CONFIGS[].waves[*][*][*].type
//   6. collab_data   ：NATURE_POOL[*] + COLLAB_MAP_CONFIGS[].waves[*][*][*].type
//   7. dream_data    ：DREAM_BARRIERS[].monsters[*].type
//   8. miracle_data  ：PLAYABLE_POOL
//   9. maze_data     ：CH1_MOB_WAVES / CH2_MOB_WAVES / CH3_MOB_WAVES / MAZE_SPECIAL_BATTLES[].waves[*][*].type
//  10. daily_copy_data：DAILY_MAP_CONFIGS[].waves[*][*][*].type
//  11. handlers/*.js ：m_fight_result_toc / resultToc 字面量严禁出现空数组 servant_exp: []（R84 防复发）
//
// 判据（数据源限定 server/data/servant_types.js 真机同步表，绝不读滞后快照 tools/lua_src）：
//   - ST.isValidServantType(type) 必须为 true；
//   - !ST.isArtlessServantType(type)（排除无 Spine 誓灵 1521014/1144022/1636003）；
//   - 非敌方专属量产型（!ST.UNOBTAINABLE_SERVANT_TYPE_SET.has(type)，覆盖全部 6 只伪誓灵）
//     必须在 skin_config.json 中对 lv=1/20/40/60 全部可解析出合法 ES.enemySkinOf(type, lv)。
//
// 用法：
//   node gates/audit_all_enemy_types.js                # 全量报告
//   node gates/audit_all_enemy_types.js --fail         # 有未豁免违规退出 1（make.py / make64.py ①j）
//   node gates/audit_all_enemy_types.js --enemy-only   # 仅审计敌方 type（跳过 servant_exp 扫描）
//   node gates/audit_all_enemy_types.js --selftest     # 故障注入自检（1232001 / 1521014 / servant_exp:[]）
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FAIL_MODE = process.argv.includes('--fail');
const ENEMY_ONLY = process.argv.includes('--enemy-only');
const SELFTEST = process.argv.includes('--selftest');

const ST = require(path.join(ROOT, 'server', 'data', 'servant_types'));
const ES = require(path.join(ROOT, 'server', 'data', 'enemy_skin'));
const skinCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'skin_config.json'), 'utf8'));

// 明确待办豁免（选项 A：严守 A 组边界；对应其他分组修复落地后必须立即删除条目）：
// 键格式：`${source}:${type}`
const KNOWN_TODO_WAIVERS = new Map([
  ['maze_data:1643005', 'R64②（B 组待修：maze_data.js 非法敌方 1643005）'],
  ['daily_copy_data:1521014', 'R72（C 组待修：daily_copy_data.js 无 Spine 敌方 1521014）'],
]);

function skinValidAt(type, lv) {
  const skin = ES.enemySkinOf(type, lv);
  const arr = (skinCfg.types && skinCfg.types[String(type)]) || [];
  return arr.some(x => Number(x.skinID) === Number(skin));
}

function checkTypeEntry(source, loc, rawType, out) {
  const type = Number(rawType);
  if (!Number.isFinite(type) || type <= 0) {
    out.violations.push({ source, loc, type: rawType, reason: '非正整数 type' });
    return;
  }
  const key = `${source}:${type}`;
  const reasons = [];
  if (!ST.isValidServantType(type)) {
    reasons.push('不在真机 CfgServant（VALID_SERVANT_TYPES）');
  } else {
    if (ST.isArtlessServantType(type)) {
      reasons.push('属于无 Spine 名单（ARTLESS_SERVANT_TYPES）');
    }
    if (!ST.UNOBTAINABLE_SERVANT_TYPE_SET.has(type)) {
      for (const lv of [1, 20, 40, 60]) {
        if (!skinValidAt(type, lv)) {
          reasons.push(`lv=${lv} 皮肤 ${ES.enemySkinOf(type, lv)} 不在 skin_config.json`);
          break;
        }
      }
    }
  }
  if (!reasons.length) return;
  const reason = reasons.join('；');
  if (KNOWN_TODO_WAIVERS.has(key)) {
    out.waived.push({ source, loc, type, reason, note: KNOWN_TODO_WAIVERS.get(key) });
  } else {
    out.violations.push({ source, loc, type, reason });
  }
}

function collectAllEnemyEntries() {
  const entries = []; // { source, loc, type }
  const push = (source, loc, type) => entries.push({ source, loc, type });
  const scanWavesMap = (source, mapObj, filterFn) => {
    for (const [k, cfg] of Object.entries(mapObj || {})) {
      if (filterFn && !filterFn(k, cfg)) continue;
      for (const [pt, waves] of Object.entries((cfg && cfg.waves) || {})) {
        if (!Array.isArray(waves)) continue;
        waves.forEach((w, wi) => {
          if (!Array.isArray(w)) return;
          w.forEach((m, mi) => {
            if (m && m.type != null) push(source, `${k}.waves[${pt}][${wi}][${mi}]`, m.type);
          });
        });
      }
    }
  };

  // 1. ark_data
  const AD = require(path.join(ROOT, 'server', 'data', 'ark_data'));
  (AD.GRUNT_TYPES || []).forEach((t, i) => push('ark_data', `GRUNT_TYPES[${i}]`, t));
  const arkEliteSeen = new Map();
  const arkEliteDups = [];
  (AD.ELITE_POOLS || []).forEach((pool, lv) => {
    if (!Array.isArray(pool)) return;
    pool.forEach((t, i) => {
      push('ark_data', `ELITE_POOLS[Lv${lv}][${i}]`, t);
      if (arkEliteSeen.has(t)) arkEliteDups.push({ type: t, first: arkEliteSeen.get(t), dup: `Lv${lv}[${i}]` });
      else arkEliteSeen.set(t, `Lv${lv}[${i}]`);
    });
  });
  for (const [cid, c] of Object.entries(AD.CARDS || {})) {
    const rt = Number(c && c.rangeType) || 0;
    if (rt >= 990000000) push('ark_data', `CARDS[${cid}].rangeType`, rt - 990000000);
  }

  // 2. tower_data (1..600)
  const TD = require(path.join(ROOT, 'server', 'data', 'tower_data'));
  const towerSeen = new Map();
  for (let floor = 1; floor <= 600; floor++) {
    for (const e of TD.makeWave(floor)) {
      if (!towerSeen.has(e.type)) {
        towerSeen.set(e.type, floor);
        push('tower_data', `makeWave(floor=${floor})`, e.type);
      }
    }
  }

  // 3. dare_data
  const DR = require(path.join(ROOT, 'server', 'data', 'dare_data'));
  for (const [bid, b] of Object.entries(DR.BOSS_LIST || {})) {
    if (b && b.servantType != null) push('dare_data', `BOSS_LIST[${bid}].servantType`, b.servantType);
  }
  scanWavesMap('dare_data', DR.DARE_MAP_CONFIGS);

  // 4. map_configs（仅归属主线/活动/引导，排除由独立模块注入的条目以免重复归因）
  const MC = require(path.join(ROOT, 'server', 'data', 'map_configs'));
  scanWavesMap('map_configs', MC.MAP_CONFIGS, (_k, cfg) =>
    cfg && !cfg.dailyCopy && !cfg.dareCopy && !cfg.collab && !cfg.mazeCopy && !cfg.ex
  );

  // 5. map_configs_ex
  const EX = require(path.join(ROOT, 'server', 'data', 'map_configs_ex'));
  scanWavesMap('map_configs_ex', EX.EX_MAP_CONFIGS);

  // 6. collab_data
  const CL = require(path.join(ROOT, 'server', 'data', 'collab_data'));
  for (const [nat, arr] of Object.entries(CL.NATURE_POOL || {})) {
    (arr || []).forEach((t, i) => push('collab_data', `NATURE_POOL[${nat}][${i}]`, t));
  }
  scanWavesMap('collab_data', CL.COLLAB_MAP_CONFIGS);

  // 7. dream_data
  const DM = require(path.join(ROOT, 'server', 'data', 'dream_data'));
  for (const [bid, b] of Object.entries(DM.DREAM_BARRIERS || {})) {
    ((b && b.monsters) || []).forEach((m, i) => {
      if (m && m.type != null) push('dream_data', `DREAM_BARRIERS[${bid}].monsters[${i}]`, m.type);
    });
  }

  // 8. miracle_data
  const MR = require(path.join(ROOT, 'server', 'data', 'miracle_data'));
  (MR.PLAYABLE_POOL || []).forEach((t, i) => push('miracle_data', `PLAYABLE_POOL[${i}]`, t));

  // 9. maze_data
  const MZ = require(path.join(ROOT, 'server', 'data', 'maze_data'));
  for (const key of ['CH1_MOB_WAVES', 'CH2_MOB_WAVES', 'CH3_MOB_WAVES']) {
    for (const [tier, waveList] of Object.entries(MZ[key] || {})) {
      (waveList || []).forEach((w, wi) => {
        if (!Array.isArray(w)) return;
        w.forEach((m, mi) => {
          if (m && m.type != null) push('maze_data', `${key}[${tier}][${wi}][${mi}]`, m.type);
        });
      });
    }
  }
  for (const [sid, b] of Object.entries(MZ.MAZE_SPECIAL_BATTLES || {})) {
    ((b && b.waves) || []).forEach((w, wi) => {
      if (!Array.isArray(w)) return;
      w.forEach((m, mi) => {
        if (m && m.type != null) push('maze_data', `MAZE_SPECIAL_BATTLES[${sid}].waves[${wi}][${mi}]`, m.type);
      });
    });
  }

  // 10. daily_copy_data
  const DC = require(path.join(ROOT, 'server', 'data', 'daily_copy_data'));
  scanWavesMap('daily_copy_data', DC.DAILY_MAP_CONFIGS);

  return { entries, arkEliteDups };
}

// 静态扫描 server/handlers/*.js：严禁 m_fight_result_toc / resultToc 出现字面量 servant_exp: []
function scanEmptyServantExp(dirPath) {
  const hits = [];
  const files = fs.readdirSync(dirPath).filter(f => f.endsWith('.js')).sort();
  for (const f of files) {
    const full = path.join(dirPath, f);
    const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      const code = line.replace(/\/\/.*$/, '');
      if (/\bservant_exp\s*:\s*\[\s*\]/.test(code)) {
        hits.push({ file: f, line: idx + 1, text: line.trim() });
      }
    });
  }
  return hits;
}

function main() {
  const { entries, arkEliteDups } = collectAllEnemyEntries();
  const out = { violations: [], waived: [] };
  const uniqBySource = new Map();
  for (const e of entries) {
    const k = `${e.source}:${e.type}`;
    if (!uniqBySource.has(k)) {
      uniqBySource.set(k, e);
      checkTypeEntry(e.source, e.loc, e.type, out);
    }
  }
  for (const d of arkEliteDups) {
    out.violations.push({
      source: 'ark_data',
      loc: `ELITE_POOLS ${d.dup}`,
      type: d.type,
      reason: `池内重复（首次出现于 ${d.first}）`,
    });
  }

  console.log(`[①j] 全仓敌方 type 闸门：10 源 / ${entries.length} 条记录（${uniqBySource.size} 个去重源×type）/ `
    + `CfgServant ${ST.VALID_SERVANT_TYPE_LIST.length} 条 / ARTLESS ${ST.ARTLESS_SERVANT_TYPES.length} 条 / `
    + `敌方量产白名单 ${ST.UNOBTAINABLE_SERVANT_TYPES.length} 条`);

  for (const w of out.waived) {
    console.log(`  WARN [已登记待办豁免] ${w.source} ${w.loc} type=${w.type}（${w.reason}）← ${w.note}`);
  }
  for (const v of out.violations) {
    console.log(`  ✗ [违规] ${v.source} ${v.loc} type=${v.type}：${v.reason}`);
  }

  let expHits = [];
  if (!ENEMY_ONLY) {
    expHits = scanEmptyServantExp(path.join(ROOT, 'server', 'handlers'));
    console.log(`[①j] 结算 servant_exp 非空扫描：server/handlers/*.js 命中 ${expHits.length} 处`);
    for (const h of expHits) {
      console.log(`  ✗ [空 servant_exp] ${h.file}:${h.line}: ${h.text}`);
    }
  }

  const totalBad = out.violations.length + expHits.length;
  if (totalBad === 0) {
    console.log('  ✓ ①j 静态闸门通过（未豁免违规 0 条）');
    return 0;
  }
  console.log(`  合计未豁免违规 ${totalBad} 条（敌方 type ${out.violations.length} + 空 servant_exp ${expHits.length}）`);
  return FAIL_MODE ? 1 : 0;
}

function selfTest() {
  const o1 = { violations: [], waived: [] };
  checkTypeEntry('selftest', 'bad_cfg', 1232001, o1);
  const caughtInvalid = o1.violations.length === 1;

  const o2 = { violations: [], waived: [] };
  checkTypeEntry('selftest', 'bad_artless', 1521014, o2);
  const caughtArtless = o2.violations.length === 1;

  const o3 = { violations: [], waived: [] };
  checkTypeEntry('selftest', 'ok_grunt_2011001', 2011001, o3);
  checkTypeEntry('selftest', 'ok_grunt_3011002', 3011002, o3);
  checkTypeEntry('selftest', 'ok_kun', 1541019, o3);
  const okControl = o3.violations.length === 0;

  const tmpDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'audit_1j_st_'));
  fs.writeFileSync(path.join(tmpDir, 'bad.js'), "conn.sendToc('m_fight_result_toc', { servant_exp: [] });\n");
  fs.writeFileSync(path.join(tmpDir, 'ok.js'), "conn.sendToc('m_fight_result_toc', { servant_exp: buildLoseServantExp(st) });\n");
  const hits = scanEmptyServantExp(tmpDir);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  const caughtExp = hits.length === 1 && hits[0].file === 'bad.js';

  const pass = caughtInvalid && caughtArtless && okControl && caughtExp;
  console.log(`[①j selftest] 1232001=${caughtInvalid ? '✓' : '✗'} 1521014=${caughtArtless ? '✓' : '✗'} `
    + `白名单+合法对照=${okControl ? '✓' : '✗'} servant_exp:[]=${caughtExp ? '✓' : '✗'}`);
  return pass ? 0 : 1;
}

if (SELFTEST) process.exit(selfTest());
process.exit(main());
