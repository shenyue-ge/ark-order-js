// 成就系统（Achievement，主页→成就）：3 条协议 + 进度引擎 + 各业务钩子。
//
// ── 客户端事实（tools/bc_cmp/Achievement* + lupa.luajit21 真机 bc64 实执）──
// · 进度完全由服务端算：m_achievement_info_toc{list:[p_achievement]}，
//   p_achievement = {id, state(1可领/2已领/3未达成), time, cur_progress, total_progress}。
//   客户端 CfgAchievement 按页签 1..4 存放全量 397 条（含 50000..50009 结社贡献、
//   57001..57006 召唤信仰、63001 信仰全同色链接），全量下发 397 条零报错。
// · m_achievement_get_toc 客户端 handler 是空函数 → 领奖后必须另推
//   m_achievement_update_toc{update:[p_achievement]} 刷新状态（否则按钮不变灰）。
// · state 语义：达成未领=1(CAN_GET)、已领=2(HAS_GET)、未达成=3(NOT_GET)。
// · 官方配置 id 2000 有两条（伤害+头像框共用）→ 数据层已去重为 397 条（客户端同款折叠）。
// · 进度规则见 data/achievement_data.js（生成期解析）+ data/achievement_rules.js（取数）。
//   规则 'none'（无限领域排行/神迹演武/爵位/协会水晶/主题场景）进度恒 0。
const { S, saveState } = require('../state');
const L = require('../lib');
const { log } = L;
const AD = require('../data/achievement_data');
const R = require('../data/achievement_rules');

const nowSec = () => Math.floor(Date.now() / 1000);

function st() {
  if (!S.achvState) S.achvState = { claimed: [], counters: {} };
  const s = S.achvState;
  if (!Array.isArray(s.claimed)) s.claimed = [];
  if (!s.counters) s.counters = {};
  const C = s.counters;
  if (!C.killsNature) C.killsNature = {};
  if (!C.barrierClears) C.barrierClears = {};
  if (!C.slimeClears) C.slimeClears = {};
  if (!C.servantChallenge) C.servantChallenge = {};
  if (!C.kindergartenClears) C.kindergartenClears = {};
  return s;
}

// 幼儿园大冒险（主线 6-4/7-4/8-4/9-4；21003 为唤灵殿堂 Lv100 由 dare.settleRewards 触发）
const KINDERGARTEN_BARRIER_TO_AID = {
  1060400: 21001,
  1070400: 21002,
  1080400: 21004,
  1090400: 21005,
};
// 28xxx 中按最大值记录的条目（28001 阿瑞斯单次高伤、28016 狼人单回合触发最大次数）
const CHALLENGE_MAX_AIDS = new Set([28001, 28016]);

function resolveTeamTypes(st2, meta) {
  if (meta && Array.isArray(meta.teamTypes) && meta.teamTypes.length) {
    return meta.teamTypes.map(Number).filter(Boolean);
  }
  const types = [];
  const seenSid = new Set();
  for (const a of (st2 && st2.allies) || []) {
    if (!a) continue;
    const sid = Number(a.id) || 0;
    if (sid) seenSid.add(sid);
    const t = Number(a.type) || (() => {
      const b = S.servants.find(x => Number(x.id) === sid);
      return b ? Number(b.type) : 0;
    })();
    if (t) types.push(t);
  }
  for (const sidRaw of (st2 && st2.benchIds) || []) {
    const sid = Number(sidRaw) || 0;
    if (!sid || seenSid.has(sid)) continue;
    seenSid.add(sid);
    const b = S.servants.find(x => Number(x.id) === sid);
    if (b && Number(b.type)) types.push(Number(b.type));
  }
  return types;
}

function checkKindergartenClear(aid, servantIdsOrTypes, isTypes) {
  const types = isTypes
    ? (servantIdsOrTypes || []).map(Number).filter(Boolean)
    : (servantIdsOrTypes || []).map(sid => {
      const b = S.servants.find(x => Number(x.id) === Number(sid));
      return b ? Number(b.type) : 0;
    }).filter(Boolean);
  if (!types.length) return false;
  const nonWhite = types.filter(t => !R.KINDERGARTEN_WHITELIST.includes(t)).length;
  if (nonWhite <= 1) {
    const C = st().counters;
    C.kindergartenClears[aid] = 1;
    return true;
  }
  return false;
}

