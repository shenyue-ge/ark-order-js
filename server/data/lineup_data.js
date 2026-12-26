// 阵型（Lineup）配置——真机热更包 CfgCopy.arrays 反编译实证（tools/bc_cmp/CfgCopy_ljd.lua）。
// 客户端渲染与选择全在本地（ServantLineupView/ItemVO），服务端只管：
//   ① m_servant_lineup_info_toc 下发已解锁列表（list 元素 = 阵型id*10 + new 标记，CopyMgr.initLineUp 按此解包）
//   ② m_servant_lineup_touch_tos 消 new 标记；③ p_formation.lineup/positions 随编队下发；④ 战斗数值加成
// 每阵型 6 格站位开关（array，1=可站）；效果文案按"第 j 个启用格"绑定（ServantLineupItemVO.posArr_EffStr 同规则）：
// 站在启用格上的第 j 个誓灵获得 effect[j]。
const LINEUPS = [
  { id: 1, name: '突击阵型', unlock: 0, slots: [1, 3, 5], effects: ['技能伤害+3%', '技能伤害+3%', '技能恢复量+5%'] },
  { id: 2, name: '护卫阵型', unlock: 1010400, slots: [2, 4, 6], effects: ['队友免伤+3%', '克制伤害+5%', '技能伤害+3%'] },
  { id: 3, name: '侧翼阵A型', unlock: 1020400, slots: [1, 3, 4], effects: ['队友免伤+3%', '技能恢复量+5%', '技能伤害+6%'] },
  { id: 4, name: '侧翼阵B型', unlock: 1030400, slots: [1, 4, 6], effects: ['技能命中率+5%', '自身免伤+5%', '效果追加率+5%'] },
  { id: 5, name: '单纵阵型', unlock: 1040400, slots: [1, 2, 3], effects: ['技能伤害+5%', '克制伤害+8%', '技能伤害+5%'] },
  { id: 6, name: '单纵阵型改', unlock: 1050400, slots: [4, 5, 6], effects: ['技能回避率+4%', '技能回避率+4%', '技能回避率+4%'] },
];

// 阵型 → 可站格子表（CfgCopy.arrays[].array 中非 0 下标；编队默认站位/效果归属共用）
const LINEUP_POS = LINEUPS.reduce((m, l) => { m[l.id] = l.slots; return m; }, {});

// 效果文案 → 数值。简化战斗模型可落地三类：
// - 技能伤害/克制伤害 → 伤害倍率（模型无属性克制，克制伤害并入伤害倍率）
// - 自身免伤/队友免伤 → 受击减免（队友免伤：提供者的其他存活队友享受）
// - 技能回避率 → 受击概率闪避（hurt=0 + extra bit1=MISS，客户端 FightUtil.HasMissExtra 播闪避）
// 其余（技能恢复量/命中率/效果追加率）模型无治疗技能、敌方不闪避、无追加效果——解析保留数值但不参与战斗。
function parseEffect(str) {
  const m = /([+＋])([\d.]+)%/.exec(String(str).replace(/\s/g, ''));
  const val = m ? parseFloat(m[2]) / 100 : 0;
  const kind = /技能伤害|克制伤害/.test(str) ? 'dmg'
    : /自身免伤/.test(str) ? 'selfMit'
    : /队友免伤/.test(str) ? 'teamMit'
    : /技能回避率/.test(str) ? 'dodge'
    : /技能恢复量/.test(str) ? 'heal'
    : /技能命中率/.test(str) ? 'hit'
    : /效果追加率/.test(str) ? 'append'
    : null;
  return { kind, val };
}

// 站在 lineup 阵型 slot 格上的誓灵获得的战斗加成（不在启用格 → 无加成）
function effectOfSlot(lineup, slot) {
  const l = LINEUPS.find(x => x.id === Number(lineup)) || LINEUPS[0];
  const idx = l.slots.indexOf(Number(slot));
  if (idx < 0 || !l.effects[idx]) return null;
  const e = parseEffect(l.effects[idx]);
  const out = { dmg: 0, selfMit: 0, teamMit: 0, dodge: 0, heal: 0, hit: 0, append: 0, label: l.effects[idx] };
  if (e.kind) out[e.kind] = e.val;
  return out;
}

