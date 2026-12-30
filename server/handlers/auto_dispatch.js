// 协会派遣 · **自律派遣**（tab6 / `m_copy_auto_*` 8 条）
//
// 客户端契约见 `调研-自律派遣.md`；本文件只做协议与状态机，战斗在 `auto_fight.js`（纯逻辑）。
//
// 关键不变量（踩过就炸，别改）：
//  ① 101（CfgDorm.dispatchs[101]）必须出现在 `m_building_crusade_detail_toc.crusade_list` 里，
//     否则客户端 `DormMgr.getDispatchVO(101)` 为 nil → 本文件的 info_toc 灌不进卡片，
//     表现为「卡片空白 + 剩余可自律队列恒 0」。发 101 与注册这 8 条 handler 必须同批上线。
//  ② `m_copy_auto_reward_toc.finish_times` 必须 ≥ 1：客户端结算面板 `results[#results]` 在
//     mopTimes=0 时取 nil 直接崩（DormDispatchSettlementPanel.onOpen 的 else 分支）。
//  ③ `m_copy_auto_result_page_toc.copy_result` 必须**从 1 打包**：客户端首次填充用
//     `copy_result[i-(from-1)]`（相对下标），只有"已存在再刷新"才用绝对下标。
//  ④ 结算必须分页逐条答（`from=to=i`），且一帧连发也不许有状态假设。
//  ⑤ 所有投递型 toc 之后补推 detail（与普通派遣同一个 S0 理由：客户端计数只在 detail 里对账）。
const { S, saveState } = require('../state');
const {
  log, progressOf, pushGoodsUpdate, pushServantChanges, grantGoods,
  pushRoleExpChange, CHANGE_ID_EXP, CHANGE_ID_LEVEL, TRAIN,
} = require('../lib');
const AD = require('../data/auto_dispatch_data');
const AF = require('./auto_fight');

const now = () => Math.floor(Date.now() / 1000);
const N = AD.AUTO_ID;
const autoState = () => (S.dormState && S.dormState.auto) || null;
const setAuto = v => { if (!S.dormState) S.dormState = {}; S.dormState.auto = v; };

function tips(conn, code) { conn.sendToc('m_common_tips_toc', { code }); }
function pushDetail(conn) {
  try { require('./dorm').handlers.m_building_crusade_detail_tos(conn, { bd_id: 3 }); } catch (e) { log('[auto] 补推 detail 失败：' + e.message); }
}

// 背包里 60000175 的总数（可能分散多格）
function ticketNum() {
  let n = 0;
  for (const g of (S.bagGoods || [])) if (Number(g.type_id) === AD.TICKET_ID) n += Number(g.cur_num) || 0;
  return n;
}
// 扣券（跨格），返回受影响条目用于推送
function spendTicket(num) {
  let left = Math.max(0, Math.floor(Number(num) || 0));
  const updated = [], removed = [];
  if (!left) return { updated, removed };
  for (const g of S.bagGoods) {
    if (left <= 0 || Number(g.type_id) !== AD.TICKET_ID) continue;
    const take = Math.min(left, Number(g.cur_num) || 0);
    if (take <= 0) continue;
    g.cur_num -= take;
    left -= take;
    (g.cur_num <= 0 ? removed : updated).push(g);
  }
  if (left !== 0) log(`[auto] 扣券异常：还差 ${left} 张（已校验够数，不应发生）`);
  S.bagGoods = S.bagGoods.filter(g => Number(g.cur_num || 0) > 0);
  return { updated, removed };
}

// 主线下发过 stars=[1,2,3] 的关（map_fight:81），这里用同一判据：BOSS 点在 cleared 里即三星
function isClearedCopy(barrierId) {
  const cfg = require('../data/map_configs').MAP_CONFIGS[barrierId];
  if (!cfg || !cfg.bossPoint) return false;
  const prog = progressOf(barrierId) || {};
  return (prog.cleared || []).map(Number).includes(Number(cfg.bossPoint));
}

// 一次派遣要打几场 = 客户端算体力用的同一张表
function pointsOf(barrierId) {
  return AF.battlePointsOf(barrierId, AD.enemiesCountOf(barrierId));
}
function paidPerRun(teamIds, barrierId) {
  let max = 0;
  for (const t of teamIds) max = Math.max(max, AF.teamCostOf(t));
  return max * pointsOf(barrierId).length;
}

