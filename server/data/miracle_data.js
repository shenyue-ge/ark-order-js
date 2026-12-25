'use strict';
// 神迹演武（MiraclesBattle）核心配置与确定性人机对手生成引擎（纯数据层）。
//
// 官方配置真相源（真机 bc64 Config/CfgMiraclesBattle.lua + CfgErrorCode.lua）：
//   · COPY_ID = 4001001（CfgCopy[4001001]）、DEFEND_ID = 560（组 15 TYPE_GROUP_MIRACLE）、COPY_TYPE = 4
//   · 11 档爵位分数线（1 乡绅 0 .. 11 国王 10750 MAX）
//   · 9 档爵位晋升奖励（CfgMiraclesBattle.instructionArr[2]，演武铸币 31000001 + 回响之契 31000028）
//   · 4 档赛季排名奖励（CfgMiraclesBattle.rankRewards：1 / 2-3 / 4-20 / 21-100）
//   · 单机已拍板口径：每日 0 点恢复 10 次（纯服务端零客户端补丁）、手刷 CD 3 秒、16 天赛季、
//     胜场 200~320 分 / 负场不扣分、演武铸币 胜 120 / 负 50、满级溢出经验 100% 转化率入时光银行。
const ST = require('./servant_types');
const ES = require('./enemy_skin');
const SD = require('./skill_data');
const FC = require('./fight_core');
const RD = require('./relic_data');
const CONTRIB_NAMES = require('./contributor_names');

const COPY_ID = 4001001;
const DEFEND_ID = 560;
const COPY_TYPE = 4;

const DAILY_TIMES = 10;
const REFRESH_CD_MS = 3000;
const SEASON_DAYS = 16;
const SEASON_SEC = SEASON_DAYS * 86400;
const RIVAL_COUNT = 5;
const BOT_COUNT = 100;
const BOT_ID_BASE = 9200001; // 避开真实 roleId、誓灵 90000xxx 与通用排行 NPC 9100001+i

const ITEM_MIRACLE_SCORE = 31000000; // 演武积分（form=2 纯展示壳，严禁入 grantGoods）
const ITEM_MIRACLE_COIN = 31000001;  // 演武铸币（CfgScoreItem → score 1）
const ITEM_ECHO = 31000028;          // 回响之契（CfgScoreItem → score 28）
const ITEM_WARGOD_BORDER = 41200000; // 武神头像框
const ITEM_WARGOD_TITLE = 25001306;  // 武神称号盒（→ titleID 306）
const SCORE_MIRACLE_COIN = 1;

const ERR = {
  REFRESH_CD: 307001,       // 唔喵，~str秒后才可以继续刷新
  NOT_OPEN: 307002,         // 唔喵，功能还没开启
  NO_TIMES: 311001,         // 挑战次数用完了
  NO_TEAM: 311002,          // 挑战的队伍不存在
  FIGHT_UNFINISHED: 311003, // 上一场还没打完，不能再连续挑战
  MAIN_LOCKED: 311004,      // 当前仍有其他队伍还在剧情战斗中
};

// 真机 CfgMiraclesBattle.battleTitleArr（11 档）
const TITLES = [
  { id: 1, needScore: 0, name: '乡绅' },
  { id: 2, needScore: 500, name: '骑士' },
  { id: 3, needScore: 1000, name: '男爵' },
  { id: 4, needScore: 2000, name: '伯爵' },
  { id: 5, needScore: 3000, name: '宫廷伯爵' },
  { id: 6, needScore: 4000, name: '公爵' },
  { id: 7, needScore: 5250, name: '大公' },
  { id: 8, needScore: 6500, name: '亲王' },
  { id: 9, needScore: 7750, name: '选帝侯' },
  { id: 10, needScore: 9250, name: '国王' },
  { id: 11, needScore: 10750, name: '国王' },
];