// 规范化阵型站位为严格 3 个不重复且属于当前阵型启用格的槽位（1-6）。
// 单/双主力在布阵页拖拽保存后客户端只上报 1~2 格，或旧包拖拽把 lineup 洗回 1 留下跨阵型格位，
// 统一经此函数规整，杜绝 CopyPlanView 漏渲第 3 只、briefPosOf(undefined) 崩溃与阵型加成归 0。
function normPositions(rawPositions, lineup) {
  const defPos = LINEUP_POS[Number(lineup)] || LINEUP_POS[1] || [1, 3, 5];
  const out = [];
  for (const raw of (Array.isArray(rawPositions) ? rawPositions : [])) {
    const n = Number(raw);
    if (defPos.includes(n) && !out.includes(n)) {
      out.push(n);
      if (out.length >= 3) break;
    }
  }
  for (const p of defPos) {
    if (out.length >= 3) break;
    if (!out.includes(p)) out.push(p);
  }
  return out.slice(0, 3);
}

// 合法敌方右半场 6 格（x ∈ {2,3}, y ∈ {-1,0,1}；客户端 PosUtil.IsLeftPos 按 x 正负分边，brief_pos > 500000）
const RIGHT_TILES = [[2, -1], [2, 0], [2, 1], [3, -1], [3, 0], [3, 1]];

function decodeExplicitEnemyPos(rawPos) {
  if (Array.isArray(rawPos) && rawPos.length === 2) {
    const x = Number(rawPos[0]), y = Number(rawPos[1]);
    if (Number.isInteger(x) && Number.isInteger(y) && (x === 2 || x === 3) && y >= -1 && y <= 1) {
      return [x, y];
    }
    return null;
  }
  if (typeof rawPos === 'number' && Number.isInteger(rawPos) && rawPos > 500000) {
    const x = Math.floor(rawPos / 1000) - 500;
    const y = (rawPos % 1000) - 500;
    if ((x === 2 || x === 3) && y >= -1 && y <= 1) return [x, y];
  }
  return null;
}

// R80 敌方随机站位单一来源（map_fight / auto_fight 共用，替代硬编码三角形）：
//   · 若配置显式 e.pos（[x,y] 数组或 >500000 brief_pos 整数）且合法未冲突 → 保留；非法/重复告警并回退随机
//   · 1 敌无显式 pos → 固定居中 [2, 0]（保护殿堂/迷宫单大体型 BOSS 不偏边裁切）
//   · 2~6 敌 → 在剩余右半场 6 格内 Fisher-Yates 无放回抽样（3 敌 20 阵型中 60% 含同路前后排供直线技 1052 串烧）
function pickEnemyTiles(wave, rng) {
  const list = Array.isArray(wave) ? wave : [];
  if (!list.length) return [];
  const rand = typeof rng === 'function' ? rng : Math.random;
  const keyOf = p => `${p[0]},${p[1]}`;
  const out = new Array(list.length).fill(null);
  const used = new Set();

  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || e.pos == null) continue;
    const dec = decodeExplicitEnemyPos(e.pos);
    if (dec && !used.has(keyOf(dec))) {
      out[i] = dec;
      used.add(keyOf(dec));
    } else {
      console.warn(`[lineup] pickEnemyTiles 忽略非法或重复显式 pos=${JSON.stringify(e.pos)} (idx=${i})`);
    }
  }

  const unassigned = [];
  for (let i = 0; i < list.length; i++) if (!out[i]) unassigned.push(i);
  if (!unassigned.length) return out;

  if (list.length === 1 && !used.has('2,0')) {
    out[unassigned[0]] = [2, 0];
    return out;
  }

  const pool = RIGHT_TILES.filter(p => !used.has(keyOf(p))).map(p => p.slice());
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = pool[i]; pool[i] = pool[j]; pool[j] = tmp;
  }

  for (let k = 0; k < unassigned.length; k++) {
    const idx = unassigned[k];
    if (k < pool.length) {
      out[idx] = pool[k];
    } else {
      console.warn(`[lineup] pickEnemyTiles 敌方数量(${list.length})超出右半场 6 格上限，回落模复用`);
      out[idx] = RIGHT_TILES[k % RIGHT_TILES.length].slice();
    }
  }
  return out;
}

module.exports = { LINEUPS, LINEUP_POS, RIGHT_TILES, parseEffect, effectOfSlot, normPositions, pickEnemyTiles };