// info_toc 的投影：进行中 is_end=0；时间到（或已算完）is_end=1
function fightingOf(a) {
  if (!a || a.claimed) return [];
  const t = now();
  const ended = Number(a.finished) || t >= Number(a.end_time);
  const remain = ended ? 0 : Math.max(1, Math.ceil((Number(a.end_time) - t) / AD.TIME_PER_RUN));
  return [{
    crusade_id: N,
    barrier_id: Number(a.barrier_id),
    end_time: Number(a.end_time),
    is_end: ended ? 1 : 0,
    remain_times: remain,
  }];
}

// ---- 结果模拟（分块跑，一次 tick 最多 60 ms；[stall] 阈值 250 ms）----
const JOB = { conn: null, a: null, idx: 0, rows: [], done: false, targetTimes: null, aborted: false };
const SERVANT_DISPLAY_BASE = 30000000; // OutCardVO / DormAutoRewardSettlementVO 誓灵展示道具偏移

function sumItems(list) {
  const m = new Map();
  for (const it of list) {
    const k = Number(it.type);
    if (!k) continue;
    m.set(k, (m.get(k) || 0) + Number(it.num || 0));
  }
  return [...m.entries()].map(([type, num]) => ({ type, num })).filter(x => x.num > 0);
}

// 跑「一次」= 副本内全部战斗点（每场满血新队，队伍按 team_ids 轮换）
function simulateRun(a, runIdx) {
  const barrier = Number(a.barrier_id);
  const points = Array.isArray(a.points) && a.points.length ? a.points : pointsOf(a.barrier_id);
  const teamIds = a.team_ids;
  const paid = paidPerRun(teamIds, barrier);
  // D1-A1（R69）：单轮实耗取与预扣同源的 1× maxTeamCost（单队与手动出击完全对等；多队同源惠民），
  // 差额在 finalize() 通过 V.addVit(conn, returnTotal) 实账返还并在结算面板明示。
  const oneRunCost = points.length > 0 ? Math.round(paid / points.length) : 0;
  const grantItems = [];   // 走 vit.grantItemRewards 的常规掉落 + 金币 + 御灵士经验（不含誓灵伪道具）
  const displayItems = []; // 结算面板展示（常规掉落 + 誓灵展示项 30000000+type + 金币 + 经验）
  const droppedServants = [];
  const expMap = new Map();
  let aliveMap = new Map();
  let silver = 0, roleExp = 0, rounds = 0;
  let ranAny = false;
  let win = true;
  let record = null;
  // 成就纯内存聚合（simulateRun 严守不碰存档，由 finalize 一次性落盘）
  const cfg = require('../data/map_configs').MAP_CONFIGS[barrier];
  const bossPoint = Number(cfg && cfg.bossPoint) || 0;
  let killsTotal = 0, maxHit = 0, bossCleared = false, bossTeamId = teamIds[0] || 1;
  const killNature = {};
  const achvChallenge = {};
  const CHALLENGE_MAX_AIDS = new Set([28001, 28016]);

  for (let i = 0; i < points.length; i++) {
    const teamId = teamIds[i % teamIds.length];
    // 录像一律录（失败的那一场才是官方文案里"最后一次派遣失败"的回放），只保留最后一场
    const r = AF.runBattle({ barrierId: barrier, fightId: points[i], teamId, captureRecord: true });
    if (!r) { win = false; break; }
    ranAny = true;
    rounds += r.rounds;
    if (r.win) {
      killsTotal += Number(r.kills) || 0;
      for (const [nat, cnt] of Object.entries(r.killNature || {})) {
        killNature[nat] = (killNature[nat] || 0) + (Number(cnt) || 0);
      }
      if (Number(r.maxHit) > maxHit) maxHit = Number(r.maxHit);
      for (const [aidStr, rawVal] of Object.entries(r.achvChallenge || {})) {
        const aid = Number(aidStr);
        const val = Number(rawVal) || 0;
        if (val <= 0) continue;
        achvChallenge[aid] = CHALLENGE_MAX_AIDS.has(aid)
          ? Math.max(Number(achvChallenge[aid]) || 0, val)
          : (Number(achvChallenge[aid]) || 0) + val;
      }
      if (bossPoint && Number(points[i]) === bossPoint) {
        bossCleared = true;
        bossTeamId = teamId;
      }
      // R68：主线誓灵掉落（独立于 grantItems，防 grantGoods 双发或写入 bagGoods 幽灵）
      const sDrops = AF.rollBarrierServantDrops(barrier, points[i]);
      for (const st of sDrops) {
        droppedServants.push(st);
        displayItems.push({ type: SERVANT_DISPLAY_BASE + st, num: 1 });
      }
    }
    const rw = AF.battleRewards(barrier, points[i], r.kills, r.enemyNature, teamId);
    silver += rw.silver;
    roleExp += rw.roleExp;
    for (const it of rw.items) {
      if (Number(it.num) > 0) {
        const entry = { type: Number(it.type), num: Number(it.num) };
        grantItems.push(entry);
        displayItems.push(entry);
      }
    }
    for (const e of r.servantExp) expMap.set(e.id, (expMap.get(e.id) || 0) + e.gained);
    aliveMap = new Map(r.servantExp.map(e => [e.id, e.alive]));
    if (r.record) record = r.record;
    if (!r.win) { win = false; break; }
  }

  const useVit = ranAny ? oneRunCost : 0;

  // 金币 / 御灵士经验也进 items（结算面板逐条展示，发放走 grantItemRewards 单口）
  const V = require('../data/vit_data');
  if (silver > 0) {
    grantItems.push({ type: V.ITEM_SILVER, num: silver });
    displayItems.push({ type: V.ITEM_SILVER, num: silver });
  }
  if (roleExp > 0) {
    grantItems.push({ type: V.ITEM_ROLE_EXP, num: roleExp });
    displayItems.push({ type: V.ITEM_ROLE_EXP, num: roleExp });
  }

  // 誓灵经验：p_fight_result_servant_exp{id, skin_id, level, is_alive, exp, exp_type}
  // level 用"这一轮之后"的等级（虚拟推进，不写真档；真档在 finalize 一次性 apply）
  const servantsExp = [];
  for (const [id, gained] of expMap) {
    const b = S.servants.find(s => Number(s.id) === Number(id));
    const virt = Object.assign({}, b || {});
    let lv = Number(b && b.level) || 1;
    if (b) {
      const r = TRAIN.applyServantExp(virt, gained);
      lv = Number(r.level) || lv;
    }
    servantsExp.push({
      id: Number(id),
      skin_id: Number((b && b.skin_id) || 0) || (b ? Number(b.type) * 100 + 1 : 0),
      level: lv,
      is_alive: aliveMap.get(id) === false ? 0 : 1,
      exp: Number(gained) || 0,
      exp_type: 0,
    });
  }

  return {
    nth: runIdx + 1,
    use_vit: useVit,
    return_vit: Math.max(0, paid - useVit),
    items: sumItems(displayItems),
    servants_exp: servantsExp,
    // R68：DormDispatchSettlementPanel 按 1-indexed 查 {[1]=胜利,[2]=失败,[3]=中止}，战败必须发 2（禁止发 0）
    is_win: win ? 1 : 2,
    rounds,
    // 以下内部字段不发给客户端
    ran: ranAny && useVit > 0,
    record,
    grantItems: sumItems(grantItems),
    droppedServants,
    achv: { killsTotal, killNature, maxHit, bossCleared, bossTeamId, achvChallenge },
  };
}