// 真机 CfgMiraclesBattle.instructionArr[2] 爵位晋升邮件奖励（2..10 档，共 15,000 铸币 + 850 回响之契）
const TITLE_REWARDS = {
  2: [{ id: ITEM_MIRACLE_COIN, val: 500 }, { id: ITEM_ECHO, val: 50 }],
  3: [{ id: ITEM_MIRACLE_COIN, val: 500 }, { id: ITEM_ECHO, val: 50 }],
  4: [{ id: ITEM_MIRACLE_COIN, val: 1000 }, { id: ITEM_ECHO, val: 50 }],
  5: [{ id: ITEM_MIRACLE_COIN, val: 1000 }, { id: ITEM_ECHO, val: 50 }],
  6: [{ id: ITEM_MIRACLE_COIN, val: 2000 }, { id: ITEM_ECHO, val: 100 }],
  7: [{ id: ITEM_MIRACLE_COIN, val: 2000 }, { id: ITEM_ECHO, val: 100 }],
  8: [{ id: ITEM_MIRACLE_COIN, val: 2500 }, { id: ITEM_ECHO, val: 100 }],
  9: [{ id: ITEM_MIRACLE_COIN, val: 2500 }, { id: ITEM_ECHO, val: 100 }],
  10: [{ id: ITEM_MIRACLE_COIN, val: 3000 }, { id: ITEM_ECHO, val: 200 }],
};

// 真机 CfgMiraclesBattle.rankRewards（4 档赛季排名邮件奖励）
const RANK_REWARDS = [
  { highRank: 1, lowRank: 1, goods: [{ id: ITEM_ECHO, val: 200 }, { id: ITEM_WARGOD_BORDER, val: 1 }, { id: ITEM_WARGOD_TITLE, val: 1 }] },
  { highRank: 2, lowRank: 3, goods: [{ id: ITEM_ECHO, val: 200 }, { id: ITEM_WARGOD_BORDER, val: 1 }] },
  { highRank: 4, lowRank: 20, goods: [{ id: ITEM_ECHO, val: 150 }] },
  { highRank: 21, lowRank: 100, goods: [{ id: ITEM_ECHO, val: 100 }] },
];

function titleOfScore(score) {
  const s = Math.max(0, Math.floor(Number(score) || 0));
  for (let i = TITLES.length - 1; i >= 0; i--) {
    if (s >= TITLES[i].needScore) return TITLES[i];
  }
  return TITLES[0];
}
function titleIdOfScore(score) {
  return titleOfScore(score).id;
}
function titleById(id) {
  return TITLES.find(t => t.id === Number(id)) || TITLES[0];
}
function rankRewardOf(rank) {
  const r = Number(rank) || 0;
  if (r <= 0) return null;
  for (const tier of RANK_REWARDS) {
    if (r >= tier.highRank && r <= tier.lowRank) return tier.goods.map(g => ({ id: g.id, val: g.val }));
  }
  return null;
}

