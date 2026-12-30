'use strict';
// 神迹演武（MiraclesBattle，功能 5 通关主线 2-2 解锁，COPY_ID = 4001001，DEFEND_ID = 560）。
//
// 阶段 0+1 交付范围（纯服务端、零客户端补丁）：
//   · 核心 3 协议：m_miracle_battle_info_tos(0/1) / m_miracle_battle_refresh_tos / m_miracle_battle_fight_tos
//   · 100 名确定性虚拟御灵士榜 + 6 档 × 12 主题 AI 防守阵容 + 动态 5 对手匹配
//   · 6v6 双侧全对称自动战斗（复用 fight_core / map_fight 玩家全属性构建，含替补上位、元素唤醒、
//     start 幂等、fightOwnerStale 跨连接接管、主动放弃、30 回合血量比裁决、batchWrites 合并落盘）
//   · 积分/演武铸币/誓灵经验（含 MVP 1.2× 与满级溢出 100% 转化率存时光银行）
//   · 显式委托：装配在 tower 之后，非演武 fightId 全部无损回落 tower / map_fight
// （阶段 2/3 将在此基础上无缝接入录像回放、CfgLetter[3]/[94] 邮件、Shop 14、排行 1/2、任务/成就/GM）
const { S, saveState, batchWrites } = require('../state');
const L = require('../lib');
const { log, normSlots } = L;
const MD = require('../data/miracle_data');
const FC = require('../data/fight_core');
const FS = require('../data/fight_stats');
const EV = require('../data/evolution_rules');
const LD = require('../data/lineup_data');
const RD = require('../data/relic_data');
const TRAIN = require('../data/train_data');
const MF = require('./map_fight');
const SC = require('./skill_choice');
const { usingSkillsOf } = require('./servant');
const DORM = require('./dorm');

const FIGHT_MAX_ROUND = 30;
const BOT_UNIT_ID_BASE = 76000001; // 避开玩家誓灵 90000xxx / 塔 75000xxx / 幻梦 70000xxx
const ENEMY_TILES = { 1: [2, -1], 2: [2, 0], 3: [2, 1], 4: [3, -1], 5: [3, 0], 6: [3, 1] };
const MAX_RECORDS = 5;
const SENDER_MIRACLE = 'From : 演武监督机关';
const LETTER_CODE_TITLE = 3;
const LETTER_CODE_SEASON = 94;

const cloneJson = v => JSON.parse(JSON.stringify(v));

function recordOf(recId) {
  const id = Number(recId) || 0;
  if (!id || !S.miracleRecords || typeof S.miracleRecords !== 'object') return null;
  return S.miracleRecords[id] || null;
}

function recordRound(f, pkt) {
  if (!f || !pkt) return;
  if (!Array.isArray(f.recUnits)) f.recUnits = [];
  if (!Array.isArray(f.recRounds)) f.recRounds = [];
  if (pkt.fight_round === 1) {
    f.recUnits = cloneJson(pkt.enter_list || []);
    f.recRounds.push({
      fight_list: cloneJson(pkt.fight_list || []),
      enter_list: [], // handleRecordMsg(index=2) 会自动拼接 rec.units
      stand_list: cloneJson(pkt.stand_list || []),
      remove_stand_list: cloneJson(pkt.remove_stand_list || []),
      effect_list: cloneJson(pkt.effect_list || []),
      opp_servant_num: Number(pkt.opp_servant_num) || 0,
      update: cloneJson(pkt.update || []),
      weather: cloneJson(pkt.weather || { start_weather: 0, weather_end_round: 0 }),
      element_wake_times: Number(pkt.element_wake_times) || 0,
    });
    return;
  }
  f.recRounds.push({
    fight_list: cloneJson(pkt.fight_list || []),
    enter_list: cloneJson(pkt.enter_list || []),
    stand_list: cloneJson(pkt.stand_list || []),
    remove_stand_list: cloneJson(pkt.remove_stand_list || []),
    effect_list: cloneJson(pkt.effect_list || []),
    opp_servant_num: Number(pkt.opp_servant_num) || 0,
    update: cloneJson(pkt.update || []),
    weather: cloneJson(pkt.weather || { start_weather: 0, weather_end_round: 0 }),
    element_wake_times: Number(pkt.element_wake_times) || 0,
  });
}

function saveMiracleRecord(f, resultToc) {
  if (!f || !Array.isArray(f.recRounds) || !f.recRounds.length) return 0;
  if (!S.miracleRecords || typeof S.miracleRecords !== 'object' || Array.isArray(S.miracleRecords)) {
    S.miracleRecords = {};
  }
  const recId = S.nextFightId++;
  S.miracleRecords[recId] = {
    id: recId,
    fightId: Number(f.fightId) || 0,
    copyId: MD.COPY_ID,
    ts: nowSec(),
    rivalName: (f.rival && f.rival.role_name) || '',
    rivalRank: (f.rival && Number(f.rival.rank)) || 0,
    units: cloneJson(f.recUnits || []),
    rounds: cloneJson(f.recRounds || []),
    resultToc: cloneJson(resultToc),
  };
  const keys = Object.keys(S.miracleRecords).map(Number).filter(n => n > 0).sort((a, b) => a - b);
  while (keys.length > MAX_RECORDS) {
    const drop = keys.shift();
    delete S.miracleRecords[drop];
  }
  return recId;
}

function deliverTitleMails(conn, s) {
  const LETTER = require('./letter');
  const score = Math.max(0, Math.floor(Number(s.battleScore) || 0));
  const claimed = new Set((s.claimedTitles || []).map(Number));
  let sentCount = 0;
  for (let tid = 2; tid <= 10; tid++) {
    const t = MD.titleById(tid);
    const goods = MD.TITLE_REWARDS[tid];
    if (!t || !goods || !goods.length) continue;
    if (score >= t.needScore && !claimed.has(tid)) {
      claimed.add(tid);
      s.claimedTitles.push(tid);
      const rec = LETTER.insertLetter({
        code: LETTER_CODE_TITLE,
        title: [],
        sender: SENDER_MIRACLE,
        text: [S.roleName || '御灵士', t.name],
        goods,
      });
      if (rec) {
        sentCount++;
        log(`[miracle] 爵位晋升邮件 CfgLetter[3] → ${t.name}(id=${tid}) letter=${rec.id}`);
      }
    }
  }
  if (sentCount > 0 && conn) LETTER.pushLight(conn);
  return sentCount;
}