function progress(conn, a, left) {
  try { conn.sendToc('m_copy_auto_update_remain_times_toc', { crusade_id: N, times: Math.max(0, left) }); } catch (e) { /* 连接已断 */ }
}

function pump() {
  const job = JOB;
  if (!job.a) return;
  const limit = job.targetTimes != null ? Math.min(Number(job.a.times) || 0, Math.max(0, Number(job.targetTimes) || 0)) : Number(job.a.times) || 0;
  const t0 = Date.now();
  while (!job.done && job.idx < limit && Date.now() - t0 < 60) {
    let row;
    try {
      row = simulateRun(job.a, job.idx);
    } catch (e) {
      log('[auto] 模拟异常终止：' + (e && e.stack || e));
      row = { nth: job.idx + 1, use_vit: 0, return_vit: 0, items: [], grantItems: [], droppedServants: [], servants_exp: [], is_win: 2, rounds: 0, ran: false, record: null, achv: null };
    }
    job.idx++;
    job.rows.push(row);
    if (job.a.is_fail_stop && row.is_win !== 1) job.done = true;
    if (!job.done) progress(job.conn, job.a, limit - job.idx);
  }
  if (!job.done && job.idx < limit) { setImmediate(pump); return; }
  finalize(job);
}

function finalize(job) {
  const conn = job.conn;
  const a = job.a;
  const aborted = !!job.aborted;
  job.a = null; // 立刻释放，避免重入
  job.targetTimes = null;
  job.aborted = false;
  if (!a || a.claimed) return; // 幂等防重入：已领奖不重复发奖/退费
  const rows = job.rows;
  // 极端情况：一次都没跑（首场就崩）也要给客户端一条，否则 mopTimes=0 崩面板；is_win 必须为合法枚举 2/3
  if (!rows.length) rows.push({ nth: 1, use_vit: 0, return_vit: 0, items: [], grantItems: [], droppedServants: [], servants_exp: [], is_win: aborted ? 3 : 2, rounds: 0, ran: false, record: null, achv: null });

  const finished = rows.length;
  const usedVit = rows.reduce((s, r) => s + (Number(r.use_vit) || 0), 0);
  const useTotal = usedVit;
  const returnTotal = Math.max(0, Number(a.paid_vit) - usedVit);
  const displayItems = sumItems(rows.flatMap(r => r.items || []));
  const grantItems = sumItems(rows.flatMap(r => r.grantItems || []));
  const allDroppedTypes = rows.flatMap(r => r.droppedServants || []);
  const lastRow = rows[rows.length - 1];
  const record = lastRow.record || null;
  if (record) {
    record.id = S.nextFightId++;          // 录像 id（m_fight_record_info/msg 用）
    record.fightId = S.nextFightId++;     // 回放用的战斗 id（客户端 CopyMgr.fightID，只要自洽）
    record.copyId = Number(a.barrier_id);  // ⚠️ 必须是真实 barrier_id：客户端靠它加载战斗场景
    record.ts = now();
  }

  // ---- 发奖（唯一出口：grantItemRewards 只发常规掉落+货币+经验，不含誓灵展示项防双发）----
  try {
    if (grantItems.length) require('./vit').grantItemRewards(conn, grantItems, 1);
  } catch (e) { log('[auto] 发奖异常：' + (e && e.stack || e)); }

  // ---- 誓灵经验：按 id 汇总后一次性 apply ----
  const expTotal = new Map();
  for (const r of rows) for (const e of (r.servants_exp || [])) expTotal.set(e.id, (expTotal.get(e.id) || 0) + Number(e.exp || 0));
  const changes = [];
  for (const [id, gained] of expTotal) {
    const b = S.servants.find(s => Number(s.id) === Number(id));
    if (!b || gained <= 0) continue;
    const rr = TRAIN.applyServantExp(b, gained);
    if (rr.overflow > 0) { try { require('./dorm').bankDeposit(rr.overflow); } catch (e) { /* 银行异常不阻塞 */ } }
    changes.push({ servant_id: b.id, key: CHANGE_ID_EXP, val: b.exp });
    if (rr.level !== rr.oldLevel) changes.push({ servant_id: b.id, key: CHANGE_ID_LEVEL, val: b.level });
  }
  if (changes.length) { try { pushServantChanges(conn, changes); } catch (e) { /* 忽略 */ } }
  // 御灵士经验：grantItemRewards 已按 30000001 完成落账并推送 exp_change / levelup(+limit+vit)，不再重复推 exp_change

  // ---- 退费（R68/R69：未跑轮次的扫荡券 + 差额体力 returnTotal 一并实账返还）----
  const refundTicket = Math.max(0, Number(a.times) - finished);
  try {
    if (returnTotal > 0) require('./vit').addVit(conn, returnTotal);
    if (refundTicket > 0) {
      const g = grantGoods(AD.TICKET_ID, refundTicket, conn);
      pushGoodsUpdate(conn, g || [], 3);
    }
  } catch (e) { log('[auto] 退费异常：' + (e && e.stack || e)); }

  // ---- R68 誓灵掉落入档（D7 纪律：先建卡入档 + markPendingAnnounce，待 m_copy_auto_reward_toc 后再宣告）----
  const droppedBriefs = [];
  const droppedFirstFlags = [];
  const droppedIds = [];
  let altarMod = null;
  let handbookMod = null;
  if (allDroppedTypes.length) {
    try {
      const servantMod = require('./servant');
      handbookMod = require('./handbook');
      altarMod = require('./altar');
      const prog = progressOf(Number(a.barrier_id));
      const seenInBatch = new Set();
      for (const dropType of allDroppedTypes) {
        const dt = Number(dropType);
        const isFirst = (!seenInBatch.has(dt) && !handbookMod.isUnlocked(dt)) ? 1 : 0;
        const brief = servantMod.makeServantBrief(dt);
        if (!brief) continue;
        seenInBatch.add(dt);
        servantMod.grantServantBrief(brief);
        if (!Array.isArray(prog.dropped)) prog.dropped = [];
        if (!prog.dropped.includes(dt)) prog.dropped.push(dt);
        droppedBriefs.push(brief);
        droppedFirstFlags.push(isFirst);
        droppedIds.push(brief.id);
      }
      if (droppedIds.length) {
        altarMod.markPendingAnnounce(droppedIds);
        try {
          const MM = require('./moment');
          MM.onServantObtained(droppedBriefs.map(b => Number(b.type)));
          MM.checkUnlocks(conn);
        } catch (e) { /* 言灵录异常不阻塞 */ }
        try {
          require('./activity').advanceMissions(conn, { gainServant: droppedBriefs.length });
        } catch (e) { /* 任务异常不阻塞 */ }
        try {
          const urCount = droppedBriefs.filter(b => Math.floor(Number(b.type) / 10000) % 10 === 4).length;
          require('./act_extra').actEvent(conn, 'gain', droppedBriefs.length, { ur: urCount });
        } catch (e) { /* 活动异常不阻塞 */ }
      }
    } catch (e) { log('[auto] 誓灵掉落入档异常：' + (e && e.stack || e)); }
  }

  // ---- 成就统计：与发奖/落档同批一次性结清（kills/killsNature/maxHit/24xxx/25xxx/21xxx/28xxx）----
  try {
    const achv = require('./achievement');
    const { buildFormation } = require('./servant');
    const barrierId = Number(a.barrier_id) || 0;
    const isMainStory = require('./map_fight').chapterOfBarrier
      ? require('./map_fight').chapterOfBarrier(barrierId) > 0
      : (barrierId >= 1010100 && barrierId < 2000000);
    for (const r of rows) {
      const av = r && r.achv;
      if (!av) continue;
      const f = buildFormation(av.bossTeamId, S.formations[av.bossTeamId]);
      const sids = (f.field || []).concat(f.bench || []).map(Number).filter(n => n > 0);
      const teamTypes = sids.map(sid => {
        const b = S.servants.find(x => Number(x.id) === sid);
        return b ? Number(b.type) : 0;
      }).filter(Boolean);
      achv.settleAchievementStats(
        { killsTotal: av.killsTotal, killNature: av.killNature, maxHit: av.maxHit, achvChallenge: av.achvChallenge },
        { barrierId, isBoss: !!av.bossCleared, isMainStory, teamTypes }
      );
    }
  } catch (e) { log('[auto] 成就统计异常：' + (e && e.stack || e)); }

  // ---- 落档 + 回包 ----
  a.finished = 1;
  a.claimed = 1;
  a.claim_time = now();
  a.finish_times = finished;
  a.results = rows.map(r => ({
    nth: r.nth, use_vit: r.use_vit, return_vit: r.return_vit,
    items: r.items, servants_exp: r.servants_exp, is_win: r.is_win,
  }));
  a.record = record;
  a.record_nth = finished;
  setAuto(a);
  saveState();
  try { require('./achievement').pushUpdates(conn); } catch (e) { /* 忽略 */ }

  try {
    conn.sendToc('m_copy_auto_reward_toc', {
      crusade_id: N,
      barrier_id: Number(a.barrier_id),
      max_times: Number(a.times),
      finish_times: finished,
      items: displayItems,
      use_vit: useTotal,
      return_vit: returnTotal,
      replace_list: [],
      record_nth: record ? finished : 0,
    });
  } catch (e) { log('[auto] 回包失败（连接已断？）：' + e.message); }
  pushDetail(conn);

  // ---- R68 审计补充注记① + D7 宣告收尾：在 m_copy_auto_reward_toc 与 pushDetail 之后再宣告誓灵，
  // 避免 OutCardPanel 抢先打开被结算面板顶掉；使用官方 reward_type=10 (REWARD_TYPE_AUTO_DISPATCH)，
  // 客户端自动过滤重复 N/R/SR 且全滤空时零弹窗。仅当 conn 有效发出宣告后才 clearPendingAnnounce。----
  if (droppedBriefs.length && conn && typeof conn.sendToc === 'function') {
    try {
      conn.sendToc('m_servant_update_toc', {
        new: droppedBriefs.map((s, i) => ({ servant: s, is_first: droppedFirstFlags[i] })),
        update: [],
        del: [],
        reward_type: 10, // ServantConst.REWARD_TYPE_AUTO_DISPATCH
      });
      if (altarMod) {
        altarMod.clearPendingAnnounce(droppedIds);
        altarMod.pushFameUpdates(conn);
      }
      if (handbookMod) handbookMod.pushRedPoints(conn);
    } catch (e) { log('[auto] 誓灵掉落宣告失败：' + (e && e.message)); }
  }

  log(`[auto] 自律派遣结算${aborted ? '(早停)' : ''} barrier=${a.barrier_id} 申请${a.times}次 实跑${finished}次`
    + ` 体力 用${useTotal}/预付${a.paid_vit} 退${returnTotal} 券退${refundTicket}`
    + ` 道具${displayItems.length}类 誓灵掉落${droppedBriefs.length}只 誓灵经验${[...expTotal.values()].reduce((x, y) => x + y, 0)}`
    + ` 录像=${record ? '有' : '无'}`);
}