// ---- 计数器钩子（各业务调用）----
function bumpCounter(key, delta) {
  const C = st().counters;
  C[key] = (Number(C[key]) || 0) + Number(delta || 0);
  return C[key];
}
function settleAchievementStats(st2, meta) {
  // 统一战斗成就结算单口：map_fight(主线/曜日/殿堂) / tower / dream(仅28xxx) / auto_dispatch(finalize) 共用
  const m = meta || {};
  const s = st();
  const C = s.counters;
  if (m.includeKills !== false && st2) {
    const kills = Number(st2.killsTotal) || (st2.enemies || []).filter(e => e.hp <= 0).length;
    if (kills > 0) C.kills = (Number(C.kills) || 0) + kills;
    for (const [n, v] of Object.entries(st2.killNature || {})) {
      C.killsNature[n] = (Number(C.killsNature[n]) || 0) + Number(v);
    }
    if (st2.maxHit) C.maxHit = Math.max(Number(C.maxHit) || 0, Number(st2.maxHit));
  }
  // 28001..28025 誓灵战斗/天赋专项挑战（四战线 + 自律派遣通用）
  const ch = st2 && st2.achvChallenge;
  if (ch && typeof ch === 'object') {
    C.servantChallenge = C.servantChallenge || {};
    for (const [aidStr, rawVal] of Object.entries(ch)) {
      const aid = Number(aidStr);
      const val = Number(rawVal) || 0;
      if (!(aid >= 28001 && aid <= 28999) || val <= 0) continue;
      if (CHALLENGE_MAX_AIDS.has(aid)) {
        C.servantChallenge[aid] = Math.max(Number(C.servantChallenge[aid]) || 0, val);
      } else {
        C.servantChallenge[aid] = (Number(C.servantChallenge[aid]) || 0) + val;
      }
    }
  }
  // 主线 BOSS 通关计数（全主线 BOSS 记入 barrierClears，既供 24xxx 又供 role.js 生涯 #4；
  // N-4 同步判 25xxx 双史莱喵通关与 21xxx 幼儿园大冒险）
  const barrierId = Number(m.barrierId || (st2 && st2.barrierId)) || 0;
  if (m.isBoss && m.isMainStory && barrierId > 0) {
    C.barrierClears = C.barrierClears || {};
    C.barrierClears[barrierId] = (Number(C.barrierClears[barrierId]) || 0) + 1;
    if (barrierId >= 1010400 && barrierId <= 1100400 && barrierId % 10000 === 400) {
      const teamTypes = resolveTeamTypes(st2, m);
      // 25xxx：严格按 desc 同时含史莱喵(1131006)和黄金史莱喵(1141007)（含替补位）
      if (R.SLIME_TYPES.every(t => teamTypes.includes(t))) {
        C.slimeClears = C.slimeClears || {};
        if (!C.slimeClears[barrierId]) C.slimeClears[barrierId] = 1;
      }
      // 21001/21002/21004/21005：幼儿园大冒险（6-4/7-4/8-4/9-4）
      const kgAid = KINDERGARTEN_BARRIER_TO_AID[barrierId];
      if (kgAid) checkKindergartenClear(kgAid, teamTypes, true);
    }
  }
}
function onBattleStats(st2, cfg) {
  // 兼容旧调用方（tower.js 等）；主线/曜日/殿堂/dream/auto_dispatch 统一走 settleAchievementStats
  const meta = (cfg && typeof cfg === 'object' && ('isBoss' in cfg || 'isMainStory' in cfg || 'includeKills' in cfg))
    ? cfg
    : {};
  return settleAchievementStats(st2, meta);
}
function addDispatch() { bumpCounter('dispatch', 1); }
function addMissionClaim(group) {
  // group 2=日常 3=周常（missions_data 的 group 字段）
  if (Number(group) === 2) bumpCounter('dailyMission', 1);
  else if (Number(group) === 3) bumpCounter('weeklyMission', 1);
}
function addSummon(times, hasUR, urCount, isTen) {
  const C = st().counters;
  C.summons = (Number(C.summons) || 0) + Number(times || 0);
  if (hasUR) C.urlessStreak = 0;
  else C.urlessStreak = (Number(C.urlessStreak) || 0) + Number(times || 0);
  if (isTen) C.tenPullURMax = Math.max(Number(C.tenPullURMax) || 0, Number(urCount || 0));
}
function addFriendPoints(n) { if (Number(n) > 0) bumpCounter('friendPoints', n); }
function addFamilyContribution(n) { if (Number(n) > 0) bumpCounter('familyContribution', n); }
function addFaithSummon(n) { if (Number(n) > 0) bumpCounter('faithSummons', n); }