// ---- 确定性伪随机（mulberry32）----
function hashStr(str) {
  let h = 2166136261 >>> 0;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function prng(seed) {
  let a = (typeof seed === 'number' ? seed : hashStr(seed)) >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- 合法可出战誓灵池（排除 ARTLESS 无 Spine 与 6 只敌方伪誓灵；复用 servant_types 单一真相源）----
const ARTLESS_SET = ST.ARTLESS_SERVANT_TYPE_SET; // 蛟(1521014) / 乌列尔(1144022) / 阿努比斯(1636003)
const MAGIC_ARROWS = new Set(Object.values(FC.MAGIC_ARROW || {}));

const PLAYABLE_POOL = ST.VALID_SERVANT_TYPE_LIST.filter(t => {
  if (!ST.isObtainableServantType(t)) return false;
  if (ARTLESS_SET.has(t)) return false;
  if (!ES.SKIN_CFG || !ES.SKIN_CFG.types || !(ES.SKIN_CFG.types[t] || ES.SKIN_CFG.types[String(t)])) return false;
  const book = SD.SERVANT_SKILLBOOK && (SD.SERVANT_SKILLBOOK[t] || SD.SERVANT_SKILLBOOK[String(t)]);
  return Array.isArray(book) && book.length > 0;
});

function colorOfType(t) {
  return Math.floor(Number(t) / 10000) % 10; // 1=N 2=R 3=SR 4=UR
}
function natureOfType(t) {
  return FC.natureOf(t); // 1水 2火 3风 4土 5光 6暗 8虚无
}

// ---- 100+ 不重复虚拟御灵士昵称池（复用贡献者名单 + 扩充风格化昵称）----
const EXTRA_BOT_NAMES = [
  '星海观测者', '白羽巡礼', '阿斯加德行者', '晨曦守望', '月下独酌',
  '霜降千夜', '青岚剑影', '赤焰裁决', '银匙旅人', '高天原风铃',
  '奥林匹斯诗篇', '九霄云客', '黄金罗盘', '虚空星图', '碧波涟漪',
  '岚风回响', '冥河渡鸦', '晨星之誓', '琥珀时光', '绯红礼赞',
  '北境哨兵', '微光指引', '苍穹织梦', '雪夜提灯', '星梯攀登者',
  '绯樱落尽', '幽谷听泉', '古籍译者', '永昼司仪', '雷鸣之翼',
  '砂海孤舟', '圣域巡查', '凛冬协奏', '流云清风', '苍蓝彼岸',
  '暮光颂歌', '日轮祭司', '寒月霜华', '玄冰秘境', '曜石守护',
  '翠微山客', '雾隐行迹', '星辰契约', '天穹画师', '镜湖倒影',
  '风雪夜归', '绯月咏叹', '白银骑士团', '灵契守密人', '神殿书吏',
  '逐风少年', '烟雨江南', '星落如雨', '孤帆远影', '清宵月明',
  '浮生若梦', '青灯古卷', '落霞孤鹜', '寒江独钓', '长风破浪',
  '碎星辰', '听雪楼', '半夏微凉', '南风知意', '北冥有鱼',
  '山海皆可平', '云端漫步', '初雪未霁', '流萤微芒', '浅斟低唱',
  '溯流光', '渡忘川', '观沧海', '揽明月', '听松风',
  '霜叶红于', '碧玉簪', '青衫磊落', '白露为霜', '沧澜剑歌',
];
const BOT_NAMES = (() => {
  const seen = new Set();
  const out = [];
  for (const n of [].concat(CONTRIB_NAMES, EXTRA_BOT_NAMES)) {
    const s = String(n || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
})();

// ---- 12 套主题配队模板 ----
const THEMES = [
  { id: 0, name: '骤雨法潮', natures: [1], lineup: 1, weatherRelic: 11002002 },
  { id: 1, name: '灼炎爆发', natures: [2], lineup: 5, weatherRelic: 11002001 },
  { id: 2, name: '疾风先手', natures: [3], lineup: 3, weatherRelic: 11002003 },
  { id: 3, name: '沙暴铁壁', natures: [4], lineup: 2, weatherRelic: 11002004 },
  { id: 4, name: '圣光续航', natures: [5], lineup: 4, weatherRelic: 0 },
  { id: 5, name: '暗影侵蚀', natures: [6], lineup: 5, weatherRelic: 0 },
  { id: 6, name: '水风连携', natures: [1, 3], lineup: 1, weatherRelic: 11002002 },
  { id: 7, name: '火土重装', natures: [2, 4], lineup: 2, weatherRelic: 11002001 },
  { id: 8, name: '光暗交锋', natures: [5, 6], lineup: 5, weatherRelic: 0 },
  { id: 9, name: '风火速攻', natures: [3, 2], lineup: 3, weatherRelic: 11002003 },
  { id: 10, name: '均衡主力', natures: [1, 2, 3, 4, 5, 6], lineup: 1, weatherRelic: 0 },
  { id: 11, name: '星辉混编', natures: [1, 2, 3, 4, 5, 6, 8], lineup: 4, weatherRelic: 0 },
];

// 实核存在的紫/金圣器池（全部在 RD.RELIC_CORE_TYPES 内）
const PURPLE_RELICS = [10000003, 10001003, 10002003, 11000003, 12000003, 12001003, 12002003, 13000003, 13001003, 13002003]
  .filter(id => RD.isRelicType(id));
const GOLD_RELICS = [10000004, 10001004, 10002004, 11000004, 11001004, 12000004, 12001004, 12002004, 12003002, 12004002, 13000004, 13001004, 13002004]
  .filter(id => RD.isRelicType(id));

// ---- 6 档梯队参数 ----
function tierSpecOfRank(rank) {
  if (rank <= 3)  return { tier: 6, lvMin: 100, lvMax: 100, fieldN: 3, benchN: 3, colors: [4],       extraPct: 0.28, feeling: 100, dmgMul: 0.10, selfMit: 0.08, relicTier: 'gold' };
  if (rank <= 20) return { tier: 5, lvMin: 88,  lvMax: 98,  fieldN: 3, benchN: 3, colors: [4, 3],    extraPct: 0.22, feeling: 85,  dmgMul: 0.06, selfMit: 0.05, relicTier: 'gold' };
  if (rank <= 40) return { tier: 4, lvMin: 72,  lvMax: 85,  fieldN: 3, benchN: 3, colors: [4, 3],    extraPct: 0.16, feeling: 65,  dmgMul: 0.03, selfMit: 0.03, relicTier: 'gold' };
  if (rank <= 65) return { tier: 3, lvMin: 55,  lvMax: 70,  fieldN: 3, benchN: 3, colors: [3, 4],    extraPct: 0.10, feeling: 40,  dmgMul: 0,    selfMit: 0,    relicTier: 'purple' };
  if (rank <= 85) return { tier: 2, lvMin: 32,  lvMax: 50,  fieldN: 3, benchN: 2, colors: [2, 3],    extraPct: 0.05, feeling: 20,  dmgMul: 0,    selfMit: 0,    relicTier: 'purple' };
  return                 { tier: 1, lvMin: 15,  lvMax: 30,  fieldN: 3, benchN: 1, colors: [1, 2, 3], extraPct: 0,    feeling: 0,   dmgMul: 0,    selfMit: 0,    relicTier: 'none' };
}

// 按排名位置计算 100 名 AI 的稳态积分曲线（降序，覆盖 11 档爵位）
function botScoreOfRank(rank, rnd) {
  const jitter = Math.floor(rnd() * 40);
  if (rank === 1)  return 11550 + jitter;
  if (rank <= 3)   return 10850 + (3 - rank) * 280 + jitter;
  if (rank <= 10)  return 8300 + Math.round(((10 - rank) / 7) * 2100) + jitter;
  if (rank <= 20)  return 6550 + Math.round(((20 - rank) / 10) * 1550) + jitter;
  if (rank <= 40)  return 4100 + Math.round(((40 - rank) / 20) * 2250) + jitter;
  if (rank <= 65)  return 2050 + Math.round(((65 - rank) / 25) * 1900) + jitter;
  if (rank <= 85)  return 560  + Math.round(((85 - rank) / 20) * 1350) + jitter;
  return 80 + Math.round(((100 - rank) / 15) * 410) + Math.floor(rnd() * 15);
}

// 为 AI 誓灵挑选 3 个有效实战技能（优先 2 个高威本系攻击技 + 1 个高价值辅助/天气/治疗技，杜绝满场魔法箭）
function pickBotSkills(type, level, tier) {
  const book = SD.SERVANT_SKILLBOOK[type] || SD.SERVANT_SKILLBOOK[String(type)] || [];
  const nat = natureOfType(type);
  const unlocked = book
    .filter(e => Number(e.lv) <= level && !MAGIC_ARROWS.has(Number(e.id)))
    .map(e => FC.skillCfg(e.id))
    .filter(Boolean);

  const attacks = [];
  const supports = [];
  for (const sk of unlocked) {
    if (Number(sk.power) > 0 && Number(sk.type) !== 3) {
      const stab = Number(sk.nature) === nat ? 1.35 : 1.0;
      const aoeBonus = FC.isAoeEff && FC.isAoeEff(sk.effType) ? 1.15 : 1.0;
      attacks.push({ id: sk.id, score: (Number(sk.power) || 0) * stab * aoeBonus });
    } else {
      const sScore = (sk.healPct ? 90 : 0) + (sk.weather ? 80 : 0) + (Number(sk.nature) === nat ? 25 : 10) + (Number(sk.pp) || 10);
      supports.push({ id: sk.id, score: sScore });
    }
  }
  attacks.sort((a, b) => b.score - a.score);
  supports.sort((a, b) => b.score - a.score);

  const maxSlots = tier <= 1 ? 2 : 3;
  const picked = [];
  const pushUniq = id => { if (id && !picked.includes(id) && picked.length < maxSlots) picked.push(id); };

  // 先装 2 个最强攻击技，再装 1 个最强辅助技；空缺再顺位补满
  for (let i = 0; i < Math.min(2, attacks.length); i++) pushUniq(attacks[i].id);
  if (supports.length && picked.length < maxSlots) pushUniq(supports[0].id);
  for (const a of attacks) pushUniq(a.id);
  for (const s of supports) pushUniq(s.id);

  if (!picked.length) {
    picked.push(FC.MAGIC_ARROW[nat] || 10018);
  }
  return picked;
}

// 为某名 AI 构造确定性 3+N 防守阵容（字段与实战/brief 100% 同源）
function buildBotTeam(botIndex, rank, seasonId) {
  const rnd = prng(`miracle_team:${seasonId}:${botIndex}:${rank}`);
  const spec = tierSpecOfRank(rank);
  const theme = THEMES[(botIndex + seasonId * 3) % THEMES.length];
  const needTotal = spec.fieldN + spec.benchN;

  // 候选池分层：优先「匹配主题属性 ∧ 匹配段位稀有度」→ 放宽属性 → 全量兜底
  const inThemeAndColor = PLAYABLE_POOL.filter(t => theme.natures.includes(natureOfType(t)) && spec.colors.includes(colorOfType(t)));
  const inColor = PLAYABLE_POOL.filter(t => spec.colors.includes(colorOfType(t)));
  const chosen = [];
  const drawFrom = src => {
    const avail = src.filter(t => !chosen.includes(t));
    while (chosen.length < needTotal && avail.length) {
      const idx = Math.floor(rnd() * avail.length);
      chosen.push(avail.splice(idx, 1)[0]);
    }
  };
  drawFrom(inThemeAndColor);
  drawFrom(inColor);
  drawFrom(PLAYABLE_POOL);

  const mkSpec = (type, slotIdx) => {
    const lvSpan = Math.max(0, spec.lvMax - spec.lvMin);
    const level = spec.lvMin + (lvSpan > 0 ? Math.floor(rnd() * (lvSpan + 1)) : 0);
    const star = ES.enemyStarOfLevel(level);
    const skinId = ES.enemySkinOf(type, level);
    const skills = pickBotSkills(type, level, spec.tier);
    let relicId = 0;
    if (spec.relicTier === 'gold' && GOLD_RELICS.length) {
      if (slotIdx === 0 && theme.weatherRelic && RD.isRelicType(theme.weatherRelic)) relicId = theme.weatherRelic;
      else relicId = GOLD_RELICS[Math.floor(rnd() * GOLD_RELICS.length)];
    } else if (spec.relicTier === 'purple' && PURPLE_RELICS.length) {
      relicId = PURPLE_RELICS[Math.floor(rnd() * PURPLE_RELICS.length)];
    }
    return {
      type,
      level,
      star,
      skin_id: skinId,
      skills,
      relicId,
      extraPct: spec.extraPct,
      feeling: spec.feeling,
      dmgMul: spec.dmgMul,
      selfMit: spec.selfMit,
    };
  };

  const all = chosen.map((t, idx) => mkSpec(t, idx));
  return {
    themeId: theme.id,
    themeName: theme.name,
    lineup: theme.lineup,
    tier: spec.tier,
    field: all.slice(0, spec.fieldN),
    bench: all.slice(spec.fieldN),
  };
}

// 按赛季缓存 100 名 AI 御灵士（确定性、O(1) 复用）
const _seasonBotCache = new Map();
function buildSeasonBots(seasonId) {
  const sid = Math.max(1, Math.floor(Number(seasonId) || 1));
  if (_seasonBotCache.has(sid)) return _seasonBotCache.get(sid);
  const rnd = prng(`miracle_season:${sid}`);
  // 洗牌昵称索引
  const nameIdx = BOT_NAMES.map((_, i) => i);
  for (let i = nameIdx.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const tmp = nameIdx[i]; nameIdx[i] = nameIdx[j]; nameIdx[j] = tmp;
  }
  const bots = [];
  for (let i = 0; i < BOT_COUNT; i++) {
    const rank = i + 1;
    const score = botScoreOfRank(rank, rnd);
    const team = buildBotTeam(i, rank, sid);
    const title = titleIdOfScore(score);
    const lead = team.field[0];
    bots.push({
      botIdx: i,
      roleId: BOT_ID_BASE + i,
      roleName: BOT_NAMES[nameIdx[i % nameIdx.length]],
      baseRank: rank,
      score,
      title,
      tier: team.tier,
      leadType: lead ? lead.type : 1331003,
      leadSkin: lead ? lead.skin_id : 133100301,
      leadStar: lead ? lead.star : 3,
      leadLevel: lead ? lead.level : 20,
      team,
    });
  }
  // 严格按积分降序排好（同分按 botIdx 稳定序）
  bots.sort((a, b) => (b.score - a.score) || (a.botIdx - b.botIdx));
  bots.forEach((b, idx) => { b.baseRank = idx + 1; b.title = titleIdOfScore(b.score); });
  if (_seasonBotCache.size > 4) _seasonBotCache.clear();
  _seasonBotCache.set(sid, bots);
  return bots;
}

// 转成协议 p_servant_battle_brief（客户端 MiraclesBattlePlayerVO.resetPlayerVO 消费）
function briefOfSpec(spec, idx) {
  return {
    id: idx + 1,
    type: spec.type,
    star: spec.star,
    name: '', // 空串 → 客户端自动按 CfgServant 显示原名
    level: spec.level,
    skin_id: spec.skin_id,
  };
}

// 把 bot 转成持久化快照（同时供 p_rival 下发与开战重建敌方单位，保证面板与实战 100% 同源）
function rivalSnapshotOf(bot, liveRank) {
  return {
    roleId: bot.roleId,
    role_name: bot.roleName,
    title: Math.max(1, Math.min(11, titleIdOfScore(bot.score))),
    rank: liveRank,
    score: bot.score,
    tier: bot.tier,
    lineup: bot.team.lineup,
    field: bot.team.field.map(s => Object.assign({}, s)),
    bench: bot.team.bench.map(s => Object.assign({}, s)),
  };
}

function rivalWireOf(snap) {
  return {
    role_name: snap.role_name,
    title: Math.max(1, Math.min(11, Number(snap.title) || 1)),
    rank: Number(snap.rank) || 1,
    field: (snap.field || []).map((s, i) => briefOfSpec(s, i)),
    bench: (snap.bench || []).map((s, i) => briefOfSpec(s, i + 3)),
  };
}

// 计算含玩家在内的实时排名表（玩家与 100 AI 同榜排序，同分玩家优先）
function rankListWithPlayer(seasonId, playerScore) {
  const bots = buildSeasonBots(seasonId);
  const ps = Math.max(0, Math.floor(Number(playerScore) || 0));
  // 找玩家插入位置：所有 score > ps 的 AI 排在玩家前面
  let above = 0;
  for (const b of bots) {
    if (b.score > ps) above++;
  }
  const playerRank = ps > 0 ? (above + 1) : 0; // 0 分记为未上榜（0），与客户端 getSelRankStr("未上榜") 对齐
  const botLiveRank = idx => {
    const r = idx + 1;
    if (playerRank > 0 && r >= playerRank) return r + 1;
    return r;
  };
  return { bots, playerRank, botLiveRank };
}

// 抽取 5 名动态对手（2 上位 + 1 同段 + 2 下位；第 1 名抽 2..15 强敌）
function pickRivals(seasonId, playerScore, refreshSalt) {
  const { bots, playerRank, botLiveRank } = rankListWithPlayer(seasonId, playerScore);
  const rnd = prng(`miracle_pick:${seasonId}:${playerRank}:${refreshSalt || 0}`);
  const effR = playerRank > 0 ? Math.min(BOT_COUNT + 1, playerRank) : (BOT_COUNT + 1);
  const pickedIdx = [];

  const pickInRange = (loRank, hiRank, count) => {
    const lo = Math.max(0, Math.min(BOT_COUNT - 1, loRank - 1));
    const hi = Math.max(lo, Math.min(BOT_COUNT - 1, hiRank - 1));
    const cands = [];
    for (let i = lo; i <= hi; i++) {
      if (!pickedIdx.includes(i)) cands.push(i);
    }
    for (let k = 0; k < count && cands.length; k++) {
      const j = Math.floor(rnd() * cands.length);
      pickedIdx.push(cands.splice(j, 1)[0]);
    }
  };

  if (effR <= 1) {
    pickInRange(1, 15, RIVAL_COUNT);
  } else if (effR >= BOT_COUNT) {
    // 新手/0 分：抽 80..100 区间，确保首战轻松可胜
    pickInRange(80, 90, 2);
    pickInRange(91, 100, 3);
  } else {
    pickInRange(Math.max(1, effR - 18), Math.max(1, effR - 5), 1);
    pickInRange(Math.max(1, effR - 6), Math.max(1, effR - 1), 1);
    pickInRange(Math.max(1, effR - 3), Math.min(BOT_COUNT, effR + 3), 1);
    pickInRange(Math.min(BOT_COUNT, effR + 2), Math.min(BOT_COUNT, effR + 18), 2);
  }
  // 兜底补齐 5 人
  if (pickedIdx.length < RIVAL_COUNT) pickInRange(1, BOT_COUNT, RIVAL_COUNT - pickedIdx.length);

  // 按名次升序（强到弱）展示，符合竞技场观感
  pickedIdx.sort((a, b) => a - b);
  return pickedIdx.slice(0, RIVAL_COUNT).map(i => rivalSnapshotOf(bots[i], botLiveRank(i)));
}

// 单场积分、铸币与誓灵基础经验公式（已拍板口径）
function calcBattleRewards({ win, myRank, rivalRank, allyHpRatio, rivalAvgLv }) {
  const avgLv = Math.max(1, Number(rivalAvgLv) || 15);
  const fullExp = Math.round(avgLv * 18 + 120);
  if (!win) {
    return {
      addScore: 0,
      addCoin: 50,
      baseExp: Math.max(10, Math.round(fullExp * 0.5)),
    };
  }
  const effMy = myRank > 0 ? myRank : (BOT_COUNT + 1);
  const effRival = rivalRank > 0 ? rivalRank : BOT_COUNT;
  const rankDiff = Math.max(0, effMy - effRival);
  const rankBonus = Math.min(60, rankDiff * 4);
  const hpRatio = Math.max(0, Math.min(1, Number(allyHpRatio) || 0));
  const hpBonus = Math.round(hpRatio * 60);
  return {
    addScore: 200 + rankBonus + hpBonus, // 200 ~ 320
    addCoin: 120,
    baseExp: fullExp,
  };
}

module.exports = {
  COPY_ID, DEFEND_ID, COPY_TYPE,
  DAILY_TIMES, REFRESH_CD_MS, SEASON_DAYS, SEASON_SEC, RIVAL_COUNT,
  BOT_COUNT, BOT_ID_BASE,
  ITEM_MIRACLE_SCORE, ITEM_MIRACLE_COIN, ITEM_ECHO, ITEM_WARGOD_BORDER, ITEM_WARGOD_TITLE, SCORE_MIRACLE_COIN,
  ERR, TITLES, TITLE_REWARDS, RANK_REWARDS,
  ARTLESS_SET, PLAYABLE_POOL, BOT_NAMES, THEMES,
  titleOfScore, titleIdOfScore, titleById, rankRewardOf,
  pickBotSkills, buildBotTeam, buildSeasonBots,
  rivalSnapshotOf, rivalWireOf, rankListWithPlayer, pickRivals,
  calcBattleRewards,
};