module.exports = {
  handlers: {
    // 每次 detail_toc 之后客户端都会自动发这条（DormMgr.initDispatchDetail 末尾）
    m_copy_auto_info_tos(conn) {
      const a = autoState();
      conn.sendToc('m_copy_auto_info_toc', { fighting: fightingOf(a) });
    },

    m_copy_auto_begin_tos(conn, obj) {
      const crusadeId = Number((obj && obj.crusade_id) || 0);
      const barrierId = Number((obj && obj.barrier_id) || 0);
      const teamIds = ((obj && obj.team_ids) || []).map(Number).filter(x => Number.isInteger(x) && x > 0);
      const times = Math.floor(Number((obj && obj.times) || 0));
      const failStop = Number((obj && obj.is_fail_stop) || 0) ? 1 : 0;
      const reject = (code, why) => {
        log(`[auto] 派遣被拒(${code}) barrier=${barrierId} teams=[${teamIds.join(',')}] times=${times}：${why}`);
        tips(conn, code);
      };
      if (crusadeId !== N) return reject(206004, '不是自律派遣任务');
      const cur = autoState();
      if (cur && !cur.claimed) return reject(206003, '已有一个自律派遣在进行/待领取');
      const cfg = require('../data/map_configs').MAP_CONFIGS[barrierId];
      if (!cfg || !cfg.waves || !(barrierId >= 1000000 && barrierId < 2000000)) return reject(206004, '副本不存在或不是主线关');
      if (!isClearedCopy(barrierId)) return reject(206004, '该关尚未三星通关（客户端按钮本应隐藏）');
      if (!pointsOf(barrierId).length) return reject(206004, '该关没有可打的战斗点');
      if (!(times >= 1 && times <= AD.MAX_TIMES)) return reject(206005, `次数 ${times} 越界（1~${AD.MAX_TIMES}）`);
      if (!teamIds.length) return reject(206005, '没有选队伍');
      if (new Set(teamIds).size !== teamIds.length) return reject(206006, '队伍 id 重复');
      // 队伍必须存在且有人
      for (const tid of teamIds) {
        const f = require('./servant').buildFormation(tid, S.formations[tid]);
        if (!(f.field || []).some(id => id > 0)) return reject(206005, `队伍 ${tid} 是空的`);
      }
      // 券 / 体力
      const tNum = ticketNum();
      if (tNum < times) return reject(206005, `派遣券不足（需 ${times}，有 ${tNum}）`);
      const per = paidPerRun(teamIds, barrierId);
      const V = require('./vit');
      if (V.getVit() < per * times) return reject(206009, `体力不足（需 ${per * times}，有 ${V.getVit()}）`);

      // ---- 扣费（出发即扣；中止/失败按实际场次返还）----
      const sp = spendTicket(times);
      if (per > 0) V.addVit(conn, -(per * times));
      try {
        if ((sp.updated || []).length) pushGoodsUpdate(conn, sp.updated, 3);
        if ((sp.removed || []).length) pushGoodsUpdate(conn, sp.removed, 2);
      } catch (e) { /* 忽略 */ }

      const t0 = now();
      const a = {
        crusade_id: N,
        barrier_id: barrierId,
        team_ids: teamIds,
        times,
        is_fail_stop: failStop,
        start_time: t0,
        end_time: t0 + AD.TIME_PER_RUN * times,
        paid_ticket: times,
        paid_vit: per * times,
        points: pointsOf(barrierId),
        finished: 0,
        claimed: 0,
        results: null,
        record: null,
      };
      setAuto(a);
      saveState();
      conn.sendToc('m_copy_auto_begin_toc', {
        crusade_id: N, barrier_id: barrierId, team_ids: teamIds, times, is_fail_stop: failStop,
      });
      pushDetail(conn);
      log(`[auto] 自律派遣出发 barrier=${barrierId}(${cfg.waves ? Object.keys(cfg.waves).length + '点' : ''}) `
        + `队=[${teamIds.join(',')}] ${times}次 × ${a.points.length}场 券-${times} 体力-${per * times} `
        + `end=${a.end_time}（${AD.TIME_PER_RUN * times}s）`);
    },

    // 中止（R68）：按已运行时间计算已完成轮次 elapsedRuns：
    //   · elapsedRuns === 0（不足 1 轮）：全额退券 + 全额退预付体力，清队列，不发 finish_times=0 的结算包；
    //   · elapsedRuns >= 1（已完成 ≥1 轮）：先回 cancel_toc（保 D2），再分块模拟并结算这 elapsedRuns 轮
    //     （发道具/经验/誓灵掉落、退余券与差额体力、推 m_copy_auto_reward_toc 弹出结算窗、保留 results/record 供翻页/回放）。
    m_copy_auto_cancel_tos(conn, obj) {
      const a = autoState();
      const crusadeId = Number((obj && obj.crusade_id) || 0);
      if (!a || a.claimed || crusadeId !== N) { log(`[auto] 中止被拒(208001) crusade=${crusadeId}：队列里没有`); tips(conn, 208001); return; }
      if (Number(a.finished) || now() >= Number(a.end_time)) {
        log('[auto] 中止被拒(208002)：已完成，请领奖（避免白丢奖励）');
        tips(conn, 208002);
        return;
      }
      const elapsedSec = Math.max(0, now() - Number(a.start_time || 0));
      const elapsedRuns = Math.min(Math.max(0, Number(a.times) - 1), Math.floor(elapsedSec / AD.TIME_PER_RUN));
      if (elapsedRuns <= 0) {
        const V = require('./vit');
        const backVit = Number(a.paid_vit) || 0;
        if (backVit > 0) V.addVit(conn, backVit);
        const backTicket = Number(a.paid_ticket) || 0;
        if (backTicket > 0) {
          const g = grantGoods(AD.TICKET_ID, backTicket, conn);
          try { pushGoodsUpdate(conn, g || [], 3); } catch (e) { /* 忽略 */ }
        }
        setAuto(null);
        saveState();
        conn.sendToc('m_copy_auto_cancel_toc', { crusade_id: N });
        pushDetail(conn);
        log(`[auto] 自律派遣中止（未满 1 轮）barrier=${a.barrier_id}：退券${backTicket} 退体力${backVit}`);
        return;
      }
      if (JOB.a) { tips(conn, 206003); return; }
      conn.sendToc('m_copy_auto_cancel_toc', { crusade_id: N });
      JOB.conn = conn;
      JOB.a = a;
      JOB.idx = 0;
      JOB.rows = [];
      JOB.done = false;
      JOB.targetTimes = elapsedRuns;
      JOB.aborted = true;
      progress(conn, a, elapsedRuns);
      setImmediate(pump);
      log(`[auto] 自律派遣早停结算 barrier=${a.barrier_id}：已运行 ${elapsedSec}s → 结算 ${elapsedRuns}/${a.times} 轮`);
    },

    m_copy_auto_reward_tos(conn, obj) {
      const crusadeId = Number((obj && obj.crusade_id) || 0);
      const a = autoState();
      if (!a || crusadeId !== N) { log(`[auto] 领奖被拒(210001) crusade=${crusadeId}：队列里没有`); tips(conn, 210001); return; }
      if (!Number(a.finished) && now() < Number(a.end_time)) {
        log(`[auto] 领奖被拒(210002)：尚未完成 now=${now()} end=${a.end_time}`);
        tips(conn, 210002);
        return;
      }
      if (a.claimed) { // 重复领取：把上次结果再回一遍（面板可能被重开）
        conn.sendToc('m_copy_auto_reward_toc', {
          crusade_id: N, barrier_id: Number(a.barrier_id), max_times: Number(a.times),
          finish_times: Number(a.finish_times) || 1, items: [], use_vit: 0, return_vit: 0,
          replace_list: [], record_nth: Number(a.record_nth) || 0,
        });
        return;
      }
      if (JOB.a) { tips(conn, 206003); return; } // 正在算，别重入
      // 分块跑（一次 tick ≤60ms，进度 toc 兜 D2 的三秒探针）
      JOB.conn = conn; JOB.a = a; JOB.idx = 0; JOB.rows = []; JOB.done = false;
      JOB.targetTimes = Number(a.times) || 1;
      JOB.aborted = false;
      progress(conn, a, a.times);
      setImmediate(pump);
    },

    m_copy_auto_result_page_tos(conn, obj) {
      const a = autoState();
      const crusadeId = Number((obj && obj.crusade_id) || 0);
      const from = Math.max(1, Number((obj && obj.from) || 0));
      const to = Math.max(from, Number((obj && obj.to) || 0));
      const rows = (a && Array.isArray(a.results)) ? a.results : [];
      const slice = [];
      for (let i = from; i <= to; i++) {
        const r = rows[i - 1];
        if (!r) continue;
        slice.push({
          nth: Number(r.nth) || i,
          use_vit: Number(r.use_vit) || 0,
          return_vit: Number(r.return_vit) || 0,
          items: r.items || [],
          servants_exp: r.servants_exp || [],
          is_win: Number(r.is_win) || 0,
        });
      }
      // ⚠️ copy_result 必须从 1 打包（见文件头 ③）；客户端 from=to=i 时读 copy_result[1]
      conn.sendToc('m_copy_auto_result_page_toc', {
        crusade_id: N,
        barrier_id: Number((a && a.barrier_id) || 0),
        from, to,
        copy_result: slice,
      });
    },

    m_copy_auto_record_tos(conn, obj) {
      const a = autoState();
      const crusadeId = Number((obj && obj.crusade_id) || 0);
      const rec = (a && a.record) || null;
      const list = [];
      if (a && rec) {
        list.push({
          nth: Number(a.record_nth) || 1,
          use_vit: Number((a.results && a.results[(Number(a.record_nth) || 1) - 1] || {}).use_vit) || 0,
          is_win: Number(rec.resultToc && rec.resultToc.result) || 0,
          monster: rec.monster || [],
          servant_change: rec.servant_change || [],
          record_key: Number(rec.id) || 0,
        });
      }
      conn.sendToc('m_copy_auto_record_toc', { crusade_id: N, barrier_id: Number((a && a.barrier_id) || 0), list });
    },
  },

  // 供 tower.js 的录像协议查（`m_fight_record_info_tos/msg_tos` 是全局通道，两个来源共用）
  recordOf(recId) {
    const a = autoState();
    const rec = a && a.record;
    if (!rec || Number(rec.id) !== Number(recId)) return null;
    return rec;
  },
  fightingOf,
  pushDetail,
  resetJob() { JOB.a = null; JOB.conn = null; JOB.rows = []; JOB.idx = 0; JOB.targetTimes = null; JOB.aborted = false; },
};