function nowSec() { return Math.floor(Date.now() / 1000); }
function todayKey(d) {
  const t = d || new Date();
  const y = t.getFullYear();
  const m = String(t.getMonth() + 1).padStart(2, '0');
  const day = String(t.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function todayMidnightSec(d) {
  const t = d || new Date();
  return Math.floor(new Date(t.getFullYear(), t.getMonth(), t.getDate(), 0, 0, 0).getTime() / 1000);
}

function isMiracleUnlocked() {
  try {
    return L.buildOpenFunctions().includes(5);
  } catch (e) {
    return !!S.gmAllFunctions;
  }
}

function isMainMapLocked() {
  return !!(S.mapState && S.mapState.locked && Array.isArray(S.mapState.use_team_ids) && S.mapState.use_team_ids.length > 0);
}

// 惰性初始化与规整 S.miracleState
function st() {
  if (!S.miracleState || typeof S.miracleState !== 'object') {
    S.miracleState = {
      seasonId: 1,
      seasonStartDay: todayKey(),
      seasonEndTime: todayMidnightSec() + MD.SEASON_SEC,
      battleScore: 0,
      claimedTitles: [],
      times: MD.DAILY_TIMES,
      timesDay: todayKey(),
      lastRefreshMs: 0,
      refreshSalt: 0,
      rivals: [],
      totalBattles: 0,
      totalWins: 0,
      maxTitleId: 1,
      lastSeasonScore: 0,
      lastSeasonRank: 0,
      lastSeasonBoard: [],
    };
  }
  const s = S.miracleState;
  if (!Number.isFinite(Number(s.seasonId)) || Number(s.seasonId) < 1) s.seasonId = 1;
  if (!Number.isFinite(Number(s.seasonEndTime)) || Number(s.seasonEndTime) <= 0) {
    s.seasonStartDay = todayKey();
    s.seasonEndTime = todayMidnightSec() + MD.SEASON_SEC;
  }
  if (!Number.isFinite(Number(s.battleScore)) || Number(s.battleScore) < 0) s.battleScore = 0;
  if (!Array.isArray(s.claimedTitles)) s.claimedTitles = [];
  if (!Array.isArray(s.rivals)) s.rivals = [];
  if (!Number.isFinite(Number(s.times)) || Number(s.times) < 0) s.times = MD.DAILY_TIMES;
  if (!Number.isFinite(Number(s.lastRefreshMs))) s.lastRefreshMs = 0;
  if (!Number.isFinite(Number(s.refreshSalt))) s.refreshSalt = 0;
  if (!Number.isFinite(Number(s.totalBattles))) s.totalBattles = 0;
  if (!Number.isFinite(Number(s.totalWins))) s.totalWins = 0;
  if (!Number.isFinite(Number(s.maxTitleId)) || Number(s.maxTitleId) < 1) s.maxTitleId = 1;
  if (!Number.isFinite(Number(s.lastSeasonScore))) s.lastSeasonScore = 0;
  if (!Number.isFinite(Number(s.lastSeasonRank))) s.lastSeasonRank = 0;
  if (!Array.isArray(s.lastSeasonBoard)) s.lastSeasonBoard = [];
  return s;
}

// 跨日补次 + 跨季追赶（保证下发 end_day 恒严格大于当前时间，防客户端 loopTime D8 刷包）
function ensureDailyAndSeason(opts) {
  const s = st();
  let dirty = false;
  let seasonMailed = false;
  const now = (opts && Number(opts.nowSec)) || nowSec();
  const day = todayKey(new Date(now * 1000));

  if (s.timesDay !== day) {
    s.timesDay = day;
    s.times = Math.max(Number(s.times) || 0, MD.DAILY_TIMES);
    dirty = true;
  }

  let guard = 0;
  while (now >= Number(s.seasonEndTime) && guard < 36) {
    guard++;
    const endedSeason = s.seasonId;
    if (s.battleScore > 0) {
      const { bots, playerRank } = MD.rankListWithPlayer(endedSeason, s.battleScore);
      s.lastSeasonScore = s.battleScore;
      s.lastSeasonRank = playerRank;
      s.lastSeasonBoard = bots.map(b => ({
        botIdx: b.botIdx,
        roleId: b.roleId,
        roleName: b.roleName,
        baseRank: b.baseRank,
        score: b.score,
        title: b.title,
        tier: b.tier,
        leadType: b.leadType,
        leadSkin: b.leadSkin,
        leadStar: b.leadStar,
        leadLevel: b.leadLevel,
      }));
      const goods = MD.rankRewardOf(playerRank);
      if (playerRank >= 1 && playerRank <= 100 && goods.length) {
        const LETTER = require('./letter');
        const rec = LETTER.insertLetter({
          code: LETTER_CODE_SEASON,
          title: [],
          sender: SENDER_MIRACLE,
          text: [String(playerRank)],
          goods,
        });
        if (rec) {
          seasonMailed = true;
          log(`[miracle] 赛季 #${endedSeason} 结算邮件 CfgLetter[94] 排名=#${playerRank} letter=${rec.id}`);
        }
      }
    }
    s.battleScore = 0;
    s.claimedTitles = [];
    s.rivals = [];
    s.refreshSalt = 0;
    s.seasonId += 1;
    s.seasonEndTime = Number(s.seasonEndTime) + MD.SEASON_SEC;
    s.seasonStartDay = todayKey(new Date((s.seasonEndTime - MD.SEASON_SEC) * 1000));
    dirty = true;
  }
  if (Number(s.seasonEndTime) <= now) {
    s.seasonEndTime = todayMidnightSec(new Date(now * 1000)) + MD.SEASON_SEC;
    dirty = true;
  }

  if (!Array.isArray(s.rivals) || s.rivals.length < MD.RIVAL_COUNT) {
    s.rivals = MD.pickRivals(s.seasonId, s.battleScore, s.refreshSalt);
    dirty = true;
  }
  if (dirty && !(opts && opts.noSave)) saveState();
  if (seasonMailed && opts && opts.conn) {
    try { require('./letter').pushLight(opts.conn); } catch (e) { /* 忽略 */ }
  }
  return s;
}

function onLogin(conn) {
  if (!S.miracleState) return; // 未开启/未触碰演武的新老档零打扰
  ensureDailyAndSeason({ conn });
}

function forceSeasonSettle(conn) {
  const s = st();
  s.seasonEndTime = nowSec() - 1;
  ensureDailyAndSeason({ conn });
  if (conn && isMiracleUnlocked()) pushInfo(conn);
  return s;
}

function botProfile(roleId) {
  const rid = Number(roleId) || 0;
  if (rid < MD.BOT_ID_BASE || rid >= MD.BOT_ID_BASE + MD.BOT_COUNT) return null;
  const s = ensureDailyAndSeason({ noSave: true });
  const curBots = MD.buildSeasonBots(s.seasonId);
  const bot = curBots.find(b => b.roleId === rid)
    || (Array.isArray(s.lastSeasonBoard) && s.lastSeasonBoard.find(b => Number(b.roleId) === rid))
    || null;
  if (!bot) return null;
  const now = nowSec();
  const idx = Number(bot.botIdx) || (rid - MD.BOT_ID_BASE);
  const leadLv = Number(bot.leadLevel) || 20;
  return {
    role_id: Number(bot.roleId),
    role_name: String(bot.roleName || ''),
    role_level: Math.min(100, Math.max(20, Math.round(leadLv * 0.95) + 5)),
    login_time: now - 1800,
    offline_time: 600 + ((idx * 7919) % 43200),
    is_online: (idx % 3 === 0) ? 1 : 0,
    titles: [0, 0],
    intro: '',
    type: Number(bot.leadType) || 1331003,
    star: Number(bot.leadStar) || 3,
    level: leadLv,
    prosperity: 0,
    dorm_lv: Math.min(3, Math.max(1, Math.ceil((Number(bot.tier) || 1) / 2))),
    medals: [],
    avatar: { use: 1, face: 1, head: 0, skin: Number(bot.leadSkin) || 133100301, border: 0, costume: [] },
    extra: [],
  };
}

// 统一排行榜构建出口（rank.js RANK_ARENA_CUR/LAST 与主面板/奖励页 100% 同源）
function buildRankBoard(rankId) {
  const s = ensureDailyAndSeason({ noSave: true });
  const isLast = Number(rankId) === 2;
  if (isLast) {
    const bots = (Array.isArray(s.lastSeasonBoard) && s.lastSeasonBoard.length)
      ? s.lastSeasonBoard
      : MD.buildSeasonBots(Math.max(1, s.seasonId - 1));
    return {
      seasonId: Math.max(1, s.seasonId - 1),
      myScore: s.lastSeasonScore || 0,
      myRank: s.lastSeasonRank || 0,
      bots,
    };
  }
  const { bots, playerRank, botLiveRank } = MD.rankListWithPlayer(s.seasonId, s.battleScore);
  return {
    seasonId: s.seasonId,
    myScore: s.battleScore,
    myRank: playerRank,
    bots,
    botLiveRank,
  };
}

function buildInfoToc(conn) {
  const s = ensureDailyAndSeason({ conn });
  const { playerRank } = MD.rankListWithPlayer(s.seasonId, s.battleScore);
  const activeFightId = (S.miracleFight && !S.miracleFight.over) ? Number(S.miracleFight.fightId) || 0 : 0;
  return {
    rival_list: (s.rivals || []).map(MD.rivalWireOf),
    battle_score: Math.floor(Number(s.battleScore) || 0),
    title: MD.titleIdOfScore(s.battleScore),
    miracle_score: Math.floor(Number(L.getScore(MD.SCORE_MIRACLE_COIN)) || 0),
    times: Math.floor(Number(s.times) || 0),
    end_day: Math.floor(Number(s.seasonEndTime) || (nowSec() + MD.SEASON_SEC)),
    fight_id: activeFightId,
    rank: playerRank,
  };
}

function pushInfo(conn) {
  if (!conn || !conn.sendToc) return;
  conn.sendToc('m_miracle_battle_info_toc', buildInfoToc(conn));
}

function attackTeamId() {
  const sel = S.collabState && S.collabState.selTeam && Number(S.collabState.selTeam[MD.COPY_TYPE]);
  return (sel && sel > 0 && S.formations[sel]) ? sel : 1;
}

// ---- 战斗单位与 wire-id 映射 ----
function bidAllocOf(f) {
  if (!f.bidAlloc) f.bidAlloc = FC.newBidAllocator();
  return f.bidAlloc;
}
function bidOfAlly(unit, f) {
  if (unit.bid && FC.isWireBid(unit.bid)) return unit.bid;
  unit.bid = bidAllocOf(f).next(0);
  return unit.bid;
}
function bidOfEnemy(unit, f) {
  if (unit.bid && FC.isWireBid(unit.bid)) return unit.bid;
  unit.bid = bidAllocOf(f).next(1);
  return unit.bid;
}
const bidOfUnit = u => (u && u.bid != null) ? u.bid : (u ? u.id : 0);

// 构造 AI 敌方单位（按段位对称叠加属性比例、真实圣器词条、阵型加成、羁绊与有效技能）
function mkBotUnit(spec, idx, tile, lineup, slotIdx) {
  const lv = Math.max(1, Number(spec.level) || 15);
  const star = Math.max(2, Math.min(5, Number(spec.star) || 3));
  const baseAttrs = FC.calcAttrs(spec.type, lv, null, 0, {}, FC.stepOfStar(star));
  const extraPct = Number(spec.extraPct) || 0;
  const attrs = {};
  for (const k of Object.keys(baseAttrs)) {
    attrs[k] = Math.max(1, Math.round(baseAttrs[k] * (1 + extraPct)));
  }

  const fakeGoods = spec.relicId > 0 ? [{ id: 1, type_id: Number(spec.relicId) }] : [];
  const rb = spec.relicId > 0 ? RD.relicBonusOf({ relic_gid: 1 }, fakeGoods) : RD.relicBonusOf({}, []);
  if (rb.phyAtkMul) attrs.phy_atk = Math.round(attrs.phy_atk * (1 + rb.phyAtkMul));
  if (rb.magAtkMul) attrs.mag_atk = Math.round(attrs.mag_atk * (1 + rb.magAtkMul));
  if (rb.speedMul) attrs.speed = Math.round(attrs.speed * (1 + rb.speedMul));
  const rarityColor = Math.floor(Number(spec.type) / 10000) % 10;
  const defOk = !rb.rOnly || rarityColor <= 2;
  if (defOk && rb.defPct) attrs.phy_def = Math.round(attrs.phy_def * (1 + rb.defPct));
  if (defOk && rb.mdefPct) attrs.mag_def = Math.round(attrs.mag_def * (1 + rb.mdefPct));

  const eff = LD.effectOfSlot(lineup || 1, slotIdx || 1) || { dmg: 0, selfMit: 0, teamMit: 0, dodge: 0 };
  const skillIds = (Array.isArray(spec.skills) && spec.skills.length)
    ? spec.skills.slice()
    : MD.pickBotSkills(spec.type, lv, spec.tier || 3);
  const skills = skillIds.map(sid => ({ id: sid, pp: (FC.skillCfg(sid) || {}).pp || 30 }));
  const maxHp = attrs.hp;
  const unit = {
    id: BOT_UNIT_ID_BASE + idx,
    type: spec.type,
    nature: FC.natureOf(spec.type),
    level: lv,
    star,
    skin: Number(spec.skin_id) || (spec.type * 100 + 1),
    side: 1,
    pos: tile.slice(),
    slotIdx: slotIdx || 1,
    hp: maxHp,
    maxHp,
    shield: 0,
    attrs,
    skills,
    usingIds: skillIds,
    feeling: Math.max(0, Number(spec.feeling) || 0),
    dmgMul: (eff.dmg || 0) + (Number(spec.dmgMul) || 0) + (rb.dmgMul || 0),
    selfMit: (eff.selfMit || 0) + (Number(spec.selfMit) || 0),
    teamMit: eff.teamMit || 0,
    dodge: eff.dodge || 0,
    critLv: rb.critLv || 0,
    critMul: rb.critMul || 0,
    critMit: rb.critMit || 0,
    immuneCrit: !!rb.immuneCrit,
    natMul: rb.natMul || {},
    weekMul: rb.weekMul || 0,
    relicHurtByWeek: rb.onHurtByWeek || null,
    relicDeathSave: rb.deathSaveChance > 0 ? { chance: rb.deathSaveChance, feature: rb.deathSaveFeature } : null,
    relicLowHpHeal: rb.lowHpHeal || null,
    relicDodgeBonus: rb.dodgeBonus || 0,
    relicHitBonus: rb.hitBonus || 0,
    relicMisc: {
      openShield: rb.openShieldPct || 0,
      takenMit: rb.takenMit || 0,
      hurtMitChance: rb.hurtMitChance || null,
      stackDmgPerHurt: rb.stackDmgPerHurt || null,
      randomDmgRange: rb.randomDmgRange || null,
      repeatSkillDmg: rb.repeatSkillDmg || null,
      fearChance: rb.fearChance || 0, fearFeature: rb.fearFeature || 0,
      priorityChance: rb.priorityChance || 0,
      weatherSummon: rb.weatherSummon || null,
      onKillRandomAtk: rb.onKillRandomAtk || 0,
      roundRandomStatOrHeal: !!rb.roundRandomStatOrHeal,
      foeTakenDmgUp: rb.foeTakenDmgUp || 0,
      allyDmgUp: rb.allyDmgUp || 0,
      breakBarrier: !!rb.breakBarrier,
      noResistDamage: !!rb.noResistDamage,
      sameNatureWeek: !!rb.sameNatureWeek,
      excl: rb.excl || null,
      swapDef: rb.swapDef || null,
      danmakuDmgMul: rb.danmakuDmgMul || 0,
      assistHitBonus: rb.assistHitBonus || 0,
      physSingleSplash: rb.physSingleSplash || 0,
    },
    relicCure: rb.cureOnce || null,
    relicDeathGuard: rb.deathGuardPct || 0,
    relicStartStarfish: rb.startStarfish || 0,
    relicDmg: {
      general: rb.dmgMul || 0,
      sound: rb.soundDmgMul || 0, aoe: rb.aoeDmgMul || 0, singlePhy: rb.singlePhyMul || 0,
      lifesteal: rb.lifesteal || 0, weekTakenMit: rb.weekTakenMit || 0,
      roundSelfDamage: rb.roundSelfDamage || 0, vsPositiveStats: !!rb.vsPositiveStats,
      natureDmgMul: rb.natureDmgMul || {}, takenNatureMit: rb.takenNatureMit || {},
      hurtRandomStatUp: rb.hurtRandomStatUp || 0,
    },
    talent: FC.talentOf(spec.type),
    relicId: Number(spec.relicId) || 0,
  };
  FC.initUnitBattleState(unit);
  if (rb.openShieldPct) unit.shield = Math.round(maxHp * rb.openShieldPct);
  if (rb.critLv) {
    unit.statLevels[111] = (unit.statLevels[111] || 0) + rb.critLv;
    unit.crit_hit_lv = unit.statLevels[111];
  }
  return unit;
}

function buildStandList(f) {
  if (!f || !Array.isArray(f.benchIds) || !f.benchIds.length) return [];
  return f.benchIds.map((sid, i) => {
    const b = S.servants.find(x => x.id === Number(sid));
    if (!b) return null;
    return {
      id: Number(sid),
      type: b.type,
      name: L.servantDisplayName(b),
      skin_id: Number(b.skin_id) || (Number(b.type) * 100 + 1),
      brief_pos: MF.briefPosOf(4 + i),
    };
  }).filter(Boolean);
}

// 阵亡主力替补上位（三百零八：必须在发包前完成，防 gridDic 判空误报；当回合设 enteringRound 防 targeting 崩）
function substituteAllyBench(f, roundEffects) {
  if (!f || !Array.isArray(f.benchIds) || !f.benchIds.length) return false;
  f.pendingEnters = f.pendingEnters || [];
  f.standRemovals = f.standRemovals || [];
  f.wireUnits = f.wireUnits || [];
  let moved = false;
  const entered = [];
  for (let i = 0; i < (f.allies || []).length; i++) {
    const dead = f.allies[i];
    if (!dead || dead.hp > 0) continue;
    const bi = f.benchIds.findIndex(id => S.servants.some(x => x.id === Number(id)));
    if (bi < 0) break;
    const bid0 = f.benchIds.splice(bi, 1)[0];
    const b = S.servants.find(x => x.id === Number(bid0));
    if (!b) continue;
    const eff = dead.slotEff || { dmg: 0, selfMit: 0, teamMit: 0, dodge: 0 };
    const sub = MF.mkAllyUnit(b, dead.pos, eff, f.teamId || 1);
    sub.fieldPos = dead.fieldPos;
    sub.slotEff = eff;
    sub.enteringRound = f.round;
    const wireBid = bidOfAlly(sub, f);
    f.wireUnits.push(dead, sub);
    f.allAllies.push(sub);
    f.allies[i] = sub;
    f.standRemovals.push(Number(b.id));
    f.pendingEnters.push(MF.fightServantOf(sub.id, sub.type, sub.nature, MF.briefPosOf(dead.pos), {
      usingIds: usingSkillsOf(b), learnedIds: b.learned_skills, level: sub.level,
      energyPoints: b.energy_points || null, overstep: b.overstep || 0,
      coreBonus: MF.allyEquipBonusOf(b, f.teamId || 1), lineupEff: eff, ally: true,
      name: L.servantDisplayName(b),
      star: EV.normStar(b.star),
      skin: Number(b.skin_id) || 0,
      attrsOverride: sub.attrs,
      statLevels: sub.statLevels, buffs: sub.buffs,
      talent: sub.talent, relicId: sub.relicId,
      shield: sub.shield || 0,
      element: sub.element,
      bid: wireBid,
    }));
    entered.push(sub);
    moved = true;
  }
  if (entered.length && Array.isArray(roundEffects)) {
    const fx = FC.settleBattleStartTalents((f.allies || []).concat(f.enemies || []), f);
    if (fx.length) roundEffects.push(...fx);
  }
  return moved;
}

function substituteEnemyBench(f, roundEffects) {
  if (!f || !Array.isArray(f.enemyBench) || !f.enemyBench.length) return false;
  f.pendingEnters = f.pendingEnters || [];
  f.wireUnits = f.wireUnits || [];
  let moved = false;
  const entered = [];
  for (let i = 0; i < (f.enemies || []).length; i++) {
    const dead = f.enemies[i];
    if (!dead || dead.hp > 0) continue;
    if (!f.enemyBench.length) break;
    const spec = f.enemyBench.shift();
    const idx = f.enemyIdxNext++;
    const sub = mkBotUnit(spec, idx, dead.pos, f.rival.lineup || 1, dead.slotIdx || (i + 1));
    sub.enteringRound = f.round;
    const wireBid = bidOfEnemy(sub, f);
    f.wireUnits.push(dead, sub);
    f.allEnemies.push(sub);
    f.enemies[i] = sub;
    f.pendingEnters.push(MF.fightServantOf(sub.id, sub.type, sub.nature, MF.briefPosOf(dead.pos), {
      level: sub.level, hpOverride: sub.maxHp, attrsOverride: sub.attrs,
      usingIds: sub.usingIds, skin: sub.skin,
      statLevels: sub.statLevels, buffs: sub.buffs,
      talent: sub.talent, relicId: sub.relicId,
      shield: sub.shield || 0,
      bid: wireBid,
    }));
    entered.push(sub);
    moved = true;
  }
  if (entered.length && Array.isArray(roundEffects)) {
    const fx = FC.settleBattleStartTalents((f.allies || []).concat(f.enemies || []), f);
    if (fx.length) roundEffects.push(...fx);
  }
  return moved;
}

function pushRound(conn, f, fightList, updates, roundEffects, extraEnterList) {
  // 天气到期重置
  if (f.weather && f.weather.start_weather > 0 && f.weather.weather_end_round > 0 && f.round > f.weather.weather_end_round) {
    f.weather = { start_weather: 0, weather_end_round: 0 };
  }
  const wireMap = {};
  (f.wireUnits || []).concat(f.allies || [], f.enemies || [], f.allAllies || [], f.allEnemies || []).forEach(u => {
    if (u) wireMap[u.id] = bidOfUnit(u);
  });
  const toWire = n => (wireMap[n] != null ? wireMap[n] : n);
  const wireEffects = (roundEffects || [])
    .filter(e => !FC.isZeroAttrChange(e))
    .map(e => FC.sanitizeEffectTargets(e))
    .map(e => Object.assign({}, e, {
      atk_servant_id: toWire(e.atk_servant_id),
      src_servant_id: toWire(e.src_servant_id),
      tar_servant_ids: (e.tar_servant_ids || []).map(toWire),
      change_value: Number(e.change_type) === 300041 ? (e.change_value || []).map(toWire) : e.change_value,
    }));

  const enterList = (extraEnterList || []).slice();
  if (f.pendingEnters && f.pendingEnters.length) {
    enterList.push(...f.pendingEnters.splice(0, f.pendingEnters.length));
  }
  const removeStands = (f.standRemovals && f.standRemovals.length)
    ? f.standRemovals.splice(0, f.standRemovals.length)
    : [];
  const oppAlive = (f.enemies || []).filter(e => e && e.hp > 0).length + (Array.isArray(f.enemyBench) ? f.enemyBench.length : 0);

  const pkt = {
    fight_id: f.fightId,
    fight_type: 0,
    fight_round: f.round,
    round_start: f.round === 1 ? 1 : 0,
    fight_list: fightList || [],
    enter_list: enterList,
    summon_List: [],
    stand_list: buildStandList(f),
    remove_stand_list: removeStands,
    effect_list: wireEffects,
    opp_servant_num: oppAlive,
    update: (updates || []).map(u => Object.assign({}, u, { id: toWire(u.id) })),
    weather: f.weather || { start_weather: 0, weather_end_round: 0 },
    spec_type: '',
    spec_value: [],
    update_attr_list: [],
    element_wake_times: MF.elementWakeTimesOf(f),
    select_time: nowSec() + 30,
  };
  conn.sendToc('m_fight_servant_fight_toc', pkt);
  recordRound(f, pkt);
  return pkt;
}

// 结算整场演武（normal win/lose 或 give_up 均统一收口，全程进 batchWrites 合并落盘）
function settleBattle(conn, f, win, reason) {
  f.over = 1;
  const s = ensureDailyAndSeason({ noSave: true });
  const { playerRank: rankBefore } = MD.rankListWithPlayer(s.seasonId, s.battleScore);

  // 计算我方 6 人（出场+未上场替补）剩余总 HP 比例
  let curHpSum = 0;
  let maxHpSum = 0;
  for (const a of (f.allAllies || [])) {
    if (!a) continue;
    curHpSum += Math.max(0, Number(a.hp) || 0);
    maxHpSum += Math.max(1, Number(a.maxHp) || 1);
  }
  for (const sid of (f.benchIds || [])) {
    const b = S.servants.find(x => x.id === Number(sid));
    if (!b) continue;
    const hpEst = Math.max(1, Number(b.max_hp || (b.attr && b.attr.max_hp)) || 1000);
    curHpSum += hpEst;
    maxHpSum += hpEst;
  }
  const allyHpRatio = maxHpSum > 0 ? (curHpSum / maxHpSum) : 0;

  const rivalAll = (f.rival.field || []).concat(f.rival.bench || []);
  const rivalAvgLv = rivalAll.length
    ? rivalAll.reduce((acc, x) => acc + (Number(x.level) || 15), 0) / rivalAll.length
    : 15;

  const rw = MD.calcBattleRewards({
    win: !!win,
    myRank: rankBefore,
    rivalRank: f.rival.rank,
    allyHpRatio,
    rivalAvgLv,
  });

  // 参与结算的我方誓灵（出场过 + 仍在替补位，按 id 去重）
  const participantIds = [];
  const seenP = new Set();
  for (const a of (f.allAllies || [])) {
    if (a && !seenP.has(Number(a.id))) { seenP.add(Number(a.id)); participantIds.push(Number(a.id)); }
  }
  for (const sid of (f.benchIds || [])) {
    if (!seenP.has(Number(sid))) { seenP.add(Number(sid)); participantIds.push(Number(sid)); }
  }

  const mvpRows = FS.buildRows(f.mvpStats, f.allAllies || [], S.servants);
  const mvpId = win ? (FS.pickMvp(mvpRows) || (participantIds[0] || 0)) : 0;

  const servantExp = [];
  const servantChanges = [];
  let bankOverflowTotal = 0;
  let bankDepositedTotal = 0;
  const killCount = (f.allEnemies || []).filter(e => e && e.hp <= 0).length;

  batchWrites(() => {
    // 1. 演武积分 & 计数 & 最高爵位
    s.battleScore = Math.max(0, Math.floor(Number(s.battleScore) || 0) + rw.addScore);
    s.totalBattles = (Number(s.totalBattles) || 0) + 1;
    if (win) s.totalWins = (Number(s.totalWins) || 0) + 1;
    const newTitleId = MD.titleIdOfScore(s.battleScore);
    if (newTitleId > s.maxTitleId) s.maxTitleId = newTitleId;

    // 2. 演武铸币（score 1）
    L.addScore(conn, MD.SCORE_MIRACLE_COIN, rw.addCoin);

    // 3. 誓灵经验（MVP 1.2×；满级溢出 100% 转化率存时光银行，受 bankCap 封顶）
    for (const sid of participantIds) {
      const b = S.servants.find(x => x.id === sid);
      if (!b) continue;
      const gain = (win && sid === mvpId) ? Math.round(rw.baseExp * 1.2) : rw.baseExp;
      const res = TRAIN.applyServantExp(b, gain);
      servantExp.push({ id: sid, val: res.gained, type: (win && sid === mvpId) ? 1 : 0 });
      if (res.gained > 0) {
        servantChanges.push({ servant_id: sid, key: 1, val: res.exp });
        if (res.level !== res.oldLevel) servantChanges.push({ servant_id: sid, key: 2, val: res.level });
      }
      if (res.overflow > 0) {
        bankOverflowTotal += res.overflow;
        bankDepositedTotal += DORM.bankDeposit(res.overflow, { rate: 1 });
      }
    }

    // 4. 爵位晋升邮件（CfgLetter[3]）+ 刷新下一批 5 名对手 + 存档录像（LRU 5）+ 清会话
    deliverTitleMails(conn, s);
    s.refreshSalt = (Number(s.refreshSalt) || 0) + 1;
    s.rivals = MD.pickRivals(s.seasonId, s.battleScore, s.refreshSalt);
    S.miracleFight = null;

    // 5. 推送结算包（31000000 仅作展示壳绝不入包，31000001 同步展示所获铸币）
    const itemReward = [];
    if (rw.addScore > 0) itemReward.push({ type: MD.ITEM_MIRACLE_SCORE, num: rw.addScore });
    if (rw.addCoin > 0) itemReward.push({ type: MD.ITEM_MIRACLE_COIN, num: rw.addCoin });

    const resultToc = {
      fight_id: f.fightId,
      copy_id: MD.COPY_ID,
      result: win ? 1 : 0,
      mvp: mvpId,
      star: [],
      gold: 0,
      silver: 0,
      role_exp: 0,
      servant_reward: [],
      item_reward: itemReward,
      servant_exp: servantExp,
      kill_num: killCount,
      mvp_stats: mvpRows,
      score: s.battleScore,
      add_score: rw.addScore,
      replace_list: [],
    };
    f.resultToc = resultToc;

    const recId = saveMiracleRecord(f, resultToc);
    saveState();
    if (recId > 0) {
      conn.sendToc('m_fight_record_notify_toc', { record_id: recId });
    }

    if (reason === 'give_up') {
      // 放弃顺序：先 m_fight_result_toc 再 m_fight_give_up_toc，避免结算页首帧读 nil 闪空
      conn.sendToc('m_fight_result_toc', resultToc);
      conn.sendToc('m_fight_give_up_toc', { fight_id: f.fightId });
    } else {
      conn.sendToc('m_fight_result_toc', resultToc);
      conn.sendToc('m_fight_scene_result_toc', { fight_id: f.fightId, result: win ? 1 : 0 });
    }
    if (servantChanges.length) L.pushServantChanges(conn, servantChanges);
  });

  // 生态联动：日常/周常 cond=8（与 collabMiracle 严格隔离防双计）+ 活动事件 + 18 条演武成就实时推送
  try { require('./activity').advanceMissions(conn, { miracle: 1 }); } catch (e) { /* 忽略 */ }
  try { require('./act_extra').actEvent(conn, 'miracle', 1, null); } catch (e) { /* 忽略 */ }
  try { require('./achievement').pushUpdates(conn); } catch (e) { /* 忽略 */ }

  log(`[miracle] 结算 fight=${f.fightId} ${win ? '胜' : '负'}(${reason}) 对手=${f.rival.role_name}#${f.rival.rank}`
    + ` 积分+${rw.addScore}→${s.battleScore} 铸币+${rw.addCoin}`
    + (bankOverflowTotal ? ` 时光银行溢出${bankOverflowTotal}入账${bankDepositedTotal}` : ''));
}

// 判定该 fightId 是否属于当前演武战斗会话
function isMyFight(fightId) {
  const f = S.miracleFight;
  if (!f) return false;
  if (fightId && Number(fightId) !== Number(f.fightId)) return false;
  return true;
}

// ---- 协议处理器 ----
const handlers = {
  // type=0 开面板/刷数据；type=1 关面板（仅回 common_reply，严禁重推 info_toc 触发已关面板重绘）
  m_miracle_battle_info_tos(conn, obj) {
    const type = Number(obj && obj.type) || 0;
    if (type === 1) {
      conn.sendToc('m_common_reply_toc', { proto_id: 0 });
      return;
    }
    if (!isMiracleUnlocked()) {
      conn.sendToc('m_common_tips_toc', { code: MD.ERR.NOT_OPEN, str: [] });
      return;
    }
    pushInfo(conn);
  },

  // 手动刷新 5 名对手（3 秒冷却，CD 内回官方 307001 + 剩余秒数）
  m_miracle_battle_refresh_tos(conn) {
    if (!isMiracleUnlocked()) {
      conn.sendToc('m_common_tips_toc', { code: MD.ERR.NOT_OPEN, str: [] });
      return;
    }
    const s = ensureDailyAndSeason({ noSave: true });
    const nowMs = Date.now();
    const elapsed = nowMs - (Number(s.lastRefreshMs) || 0);
    if (elapsed >= 0 && elapsed < MD.REFRESH_CD_MS) {
      const remainSec = Math.max(1, Math.ceil((MD.REFRESH_CD_MS - elapsed) / 1000));
      conn.sendToc('m_common_tips_toc', { code: MD.ERR.REFRESH_CD, str: [String(remainSec)] });
      return;
    }
    s.lastRefreshMs = nowMs;
    s.refreshSalt = (Number(s.refreshSalt) || 0) + 1;
    s.rivals = MD.pickRivals(s.seasonId, s.battleScore, s.refreshSalt);
    saveState();
    pushInfo(conn);
    log(`[miracle] 刷新对手 salt=${s.refreshSalt} → [${s.rivals.map(r => `${r.role_name}#${r.rank}`).join(', ')}]`);
  },

  // 发起挑战（index 为 1-based 下标）
  m_miracle_battle_fight_tos(conn, obj) {
    if (!isMiracleUnlocked()) {
      conn.sendToc('m_common_tips_toc', { code: MD.ERR.NOT_OPEN, str: [] });
      return;
    }
    if (isMainMapLocked()) {
      conn.sendToc('m_common_tips_toc', { code: MD.ERR.MAIN_LOCKED, str: [] });
      return;
    }
    if (S.miracleFight && !S.miracleFight.over) {
      if (!MF.fightOwnerStale(S.miracleFight)) {
        conn.sendToc('m_common_tips_toc', { code: MD.ERR.FIGHT_UNFINISHED, str: [] });
        return;
      }
      // 旧连接已断开导致残留的未开始/半途会话，允许覆盖重建
      S.miracleFight = null;
    }
    const s = ensureDailyAndSeason({ noSave: true });
    if ((Number(s.times) || 0) <= 0) {
      conn.sendToc('m_common_tips_toc', { code: MD.ERR.NO_TIMES, str: [] });
      return;
    }
    const idx = Number(obj && obj.index) || 0;
    const rival = (idx >= 1 && idx <= s.rivals.length) ? s.rivals[idx - 1] : null;
    if (!rival || !Array.isArray(rival.field) || !rival.field.length) {
      conn.sendToc('m_common_tips_toc', { code: MD.ERR.NO_TEAM, str: [] });
      return;
    }

    const teamId = attackTeamId();
    const form = S.formations[teamId] || S.formations[1] || {};
    const fieldIds = normSlots(form.field).filter(id => id > 0 && S.servants.some(x => x.id === Number(id)));
    if (!fieldIds.length) {
      conn.sendToc('m_common_tips_toc', { code: MD.ERR.NO_TEAM, str: [] });
      return;
    }
    const fieldSet = new Set(fieldIds.map(Number));
    const benchIds = normSlots(form.bench)
      .filter(id => id > 0 && !fieldSet.has(Number(id)) && S.servants.some(x => x.id === Number(id)));

    // 规则第 5 条：进战即扣次，先落盘再回包
    s.times = Math.max(0, (Number(s.times) || 0) - 1);
    const fightId = S.nextFightId++;
    const lineup = Number(form.lineup) || 1;
    const positions = (Array.isArray(form.positions) && form.positions.length >= 3)
      ? form.positions.slice()
      : (LD.LINEUP_POS[lineup] || [1, 3, 5]).slice();

    S.miracleFight = {
      fightId,
      copyId: MD.COPY_ID,
      ownerConn: conn,
      teamId,
      lineup,
      positions,
      fieldIds,
      benchIds,
      rival: JSON.parse(JSON.stringify(rival)),
      started: false,
      over: 0,
      round: 0,
      allies: [],
      allAllies: [],
      enemies: [],
      allEnemies: [],
      enemyBench: [],
      enemyIdxNext: 0,
      wireUnits: [],
      pendingEnters: [],
      standRemovals: [],
      weather: { start_weather: 0, weather_end_round: 0 },
      mvpStats: FS.newStats(),
      elementUsed: false,
      bidAlloc: FC.newBidAllocator(),
      recUnits: [],
      recRounds: [],
    };
    saveState();

    conn.sendToc('m_miracle_battle_fight_toc', { fight_id: fightId });
    log(`[miracle] 开战 fight=${fightId} team=${teamId}(${fieldIds.length}+${benchIds.length}) vs ${rival.role_name}#${rival.rank}(${rival.field.length}+${rival.bench.length}) 余次=${s.times}`);
  },

  // 共享战斗协议 1：start（仅认 S.miracleFight，否则显式委托 tower → dream → map_fight）
  m_fight_servant_start_tos(conn, obj) {
    const fightId = Number(obj && obj.fight_id) || 0;
    if (!isMyFight(fightId)) {
      return require('./tower').handlers.m_fight_servant_start_tos(conn, obj);
    }
    const f = S.miracleFight;
    if (f.ownerConn && f.ownerConn !== conn) {
      if (!MF.fightOwnerStale(f)) {
        log(`[miracle] 拒绝跨连接 start fight=${f.fightId}`);
        conn.sendToc('m_common_reply_toc', { proto_id: 0 });
        return;
      }
      log(`[miracle] 跨连接 start 接管 fight=${f.fightId}`);
    }
    f.ownerConn = conn;
    // start 幂等（二百八十六）：已开战或已终局一律拒绝重复 start
    if (f.started || f.over) {
      log(`[miracle] 忽略重复 start fight=${f.fightId} started=${f.started} over=${f.over}`);
      conn.sendToc('m_common_reply_toc', { proto_id: 0 });
      return;
    }
    f.started = true;
    f.round = 1;

    const enterList = [];
    // 我方首发 1..3
    f.fieldIds.forEach((sid, i) => {
      const b = S.servants.find(x => x.id === Number(sid));
      if (!b) return;
      const posSlot = f.positions[i] || (i + 1);
      const tile = MF.TILE_OF_POS[posSlot] || MF.TILE_OF_POS[i + 1];
      const eff = LD.effectOfSlot(f.lineup, posSlot) || { dmg: 0, selfMit: 0, teamMit: 0, dodge: 0 };
      const unit = MF.mkAllyUnit(b, tile, eff, f.teamId);
      unit.fieldPos = posSlot;
      unit.slotEff = eff;
      const wireBid = bidOfAlly(unit, f);
      f.allies.push(unit);
      f.allAllies.push(unit);
      enterList.push(MF.fightServantOf(b.id, b.type, unit.nature, MF.briefPosOf(posSlot), {
        usingIds: usingSkillsOf(b), learnedIds: b.learned_skills, level: unit.level,
        energyPoints: b.energy_points || null, overstep: b.overstep || 0,
        coreBonus: MF.allyEquipBonusOf(b, f.teamId), lineupEff: eff, ally: true,
        name: L.servantDisplayName(b),
        star: EV.normStar(b.star),
        skin: Number(b.skin_id) || 0,
        attrsOverride: unit.attrs,
        statLevels: unit.statLevels, buffs: unit.buffs,
        talent: unit.talent, relicId: unit.relicId,
        shield: unit.shield || 0,
        element: unit.element,
        bid: wireBid,
      }));
    });

    // 敌方首发 1..3 + 替补入 enemyBench
    const enemySlots = (LD.LINEUP_POS[f.rival.lineup] || [1, 3, 5]).slice();
    const enemyFieldSpecs = (f.rival.field || []).slice(0, 3);
    f.enemyBench = (f.rival.field || []).slice(3).concat(f.rival.bench || []).map(x => Object.assign({}, x));
    enemyFieldSpecs.forEach((spec, i) => {
      const slotIdx = enemySlots[i] || (i + 1);
      const tile = ENEMY_TILES[slotIdx] || ENEMY_TILES[i + 1];
      const unit = mkBotUnit(spec, f.enemyIdxNext++, tile, f.rival.lineup || 1, slotIdx);
      const wireBid = bidOfEnemy(unit, f);
      f.enemies.push(unit);
      f.allEnemies.push(unit);
      enterList.push(MF.fightServantOf(unit.id, unit.type, unit.nature, MF.briefPosOf(tile), {
        level: unit.level, hpOverride: unit.maxHp, attrsOverride: unit.attrs,
        usingIds: unit.usingIds, skin: unit.skin,
        statLevels: unit.statLevels, buffs: unit.buffs,
        talent: unit.talent, relicId: unit.relicId,
        shield: unit.shield || 0,
        bid: wireBid,
      }));
    });

    f.wireUnits = f.allies.concat(f.enemies);

    // 入场天赋/天气/圣器必须在 enter_list 构建之后执行（防双份属性增量）
    const startFx = FC.settleBattleStartTalents(f.allies.concat(f.enemies), f);

    conn.sendToc('m_fight_servant_start_toc', { fight_id: f.fightId, side: 0, batch: 1, batch_num: 1 });
    pushRound(conn, f, [], [], startFx, enterList);
    log(`[miracle] 进场 fight=${f.fightId} 我方 ${f.allies.length}(+${f.benchIds.length}替补) vs 敌方 ${f.enemies.length}(+${f.enemyBench.length}替补)`);
  },

  // 共享战斗协议 2：select（仅认 S.miracleFight，否则显式委托 tower → dream → map_fight）
  m_fight_skill_select_tos(conn, obj) {
    const fightId = Number(obj && obj.fight_id) || 0;
    if (!isMyFight(fightId)) {
      return require('./tower').handlers.m_fight_skill_select_tos(conn, obj);
    }
    const f = S.miracleFight;
    if (!f.started) {
      conn.sendToc('m_fight_skill_select_toc', { err_code: 1 });
      return;
    }
    if (f.ownerConn && f.ownerConn !== conn) {
      if (!MF.fightOwnerStale(f)) {
        log(`[miracle] 拒绝跨连接 select fight=${f.fightId}`);
        conn.sendToc('m_fight_skill_select_toc', { err_code: 1 });
        return;
      }
      log(`[miracle] 跨连接 select 接管 fight=${f.fightId}`);
    }
    f.ownerConn = conn;
    conn.sendToc('m_fight_skill_select_toc', { err_code: 0 });
    if (f.over) return;

    f.round++;
    FC.validateBattleState(f, f.allies.concat(f.enemies));

    // targeting pool：排除登场当回合替补（二百九十）
    const enteringIds = new Set(
      f.allies.concat(f.enemies).filter(u => u && u.enteringRound === f.round).map(u => u.id)
    );
    const units = f.allies.concat(f.enemies).filter(u => u && !enteringIds.has(u.id));
    const mvpHpBegin = {};
    units.forEach(u => { if (u) mvpHpBegin[u.id] = u.hp; });
    const mvpRoundLog = [];

    const fightList = [];
    const updates = [];
    const roundEffects = [];
    let actIndex = 0;

    // 元素唤醒推进与激活（我方仍可在自动战中触发元素唤醒）
    MF.tickElementStates(f, roundEffects);
    if (obj && Number(obj.element_id) > 0) {
      MF.activateElement(f, units, Number(obj.element_id), roundEffects);
    }

    // 回合初天赋（effect_phase=8；R107 修正原 2 参调用传齐 round/actIndex/battleState）
    const startRoundFx = FC.settleRoundStartTalents(units, f.round || 1, actIndex, f);
    if (startRoundFx.length) roundEffects.push(...startRoundFx);

    const aliveSide = side => units.filter(u => u && u.side === side && u.hp > 0);
    const wireOf = id => bidOfUnit(units.find(u => u.id === id) || (f.wireUnits || []).find(u => u && u.id === id) || { bid: id });

    // R107：午（22050）与青龙（23270）入场补播；完成后按最新存活敌方重建 f.selMap
    actIndex = FC.runPendingEntranceCasts({
      units, battleState: f, actIndex, fightList, roundEffects,
      bidOfUnit: u => (u && u.bid != null ? u.bid : wireOf(u && u.id)),
      onWeatherChange: w => { f.weather = w; },
      onAfterAction: (u, qcfg, _qTargets, qres, idx) => {
        const elHealed = (u.side === 0 && !(qres && qres.skillFailed))
          ? MF.applyElementSupport(u, qcfg, units, roundEffects, idx)
          : [];
        const mvpRes = elHealed.length ? qres.concat(elHealed) : qres;
        FS.accumulateResults(f.mvpStats, u, mvpRes, units);
        mvpRoundLog.push({ actor: u, results: mvpRes });
      },
      onLog: (label, u, qcfg) => log(`[miracle] ${label}天赋补播：${u.id} 释放 ${qcfg.id}（第${f.round}回合）`),
    });

    // 敌方意图预演（保持 depth0，在入场补播后按最新存活敌方重建）
    f.selMap = {};
    (f.enemies || []).filter(e => e && e.hp > 0 && !enteringIds.has(e.id)).forEach(e => {
      const ch = FC.aiChoose(e, units, f);
      if (ch && ch.main) f.selMap[e.id] = ch.main.id;
    });

    FC.applySkillPriorities(units, f, {});
    const actors = FC.sortActors(units, f, {});
    actors.forEach(a => { if (a && a.skillLockRound && a.skillLockRound < f.round) { a.skillLock = null; a.skillLockRound = 0; } });

    for (let ai = 0; ai < actors.length; ai++) {
      const actor = actors[ai];
      if (!actor || actor.hp <= 0) continue;
      if (aliveSide(0).length === 0 || aliveSide(1).length === 0) break;

      const canAct = FC.checkUnitCanAct(actor, units, actIndex, f);
      if (canAct.effects && canAct.effects.length) roundEffects.push(...canAct.effects);
      if (!canAct.canAct) continue;

      let choice = FC.autoChoose(actor, units, {
        allyCtx: actor.side === 0 ? SC.aiCtxOf() : null,
        battleState: f,
        advanceCycle: actor.side === 0,
      });
      if (!choice) continue;

      if (actor.skillLock && actor.skillLockRound === f.round && actor.skillLock.includes(choice.skillId)) {
        const alt = (actor.skills || []).find(s => s.pp > 0 && !actor.skillLock.includes(s.id));
        if (alt) choice = { skillId: alt.id, main: choice.main };
      }

      const cfg = FC.skillCfg(choice.skillId);
      if (!cfg) continue;

      if (!actor.usedSkillsRound || actor.usedSkillsRound !== f.round) {
        actor.usedSkillsRound = f.round;
        actor.usedSkillsThisRound = [];
      }
      if (!actor.usedSkillsThisRound.includes(cfg.id)) actor.usedSkillsThisRound.push(cfg.id);

      const friendEff = FC.isFriendEff(cfg.effType);
      let targets;
      if ((cfg.healPct && !(cfg.power > 0)) || friendEff) {
        targets = FC.targetsOfEff(cfg.effType, actor.side, units, choice.main, actor, cfg.id);
      } else {
        targets = FC.targetsOfEff(cfg.effType, actor.side, units, choice.main, actor, cfg.id).filter(t => t.side !== actor.side);
      }
      if (!targets.length) targets = friendEff ? [actor] : (choice.main ? [choice.main] : aliveSide(actor.side === 0 ? 1 : 0).slice(0, 1));
      if (!targets.length) continue;

      const effects = FC.settleSkill(actor, cfg, targets, units, null, actIndex, f);
      if (effects.wakeEffects && effects.wakeEffects.length) roundEffects.push(...FC.flattenEffects(effects.wakeEffects));
      const skillEffs = FC.applySkillEffects(actor, cfg, targets, units, actIndex, f, effects);
      FC.applyExclusiveCastEffects(actor, cfg, targets, effects, {
        units, effects: roundEffects, phase: ((actIndex || 0) * 100) + 4,
        curWeather: (f.weather && f.weather.start_weather) || 0, bst: f,
      });
      if (effects.weatherChange) f.weather = effects.weatherChange;
      if (skillEffs.length) roundEffects.push(...skillEffs);

      const talentEffs = FC.checkTalentsAfterSkill(actor, cfg, targets, effects, units, actIndex, f);
      if (talentEffs.length) roundEffects.push(...talentEffs);

      // R76①：元素唤醒辅助技置于 checkTalentsAfterSkill 之后，走 roundEffects AFTER_SKILL src_type=5，返回明细仅用于 MVP 归因
      const elHealed = (actor.side === 0 && !(effects && effects.skillFailed))
        ? MF.applyElementSupport(actor, cfg, units, roundEffects, actIndex)
        : [];
      const mvpResults = elHealed.length ? effects.concat(elHealed) : effects;
      FS.accumulateResults(f.mvpStats, actor, mvpResults, units);
      mvpRoundLog.push({ actor, results: mvpResults });

      const sk = (actor.skills || []).find(s => s.id === choice.skillId);
      if (sk && sk.pp > 0) {
        sk.pp -= 1;
        updates.push({ type: 1, id: actor.id, id2: choice.skillId, val: sk.pp, vals: [] });
      }
      fightList.push({
        atk_id: bidOfUnit(actor),
        skill_id: choice.skillId,
        index: actIndex,
        power_point: sk ? sk.pp : 0,
        effect_list: effects.map(e => ({
          type: 0,
          target: wireOf(e.target),
          hurt: e.hurt,
          final_hp: e.final_hp,
          shield_hurt: Number(e.shield_hurt) || 0,
          final_shield: Number(e.final_shield) || 0,
          element_shield_hurt: 0,
          final_element_shield: 0,
          extra: e.extra,
        })),
        result: (effects && effects.skillFailed) ? (effects.failResult || 7) : 0,
      });
      actIndex++;
      FC.applyLureReorder(actors, ai);
    }

    // 回合末异常伤害/衰减 & MVP HP 差分收口
    const endTicks = FC.settleRoundEndTicks(units, f);
    if (endTicks.length) roundEffects.push(...endTicks);
    FS.settleRoundDiff(f.mvpStats, units, mvpHpBegin, mvpRoundLog);

    const aliveAllyField = () => (f.allies || []).filter(a => a && a.hp > 0);
    const aliveEnemyField = () => (f.enemies || []).filter(e => e && e.hp > 0);
    const hasAllyBench = () => Array.isArray(f.benchIds) && f.benchIds.some(id => S.servants.some(x => x.id === Number(id)));
    const hasEnemyBench = () => Array.isArray(f.enemyBench) && f.enemyBench.length > 0;

    let enemiesAllDead = aliveEnemyField().length === 0 && !hasEnemyBench();
    let alliesAllDead = aliveAllyField().length === 0 && !hasAllyBench();

    // 替补上位：本回合发包前把阵亡空位顶上（三百零八，防止客户端 gridDic 判空误报网络问题）
    if (!alliesAllDead && !enemiesAllDead) {
      if (hasEnemyBench() && (f.enemies || []).some(e => e && e.hp <= 0)) {
        substituteEnemyBench(f, roundEffects);
      }
      if (hasAllyBench() && (f.allies || []).some(a => a && a.hp <= 0)) {
        substituteAllyBench(f, roundEffects);
      }
      alliesAllDead = aliveAllyField().length === 0;
      enemiesAllDead = aliveEnemyField().length === 0;
    }

    pushRound(conn, f, fightList, updates, roundEffects);

    if (enemiesAllDead && !alliesAllDead) {
      settleBattle(conn, f, true, 'wipe_enemy');
      return;
    }
    if (alliesAllDead) {
      settleBattle(conn, f, false, 'wipe_ally');
      return;
    }
    if (f.round >= FIGHT_MAX_ROUND) {
      const aCur = (f.allies || []).reduce((s0, u) => s0 + Math.max(0, u.hp), 0);
      const aMax = Math.max(1, (f.allies || []).reduce((s0, u) => s0 + Math.max(1, u.maxHp), 0));
      const eCur = (f.enemies || []).reduce((s0, u) => s0 + Math.max(0, u.hp), 0);
      const eMax = Math.max(1, (f.enemies || []).reduce((s0, u) => s0 + Math.max(1, u.maxHp), 0));
      settleBattle(conn, f, (aCur / aMax) >= (eCur / eMax), 'round_limit');
    }
  },

  // 共享战斗协议 3：give_up（仅认 S.miracleFight，否则显式委托 map_fight）
  m_fight_give_up_tos(conn, obj) {
    const fightId = Number(obj && obj.fight_id) || 0;
    if (!isMyFight(fightId)) {
      return MF.handlers.m_fight_give_up_tos(conn, obj);
    }
    const f = S.miracleFight;
    if (f.over) {
      conn.sendToc('m_fight_give_up_toc', { fight_id: f.fightId });
      return;
    }
    settleBattle(conn, f, false, 'give_up');
  },
};

module.exports = {
  st,
  ensureDailyAndSeason,
  onLogin,
  forceSeasonSettle,
  recordOf,
  botProfile,
  buildRankBoard,
  buildInfoToc,
  pushInfo,
  isMiracleUnlocked,
  attackTeamId,
  mkBotUnit,
  handlers,
};