// ---- 进度下发 ----
function itemOf(a, s) {
  const cur = R.progressOf(a);
  const claimed = s.claimed.includes(a.id);
  return {
    id: a.id,
    state: claimed ? 2 : (cur >= a.total ? 1 : 3),
    time: claimed ? (s.claimTime && s.claimTime[a.id]) || 0 : 0,
    cur_progress: Math.min(cur, a.total),
    total_progress: a.total,
  };
}

function pushUpdates(conn, force) {
  const s = st();
  const changed = [];
  const snapshot = s.snapshot || (s.snapshot = {});
  for (const a of AD.ACHIEVEMENTS) {
    const it = itemOf(a, s);
    const key = `${it.state}:${it.cur_progress}`;
    if (force || snapshot[a.id] !== key) {
      snapshot[a.id] = key;
      changed.push(it);
    }
  }
  if (changed.length) conn.sendToc('m_achievement_update_toc', { update: changed });
  return changed.length;
}

function handleInfo(conn) {
  const s = st();
  const list = AD.ACHIEVEMENTS.map(a => itemOf(a, s));
  conn.sendToc('m_achievement_info_toc', { list });
  // 同步快照（info 即权威全量）
  s.snapshot = {};
  for (const it of list) s.snapshot[it.id] = `${it.state}:${it.cur_progress}`;
  saveState();
  const canGet = list.filter(i => i.state === 1).length;
  log(`[achv] 成就下发 ${list.length} 条（可领 ${canGet}，已领 ${s.claimed.length}）`);
}

// ---- 领奖 ----
function handleGet(conn, obj) {
  const id = Number(obj && obj.id) || 0;
  const a = AD.ACHIEVEMENTS.find(x => x.id === id);
  const s = st();
  if (!a || s.claimed.includes(id)) {
    conn.sendToc('m_achievement_get_toc', { id, reward: [] });
    return;
  }
  const cur = R.progressOf(a);
  if (cur < a.total) {
    conn.sendToc('m_achievement_get_toc', { id, reward: [] });
    log(`[achv] 拒绝领奖 ${id}（进度 ${cur}/${a.total}）`);
    return;
  }
  // 发奖：30000003 金币 / 30000000 水晶走货币，**道具形态积分**落 role_scores，其余入包（与任务奖励同口径）
  const rw = a.reward;
  if (rw.id === 30000003) {
    S.roleAsset.silver += rw.num;
    L.pushAssetChange(conn);
  } else if (rw.id === 30000000) {
    // 客户端 GlobalData.gold = payGold + givenGold（指南 D24②），赠送水晶只加 gold_given 防双计
    S.roleAsset.gold_given += rw.num;
    L.pushAssetChange(conn);
  } else if (L.grantScoreItem(conn, rw.id, rw.num)) {
    // 已落 role_scores 并推送 m_role_score_change_toc
  } else {
    // conn 必须透传：212 条成就奖励是称号盒（25001001~25001999，form=2 不进背包），
    // grantGoods 的称号分支靠 conn 即时推 m_role_title_update_toc（2026-10-25 前 212 条全发成死道具）
    const changed = L.grantGoods(rw.id, rw.num, conn);
    if (changed && changed.length) L.pushGoodsUpdate(conn, changed, 3);
  }
  s.claimed.push(id);
  s.claimTime = s.claimTime || {};
  s.claimTime[id] = nowSec();
  saveState();
  conn.sendToc('m_achievement_get_toc', { id, reward: [{ type: rw.id, num: rw.num }] });
  pushUpdates(conn);
  log(`[achv] 领奖 ${id}「${a.title}」→ ${rw.id}x${rw.num}`);
}

module.exports = {
  st, handleInfo, handleGet, pushUpdates,
  settleAchievementStats, onBattleStats, checkKindergartenClear,
  addDispatch, addMissionClaim, addSummon,
  addFriendPoints, addFamilyContribution, addFaithSummon, bumpCounter,
  handlers: {
    m_achievement_info_tos: handleInfo,
    m_achievement_get_tos: handleGet,
  },
};
