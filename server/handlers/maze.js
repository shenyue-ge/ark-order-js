// 『晨曦之终·冥黯之始』金字塔迷宫活动（二复刻终版口径 1571/1572/1573/1574）
//
// 客户端真机 bc64 实证硬契约（见 调研-晨曦之终冥黯之始活动.md §2.3）：
//   1. 两处 C1 单对象陷阱：
//      · m_maze_enter_toc.theater       → 单对象 p_kvi { id: theaterId, val: eventId }（非数组！）
//      · m_maze_update_event_obj_toc.obj → 单对象 p_maze_obj（非数组！多条须循环发送）
//   2. 坐标与位段：
//      · pos = x * 1000 + y；list 压缩位段 = (x << 6) | (y << 1) | status（1=本次已走 0=历史已走）
//      · layer 位掩码 = 1 << (L - 1)；blockout 4bit：1=R(1) 2=D(2) 3=L(4) 4=U(8)
//   3. 出击入口：MazeTeamPanel 发 m_team_template_init_barrier_tos(chapter*1e6, [teamId], areaId)，
//      服务端拦截分流 → 扣体力/产星砂/上编队锁 → 依次回 init_barrier_toc + copy_maze_init_toc + maze_enter_toc。
//   4. 战斗桥接：触发战斗推 m_copy_fight_prepare_toc{ copy_id, team, last_id } → 客户端布阵发 m_copy_fight_tos，
//      本模块拦截 1571*/1572*/1574* 并往 MAP_CONFIGS 注册合成配置交给 map_fight 引擎执行（复用三百五十六多血条）。
//      战后 CopyUtil[1571] 派发 ON_OPEN_EXPLORE_PANEL(1) → 客户端发 m_maze_enter_tos(1) 无缝返图。
const { S, saveState } = require('../state');
const L = require('../lib');
const { log, pushGoodsUpdate, pushAssetChange } = L;
const D = require('../data/maze_data');
const { MAP_CONFIGS } = require('../data/map_configs');

const CHANGE_ID_STATUS = 3;
const STATUS_BATTLE = 8;

// 活动章节状态枚举（MazeConst.CHAPTER_STATE_*）
const CH_CLOSE = 0;
const CH_LAST = 1;
const CH_OPEN = 2;

// 事件效果枚举（MazeConst.EVENT_*）
const EFF_TRIGGER = 1;
const EFF_BLOCKOUT = 2;
const EFF_SHOW = 3;
const EFF_THEATER_NOW = 5;
const EFF_TIPS = 7;
const EFF_ASSIST = 8;

// 区域状态枚举（MazeConst.AREA_STATE_*）
const AREA_LOCK = -1;
const AREA_UNLOCK = 0;
const AREA_FIRST = 1;

// 内部剧情结束回调 ID（客户端 MazeModule.playTheater 结束时必把 event_id 回传 m_maze_trigger_tos）
// 约定：
//   · 纯剧情 / 选择剧情（自带 MAZE_ADD_TEMP_TRIGGER） / 战后剧情 → event_id 恒传 0，彻底杜绝回环死循环！
//   · 战前对白→进战斗 → event_id 传 CB_START_BATTLE（客户端自动寻路 skipTheater 也会直接回传该 ID 无缝开战）
//   · 多段连续剧情 → event_id 传 CB_NEXT_THEATER，队列播完后自动收尾或进战斗
const CB_START_BATTLE = 99900001;
const CB_NEXT_THEATER = 99900002;

// 全三章开放集合（P1 全开 1571/1572/1573；1572/1573 默认按前章主线通关门控 CH_LAST=1 -> CH_OPEN=2）
const ENABLED_CHAPTERS = new Set([1571, 1572, 1573]);
const RED_POINT_OF_CH = { 1571: 58, 1572: 59, 1573: 60 }; // RedPointConst.MAZE_1/2/3

// 启动预计算：自动寻路跳过的剧情集合（MazeModule.playTheater 命中 checkAutoSkipTheater 时会绕过回调，
// R61 延迟弹窗据此在自动跳过分支退回 reward_type=0 即时弹出，防止 BagMgr.delyShowGetList 滞留）
const AUTO_SKIP_THEATERS = (() => {
  const set = new Set();
  for (const arr of Object.values(D.AUTO_ROUTES || {})) {
    for (const r of (arr || [])) {
      for (const th of (r.skipTheater || [])) set.add(Number(th));
    }
  }
  return set;
})();

// 启动预计算：Map 2000 / Map 3000 各格所属区域（3 座独立孤岛），供 R62 传送刷区号与 R63 纯内存旧档自愈共用（零重复 BFS）
const NODE_TO_AREA = (() => {
  const res = {};
  for (const mapID of [2000, 3000]) {
    const mp = D.MAPS[mapID];
    if (!mp || !mp.nodes || !Array.isArray(mp.entries)) continue;
    const m = {};
    for (let i = 0; i < mp.entries.length; i++) {
      const areaId = i + 1;
      const start = Number(mp.entries[i]);
      if (!mp.nodes[start]) continue;
      const q = [start];
      m[start] = areaId;
      while (q.length) {
        const cur = q.shift();
        const nd = mp.nodes[cur];
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const np = (nd.x + dx) * 1000 + (nd.y + dy);
          if (mp.nodes[np] && m[np] == null) {
            m[np] = areaId;
            q.push(np);
          }
        }
      }
    }
    res[mapID] = m;
  }
  return res;
})();

function areaOfNode(cid, pos) {
  const n = Number(cid);
  const p = Number(pos);
  const cfg = D.CHAPTERS[n];
  const mp = cfg && D.MAPS[cfg.mapID];
  if (!mp || !mp.nodes || !mp.nodes[p]) return 0;
  if (n === 1572 || n === 1573) {
    return (NODE_TO_AREA[cfg.mapID] && NODE_TO_AREA[cfg.mapID][p]) || 0;
  }
  if (n === 1571) {
    const entryIdx = Array.isArray(mp.entries) ? mp.entries.indexOf(p) : -1;
    if (entryIdx >= 0) return entryIdx + 1;
    const layer = Number(mp.nodes[p].layer) || 1;
    if (layer <= 2) return 1;
    if (layer <= 4) return 2;
    if (layer <= 6) return 3;
    return 4;
  }
  return 0;
}

// R63 纯内存幂等旧档自愈：直接操作入参 ch，严禁调 st()/chapterSt()、严禁调 saveState()、严禁重复 BFS
function healChapterUnlockedAreas(cid, ch) {
  const n = Number(cid);
  const cfg = D.CHAPTERS[n];
  const mp = cfg && D.MAPS[cfg.mapID];
  if (!mp) return;
  if (n === 1571) {
    if (hasDone(ch, 101001)) unlockArea(ch, 2);
    if (hasDone(ch, 101801)) unlockArea(ch, 3);
    if (hasDone(ch, 102106)) unlockArea(ch, 4);
  } else if (n === 1572) {
    if (hasDone(ch, 400201)) unlockArea(ch, 2);
    if (hasDone(ch, 400501) || hasDone(ch, 400801) || hasDone(ch, 400808) || hasDone(ch, 400901) || ch.mainCleared) {
      unlockArea(ch, 3);
    }
  } else if (n === 1573) {
    if (hasDone(ch, 700402)) unlockArea(ch, 2);
    if (hasDone(ch, 700405)) unlockArea(ch, 3);
  }
  const vis = new Set((ch.visited || []).map(Number));
  if (Array.isArray(mp.entries)) {
    for (let i = 0; i < mp.entries.length; i++) {
      if (vis.has(Number(mp.entries[i]))) unlockArea(ch, i + 1);
    }
  }
  if (n === 1572 || n === 1573) {
    const m = NODE_TO_AREA[cfg.mapID];
    if (m) {
      for (const p of vis) {
        const aid = m[p];
        if (aid) unlockArea(ch, aid);
      }
    }
  }
}

function defaultChapterState(cid) {
  return {
    opened: cid === 1571 ? CH_OPEN : CH_LAST,
    visited: [],
    layerMask: 1, // bit 0 = Layer 1
    rewardLv: 0,
    doneEvents: [],
    unlockedAreas: [1],
    weekLoops: [],
    gotServants: [],
    mainCleared: false,
    area99FreeDay: '',
  };
}

function chapterOpenState(cid) {
  const n = Number(cid);
  if (!ENABLED_CHAPTERS.has(n)) return CH_CLOSE;
  const ch = chapterSt(n);
  if (n === 1571) return CH_OPEN;
  if (ch.opened === CH_OPEN) return CH_OPEN;
  if (n === 1572) return chapterSt(1571).mainCleared ? CH_OPEN : CH_LAST;
  if (n === 1573) return chapterSt(1572).mainCleared ? CH_OPEN : CH_LAST;
  return CH_CLOSE;
}

function chapterHasRedPoint(cid) {
  if (!isMazeUnlocked()) return false;
  if (chapterOpenState(cid) !== CH_OPEN) return false;
  const cfg = D.CHAPTERS[cid];
  if (!cfg) return false;
  const ch = chapterSt(cid);
  const rate = exploreRateOf(cid);
  for (const r of (cfg.rateRewards || [])) {
    const bit = 1 << (Number(r.id) - 1);
    if (rate >= Number(r.rate) && (ch.rewardLv & bit) === 0) return true;
  }
  // 第三章 Area 99（奥西里斯的宝藏）达 50% 且当日首免未打时亮红点
  if (Number(cid) === 1573 && rate >= 50) {
    const today = new Date().toISOString().slice(0, 10);
    if (ch.area99FreeDay !== today) return true;
  }
  return false;
}

function pushRedPoints(conn) {
  if (!conn) return;
  const rps = [1571, 1572, 1573].map(cid => ({
    id: RED_POINT_OF_CH[cid],
    val: chapterHasRedPoint(cid) ? 1 : 0,
  }));
  conn.sendToc('m_red_point_toc', { red_points: rps });
}

function st() {
  if (!S.mazeState || typeof S.mazeState !== 'object') {
    S.mazeState = {
      chapters: {},
      eventNum: 0,
      vitSandRem: 0,
      vitTicketRem: 0,
      run: null,
    };
  }
  if (!S.mazeState.chapters || typeof S.mazeState.chapters !== 'object') S.mazeState.chapters = {};
  for (const cid of [1571, 1572, 1573]) {
    if (!S.mazeState.chapters[cid]) S.mazeState.chapters[cid] = defaultChapterState(cid);
    const ch = S.mazeState.chapters[cid];
    if (!Array.isArray(ch.visited)) ch.visited = [];
    if (!Array.isArray(ch.doneEvents)) ch.doneEvents = [];
    if (!Array.isArray(ch.unlockedAreas) || !ch.unlockedAreas.length) ch.unlockedAreas = [1];
    if (!Array.isArray(ch.weekLoops)) ch.weekLoops = [];
    if (!Array.isArray(ch.gotServants)) ch.gotServants = [];
    if (!ch.layerMask || ch.layerMask < 1) ch.layerMask = 1;
    if (!Number.isFinite(ch.rewardLv)) ch.rewardLv = 0;
    healChapterUnlockedAreas(cid, ch);
  }
  if (!Number.isFinite(S.mazeState.eventNum)) S.mazeState.eventNum = 0;
  if (!Number.isFinite(S.mazeState.vitSandRem)) S.mazeState.vitSandRem = 0;
  if (!Number.isFinite(S.mazeState.vitTicketRem)) S.mazeState.vitTicketRem = 0;
  return S.mazeState;
}

function chapterSt(cid) {
  const s = st();
  return s.chapters[cid] || (s.chapters[cid] = defaultChapterState(cid));
}

function isChapterEnabled(cid) {
  return ENABLED_CHAPTERS.has(Number(cid));
}

// 活动准入门控：通关主线 2-2（1020200）或 GM 全功能解锁（CfgErrorCode[502002]）
function isMazeUnlocked() {
  if (S.gmAllFunctions) return true;
  const prog = (S.mapProgress && S.mapProgress.maps && S.mapProgress.maps[D.MAZE_UNLOCK_BARRIER]) || null;
  const cfg = MAP_CONFIGS[D.MAZE_UNLOCK_BARRIER];
  return !!(prog && cfg && Array.isArray(prog.cleared) && prog.cleared.includes(cfg.bossPoint));
}

function isMainMapLocked() {
  return !!(S.mapState && S.mapState.locked && !S.mapState.mazeRun);
}

function hasDone(ch, eid) {
  return ch.doneEvents.includes(Number(eid));
}

function markDone(ch, eid) {
  const id = Number(eid);
  if (!ch.doneEvents.includes(id)) ch.doneEvents.push(id);
}

function unlockLayer(ch, layer) {
  const bit = 1 << (Number(layer) - 1);
  if ((ch.layerMask & bit) === 0) {
    ch.layerMask |= bit;
    return true;
  }
  return false;
}

function unlockArea(ch, areaId) {
  const aid = Number(areaId);
  if (!ch.unlockedAreas.includes(aid)) {
    ch.unlockedAreas.push(aid);
    return true;
  }
  return false;
}

function hasBagItem(typeId) {
  return (S.bagGoods || []).some(g => Number(g.type_id) === Number(typeId) && Number(g.cur_num) > 0);
}

function exploreRateOf(cid) {
  const cfg = D.CHAPTERS[cid];
  const ch = chapterSt(cid);
  const mp = cfg && D.MAPS[cfg.mapID];
  if (!mp || !mp.totalNodes) return 0;
  return Math.min(100, Math.floor((ch.visited.length * 100) / mp.totalNodes));
}

function addVisited(ch, pos) {
  const p = Number(pos);
  if (!ch.visited.includes(p)) {
    ch.visited.push(p);
    return true;
  }
  return false;
}

// 统一记录探索格并同步探索率变更 + 红点（conn=null 时仅更新状态返回 oldRate/newRate 供调用方择机推送）
function visitAndSyncRate(conn, ch, run, pos) {
  const p = Number(pos);
  const oldRate = exploreRateOf(run.chapter);
  if (run && Array.isArray(run.passed) && !run.passed.includes(p)) run.passed.push(p);
  addVisited(ch, p);
  const newRate = exploreRateOf(run.chapter);
  if (conn && newRate !== oldRate) {
    conn.sendToc('m_maze_explore_change_toc', { chapter_id: run.chapter, explore: newRate });
    pushRedPoints(conn);
  }
  return { oldRate, newRate };
}

// 迷宫体力换星砂（每消耗 10 体力自动得 1 星砂 score 19；第 3 章每 60 体力得 1 挑战券 score 20）
function awardVitScores(conn, chapter, vitCost) {
  const v = Math.max(0, Number(vitCost) || 0);
  if (v <= 0) return { sand: 0, ticket: 0 };
  const s = st();
  s.vitSandRem += v;
  const sand = Math.floor(s.vitSandRem / 10);
  s.vitSandRem %= 10;
  if (sand > 0) L.addScore(conn, D.SCORE_STAR_SAND, sand);
  let ticket = 0;
  if (Number(chapter) === 1573) {
    s.vitTicketRem += v;
    ticket = Math.floor(s.vitTicketRem / 60);
    s.vitTicketRem %= 60;
    if (ticket > 0) L.addScore(conn, D.SCORE_MAZE_TICKET, ticket);
  }
  return { sand, ticket };
}

// 单对象发送封装（强制遵守 C1 铁律：m_maze_update_event_obj_toc.obj 必须为单对象 p_maze_obj）
function pushEventObj(conn, obj) {
  if (!conn || !obj) return;
  conn.sendToc('m_maze_update_event_obj_toc', {
    obj: {
      id: Number(obj.id) || 0,
      status: Number(obj.status) || 0,
      effect: Number(obj.effect) || 0,
      val: Number(obj.val) || 0,
      event_id: Number(obj.event_id) || 0,
    },
  });
}

function pushTheaterNow(conn, eventId, theaterId) {
  if (!conn || !theaterId) return;
  pushEventObj(conn, {
    id: 0,
    status: 1,
    effect: EFF_THEATER_NOW,
    val: Number(theaterId),
    event_id: Number(eventId) || 0,
  });
}

// 播放多段连续剧情（可选在最后一段结束后自动进战斗），确保永不把事件自身 id 回传造成死循环
function playTheaterChain(conn, run, theaterIds, finalBattleOpt) {
  if (!conn || !run || !Array.isArray(theaterIds) || !theaterIds.length) return;
  const list = theaterIds.map(Number).filter(x => x > 0);
  if (!list.length) return;
  const first = list.shift();
  run.pendingTheaterQueue = list;
  run.pendingTheaterBattle = finalBattleOpt
    ? { copyId: Number(finalBattleOpt.copyId), meta: finalBattleOpt.meta || {} }
    : null;
  saveState();
  const cbId = list.length > 0 ? CB_NEXT_THEATER : (run.pendingTheaterBattle ? CB_START_BATTLE : 0);
  pushTheaterNow(conn, cbId, first);
}

// 战前对白 → 结束后（或自动寻路跳过后）自动进入战斗
function playTheaterThenBattle(conn, run, preTheaterId, copyId, meta) {
  playTheaterChain(conn, run, [preTheaterId], { copyId, meta });
}

function pushBlockout(conn, pos, mask) {
  if (!conn) return;
  conn.sendToc('m_maze_update_blockout_toc', { pos: Number(pos), blockout: Number(mask) || 0 });
}

function pushLayer(conn, layerMask) {
  if (!conn) return;
  conn.sendToc('m_maze_update_layer_toc', { layer: Number(layerMask) || 1 });
}

// 统一发放物品列表（D21/D25：全部透传 conn、op=3 去重 + 可选单条合并 op=1 弹窗）
function grantMazeItems(conn, pairs, opts) {
  const changedById = new Map();
  const popupByType = new Map();
  for (const [rawType, rawNum] of pairs) {
    const tid = Number(rawType);
    const num = Math.max(1, Math.floor(Number(rawNum) || 1));
    const got = L.grantGoods(tid, num, conn);
    for (const g of got) changedById.set(g.id, g);
    popupByType.set(tid, (popupByType.get(tid) || 0) + num);
  }
  const changed = Array.from(changedById.values());
  if (changed.length && conn) pushGoodsUpdate(conn, changed, 3);
  if (!(opts && opts.noPopup) && popupByType.size && conn) {
    const popupGoods = Array.from(popupByType.entries()).map(([tid, num]) => ({
      id: 0, type_id: tid, cur_num: num, bag_type: L.bagTypeOf(tid),
    }));
    conn.sendToc('m_goods_update_toc', { type: 1, goods: popupGoods });
  }
  return changed;
}

// =========================================================================
// 第一章（1571 / Map 1000）全量 64 事件状态机：确定性派生 event_obj_list + blockout_list
// =========================================================================
function buildCh1Snapshot(ch, run) {
  const objs = [];
  const blocks = new Map(); // pos -> mask
  const addBlock = (pos, mask, tipEventId) => {
    blocks.set(pos, (blocks.get(pos) || 0) | mask);
    if (tipEventId) {
      objs.push({ id: tipEventId, status: 1, effect: EFF_BLOCKOUT, val: mask, event_id: tipEventId });
    }
  };
  const addClick = (id, status, val) => {
    objs.push({ id, status: status || 1, effect: EFF_TRIGGER, val: val || id, event_id: id });
  };
  const addShow = (id, status) => {
    objs.push({ id, status: status || 1, effect: EFF_SHOW, val: 0, event_id: id });
  };

  // 1) (16,8) 荷鲁斯初遇
  if (!hasDone(ch, 100201)) {
    addClick(100201, 1, 100201);
    addBlock(16008, 4, 100203); // 拦左 L(b4) -> (15,8)
  }

  // 2) (15,4) 封闭的门1 -> 昏暗走道 -> 手电筒开门
  // ⚠️ 严禁在同一快照里用相同 id 同时发 EFF_TRIGGER 和 EFF_BLOCKOUT（后者会覆盖客户端 MazeEventVO.effect 导致点不动！）
  if (!hasDone(ch, 101001)) {
    if (!hasDone(ch, 100701)) {
      // 尚未击破雕像 1
      if (!hasDone(ch, 100501)) {
        addClick(100501, 1, 100501);
        addBlock(15004, 4, 0); // 仅阻挡向左，不覆盖 100501 的 EFF_TRIGGER
      } else {
        blocks.set(15004, (blocks.get(15004) || 0) | 4);
        objs.push({ id: 100501, status: 2, effect: EFF_BLOCKOUT, val: 4, event_id: 100501 });
      }
    } else {
      // 雕像 1 已破：门开但走道昏暗（100802/101001 在 CfgMazeMap1000.eventPic 无图无皮，原版为踏入/传送到 (15,4) 自动触发）
      // 未拿到手电筒前阻挡向左；一旦 100802 已发放手电筒，立即解除向左阻挡，让选"再留下来看看"的玩家直接往左走也能无缝触发 101001 照亮开 Layer 3！
      if (!hasDone(ch, 100802) || !hasBagItem(D.ITEM_FLASHLIGHT)) {
        blocks.set(15004, (blocks.get(15004) || 0) | 4);
        objs.push({ id: 100802, status: 2, effect: EFF_BLOCKOUT, val: 4, event_id: 100802 });
      }
    }
  }

  // 3) Layer 2: (16,2) 荷鲁斯 & (16,1) 雕像 1
  if ((ch.layerMask & 2) !== 0) {
    if (!hasDone(ch, 100601)) {
      addClick(100601, 1, 100601);
      addBlock(16002, 8, 100603); // 拦上 U(b8) -> (16,1)
    }
    if (!hasDone(ch, 100701)) {
      addClick(100701, 1, 100701);
    }
  }

  // 4) Layer 3: (6,7) 封闭门2 + (3,3) 荷鲁斯/索贝克彩蛋 + Layer 4 (4,1) 雕像 2
  if ((ch.layerMask & 4) !== 0) {
    if (!hasDone(ch, 101801)) {
      if (!hasDone(ch, 101601)) {
        if (!hasDone(ch, 101301)) {
          addClick(101301, 1, 101301);
          addBlock(6007, 2, 0); // 不覆盖 101301 的 EFF_TRIGGER
        } else {
          blocks.set(6007, (blocks.get(6007) || 0) | 2);
          objs.push({ id: 101301, status: 2, effect: EFF_BLOCKOUT, val: 2, event_id: 101301 });
        }
      } else {
        // 已拿钥匙：荷鲁斯在 (6,7) 等候开门
        addClick(101801, 1, 101801);
        addBlock(6007, 2, 101301);
      }
    }
    if (!hasDone(ch, 101401)) {
      addClick(101401, 1, 101401);
      addBlock(3003, 1, 101403); // 拦右 R(b1) -> (4,3)
    } else if (!hasDone(ch, 101507)) {
      // 索贝克彩蛋（101501 -> 101503 -> 101505 -> 101507 开战）
      const clicks = Number((run && run.sobekClicks) || 0);
      const curSobek = [101501, 101503, 101505, 101507][Math.min(3, clicks)];
      addClick(curSobek, 1, curSobek);
    }
  }
  if ((ch.layerMask & 8) !== 0 && !hasDone(ch, 101601)) {
    addClick(101601, 1, 101601);
  }

  // 5) Layer 5: (3,9) 索贝克 + (3,8) 雕像 3（简单-拉 + 传送觐见之殿）
  if ((ch.layerMask & 16) !== 0) {
    if (!hasDone(ch, 102001)) {
      addClick(102001, 1, 102001);
      addBlock(3009, 8, 102003); // 拦上 U(b8) -> (3,8)
    }
    if (!hasDone(ch, 102101)) {
      addClick(102101, 1, 102101);
    } else if (!hasDone(ch, 102106)) {
      addClick(102106, 1, 102106);
    }
  }

  // 6) Layer 7/8: 觐见之殿 (14,13) 荷鲁斯 & (17,13) 拉
  if ((ch.layerMask & 64) !== 0 && !hasDone(ch, 102301)) {
    addClick(102301, 1, 102301);
    addBlock(14013, 1, 102303); // 拦右 R(b1) -> (15,13)
  }
  if ((ch.layerMask & 128) !== 0) {
    if (!hasDone(ch, 102401)) {
      addClick(102401, 1, 102401);
    } else if (!hasDone(ch, 102404)) {
      addClick(102404, 1, 102404);
    }
  }

  // 7) 三条周回试炼链（凯布利 / 普塔 / 贝斯特，常驻可重复）
  // 凯布利：200101(15,7) -> 200103(13,9) -> 200107(13,9 val=200108)
  if (!hasDone(ch, 200101)) addClick(200101, 1, 200101);
  else if (!hasDone(ch, 200103)) addClick(200103, 1, 200103);
  else addClick(200107, 1, 200108);

  // 普塔：200201(8,4) -> 200203(6,3) -> 200207(6,3 val=200208)
  if ((ch.layerMask & 4) !== 0) {
    if (!hasDone(ch, 200201)) addClick(200201, 1, 200201);
    else if (!hasDone(ch, 200203)) addClick(200203, 1, 200203);
    else addClick(200207, 1, 200208);
  }

  // 贝斯特：200301(6,10) -> 200303(7,14) -> 200307(7,14 val=200308)
  if ((ch.layerMask & 16) !== 0) {
    if (!hasDone(ch, 200301)) addClick(200301, 1, 200301);
    else if (!hasDone(ch, 200303)) addClick(200303, 1, 200303);
    else addClick(200307, 1, 200308);
  }

  // 8) 三处高难「拉的试炼」传送门 + 化身（R61：石像首通后 status=2 消 `?` 且常驻可点；BOSS 每轮仅可击败 1 次）
  const defeatedInRun = new Set(Array.isArray(run && run.defeatedInRun) ? run.defeatedInRun.map(Number) : []);
  addClick(300101, hasDone(ch, 300105) ? 2 : 1, 300101);
  if (!defeatedInRun.has(300105)) addClick(300105, hasDone(ch, 300105) ? 2 : 1, 300105);
  if ((ch.layerMask & 4) !== 0) {
    addClick(300201, hasDone(ch, 300205) ? 2 : 1, 300201);
    if (!defeatedInRun.has(300205)) addClick(300205, hasDone(ch, 300205) ? 2 : 1, 300205);
  }
  if ((ch.layerMask & 16) !== 0) {
    addClick(300301, hasDone(ch, 300305) ? 2 : 1, 300301);
    if (!defeatedInRun.has(300305)) addClick(300305, hasDone(ch, 300305) ? 2 : 1, 300305);
  }

  // 9) 11 个宝箱（未开启者展示 status=2 宝箱图标、可点击领取）
  for (const eidStr of Object.keys(D.CH1_CHESTS)) {
    const eid = Number(eidStr);
    if (!hasDone(ch, eid)) addClick(eid, 2, eid);
  }

  // 10) 二复刻新增彩蛋：1000801(阿努凯特 @ 17,8) / 1000803(萨提特 @ 15,6)
  // 门控：仅在第一章主线通关（102404）后出现，确保初见主线 (18,8)→(17,8)→(16,8)荷鲁斯 完全忠实原版流程！
  if (ch.mainCleared) {
    if (!hasDone(ch, 1000801)) addClick(1000801, 1, 1000801);
    if (!hasDone(ch, 1000803)) addClick(1000803, 1, 1000803);
  }

  const blockout_list = Array.from(blocks.entries()).map(([pos, val]) => ({ id: pos, val }));
  return { event_obj_list: objs, blockout_list };
}

// =========================================================================
// 第二章（1572 / Map 2000 夕暮之径）全量 32 事件状态机
// =========================================================================
function buildCh2Snapshot(ch) {
  const objs = [];
  const blocks = new Map();
  const addBlock = (pos, mask, tipEventId, status = 1) => {
    blocks.set(pos, (blocks.get(pos) || 0) | mask);
    if (tipEventId) objs.push({ id: tipEventId, status, effect: EFF_BLOCKOUT, val: mask, event_id: tipEventId });
  };
  const addClick = (id, status, val) => {
    objs.push({ id, status: status || 1, effect: EFF_TRIGGER, val: val || id, event_id: id });
  };

  // 主线流程：400201(5,12) -> 400401(1,6) -> 400501(5,3) -> 400801(9,8 塞赫美特) -> 400808(11,4 荷鲁斯) -> 400901(15,2 拉)
  // R64：全部 6 处障碍方向按 CfgMazeMap2000 邻居与墙贴图精校，3 道封闭门 400102/03/04 统一由 400901 解封并置 status=2
  if (!hasDone(ch, 400201)) addClick(400201, 1, 400201);
  if (!hasDone(ch, 400401)) {
    addClick(400401, 1, 400401);
    addBlock(1006, 1, 400403, 1); // 拦右 R(b1) -> (2,6)
  }
  if (!hasDone(ch, 400501)) {
    addClick(400501, 1, 400501);
  }
  if (!hasDone(ch, 400801)) {
    addClick(400801, 1, 400801);
    addBlock(9008, 8, 400806, 1); // 拦上 U(b8) -> (9,7)
  }
  if (!hasDone(ch, 400808)) {
    addClick(400808, 1, 400808);
    addBlock(11004, 8, 400813, 1); // 拦上 U(b8) -> (11,3)
  }
  if (!hasDone(ch, 400901)) {
    addClick(400901, 1, 400901);
    addBlock(9008, 4, 400102, 2);  // (9,8) 封闭门 1：拦左 L(b4) -> (8,8) 支线（与 400806 共存合成 mask=12）
    addBlock(11007, 2, 400103, 2); // (11,7) 封闭门 2：拦下 D(b2) -> (11,8) 支线
    addBlock(11005, 1, 400104, 2); // (11,5) 封闭门 3：拦右 R(b1) -> (12,5) 支线（消除原 b8 主路死锁）
  }

  // 6 只音符家具宝箱（500101..500106 -> 45000006..45000011）
  for (const eidStr of Object.keys(D.CH2_CHESTS)) {
    const eid = Number(eidStr);
    if (!hasDone(ch, eid)) addClick(eid, 1, eid);
  }

  // 3 处支线切磋（600101 荷鲁斯 / 600201 索贝克 / 600301 塞赫美特）
  for (const sid of [600101, 600201, 600301]) {
    if (!hasDone(ch, sid)) addClick(sid, 1, sid);
  }

  // Layer 2：三阶高难荷鲁斯（600401 -> 600501 -> 600601）+ 恢复之泉（600701）
  if ((ch.layerMask & 2) !== 0) {
    if (!hasDone(ch, 600401)) addClick(600401, 1, 600401);
    else if (!hasDone(ch, 600501)) addClick(600501, 1, 600501);
    else addClick(600601, hasDone(ch, 600601) ? 2 : 1, 600601);
    addClick(600701, 1, 600701); // 恢复之泉常驻可点
  }

  // 2 条周回试炼（满足 MazeAutoVO.checkOpenAuto：openEventID status=1）
  // 塞赫美特（600801 @ 15002，主线 400901 完成后开启）
  if (hasDone(ch, 400901)) addClick(600801, 1, 600802);
  // 努特（1100101 @ 3009 -> 1100103 @ 5003 -> 1100108 @ 5003）
  // R63：(5,3) 同时挂载主线开门 400501，须待 400501 完成或 mainCleared（兼容 GM 999）后才显示努特周回，防止遮挡 400501
  if (!hasDone(ch, 1100101)) {
    addClick(1100101, 1, 1100101);
  } else if (hasDone(ch, 400501) || ch.mainCleared) {
    if (!hasDone(ch, 1100103)) addClick(1100103, 1, 1100103);
    else addClick(1100108, 1, 1100109);
  }

  // 3 尊神秘雕像（1100201..03）
  for (const stId of [1100201, 1100202, 1100203]) {
    if (!hasDone(ch, stId)) addClick(stId, 2, stId);
  }

  return {
    event_obj_list: objs,
    blockout_list: Array.from(blocks.entries()).map(([pos, val]) => ({ id: pos, val })),
  };
}

// =========================================================================
// 第三章（1573 / Map 3000 冥黯之始）全量 77 事件状态机
// =========================================================================
function buildCh3Snapshot(ch) {
  const objs = [];
  const blocks = new Map();
  const addBlock = (pos, mask, tipEventId) => {
    blocks.set(pos, (blocks.get(pos) || 0) | mask);
    if (tipEventId) objs.push({ id: tipEventId, status: 1, effect: EFF_BLOCKOUT, val: mask, event_id: tipEventId });
  };
  const addClick = (id, status, val) => {
    objs.push({ id, status: status || 1, effect: EFF_TRIGGER, val: val || id, event_id: id });
  };

  // (7,4) 斯芬克斯 & 索贝克开场
  if (!hasDone(ch, 700402)) addClick(700402, 1, 700402);
  if (!hasDone(ch, 700405)) addClick(700405, 1, 700405);

  // 斯芬克斯三步猜谜链：700502(9,1) -> 700606(12,1) -> 700706(14,3)
  if (!hasDone(ch, 700502)) {
    addClick(700502, 1, 700502);
    addBlock(9001, 1, 700507);
  }
  if (!hasDone(ch, 700606)) {
    addClick(700606, 1, 700606);
    addBlock(12001, 2, 700618); // R64 同源修正：拦下 D(b2) -> (12,2)
  }
  if (!hasDone(ch, 700706)) addClick(700706, 1, 700706);

  // 索贝克三战链：700802(4,3) -> 700808(3,1) -> 700815(1,2)
  if (!hasDone(ch, 700802)) {
    addClick(700802, 1, 700802);
    addBlock(4003, 4, 700806); // R64 同源修正：拦左 L(b4) -> (3,3)
  }
  if (!hasDone(ch, 700808)) {
    addClick(700808, 1, 700808);
    addBlock(3001, 4, 700813);
  }
  if (!hasDone(ch, 700815)) addClick(700815, 1, 700815);

  // 中央大门 (7,4)：双试炼完成后解锁 700901，再通往 (7,1) 700904 奥西里斯终战
  const bothTrialsDone = hasDone(ch, 700706) && hasDone(ch, 700815);
  if (!bothTrialsDone) {
    addBlock(7004, 8, 700102);
  } else if (!hasDone(ch, 700901)) {
    addClick(700901, 1, 700901);
    addBlock(7004, 8, 700102);
  }
  if (!hasDone(ch, 700904)) {
    addClick(700904, 1, 700904);
    addBlock(8012, 1, 700103); // R64 同源修正：拦右 R(b1) -> (9,12) 捉迷藏支线（消除原 b4 主线死锁）
    addBlock(7011, 4, 700104); // R64 同源修正：拦左 L(b4) -> (6,11) 四大天王支线
  }

  // 支线一：勇者与四大天王/哥布林（701002 -> 701009 -> 701016）
  if (!hasDone(ch, 701002)) {
    addClick(701002, 1, 701002);
    addBlock(3012, 4, 701007); // R64 同源修正：拦左 L(b4) -> (2,12)
  }
  if (!hasDone(ch, 701009)) {
    addClick(701009, 1, 701009);
    addBlock(3014, 1, 701014);
  }
  if (!hasDone(ch, 701016)) addClick(701016, 1, 701016);

  // 支线二：索贝克捉迷藏（701101 -> 701106 -> 701112 -> 701114）
  if (!hasDone(ch, 701101)) addClick(701101, 1, 701101);
  else if (!hasDone(ch, 701106)) addClick(701106, 1, 701106);
  else if (!hasDone(ch, 701112)) addClick(701112, 1, 701112);
  else if (!hasDone(ch, 701114)) addClick(701114, 1, 701114);

  // Layer 2：三阶高难奥西里斯（701202 -> 701301 -> 701401 头像框 41000003）+ 恢复之泉（701501）
  if ((ch.layerMask & 2) !== 0) {
    if (!hasDone(ch, 701202)) addClick(701202, 1, 701202);
    else if (!hasDone(ch, 701301)) addClick(701301, 1, 701301);
    else addClick(701401, hasDone(ch, 701401) ? 2 : 1, 701401);
    addClick(701501, 1, 701501);
  }

  // 5 只宝箱（701601..701605）
  for (const eidStr of Object.keys(D.CH3_CHESTS)) {
    const eid = Number(eidStr);
    if (!hasDone(ch, eid)) addClick(eid, 1, eid);
  }

  // 3 条周回试炼（满足 MazeAutoVO.checkOpenAuto：openEventID status=1）
  if (hasDone(ch, 700904)) {
    addClick(702301, 1, 702302); // 斯芬克斯 @ 14003
    addClick(702401, 1, 702402); // 索贝克 @ 1002
  }
  if (!hasDone(ch, 1200101)) addClick(1200101, 1, 1200101);
  else if (!hasDone(ch, 1200103)) addClick(1200103, 1, 1200103);
  else addClick(1200108, 1, 1200109); // 伊姆霍特普 @ 9008

  // 5 尊雕像/赛特残影（1200201..05）
  for (const stId of [1200201, 1200202, 1200203, 1200204, 1200205]) {
    if (!hasDone(ch, stId)) addClick(stId, 2, stId);
  }

  return {
    event_obj_list: objs,
    blockout_list: Array.from(blocks.entries()).map(([pos, val]) => ({ id: pos, val })),
  };
}

function buildSnapshot(cid, run) {
  const ch = chapterSt(cid);
  const n = Number(cid);
  if (n === 1571) return buildCh1Snapshot(ch, run);
  if (n === 1572) return buildCh2Snapshot(ch, run);
  if (n === 1573) return buildCh3Snapshot(ch, run);
  return { event_obj_list: [], blockout_list: [] };
}

function encodeVisitedList(ch, run, cid) {
  const targetCid = cid != null ? Number(cid) : (run ? Number(run.chapter) : 0);
  const inThisRun = !!(run && targetCid > 0 && Number(run.chapter) === targetCid);
  const passedSet = new Set((inThisRun && run.passed) || []);
  const all = new Set((ch.visited || []).map(Number));
  for (const p of passedSet) all.add(p);
  // R62：仅活跃探索本章节内，对「已解锁区域 ∧ 目标层已开放 ∧ 曾访问过(∈all)」的入口门置 status=1，
  // 让 MazeSmallMapPanel.onNodeClick 判定 isPassed()==true 允许传送，同时不往 list 塞未访格保持探索率 0 膨胀
  if (inThisRun) {
    const cfg = D.CHAPTERS[targetCid];
    const mp = cfg && D.MAPS[cfg.mapID];
    if (mp && Array.isArray(mp.entries)) {
      for (const aid of (ch.unlockedAreas || [])) {
        const ep = Number(mp.entries[Number(aid) - 1]);
        const nd = ep && mp.nodes[ep];
        if (nd && ((ch.layerMask & (1 << (nd.layer - 1))) !== 0) && all.has(ep)) {
          passedSet.add(ep);
        }
      }
    }
  }
  return Array.from(all).map(p => D.encodePos(p, passedSet.has(p) ? 1 : 0));
}

// =========================================================================
// 战斗桥接与探索续航（HP / PP 保留）
// =========================================================================
function isMazeCopyId(copyId) {
  const n = Number(copyId);
  return (n >= 1571000000 && n < 1574000000) || n === 1574020100;
}

function buildMazeMapConfig(copyId, areaId, chapterId) {
  const spec = D.MAZE_SPECIAL_BATTLES[copyId];
  let waves, name, dropPoolId, limitedServant, sandReward, isTreasureCopy = false;
  if (spec) {
    waves = spec.waves;
    name = spec.name;
    dropPoolId = spec.dropPoolId || 1;
    limitedServant = spec.limitedServant || 0;
    sandReward = spec.sandReward || 20;
    isTreasureCopy = !!spec.isTreasureCopy;
  } else {
    const cid = Number(chapterId) || Math.floor(Number(copyId) / 1000000);
    const aid = Number(areaId) || 1;
    const mobTbl = cid === 1572 ? D.CH2_MOB_WAVES : (cid === 1573 ? D.CH3_MOB_WAVES : D.CH1_MOB_WAVES);
    waves = mobTbl[aid] || mobTbl[1];
    name = cid === 1572 ? '夕暮之径遇敌' : (cid === 1573 ? '冥黯之始遇敌' : '金字塔遇敌');
    dropPoolId = (copyId % 10000) || 1;
    limitedServant = 0;
    sandReward = 10 + aid * 3 + Math.max(0, cid - 1571) * 4;
  }
  const cfg = {
    mazeCopy: true,
    isTreasureCopy,
    name,
    bossPoint: copyId,
    monsterChain: [],
    waves: { [copyId]: waves },
    dropPoolId,
    limitedServant,
    sandReward,
  };
  MAP_CONFIGS[copyId] = cfg;
  return cfg;
}

function prepareMazeBattle(conn, copyId, meta) {
  const s = st();
  const run = s.run;
  if (!run) return;
  const cfg = buildMazeMapConfig(copyId, run.area, run.chapter);
  run.pendingBattle = {
    copyId: Number(copyId),
    onWinEvent: (meta && meta.onWinEvent) || 0,
    onWinTheater: (meta && meta.onWinTheater) || 0,
    onWinTrigger: (meta && meta.onWinTrigger) || 0,
    unlockWeekArea: (meta && meta.unlockWeekArea) || 0,
    isAutoEnd: !!(meta && meta.isAutoEnd),
    endTheater: (meta && meta.endTheater) || 0,
    firstReward: (meta && meta.firstReward) || null,
    delayPopup: !!(meta && meta.delayPopup),
  };
  saveState();
  const team = buildMazeTeamPayload(run);
  conn.sendToc('m_copy_fight_prepare_toc', {
    copy_id: Number(copyId),
    team: [team],
    last_id: run.teamId,
  });
  log(`[maze] 准备战斗 copy=${copyId}（${cfg.name}） team=${run.teamId} onWinEvent=${run.pendingBattle.onWinEvent}`);
}

// 构造携带探索续航 HP/PP 的 p_formation 供 MazeExplorePanel.listTeam 与 CopyPlanPanel 使用
// p_formation.field / bench 是誓灵实例 id 数组；详细血量/PP 挂在 p_formation.servants（p_team_servant[]）
function buildMazeTeamPayload(run) {
  const SV = require('./servant');
  const f = SV.buildFormation(run.teamId, S.formations[run.teamId]);
  if (!f || !run) return f;
  const servants = (f.servants || []).map(sv => {
    const sid = Number(sv.id);
    const out = Object.assign({}, sv);
    if (run.hpMap && run.hpMap[sid] != null) {
      const savedHp = Math.max(0, Number(run.hpMap[sid]));
      const savedMax = (run.maxHpMap && run.maxHpMap[sid])
        ? Math.max(savedHp, Number(run.maxHpMap[sid]))
        : Math.max(savedHp, Number((sv.attr && sv.attr.max_hp) || 1000));
      out.attr = Object.assign({}, sv.attr, { hp: savedHp, max_hp: savedMax });
    }
    if (run.ppMap && run.ppMap[sid] && Array.isArray(sv.fight_skill)) {
      out.fight_skill = sv.fight_skill.map(sk => {
        const savedPp = run.ppMap[sid][sk.skill_id];
        return savedPp != null ? Object.assign({}, sk, { power_point: Math.max(0, Number(savedPp)) }) : sk;
      });
    }
    return out;
  });
  return Object.assign({}, f, { servants });
}

// 供 map_fight.js 在 round=1 / bench 替补创建我方单位时注入迷宫残血与剩余 PP
function applyMazePersistenceToUnit(unit) {
  // Area 99「奥西里斯的宝藏」(1574020100) 为独立挑战关，不吃探索续航
  if (S.mapState && Number(S.mapState.barrierId) === 1574020100) return;
  const run = S.mazeState && S.mazeState.run;
  if (!run || !unit) return;
  const sid = Number(unit.id);
  if (run.hpMap && run.hpMap[sid] != null) {
    // 残血注入（至少留 1 血防零血进场触发即时判空，真正 0 血在下次探索前清零）
    unit.hp = Math.max(1, Math.min(unit.maxHp, Number(run.hpMap[sid])));
  }
  if (run.ppMap && run.ppMap[sid] && Array.isArray(unit.skills)) {
    const skillsState = {};
    for (const sk of unit.skills) {
      const saved = run.ppMap[sid][sk.id];
      if (saved != null) sk.pp = Math.max(0, Number(saved));
      skillsState[sk.id] = sk.pp;
    }
    unit.skillsState = skillsState;
  }
}

// 战后记录最新 HP/PP（胜利、战败、撤退均调用；mkAllyUnit.skills 形如 [{id, pp}]）
function snapshotFightHpPp(fightSt) {
  if (fightSt && Number(fightSt.copyId) === 1574020100) return;
  const run = S.mazeState && S.mazeState.run;
  if (!run || !fightSt) return;
  if (!run.hpMap) run.hpMap = {};
  if (!run.maxHpMap) run.maxHpMap = {};
  if (!run.ppMap) run.ppMap = {};
  for (const u of (fightSt.allies || [])) {
    const sid = Number(u.id);
    run.hpMap[sid] = Math.max(0, Math.floor(Number(u.hp) || 0));
    if (Number(u.maxHp) > 0) run.maxHpMap[sid] = Math.floor(Number(u.maxHp));
    if (Array.isArray(u.skills)) {
      const pp = {};
      for (const sk of u.skills) pp[Number(sk.id)] = Math.max(0, Number(sk.pp) || 0);
      run.ppMap[sid] = pp;
    }
  }
}

// 迷宫战斗胜利回调（由 map_fight.onBattleWon 调用）
function settleBattleWon(conn, copyId, fightSt, cfg) {
  const s = st();
  const run = s.run;
  const isTreasure = Number(copyId) === 1574020100 || !!(cfg && cfg.isTreasureCopy);
  if (!isTreasure) snapshotFightHpPp(fightSt);
  const rewards = []; // [typeId, num]
  const itemRewardsForPanel = [];
  const dropServantsForPanel = [];

  // 1) 星砂保底掉落
  const sand = (cfg && cfg.sandReward) || 15;
  L.addScore(conn, D.SCORE_STAR_SAND, sand);
  itemRewardsForPanel.push({ type: D.ITEM_STAR_SAND, num: sand });

  // 2) 金币基础奖励
  const silver = isTreasure ? 5000 : (400 + ((run && run.area) || 1) * 150);
  S.roleAsset.silver = (Number(S.roleAsset.silver) || 0) + silver;
  pushAssetChange(conn);

  // 3) 掉落池展开（绝不把 32000059 直接入包！）
  const curCid = isTreasure ? 1573 : (run ? run.chapter : 1571);
  const curAid = isTreasure ? 99 : ((run && run.area) || 1);
  const ch = chapterSt(curCid);
  if (isTreasure) {
    // Area 99「奥西里斯的宝藏」丰厚掉落：1 原初圣器遗物箱 + 1 随机埃及限定/音符家具或素材 + 30% 限定誓灵
    rewards.push([21007000, 1]);
    itemRewardsForPanel.push({ type: 21007000, num: 1 });
    const furPick = 45000005 + Math.floor(Math.random() * 9);
    rewards.push([furPick, 1]);
    itemRewardsForPanel.push({ type: furPick, num: 1 });
    const tPool = D.AREA_LIMITED_SERVANTS[1573][99];
    if (Math.random() < 0.35) {
      const stype = tPool[Math.floor(Math.random() * tPool.length)];
      const isNew = !ch.gotServants.includes(stype);
      if (isNew) ch.gotServants.push(stype);
      L.grantGoods(30000000 + stype, 1, conn);
      dropServantsForPanel.push({ id: stype, val: 1, type: isNew ? 1 : 0 });
    }
  } else {
    const pool = D.REWARDS_POOL[(cfg && cfg.dropPoolId) || 1] || [];
    const limitedPool = (cfg && cfg.limitedServant)
      ? [cfg.limitedServant]
      : ((D.AREA_LIMITED_SERVANTS[curCid] || {})[curAid] || []);
    if (limitedPool.length && Math.random() < 0.25) {
      const stype = limitedPool[Math.floor(Math.random() * limitedPool.length)];
      const isNew = !ch.gotServants.includes(stype);
      if (isNew) ch.gotServants.push(stype);
      L.grantGoods(30000000 + stype, 1, conn);
      dropServantsForPanel.push({ id: stype, val: 1, type: isNew ? 1 : 0 });
    } else if (pool.includes(D.ITEM_RANDOM_SR_PLACEHOLDER) && Math.random() < 0.20) {
      const stype = D.RANDOM_SR_EXPAND_POOL[Math.floor(Math.random() * D.RANDOM_SR_EXPAND_POOL.length)];
      L.grantGoods(30000000 + stype, 1, conn);
      dropServantsForPanel.push({ id: stype, val: 1, type: 0 });
    }
    const matPool = pool.filter(id => id !== D.ITEM_RANDOM_SR_PLACEHOLDER && id < 30000000 && id !== D.ITEM_STAR_SAND && id !== D.ITEM_MAZE_TICKET);
    if (matPool.length) {
      const pick = matPool[Math.floor(Math.random() * matPool.length)];
      rewards.push([pick, 1]);
      itemRewardsForPanel.push({ type: pick, num: 1 });
    }
  }

  // 4) 推进 pendingBattle 关联事件（仅探索内战斗）
  // 注意：客户端 CopyMgr.updateNowCopyPoint 会把 157103xxxx/157104xxxx 截断为 1571030000/1571040000 发 m_copy_fight_tos，
  // 因此必须同时兼容精确匹配与万位截断匹配！
  const pb = !isTreasure && run && run.pendingBattle;
  const pbMatches = pb && (
    Number(pb.copyId) === Number(copyId) ||
    Math.floor(Number(pb.copyId) / 10000) * 10000 === Number(copyId)
  );
  if (pbMatches) {
    const ev = Number(pb.onWinEvent);
    const wasDone = ev > 0 && hasDone(ch, ev);
    if (ev > 0) markDone(ch, ev);
    if (ev === 300105 || ev === 300205 || ev === 300305) {
      if (!Array.isArray(run.defeatedInRun)) run.defeatedInRun = [];
      if (!run.defeatedInRun.includes(ev)) run.defeatedInRun.push(ev);
    }

    // 首通专属奖励（如高难拉/荷鲁斯/奥西里斯遗物箱、41000003 沙上楼阁头像框、45000011 音符家具、挑战券）
    // R61：始终即时入包落盘（防断线丢奖）；若 delayPopup=true 则不进结算面板，改走返图 REWARD_TYPE_MAZE_DELAY(7) 剧情后弹窗
    if (!wasDone && pb.firstReward) {
      const rNum = pb.firstReward.num || 1;
      rewards.push([pb.firstReward.id, rNum]);
      if (pb.delayPopup) {
        if (!Array.isArray(run.pendingDelayRewards)) run.pendingDelayRewards = [];
        run.pendingDelayRewards.push({ id: pb.firstReward.id, num: rNum });
      } else {
        itemRewardsForPanel.push({ type: pb.firstReward.id, num: rNum });
      }
    }

    // 雕像 2 胜后发放钥匙 60000007
    if (ev === 101601 && !hasBagItem(D.ITEM_KEY)) {
      rewards.push([D.ITEM_KEY, 1]);
      itemRewardsForPanel.push({ type: D.ITEM_KEY, num: 1 });
    }
    // 第一章周回首战（200103/200203/200303）胜后登记周回区域
    if (pb.unlockWeekArea && !ch.weekLoops.includes(Number(pb.unlockWeekArea))) {
      ch.weekLoops.push(Number(pb.unlockWeekArea));
    }
    // 第三章索贝克终试炼 700815 胜利：自动传回中央大门 (7,4) 与斯芬克斯试炼对称，防止卡在孤岛 3
    if (ev === 700815) {
      run.pos = 7004;
      const nextArea = areaOfNode(run.chapter, 7004);
      if (nextArea > 0) run.area = nextArea;
      visitAndSyncRate(conn, ch, run, 7004);
    }
    // 第三章终战奥西里斯 700904 胜利：解锁 Layer 2 + 开启斯芬克斯/索贝克周回 + 主线通关
    if (ev === 700904) {
      ch.mainCleared = true;
      unlockLayer(ch, 2);
      if (!ch.weekLoops.includes(2)) ch.weekLoops.push(2);
      if (!ch.weekLoops.includes(3)) ch.weekLoops.push(3);
      if (s.eventNum < 6) s.eventNum = 6;
      log('[maze] 第三章『冥黯之始』主线剧情通关！已解锁 Layer 2 与全周回试炼');
    }
    // 第二章努特首战 1100103 胜利：登记 Area 2 周回
    if (ev === 1100103 && !ch.weekLoops.includes(2)) ch.weekLoops.push(2);
    // 第三章伊姆霍特普首战 1200103 胜利：登记 Area 1 周回
    if (ev === 1200103 && !ch.weekLoops.includes(1)) ch.weekLoops.push(1);

    // 安排返图后播放的剧情（val 恒为 0：杜绝 playTheater 结束回传 ev 引发死循环或重复开战！）
    if (pb.onWinTheater) {
      run.pendingTheater = { id: pb.onWinTheater, val: Number(pb.onWinTrigger) || 0 };
    } else if (pb.endTheater) {
      run.pendingTheater = { id: pb.endTheater, val: 0 };
    }
    run.pendingBattle = null;
  }

  // 发放非弹窗包（战斗结算面板自带 item_reward 展示，不弹双窗）
  if (rewards.length) grantMazeItems(conn, rewards, { noPopup: true });

  fightSt.silverReward = silver;
  fightSt.itemRewards = itemRewardsForPanel;
  fightSt.dropServants = dropServantsForPanel;
  saveState();
  if (isTreasure) {
    // 刷新第三章概览与红点（每日首免消耗后客户端立即切"持有：N"）
    handlers.m_maze_chapter_brief_tos(conn, { chapter_id: 1573 });
    pushRedPoints(conn);
  }
  log(`[maze] 迷宫战斗胜利 copy=${copyId}${isTreasure ? '[宝藏]' : ''} 星砂+${sand} 银币+${silver} 掉落=${itemRewardsForPanel.length}件`);
}

function onMazeBattleAbort(fightSt) {
  const s = st();
  if (!s.run) return;
  snapshotFightHpPp(fightSt);
  s.run.pendingBattle = null;
  saveState();
}

// =========================================================================
// 事件触发执行器（第一章 Map 1000 全量 64 事件 + 剧情 tempTrigger 指令）
// =========================================================================
function syncCh1AfterChange(conn, ch, run, prevLayerMask, prevBlockPosMap) {
  const snap = buildCh1Snapshot(ch, run);
  if (ch.layerMask !== prevLayerMask) pushLayer(conn, ch.layerMask);
  // 推送变更后的障碍（包含已清除归 0 的格）
  const nextBlocks = new Map(snap.blockout_list.map(b => [b.id, b.val]));
  for (const [pos, oldVal] of prevBlockPosMap.entries()) {
    const nv = nextBlocks.get(pos) || 0;
    if (nv !== oldVal) pushBlockout(conn, pos, nv);
  }
  for (const [pos, nv] of nextBlocks.entries()) {
    if (!prevBlockPosMap.has(pos)) pushBlockout(conn, pos, nv);
  }
  return snap;
}

function handleCh1TriggerId(conn, ch, run, id) {
  const prevLayer = ch.layerMask;
  const prevSnap = buildCh1Snapshot(ch, run);
  const prevBlocks = new Map(prevSnap.blockout_list.map(b => [b.id, b.val]));
  const prevObjs = new Set(prevSnap.event_obj_list.map(o => o.id));

  const hideIds = [];
  const finishAndSync = () => {
    const nextSnap = syncCh1AfterChange(conn, ch, run, prevLayer, prevBlocks);
    const nextIds = new Set(nextSnap.event_obj_list.map(o => o.id));
    for (const oldId of prevObjs) {
      if (!nextIds.has(oldId)) hideIds.push(oldId);
    }
    for (const hid of hideIds) pushEventObj(conn, { id: hid, status: 0, effect: EFF_SHOW, val: 0, event_id: hid });
    for (const o of nextSnap.event_obj_list) {
      if (!prevObjs.has(o.id) || o.id === id) pushEventObj(conn, o);
    }
    saveState();
  };

  // 1) 11 个宝箱
  if (D.CH1_CHESTS[id]) {
    if (!hasDone(ch, id)) {
      markDone(ch, id);
      const c = D.CH1_CHESTS[id];
      grantMazeItems(conn, [[c.item, c.num]]);
      log(`[maze] 开启宝箱 ${id} → item=${c.item}×${c.num}`);
    }
    finishAndSync();
    return;
  }

  // 2) 通用离开迷宫指令（100803：103110081 / 103110162 选「离开迷宫」）
  if (id === 100803) {
    doQuitExplore(conn);
    return;
  }

  // 3) 传送回门 1 指令（100706：雕像 1 战后 103110072 选「返回之前封闭的门处」）
  if (id === 100706) {
    run.pos = 15004;
    const nextArea = areaOfNode(run.chapter, 15004);
    if (nextArea > 0) run.area = nextArea;
    visitAndSyncRate(conn, ch, run, 15004);
    saveState();
    conn.sendToc('m_maze_transfer_toc', { pos: 15004 });
    finishAndSync();
    // 传送抵达 (15,4) 后自动触发昏暗走道 100802（或手电筒照明 101001），客户端会在传送动画结束后通过 doTempEvent 播放
    if (hasDone(ch, 100701) && !hasDone(ch, 100802)) {
      handleCh1TriggerId(conn, ch, run, 100802);
    } else if (hasDone(ch, 100802) && !hasDone(ch, 101001)) {
      handleCh1TriggerId(conn, ch, run, 101001);
    }
    return;
  }

  // 4) 荷鲁斯初遇 (16,8)
  if (id === 100201) {
    if (hasDone(ch, 100201)) return;
    markDone(ch, 100201);
    finishAndSync();
    pushTheaterNow(conn, 0, 103110021);
    return;
  }

  // 5) 封闭门 1 (15,4) -> 开启 Layer 2
  if (id === 100501) {
    if (hasDone(ch, 100501)) return;
    markDone(ch, 100501);
    unlockLayer(ch, 2);
    finishAndSync();
    pushTheaterNow(conn, 0, 103110051);
    return;
  }

  // 6) Layer 2 荷鲁斯 (16,2)
  if (id === 100601) {
    if (hasDone(ch, 100601)) return;
    markDone(ch, 100601);
    finishAndSync();
    pushTheaterNow(conn, 0, 103110061);
    return;
  }

  // 7) 雕像 1 (16,1)：点雕像播选择剧情 103110071(event_id=0) -> 选挑战回传 100703 开战
  if (id === 100701) {
    if (hasDone(ch, 100701)) return;
    pushTheaterNow(conn, 0, 103110071);
    return;
  }
  if (id === 100703) {
    if (hasDone(ch, 100701)) return;
    prepareMazeBattle(conn, 1571031001, { onWinEvent: 100701, onWinTheater: 103110072 });
    return;
  }

  // 8) 昏暗走道 100802 -> 发放手电筒 60000006 + 播 103110081(选离开回传 100803)
  if (id === 100802) {
    if (hasDone(ch, 100802)) return;
    markDone(ch, 100802);
    if (!hasBagItem(D.ITEM_FLASHLIGHT)) {
      grantMazeItems(conn, [[D.ITEM_FLASHLIGHT, 1]]);
    }
    finishAndSync();
    pushTheaterNow(conn, 0, 103110081);
    return;
  }

  // 9) 使用手电筒 101001 -> 开启 Layer 3 + 解锁区域 2「上行回廊」
  if (id === 101001) {
    if (hasDone(ch, 101001)) return;
    if (!hasBagItem(D.ITEM_FLASHLIGHT)) grantMazeItems(conn, [[D.ITEM_FLASHLIGHT, 1]], { noPopup: true });
    markDone(ch, 101001);
    unlockLayer(ch, 3);
    unlockArea(ch, 2);
    finishAndSync();
    playTheaterChain(conn, run, [103110101, 103110102]);
    return;
  }

  // 10) 封闭门 2 (6,7)
  if (id === 101301) {
    if (hasDone(ch, 101301)) return;
    markDone(ch, 101301);
    finishAndSync();
    pushTheaterNow(conn, 0, 103110131);
    return;
  }

  // 11) Layer 3 荷鲁斯 (3,3) -> 开启 Layer 4
  if (id === 101401) {
    if (hasDone(ch, 101401)) return;
    markDone(ch, 101401);
    unlockLayer(ch, 4);
    finishAndSync();
    pushTheaterNow(conn, 0, 103110141);
    return;
  }

  // 12) 索贝克彩蛋（101501 / 101503 / 101505 / 101507）
  if (id === 101501 || id === 101503 || id === 101505 || id === 101507) {
    if (hasDone(ch, 101507)) return;
    const stepMap = { 101501: [1, 103110151], 101503: [2, 103110152], 101505: [3, 103110153], 101507: [4, 103110154] };
    const [nextClick, thId] = stepMap[id];
    if (id === 101507) {
      run.sobekClicks = 4;
      finishAndSync();
      playTheaterThenBattle(conn, run, thId, 1571032001, { onWinEvent: 101507, onWinTheater: 103110122 });
    } else {
      if ((Number(run.sobekClicks) || 0) >= nextClick) return;
      run.sobekClicks = nextClick;
      finishAndSync();
      pushTheaterNow(conn, 0, thId);
    }
    return;
  }

  // 13) 雕像 2 (4,1) -> 101603 开战 -> 胜后拿钥匙 60000007
  if (id === 101601) {
    if (hasDone(ch, 101601)) return;
    pushTheaterNow(conn, 0, 103110161);
    return;
  }
  if (id === 101603) {
    if (hasDone(ch, 101601)) return;
    prepareMazeBattle(conn, 1571034001, { onWinEvent: 101601, onWinTheater: 103110162 });
    return;
  }

  // 14) 持钥匙回 (6,7) 与荷鲁斯开门 101801 -> 开 Layer 5 + Layer 6 + 解锁区域 3「大墓室」
  if (id === 101801) {
    if (hasDone(ch, 101801)) return;
    markDone(ch, 101801);
    unlockLayer(ch, 5);
    unlockLayer(ch, 6);
    unlockArea(ch, 3);
    finishAndSync();
    pushTheaterNow(conn, 0, 103110181);
    return;
  }

  // 15) 大墓室索贝克 (3,9)
  if (id === 102001) {
    if (hasDone(ch, 102001)) return;
    markDone(ch, 102001);
    finishAndSync();
    pushTheaterNow(conn, 0, 103110201);
    return;
  }

  // 16) 雕像 3 (3,8)：简单-拉试炼 -> 传送觐见之殿
  if (id === 102101) {
    if (hasDone(ch, 102101)) return;
    pushTheaterNow(conn, 0, 103110211);
    return;
  }
  if (id === 102103) {
    if (hasDone(ch, 102101)) return;
    prepareMazeBattle(conn, 1571010001, { onWinEvent: 102101, onWinTheater: 103110212 });
    return;
  }
  if (id === 102106) {
    if (hasDone(ch, 102106)) return;
    pushTheaterNow(conn, 0, 103110213);
    return;
  }
  if (id === 102110) {
    if (hasDone(ch, 102106)) return;
    markDone(ch, 102106);
    unlockLayer(ch, 7);
    unlockArea(ch, 4);
    run.pos = 11014;
    run.area = 4;
    visitAndSyncRate(conn, ch, run, 11014);
    finishAndSync();
    conn.sendToc('m_maze_transfer_toc', { pos: 11014 });
    pushTheaterNow(conn, 0, 103110221);
    return;
  }

  // 17) 觐见之殿荷鲁斯 (14,13) -> 开 Layer 8
  if (id === 102301) {
    if (hasDone(ch, 102301)) return;
    markDone(ch, 102301);
    unlockLayer(ch, 8);
    finishAndSync();
    pushTheaterNow(conn, 0, 103110231);
    return;
  }

  // 18) 觐见之殿拉 (17,13) -> 第一章主线通关！解锁第二章 + 开放二复刻彩蛋（阿努凯特/萨提特）
  if (id === 102401) {
    if (hasDone(ch, 102401)) return;
    markDone(ch, 102401);
    finishAndSync();
    pushTheaterNow(conn, 0, 103110241);
    return;
  }
  if (id === 102404) {
    if (hasDone(ch, 102404)) return;
    markDone(ch, 102404);
    ch.mainCleared = true;
    chapterSt(1572).opened = CH_OPEN;
    const s = st();
    if (s.eventNum < 2) s.eventNum = 2;
    finishAndSync();
    pushTheaterNow(conn, 0, 103110242);
    pushRedPoints(conn);
    log('[maze] 第一章『圣域提米诺斯』主线剧情通关！已解锁第二章与二复刻彩蛋');
    return;
  }

  // 19) 三条周回试炼（凯布利 2001 / 普塔 2002 / 贝斯特 2003）
  // meet: 偶遇对白 + 提示剧情（绝不循环！）；open: 首战开周回（或直接播开启剧情）；fight: 周回战斗（先播 preTh，自动寻路自动跳过）
  const weekDefs = {
    200101: { kind: 'meet', thChain: [103120011, 1031100061] },
    200103: { kind: 'open', preTh: 103120012, copyId: 1571110001, winTh: 1031100062, area: 1 },
    200108: { kind: 'fight', preTh: 103120014, copyId: 1571110001, endTheater: 103120016 },
    200201: { kind: 'meet', thChain: [103120021, 1031100063] },
    200203: { kind: 'open', preTh: 103120022, copyId: 1571120001, winTh: 1031100064, area: 2 },
    200208: { kind: 'fight', preTh: 103120024, copyId: 1571120001, endTheater: 103120026 },
    200301: { kind: 'meet', thChain: [103120031, 1031100065] },
    200303: { kind: 'open', preTh: 103120032, copyId: 1571130001, winTh: 1031100066, area: 3 },
    200308: { kind: 'fight', preTh: 103120034, copyId: 1571130001, endTheater: 103120036 },
  };
  if (weekDefs[id]) {
    const wd = weekDefs[id];
    if (wd.kind === 'meet') {
      if (hasDone(ch, id)) return;
      markDone(ch, id);
      finishAndSync();
      playTheaterChain(conn, run, wd.thChain);
    } else if (wd.kind === 'open') {
      if (hasDone(ch, id)) return;
      playTheaterThenBattle(conn, run, wd.preTh, wd.copyId, {
        onWinEvent: id, onWinTheater: wd.winTh, unlockWeekArea: wd.area,
      });
    } else {
      playTheaterThenBattle(conn, run, wd.preTh, wd.copyId, { onWinEvent: 0, endTheater: wd.endTheater });
    }
    return;
  }

  // 20) 三处高难拉的试炼传送门（3001 / 3002 / 3003；R61 落点改回走廊起点 10001/1005/6018 + 清 counter + 延迟弹窗 + 单轮防重）
  const raDefs = {
    300101: { kind: 'portal', th: 103130011 },
    300103: { kind: 'jump', toPos: 10001, needLayer: 3, th: 103130012 },
    300105: { kind: 'boss', preTh: 103130013, copyId: 1571010002, winTh: 103130014, reward: { id: 21007006, num: 1 }, delayPopup: true },
    300201: { kind: 'portal', th: 103130021 },
    300203: { kind: 'jump', toPos: 1005, needLayer: 5, th: 103130022 },
    300205: { kind: 'boss', preTh: 103130023, copyId: 1571010003, winTh: 103130024, reward: { id: 21007005, num: 1 }, delayPopup: true },
    300301: { kind: 'portal', th: 103130031 },
    300303: { kind: 'jump', toPos: 6018, needLayer: 5, th: 103130032 },
    300305: { kind: 'boss', preTh: 103130033, copyId: 1571010004, winTh: 103130034, reward: { id: 21007001, num: 1 }, delayPopup: true },
  };
  if (raDefs[id]) {
    const rd = raDefs[id];
    if (rd.kind === 'portal') {
      pushTheaterNow(conn, 0, rd.th);
    } else if (rd.kind === 'jump') {
      unlockLayer(ch, rd.needLayer);
      run.pos = rd.toPos;
      run.counter = 0;
      visitAndSyncRate(conn, ch, run, rd.toPos);
      finishAndSync();
      conn.sendToc('m_maze_transfer_toc', { pos: rd.toPos });
      conn.sendToc('m_maze_update_counter_toc', { counter: 0 });
      pushTheaterNow(conn, 0, rd.th);
    } else {
      if (Array.isArray(run.defeatedInRun) && run.defeatedInRun.includes(id)) return;
      playTheaterThenBattle(conn, run, rd.preTh, rd.copyId, {
        onWinEvent: id, onWinTheater: rd.winTh, firstReward: rd.reward, delayPopup: !!rd.delayPopup,
      });
    }
    return;
  }

  // 21) 二复刻彩蛋（1000801 阿努凯特 / 1000803 萨提特；通关第一章后开放，先播完整对白再开战）
  if (id === 1000801) {
    if (hasDone(ch, 1000801)) return;
    playTheaterChain(conn, run, [157110004, 157110005], {
      copyId: 1571035001,
      meta: { onWinEvent: 1000801, onWinTheater: 157110006 },
    });
    return;
  }
  if (id === 1000803) {
    if (hasDone(ch, 1000803)) return;
    markDone(ch, 1000803);
    finishAndSync();
    playTheaterChain(conn, run, [157110001, 157110002, 157110003]);
    return;
  }

  log(`[maze] 未映射触发事件 id=${id}（静默放行）`);
}

// =========================================================================
// 第二章（1572 / Map 2000 夕暮之径）触发执行器
// =========================================================================
function syncAfterChange(conn, cid, ch, run, prevLayerMask, prevBlockPosMap) {
  const snap = buildSnapshot(cid, run);
  if (ch.layerMask !== prevLayerMask) pushLayer(conn, ch.layerMask);
  const nextBlocks = new Map(snap.blockout_list.map(b => [b.id, b.val]));
  for (const [pos, oldVal] of prevBlockPosMap.entries()) {
    const nv = nextBlocks.get(pos) || 0;
    if (nv !== oldVal) pushBlockout(conn, pos, nv);
  }
  for (const [pos, nv] of nextBlocks.entries()) {
    if (!prevBlockPosMap.has(pos)) pushBlockout(conn, pos, nv);
  }
  return snap;
}

function healRunTeamFull(conn, run) {
  if (!run) return;
  run.hpMap = {};
  run.ppMap = {};
  saveState();
  if (conn) conn.sendToc('m_role_servant_formation_toc', { detail: buildMazeTeamPayload(run) });
}

function handleCh2TriggerId(conn, ch, run, id) {
  const prevLayer = ch.layerMask;
  const prevSnap = buildCh2Snapshot(ch);
  const prevBlocks = new Map(prevSnap.blockout_list.map(b => [b.id, b.val]));
  const prevObjs = new Set(prevSnap.event_obj_list.map(o => o.id));
  const finishAndSync = () => {
    const nextSnap = syncAfterChange(conn, 1572, ch, run, prevLayer, prevBlocks);
    const nextIds = new Set(nextSnap.event_obj_list.map(o => o.id));
    for (const oldId of prevObjs) {
      if (!nextIds.has(oldId)) pushEventObj(conn, { id: oldId, status: 0, effect: EFF_TRIGGER, val: 0, event_id: oldId });
    }
    for (const o of nextSnap.event_obj_list) {
      if (!prevObjs.has(o.id)) pushEventObj(conn, o);
    }
    saveState();
  };

  // 1) 6 只音符家具宝箱（500101..500106 -> 45000006..45000011）
  if (D.CH2_CHESTS[id]) {
    if (hasDone(ch, id)) return;
    markDone(ch, id);
    const c = D.CH2_CHESTS[id];
    grantMazeItems(conn, [[c.item, c.num]]);
    finishAndSync();
    return;
  }

  // 2) 主线剧情链（Map 2000 三区为 3 座独立孤岛：400201 传 4009 区2；400501 传 6010 区3）
  if (id === 400201) {
    if (hasDone(ch, 400201)) return;
    markDone(ch, 400201);
    unlockArea(ch, 2);
    L.addScore(conn, D.SCORE_STAR_SAND, 30);
    run.pos = 4009;
    run.area = 2;
    visitAndSyncRate(conn, ch, run, 4009);
    finishAndSync();
    conn.sendToc('m_maze_transfer_toc', { pos: 4009 });
    playTheaterChain(conn, run, [103240021, 103240031]);
    return;
  }
  if (id === 400401) {
    if (hasDone(ch, 400401)) return;
    markDone(ch, 400401);
    L.addScore(conn, D.SCORE_STAR_SAND, 30);
    finishAndSync();
    pushTheaterNow(conn, 0, 103240041);
    return;
  }
  if (id === 400501) {
    if (hasDone(ch, 400501)) return;
    markDone(ch, 400501);
    unlockArea(ch, 3);
    L.addScore(conn, D.SCORE_STAR_SAND, 30);
    run.pos = 6010;
    run.area = 3;
    visitAndSyncRate(conn, ch, run, 6010);
    finishAndSync();
    conn.sendToc('m_maze_transfer_toc', { pos: 6010 });
    pushTheaterNow(conn, 0, 103240051);
    return;
  }
  if (id === 400801) {
    if (hasDone(ch, 400801)) return;
    playTheaterThenBattle(conn, run, 103240081, 1571035002, {
      onWinEvent: 400801, onWinTheater: 103240082,
      firstReward: { id: D.ITEM_STAR_SAND, num: 30 },
    });
    return;
  }
  if (id === 400808) {
    if (hasDone(ch, 400808)) return;
    playTheaterThenBattle(conn, run, 103240083, 1571010005, {
      onWinEvent: 400808, onWinTheater: 103240084,
      firstReward: { id: 45000011, num: 1 },
    });
    return;
  }
  if (id === 400901) {
    if (hasDone(ch, 400901)) return;
    markDone(ch, 400901);
    ch.mainCleared = true;
    unlockLayer(ch, 2);
    if (!ch.weekLoops.includes(3)) ch.weekLoops.push(3);
    // 解锁第三章
    chapterSt(1573).opened = CH_OPEN;
    const s = st();
    if (s.eventNum < 4) s.eventNum = 4;
    L.addScore(conn, D.SCORE_STAR_SAND, 50);
    finishAndSync();
    pushTheaterNow(conn, 0, 103240091);
    pushRedPoints(conn);
    log('[maze] 第二章『夕暮之径』主线剧情通关！已解锁 Layer 2、塞赫美特周回与第三章 1573');
    return;
  }

  // 3) 支线切磋 600101 / 600201 / 600301（使用 CfgCopy 真实 1571035003..05）
  const sideMap = {
    600101: { preTh: 103260011, copyId: 1571035003, winTh: 103260012, reward: { id: 45000012, num: 1 } },
    600201: { preTh: 103260021, copyId: 1571035004, winTh: 103260022, reward: { id: 45000013, num: 1 } },
    600301: { preTh: 103260031, copyId: 1571035005, winTh: 103260032, reward: { id: 21104000, num: 1 } },
  };
  if (sideMap[id]) {
    if (hasDone(ch, id)) return;
    const sm = sideMap[id];
    playTheaterThenBattle(conn, run, sm.preTh, sm.copyId, {
      onWinEvent: id, onWinTheater: sm.winTh, firstReward: sm.reward,
    });
    return;
  }

  // 4) 三阶高难荷鲁斯（CfgCopy 1571010006/07/08；600401 Lv70 -> 600501 Lv75 -> 600601 Lv80）
  const horusMap = {
    600401: { preTh: 103260041, copyId: 1571010006, winTh: 103260042, reward: { id: 21007000, num: 1 } },
    600501: { preTh: 103260051, copyId: 1571010007, winTh: 103260052, reward: { id: 21007000, num: 1 } },
    600601: { preTh: 103260061, copyId: 1571010008, winTh: 103260062, reward: { id: 21007000, num: 1 } },
  };
  if (horusMap[id]) {
    if (id !== 600601 && hasDone(ch, id)) return;
    const hm = horusMap[id];
    playTheaterThenBattle(conn, run, hm.preTh, hm.copyId, {
      onWinEvent: id, onWinTheater: hm.winTh, firstReward: hm.reward,
    });
    return;
  }

  // 5) 恢复之泉 600701（满血满 PP，event_id=0 绝不循环）
  if (id === 600701) {
    healRunTeamFull(conn, run);
    pushTheaterNow(conn, 0, 103260071);
    log('[maze] Ch2 恢复之泉 600701：全队 HP/PP 恢复满值');
    return;
  }

  // 6) 周回试炼 + 自动寻路终点（CfgCopy 1571140001 塞赫美特 / 1571150001 努特）
  if (id === 600801 || id === 600802) {
    playTheaterThenBattle(conn, run, 103260081, 1571140001, { onWinEvent: 0, endTheater: 103260083 });
    return;
  }
  if (id === 1100101) {
    if (hasDone(ch, 1100101)) return;
    markDone(ch, 1100101);
    finishAndSync();
    pushTheaterNow(conn, 0, 1032110011);
    return;
  }
  if (id === 1100103) {
    if (hasDone(ch, 1100103)) return;
    playTheaterThenBattle(conn, run, 1032110012, 1571150001, { onWinEvent: 1100103, onWinTheater: 1032110013 });
    return;
  }
  if (id === 1100108 || id === 1100109) {
    playTheaterThenBattle(conn, run, 1032110014, 1571150001, { onWinEvent: 0, endTheater: 1032110016 });
    return;
  }

  // 7) 3 尊雕像（1100201..03 触发选择剧情 -> tempTrigger 1100401..03 开战；CfgCopy 1571035006..08）
  const stTh = { 1100201: 1032110031, 1100202: 1032110032, 1100203: 1032110033 };
  if (stTh[id]) {
    if (hasDone(ch, id)) return;
    pushTheaterNow(conn, 0, stTh[id]);
    return;
  }
  const stFight = {
    1100401: { ev: 1100201, copyId: 1571035006, winTh: 1032110051 },
    1100402: { ev: 1100202, copyId: 1571035007, winTh: 1032110052 },
    1100403: { ev: 1100203, copyId: 1571035008, winTh: 1032110053 },
  };
  if (stFight[id]) {
    const sf = stFight[id];
    if (hasDone(ch, sf.ev)) return;
    prepareMazeBattle(conn, sf.copyId, { onWinEvent: sf.ev, onWinTheater: sf.winTh, firstReward: { id: 31000015, num: 1 } });
    return;
  }

  log(`[maze] Ch2 未映射触发事件 id=${id}（静默放行）`);
}

// =========================================================================
// 第三章（1573 / Map 3000 冥黯之始）触发执行器
// =========================================================================
function handleCh3TriggerId(conn, ch, run, id) {
  const prevLayer = ch.layerMask;
  const prevSnap = buildCh3Snapshot(ch);
  const prevBlocks = new Map(prevSnap.blockout_list.map(b => [b.id, b.val]));
  const prevObjs = new Set(prevSnap.event_obj_list.map(o => o.id));
  const finishAndSync = () => {
    const nextSnap = syncAfterChange(conn, 1573, ch, run, prevLayer, prevBlocks);
    const nextIds = new Set(nextSnap.event_obj_list.map(o => o.id));
    for (const oldId of prevObjs) {
      if (!nextIds.has(oldId)) pushEventObj(conn, { id: oldId, status: 0, effect: EFF_TRIGGER, val: 0, event_id: oldId });
    }
    for (const o of nextSnap.event_obj_list) {
      if (!prevObjs.has(o.id)) pushEventObj(conn, o);
    }
    saveState();
  };

  // 1) 5 只宝箱（701601..701605 -> 秩序之契×1 + 50 星砂）
  if (D.CH3_CHESTS[id]) {
    if (hasDone(ch, id)) return;
    markDone(ch, id);
    const c = D.CH3_CHESTS[id];
    const items = [[c.item, c.num]];
    if (c.extraSand) items.push([D.ITEM_STAR_SAND, c.extraSand]);
    grantMazeItems(conn, items);
    finishAndSync();
    return;
  }

  // 2) (7,4) 斯芬克斯 & 索贝克开场（Map 3000 区2/区3 为独立孤岛：解锁并无缝传送到试炼入口 9003 / 5005）
  if (id === 700402) {
    if (hasDone(ch, 700402)) return;
    markDone(ch, 700402);
    unlockArea(ch, 2);
    L.addScore(conn, D.SCORE_MAZE_TICKET, 1);
    run.pos = 9003;
    run.area = 2;
    visitAndSyncRate(conn, ch, run, 9003);
    finishAndSync();
    conn.sendToc('m_maze_transfer_toc', { pos: 9003 });
    pushTheaterNow(conn, 0, 103370042);
    return;
  }
  if (id === 700405) {
    if (hasDone(ch, 700405)) return;
    markDone(ch, 700405);
    unlockArea(ch, 3);
    L.addScore(conn, D.SCORE_MAZE_TICKET, 1);
    run.pos = 5005;
    run.area = 3;
    visitAndSyncRate(conn, ch, run, 5005);
    finishAndSync();
    conn.sendToc('m_maze_transfer_toc', { pos: 5005 });
    pushTheaterNow(conn, 0, 103370043);
    return;
  }

  // 3) 斯芬克斯三步猜谜链（700502 -> 700602/04/06 -> 700702/04/06）
  if (id === 700502) {
    if (hasDone(ch, 700502)) return;
    markDone(ch, 700502);
    L.addScore(conn, D.SCORE_MAZE_TICKET, 1);
    finishAndSync();
    pushTheaterNow(conn, 0, 103370053);
    return;
  }
  if (id === 700602 || id === 700604 || id === 700606) {
    if (hasDone(ch, 700606)) return;
    markDone(ch, 700606);
    L.addScore(conn, D.SCORE_MAZE_TICKET, 1);
    finishAndSync();
    pushTheaterNow(conn, 0, 103370064);
    return;
  }
  if (id === 700702 || id === 700704 || id === 700706) {
    if (hasDone(ch, 700706)) return;
    markDone(ch, 700706);
    L.addScore(conn, D.SCORE_MAZE_TICKET, 2);
    run.pos = 7004;
    run.area = 1;
    visitAndSyncRate(conn, ch, run, 7004);
    finishAndSync();
    conn.sendToc('m_maze_transfer_toc', { pos: 7004 });
    pushTheaterNow(conn, 0, 103370072);
    return;
  }

  // 4) 索贝克三战链（CfgCopy 1571045001..03；700802 -> 700808 -> 700815）
  const sobekMap = {
    700802: { preTh: 103370081, copyId: 1571045001, winTh: 103370082 },
    700808: { preTh: 103370083, copyId: 1571045002, winTh: 103370084 },
    700815: { preTh: 103370085, copyId: 1571045003, winTh: 103370086 },
  };
  if (sobekMap[id]) {
    if (hasDone(ch, id)) return;
    const sm = sobekMap[id];
    playTheaterThenBattle(conn, run, sm.preTh, sm.copyId, {
      onWinEvent: id, onWinTheater: sm.winTh,
      firstReward: { id: D.ITEM_MAZE_TICKET, num: 1 },
    });
    return;
  }

  // 5) 中央大门 700901 与奥西里斯主线终战 700904（CfgCopy 1571010009 简单-奥西里斯）
  if (id === 700901) {
    if (hasDone(ch, 700901)) return;
    markDone(ch, 700901);
    L.addScore(conn, D.SCORE_MAZE_TICKET, 2);
    finishAndSync();
    pushTheaterNow(conn, 0, 103370091);
    return;
  }
  if (id === 700904) {
    if (hasDone(ch, 700904)) return;
    playTheaterThenBattle(conn, run, 103370092, 1571010009, {
      onWinEvent: 700904, onWinTheater: 103370093,
      firstReward: { id: D.ITEM_MAZE_TICKET, num: 3 },
    });
    return;
  }

  // 6) 支线一：四大天王与哥布林（CfgCopy 1571045004..06；701002 -> 701009 -> 701016）
  const kingMap = {
    701002: { preTh: 103370102, copyId: 1571045004, winTh: 103370103 },
    701009: { preTh: 103370104, copyId: 1571045005, winTh: 103370105 },
    701016: { preTh: 103370106, copyId: 1571045006, winTh: 103370107 },
  };
  if (kingMap[id]) {
    if (hasDone(ch, id)) return;
    const km = kingMap[id];
    playTheaterThenBattle(conn, run, km.preTh, km.copyId, {
      onWinEvent: id, onWinTheater: km.winTh,
      firstReward: { id: D.ITEM_MAZE_TICKET, num: 2 },
    });
    return;
  }

  // 7) 支线二：索贝克捉迷藏（701101 -> 701106 -> 701112 -> 701114）
  const hideMap = {
    701101: { th: 103370111, tk: 1 },
    701106: { th: 103370113, tk: 1 },
    701112: { th: 103370115, tk: 0 },
    701114: { th: 103370116, tk: 2 },
  };
  if (hideMap[id]) {
    if (hasDone(ch, id)) return;
    const hm = hideMap[id];
    markDone(ch, id);
    if (hm.tk) L.addScore(conn, D.SCORE_MAZE_TICKET, hm.tk);
    finishAndSync();
    pushTheaterNow(conn, 0, hm.th);
    return;
  }

  // 8) 三阶高难奥西里斯（CfgCopy 1571010010/11/12；701202 Lv80 -> 701301 Lv90 -> 701401 Lv100 首通发「沙上楼阁」头像框 41000003）
  const osirisMap = {
    701202: { preTh: 103370121, copyId: 1571010010, winTh: 103370122, reward: { id: 21007000, num: 1 } },
    701301: { preTh: 103370131, copyId: 1571010011, winTh: 103370132, reward: { id: 21007000, num: 1 } },
    701401: { preTh: 103370141, copyId: 1571010012, winTh: 103370142, reward: { id: 41000003, num: 1 } },
  };
  if (osirisMap[id]) {
    if (id !== 701401 && hasDone(ch, id)) return;
    const om = osirisMap[id];
    playTheaterThenBattle(conn, run, om.preTh, om.copyId, {
      onWinEvent: id, onWinTheater: om.winTh, firstReward: om.reward,
    });
    return;
  }

  // 9) 恢复之泉 701501（event_id=0 绝不循环）
  if (id === 701501) {
    healRunTeamFull(conn, run);
    pushTheaterNow(conn, 0, 103260071);
    log('[maze] Ch3 恢复之泉 701501：全队 HP/PP 恢复满值');
    return;
  }

  // 10) 三条周回试炼 + 自动寻路终点（CfgCopy 1571160001 / 1571170001 / 1571180001）
  if (id === 702301 || id === 702302) {
    playTheaterThenBattle(conn, run, 103370231, 1571160001, { onWinEvent: 0, endTheater: 103370233 });
    return;
  }
  if (id === 702401 || id === 702402) {
    playTheaterThenBattle(conn, run, 103370241, 1571170001, { onWinEvent: 0, endTheater: 103370243 });
    return;
  }
  if (id === 1200101) {
    if (hasDone(ch, 1200101)) return;
    markDone(ch, 1200101);
    finishAndSync();
    pushTheaterNow(conn, 0, 1033120011);
    return;
  }
  if (id === 1200103) {
    if (hasDone(ch, 1200103)) return;
    playTheaterThenBattle(conn, run, 1033120012, 1571180001, { onWinEvent: 1200103, onWinTheater: 1033120013 });
    return;
  }
  if (id === 1200108 || id === 1200109) {
    playTheaterThenBattle(conn, run, 1033120014, 1571180001, { onWinEvent: 0, endTheater: 1033120016 });
    return;
  }

  // 11) 5 尊雕像/赛特残影（1200201..05 剧情 -> tempTrigger 1200401..05 战斗；CfgCopy 1571045007..11）
  const st3Th = {
    1200201: 1033120031, 1200202: 1033120032, 1200203: 1033120033,
    1200204: 1033120034, 1200205: 1033120035,
  };
  if (st3Th[id]) {
    if (hasDone(ch, id)) return;
    pushTheaterNow(conn, 0, st3Th[id]);
    return;
  }
  const st3Fight = {
    1200401: { ev: 1200201, copyId: 1571045007, winTh: 1033120051 },
    1200402: { ev: 1200202, copyId: 1571045008, winTh: 1033120052 },
    1200403: { ev: 1200203, copyId: 1571045009, winTh: 1033120053 },
    1200404: { ev: 1200204, copyId: 1571045010, winTh: 1033120054 },
    1200405: { ev: 1200205, copyId: 1571045011, winTh: 1033120055 },
  };
  if (st3Fight[id]) {
    const sf = st3Fight[id];
    if (hasDone(ch, sf.ev)) return;
    prepareMazeBattle(conn, sf.copyId, { onWinEvent: sf.ev, onWinTheater: sf.winTh, firstReward: { id: D.ITEM_STAR_SAND, num: 40 } });
    return;
  }

  log(`[maze] Ch3 未映射触发事件 id=${id}（静默放行）`);
}

// 统一退出探索并解锁编队
function doQuitExplore(conn) {
  const s = st();
  const run = s.run;
  const chapterId = (run && run.chapter) || 1571;
  s.run = null;
  // 仅当 S.mapState 是迷宫会话时释放编队锁（不触碰主线会话；pushTeamReset 在 servant.js）
  if (S.mapState && S.mapState.mazeRun) {
    require('./servant').pushTeamReset(conn);
    S.mapState = null;
  }
  saveState();
  conn.sendToc('m_maze_quit_toc', {});
  // 二复刻 boxRewards={}，发空 rewards 让客户端自动切回 MazeAreaPanel
  conn.sendToc('m_maze_copy_end_reward_toc', {
    chapter_id: chapterId,
    rewards: [],
    glory_stone: 0,
  });
  log(`[maze] 退出探索 chapter=${chapterId}`);
}

function sendMazeEnter(conn, opType) {
  const s = st();
  const run = s.run;
  if (!run) {
    conn.sendToc('m_common_tips_toc', { code: 704003 }); // 不在迷宫里
    return;
  }
  const ch = chapterSt(run.chapter);
  const cfg = D.CHAPTERS[run.chapter];
  const snap = buildSnapshot(run.chapter, run);
  // 首次进图播各章迎宾剧情；战后返图消费 pendingTheater（val 恒为 0 防止结束回环！）
  let theater = { id: 0, val: 0 };
  if (run.pendingTheater && run.pendingTheater.id) {
    theater = { id: Number(run.pendingTheater.id), val: Number(run.pendingTheater.val) || 0 };
    run.pendingTheater = null;
    saveState();
  } else if (Number(run.chapter) === 1571 && !hasDone(ch, 100101)) {
    markDone(ch, 100101);
    theater = { id: 103110011, val: 0 };
    saveState();
  } else if (Number(run.chapter) === 1572 && !hasDone(ch, 400101)) {
    markDone(ch, 400101);
    theater = { id: 103240011, val: 0 };
    saveState();
  } else if (Number(run.chapter) === 1573 && !hasDone(ch, 700101)) {
    markDone(ch, 700101);
    theater = { id: 103370011, val: 0 };
    saveState();
  }
  // R57：必须在 m_maze_enter_toc 之前无条件推编队详情，确保客户端同步执行 HeadHpItem.onGUI 时
  // 内存里已有带完整 power_point/max_power_point 的 fightSkills（修复配技后进图/满血重进报错并跳过开场剧情）
  const teamDetail = buildMazeTeamPayload(run);
  if (teamDetail) {
    conn.sendToc('m_role_servant_formation_toc', { detail: teamDetail });
  }
  // R61：战后返图延迟弹窗（紧排在 m_maze_enter_toc 之前下发，确保先入 BagMgr.delyShowGetList，
  // 待 MazeModule.playTheater 播完拉的战后对白后自动调用 checkDelyShowGetList 弹出金色遗物箱；
  // 若无剧情或命自动跳过则退回 reward_type=0 即时弹，杜绝滞留）
  if (Array.isArray(run.pendingDelayRewards) && run.pendingDelayRewards.length > 0) {
    const delayItems = run.pendingDelayRewards.slice();
    run.pendingDelayRewards = [];
    saveState();
    const canDelay = theater.id > 0 && !AUTO_SKIP_THEATERS.has(theater.id);
    conn.sendToc('m_goods_update_toc', {
      type: 1,
      reward_type: canDelay ? 7 : 0,
      goods: delayItems.map(it => ({
        id: 0,
        type_id: Number(it.id),
        cur_num: Math.max(1, Number(it.num) || 1),
        bag_type: L.bagTypeOf(Number(it.id)),
      })),
      replace_list: [],
    });
  }
  // ⚠️ op_type：客户端 MazeModule.m_maze_enter_toc 对 op_type != 0 走 EVENT_TIPS（把 op_type 当错误码），
  // 正常进图与战后返图均回 op_type: 0，确保走 openExplorePanel("updateNode") + 播放战后剧情！
  conn.sendToc('m_maze_enter_toc', {
    maze_id: cfg.mapID,
    pos: run.pos,
    born_point: run.bornPos,
    list: encodeVisitedList(ch, run, run.chapter),
    layer: ch.layerMask,
    blockout_list: snap.blockout_list,
    event_obj_list: snap.event_obj_list,
    theater, // C1 单对象 p_kvi！
    counter: Number(run.counter) || 0,
    op_type: 0,
  });
  log(`[maze] 进入迷宫 chapter=${run.chapter} map=${cfg.mapID} pos=${run.pos} layer=${ch.layerMask} objs=${snap.event_obj_list.length} th=${theater.id} (reqOp=${opType})`);
}

function areaBriefList(cid) {
  const cfg = D.CHAPTERS[cid];
  const ch = chapterSt(cid);
  const rate = exploreRateOf(cid);
  const today = new Date().toISOString().slice(0, 10);
  return cfg.areas.map(a => {
    if (a.needScore) {
      let val = AREA_UNLOCK; // 未达 50%
      if (rate >= a.needScore.rate) {
        val = ch.area99FreeDay !== today ? AREA_FIRST : 2;
      }
      return { id: a.id, val, type: 0 };
    }
    const unlocked = ch.unlockedAreas.includes(a.id);
    return {
      id: a.id,
      val: unlocked ? AREA_FIRST : AREA_LOCK,
      type: ch.weekLoops.includes(a.id) ? 1 : 0,
    };
  });
}

function teamLeaderSkinOf(teamId) {
  const f = S.formations && S.formations[teamId];
  const sid = f && Array.isArray(f.field) ? f.field.find(x => Number(x) > 0) : 0;
  const b = sid ? S.servants.find(x => Number(x.id) === Number(sid)) : null;
  return b ? (Number(b.skin_id) || (Number(b.type) * 100 + 1)) : 0;
}

// =========================================================================
// 协议处理器（装配在 collab 之后，拦截迷宫 init_barrier 与 157x copy_fight）
// =========================================================================
const handlers = {
  m_get_maze_brief_tos(conn) {
    if (!isMazeUnlocked()) {
      conn.sendToc('m_common_tips_toc', { code: 502002 });
      log('[maze] 拒绝进入：主线 2-2 未通关');
      return;
    }
    const s = st();
    const data = [1571, 1572, 1573].map(cid => {
      const ch = chapterSt(cid);
      const isOpen = chapterOpenState(cid);
      return {
        id: cid,
        is_open: isOpen,
        explore: exploreRateOf(cid),
        events: ch.doneEvents.slice(0, 32),
      };
    });
    conn.sendToc('m_get_maze_brief_toc', {
      data,
      status: (s.run && s.run.chapter) || 0,
      event_num: Math.min(6, Math.max(0, Number(s.eventNum) || 0)),
    });
    pushRedPoints(conn);
    log(`[maze] 迷宫总览 status=${(s.run && s.run.chapter) || 0} explore=[${data.map(d => d.id + ':' + d.explore + '%').join(',')}]`);
  },

  m_maze_chapter_brief_tos(conn, obj) {
    const cid = Number((obj && obj.chapter_id) || 1571);
    if (!D.CHAPTERS[cid]) {
      conn.sendToc('m_common_reply_toc', { proto_id: 0 });
      return;
    }
    const s = st();
    const ch = chapterSt(cid);
    const inThis = s.run && Number(s.run.chapter) === cid;
    conn.sendToc('m_maze_chapter_brief_toc', {
      reward_lv: ch.rewardLv,
      area: areaBriefList(cid),
      chapter_id: cid,
      team_leader: inThis ? teamLeaderSkinOf(s.run.teamId) : 0,
      now_area: inThis ? s.run.area : 0,
    });
    log(`[maze] 章概览 chapter=${cid} rewardLv=${ch.rewardLv} nowArea=${inThis ? s.run.area : 0}`);
  },

  m_get_maze_chapter_detail_tos(conn, obj) {
    const cid = Number((obj && obj.chapter) || 1571);
    if (!D.CHAPTERS[cid]) {
      conn.sendToc('m_common_reply_toc', { proto_id: 0 });
      return;
    }
    const s = st();
    const ch = chapterSt(cid);
    const cfg = D.CHAPTERS[cid];
    const mp = D.MAPS[cfg.mapID];
    const snap = buildSnapshot(cid, s.run);
    const curPos = (s.run && Number(s.run.chapter) === cid) ? s.run.pos : mp.entries[0];
    conn.sendToc('m_get_maze_chapter_detail_toc', {
      pos: curPos,
      list: encodeVisitedList(ch, s.run, cid),
      status: (s.run && Number(s.run.chapter) === cid) ? 1 : 0,
      event_obj_list: snap.event_obj_list,
      layer: ch.layerMask,
      chapter_id: cid,
      guides: [],
      using_guide: 0,
      servants: ch.gotServants.slice(),
    });
  },

  m_maze_chapter_reward_tos(conn, obj) {
    const cid = Number((obj && obj.chapter_id) || 1571);
    const lv = Number((obj && obj.reward_lv) || 0);
    const cfg = D.CHAPTERS[cid];
    if (!cfg || !isChapterEnabled(cid)) {
      conn.sendToc('m_common_reply_toc', { proto_id: 0 });
      return;
    }
    const rr = cfg.rateRewards.find(r => r.id === lv);
    const ch = chapterSt(cid);
    const rate = exploreRateOf(cid);
    const bit = 1 << (lv - 1);
    if (!rr || rate < rr.rate || (ch.rewardLv & bit) !== 0) {
      log(`[maze] 探索奖励被拒 chapter=${cid} lv=${lv} rate=${rate}/${rr ? rr.rate : '?'} mask=${ch.rewardLv}`);
      conn.sendToc('m_common_reply_toc', { proto_id: 0 });
      return;
    }
    ch.rewardLv |= bit;
    grantMazeItems(conn, rr.items.map(it => [it.id, it.num]));
    saveState();
    conn.sendToc('m_maze_chapter_reward_toc', { chapter_id: cid, reward_lv: ch.rewardLv });
    pushRedPoints(conn);
    log(`[maze] 领取探索率奖励 chapter=${cid} lv=${lv} (${rr.rate}%) items=${rr.items.length}项`);
  },

  // 拦截迷宫出击（barrier_id ∈ {1571000000, 1572000000, 1573000000}），非迷宫透传回落 map_fight
  m_team_template_init_barrier_tos(conn, obj) {
    const barrierId = Number((obj && obj.barrier_id) || 0);
    const cid = Math.floor(barrierId / 1000000);
    if (!D.CHAPTERS[cid] || barrierId % 1000000 !== 0) {
      return require('./map_fight').handlers.m_team_template_init_barrier_tos(conn, obj);
    }
    if (!isMazeUnlocked()) {
      conn.sendToc('m_common_tips_toc', { code: 502002 });
      return;
    }
    if (chapterOpenState(cid) !== CH_OPEN) {
      conn.sendToc('m_common_reply_toc', { proto_id: 0 });
      return;
    }
    if (isMainMapLocked()) {
      conn.sendToc('m_common_tips_toc', { code: 262007 }); // 主线探索中保护
      log('[maze] 拒绝进迷宫：主线关卡进行中');
      return;
    }
    const areaId = Math.max(1, Number((obj && obj.extra) || 1));
    const teamIds = ((obj && obj.use_team_ids) || [1]).map(Number).filter(x => x > 0);
    const teamId = teamIds[0] || 1;
    const ch = chapterSt(cid);
    const cfg = D.CHAPTERS[cid];
    const mp = D.MAPS[cfg.mapID];
    if (!ch.unlockedAreas.includes(areaId) || areaId > mp.entries.length) {
      conn.sendToc('m_common_reply_toc', { proto_id: 0 });
      return;
    }
    const f = S.formations && S.formations[teamId];
    const roster = f ? (f.field || []).concat(f.bench || []).map(Number).filter(x => x > 0) : [];
    if (!roster.length) {
      conn.sendToc('m_common_tips_toc', { code: 262003 });
      return;
    }
    // 扣队伍出击体力 + 累计星砂（每 10 体力 +1 星砂；以前后差值计实耗，与 spendSortieVit 100% 同源）
    const VIT = require('./vit');
    const vitBefore = VIT.getVit();
    if (!VIT.spendSortieVit(conn, teamIds)) return;
    const vitCost = Math.max(0, vitBefore - VIT.getVit());
    awardVitScores(conn, cid, vitCost);

    const bornPos = mp.entries[areaId - 1] || mp.entries[0];
    const s = st();
    s.run = {
      chapter: cid,
      area: areaId,
      teamId,
      pos: bornPos,
      bornPos,
      passed: [bornPos],
      counter: 0,
      assist: 0,
      sobekClicks: 0,
      hpMap: {},
      maxHpMap: {},
      ppMap: {},
      defeatedInRun: [],
      pendingDelayRewards: [],
      pendingBattle: null,
      pendingTheater: null,
      pendingTheaterQueue: [],
      pendingTheaterBattle: null,
    };
    addVisited(ch, bornPos);

    // 建立迷宫态 S.mapState 并上编队锁（复用二百八十二机制，退出走 servant.pushTeamReset 统一释放）
    S.mapState = {
      barrierId, lastId: teamId, pos: bornPos, fighting: 0, zone: 0, paused: false,
      defeated: [], shadowDefeated: false, use_team_ids: [teamId], locked: 1, mazeRun: true,
      battleBitIds: roster.slice(),
    };
    const statusChanges = [];
    for (const sid of roster) {
      const b = S.servants.find(x => Number(x.id) === sid);
      if (b && ((Number(b.status) || 0) & STATUS_BATTLE) === 0) {
        b.status = (Number(b.status) || 0) | STATUS_BATTLE;
        statusChanges.push({ servant_id: b.id, key: CHANGE_ID_STATUS, val: b.status });
      }
    }
    saveState();

    conn.sendToc('m_team_template_init_barrier_toc', {
      barrier_id: barrierId,
      use_team_ids: [teamId],
      last_id: teamId,
    });
    conn.sendToc('m_team_update_status_toc', {
      updates: [{ id: teamId, val: 1 }],
    });
    if (statusChanges.length) L.pushServantChanges(conn, statusChanges);
    conn.sendToc('m_copy_maze_init_toc', { chapter: cid, area: areaId, team_id: teamId });
    sendMazeEnter(conn, 0);
  },

  m_copy_maze_init_tos(conn, obj) {
    const cid = Number((obj && obj.chapter) || 1571);
    const areaId = Number((obj && obj.area) || 1);
    const teamId = Number((obj && obj.team_id) || 1);
    return handlers.m_team_template_init_barrier_tos(conn, {
      barrier_id: cid * 1000000, use_team_ids: [teamId], extra: areaId,
    });
  },

  m_maze_enter_tos(conn, obj) {
    const opType = Number((obj && obj.op_type) || 0);
    sendMazeEnter(conn, opType);
  },

  m_maze_quit_tos(conn) {
    doQuitExplore(conn);
  },

  m_maze_move_tos(conn, obj) {
    const target = Number((obj && obj.pos) || 0);
    const s = st();
    const run = s.run;
    if (!run) {
      conn.sendToc('m_common_tips_toc', { code: 704003 });
      return;
    }
    const ch = chapterSt(run.chapter);
    const cfg = D.CHAPTERS[run.chapter];
    const mp = D.MAPS[cfg.mapID];
    const curNode = mp.nodes[run.pos];
    const dstNode = mp.nodes[target];
    if (!curNode || !dstNode) {
      conn.sendToc('m_maze_move_toc', { pos: run.pos, op_type: 0 });
      return;
    }
    // 相邻 + 目标层已开放校验
    const dx = dstNode.x - curNode.x, dy = dstNode.y - curNode.y;
    const manhattan = Math.abs(dx) + Math.abs(dy);
    const layerOpen = ((ch.layerMask & (1 << (dstNode.layer - 1))) !== 0);
    if (manhattan !== 1 || !layerOpen) {
      log(`[maze] 移动被拒 pos=${run.pos}→${target} manhattan=${manhattan} dstLayer=${dstNode.layer} mask=${ch.layerMask}`);
      conn.sendToc('m_maze_move_toc', { pos: run.pos, op_type: 0 });
      return;
    }
    // 障碍校验
    const snap = buildSnapshot(run.chapter, run);
    const dirBit = dx === 1 ? 1 : (dy === 1 ? 2 : (dx === -1 ? 4 : 8));
    const blk = snap.blockout_list.find(b => b.id === run.pos);
    if (blk && (blk.val & dirBit) !== 0) {
      log(`[maze] 移动受阻 pos=${run.pos} dirBit=${dirBit} blockout=${blk.val}`);
      conn.sendToc('m_maze_move_toc', { pos: run.pos, op_type: 0 });
      return;
    }

    run.pos = target;
    const { oldRate, newRate } = visitAndSyncRate(null, ch, run, target);

    // 清理上一格未消费的剧情队列/待开战状态，防跨格误触
    run.pendingTheaterQueue = [];
    run.pendingTheaterBattle = null;

    // 遇敌计数器：在无主线事件的普通格前进时累加危险度，达到 4 触发道中遇敌
    const hasEventHere = snap.event_obj_list.some(o => D.EVENTS[o.id] && D.EVENTS[o.id].pos === target && o.effect === EFF_TRIGGER);
    let triggerFirstBattle = false;
    let triggerBranchTip = false;
    let triggerCh1AutoEvent = 0;
    let triggerMobBattle = false;
    if (Number(run.chapter) === 1571 && target === 15008 && !hasDone(ch, 100301)) {
      triggerFirstBattle = true;
    } else if (Number(run.chapter) === 1571 && target === 15006 && !hasDone(ch, 100401)) {
      markDone(ch, 100401);
      triggerBranchTip = true;
    } else if (Number(run.chapter) === 1571 && target === 15004) {
      // (15,4) 封闭门 1 位于左墙背景贴图 (-468,-37)，原版踏入即自动触发 100501 开 Layer 2；
      // 击破雕像 1 后踏入自动触发 100802 拿手电筒；拿到手电筒后再踏入自动触发 101001 开 Layer 3 + 区2！
      if (!hasDone(ch, 100501)) triggerCh1AutoEvent = 100501;
      else if (hasDone(ch, 100701) && !hasDone(ch, 100802)) triggerCh1AutoEvent = 100802;
      else if (hasDone(ch, 100802) && !hasDone(ch, 101001)) triggerCh1AutoEvent = 101001;
    } else if (Number(run.chapter) === 1571 && target === 14004 && hasDone(ch, 100802) && !hasDone(ch, 101001)) {
      // 选"再留下来看看"后凭手电筒直接往左迈进 (14,4) 也无缝触发 101001 开 Layer 3 + 区2
      triggerCh1AutoEvent = 101001;
    } else if (Number(run.chapter) === 1571 && target === 6007) {
      // (6,7) 封闭门 2 同理：踏入自动触发 101301；持钥匙归来自动触发 101801 开 Layer 5+6 + 区3
      if (!hasDone(ch, 101301)) triggerCh1AutoEvent = 101301;
      else if (hasDone(ch, 101601) && !hasDone(ch, 101801)) triggerCh1AutoEvent = 101801;
    } else if (!hasEventHere) {
      run.counter = (Number(run.counter) || 0) + 1;
      if (run.counter >= 4) {
        run.counter = 0;
        triggerMobBattle = true;
      }
    }

    saveState();
    conn.sendToc('m_maze_move_toc', { pos: target, op_type: 1 });
    if (newRate !== oldRate) {
      conn.sendToc('m_maze_explore_change_toc', { chapter_id: run.chapter, explore: newRate });
      pushRedPoints(conn);
    }
    conn.sendToc('m_maze_update_counter_toc', { counter: run.counter });

    if (triggerFirstBattle) {
      // 走步动画结束后播 103110031（迷宫里的敌人突然向你们袭来！）再进入首遇战 1571030001
      playTheaterThenBattle(conn, run, 103110031, 1571030001, { onWinEvent: 100301, onWinTheater: 103110032 });
    } else if (triggerBranchTip) {
      pushTheaterNow(conn, 0, 103110041);
    } else if (triggerCh1AutoEvent) {
      handleCh1TriggerId(conn, ch, run, triggerCh1AutoEvent);
    } else if (triggerMobBattle) {
      // 全三章道中均使用真机 CfgCopy 真实 157103*/157104* ID（客户端 CopyUtil[1571] 返图 + rewardPoolID 有效）
      const chCopyMap = {
        1571: { 1: 1571030002, 2: 1571031003, 3: 1571031005, 4: 1571031006 },
        1572: { 1: 1571041001, 2: 1571041003, 3: 1571041005 },
        1573: { 1: 1571044001, 2: 1571044002, 3: 1571044003 },
      };
      const tbl = chCopyMap[run.chapter] || chCopyMap[1571];
      const mobCopy = tbl[run.area] || tbl[1] || 1571030002;
      playTheaterThenBattle(conn, run, 103160091, mobCopy, { onWinEvent: 0 });
    }
  },

  m_maze_transfer_tos(conn, obj) {
    const target = Number((obj && obj.pos) || 0);
    const s = st();
    const run = s.run;
    if (!run) {
      conn.sendToc('m_common_tips_toc', { code: 704003 });
      return;
    }
    const ch = chapterSt(run.chapter);
    const mp = D.MAPS[D.CHAPTERS[run.chapter].mapID];
    const dstNode = mp.nodes[target];
    if (!dstNode || ((ch.layerMask & (1 << (dstNode.layer - 1))) === 0)) {
      conn.sendToc('m_maze_transfer_toc', { pos: run.pos });
      return;
    }
    run.pendingTheaterQueue = [];
    run.pendingTheaterBattle = null;
    run.pos = target;
    // R62：任意落点（含入口门与跨区旧格）均经 areaOfNode 精准同步 run.area，确保后续遇敌/掉落归属正确区域
    const nextArea = areaOfNode(run.chapter, target);
    if (nextArea > 0) run.area = nextArea;
    const entryIdx = Array.isArray(mp.entries) ? mp.entries.indexOf(target) : -1;
    if (entryIdx >= 0) unlockArea(ch, entryIdx + 1);
    visitAndSyncRate(conn, ch, run, target);
    saveState();
    conn.sendToc('m_maze_transfer_toc', { pos: target });
    if (Number(run.chapter) === 1571 && target === 15004) {
      if (!hasDone(ch, 100501)) handleCh1TriggerId(conn, ch, run, 100501);
      else if (hasDone(ch, 100701) && !hasDone(ch, 100802)) handleCh1TriggerId(conn, ch, run, 100802);
      else if (hasDone(ch, 100802) && !hasDone(ch, 101001)) handleCh1TriggerId(conn, ch, run, 101001);
    } else if (Number(run.chapter) === 1571 && target === 6007) {
      if (!hasDone(ch, 101301)) handleCh1TriggerId(conn, ch, run, 101301);
      else if (hasDone(ch, 101601) && !hasDone(ch, 101801)) handleCh1TriggerId(conn, ch, run, 101801);
    }
  },

  m_maze_trigger_tos(conn, obj) {
    const ids = ((obj && obj.ids) || []).map(Number).filter(x => x > 0);
    conn.sendToc('m_maze_trigger_toc', { ids });
    const s = st();
    const run = s.run;
    if (!run) return;
    const ch = chapterSt(run.chapter);
    const rch = Number(run.chapter);
    for (const id of ids) {
      if (id === CB_NEXT_THEATER) {
        const q = Array.isArray(run.pendingTheaterQueue) ? run.pendingTheaterQueue : [];
        const nextTh = q.shift();
        saveState();
        if (nextTh) {
          const cbId = q.length > 0 ? CB_NEXT_THEATER : (run.pendingTheaterBattle ? CB_START_BATTLE : 0);
          pushTheaterNow(conn, cbId, nextTh);
        } else if (run.pendingTheaterBattle) {
          const ptb = run.pendingTheaterBattle;
          run.pendingTheaterBattle = null;
          saveState();
          prepareMazeBattle(conn, ptb.copyId, ptb.meta);
        }
        continue;
      }
      if (id === CB_START_BATTLE) {
        const ptb = run.pendingTheaterBattle;
        run.pendingTheaterBattle = null;
        saveState();
        if (ptb && ptb.copyId) {
          prepareMazeBattle(conn, ptb.copyId, ptb.meta);
        }
        continue;
      }
      if (rch === 1571) handleCh1TriggerId(conn, ch, run, id);
      else if (rch === 1572) handleCh2TriggerId(conn, ch, run, id);
      else if (rch === 1573) handleCh3TriggerId(conn, ch, run, id);
    }
  },

  m_maze_finish_event_tos(conn, obj) {
    const id = Number((obj && obj.id) || 0);
    const s = st();
    if (s.run && id > 0) {
      markDone(chapterSt(s.run.chapter), id);
      saveState();
    }
    conn.sendToc('m_maze_finish_event_toc', { id });
  },

  m_change_maze_guide_tos(conn, obj) {
    conn.sendToc('m_change_maze_guide_toc', {
      chapter_id: Number((obj && obj.chapter_id) || 1571),
      guide: Number((obj && obj.guide) || 0),
    });
  },

  // 拦截迷宫战斗发起（1571*/1572*/1573*/1574020100），非迷宫回落 collab → guide → tower → dare → daily_copy → dream → map_fight
  m_copy_fight_tos(conn, obj) {
    const copyId = Number((obj && obj.copy_id) || 0);
    if (!isMazeCopyId(copyId)) {
      return require('./collab').handlers.m_copy_fight_tos(conn, obj);
    }
    const s = st();
    // Area 99「奥西里斯的宝藏」(1574020100)：独立高额奖励战，不进入迷宫地图
    if (copyId === 1574020100) {
      if (!isMazeUnlocked()) {
        conn.sendToc('m_common_tips_toc', { code: 502002 });
        return;
      }
      if (isMainMapLocked()) {
        conn.sendToc('m_common_tips_toc', { code: 262007 });
        return;
      }
      const ch3 = chapterSt(1573);
      if (exploreRateOf(1573) < 50) {
        conn.sendToc('m_common_reply_toc', { proto_id: 0 });
        log('[maze] 拒绝进入奥西里斯的宝藏：第三章探索率 < 50%');
        return;
      }
      const today = new Date().toISOString().slice(0, 10);
      if (ch3.area99FreeDay !== today) {
        ch3.area99FreeDay = today;
        saveState();
        log('[maze] 奥西里斯的宝藏：消耗当日免费挑战 1 次');
      } else {
        const curTickets = L.getScore(D.SCORE_MAZE_TICKET);
        if (curTickets < 10) {
          conn.sendToc('m_common_reply_toc', { proto_id: 0 });
          log(`[maze] 拒绝进入奥西里斯的宝藏：挑战券不足（需 10 有 ${curTickets}）`);
          return;
        }
        L.addScore(conn, D.SCORE_MAZE_TICKET, -10);
        saveState();
        log(`[maze] 奥西里斯的宝藏：消耗挑战券 10（余 ${L.getScore(D.SCORE_MAZE_TICKET)}）`);
      }
      const teamId = Number((obj && obj.team_id) || 1);
      buildMazeMapConfig(1574020100, 99);
      S.mapState = {
        barrierId: 1574020100, lastId: teamId, pos: 0, fighting: 0, zone: 0, paused: false,
        defeated: [], shadowDefeated: false, use_team_ids: [teamId], locked: 0, mazeRun: false,
      };
      return require('./map_fight').handlers.m_copy_fight_tos(conn, obj);
    }
    const run = s.run;
    const teamId = (run && run.teamId) || 1;
    // 客户端 CopyMgr.updateNowCopyPoint 会把 157103xxxx / 157104xxxx 截断为 1571030000 / 1571040000 发 m_copy_fight_tos，
    // 按 pendingBattle 还原真实专项战斗配置并挂到线缆 copyId 上，确保波次、掉落池与战后事件 100% 命中！
    const pb = run && run.pendingBattle;
    const matchesPending = pb && (
      Number(pb.copyId) === copyId ||
      Math.floor(Number(pb.copyId) / 10000) * 10000 === copyId
    );
    const effectiveCopyId = matchesPending ? Number(pb.copyId) : copyId;
    const cfg = buildMazeMapConfig(effectiveCopyId, (run && run.area) || 1, (run && run.chapter) || 1571);
    if (copyId !== effectiveCopyId) {
      MAP_CONFIGS[copyId] = Object.assign({}, cfg, {
        bossPoint: copyId,
        waves: { [copyId]: cfg.waves[effectiveCopyId] },
      });
    }
    // 确保 S.mapState 指向当前迷宫战斗 copyId，让 map_fight 复用全部回合/多血条/技能引擎
    if (!S.mapState || !S.mapState.mazeRun) {
      S.mapState = {
        barrierId: copyId, lastId: teamId, pos: 0, fighting: 0, zone: 0, paused: false,
        defeated: [], shadowDefeated: false, use_team_ids: [teamId], locked: 1, mazeRun: true,
      };
    } else {
      S.mapState.barrierId = copyId;
      S.mapState.lastId = teamId;
    }
    return require('./map_fight').handlers.m_copy_fight_tos(conn, obj);
  },
};

// =========================================================================
// P2 迷宫 4 条 GM 指令实现（供 role.js 注册表挂载）
// =========================================================================
function gmTriggerEvent(conn, rawId) {
  const evId = Number(rawId) || 999;
  const s = st();
  if (evId === 999) {
    // 快捷全通三章主线 + 开启全部区域/层级 + 同步简报与红点
    for (const cid of [1571, 1572, 1573]) {
      const ch = chapterSt(cid);
      ch.opened = CH_OPEN;
      ch.mainCleared = true;
      ch.layerMask = cid === 1571 ? 0xFF : 0x03;
      const mp = D.MAPS[D.CHAPTERS[cid].mapID];
      for (let a = 1; a <= mp.entries.length; a++) unlockArea(ch, a);
    }
    s.eventNum = 6;
    saveState();
    pushRedPoints(conn);
    return '已开启全三章并解锁全部区域与层级（1571/1572/1573）';
  }
  if (!s.run) return `当前未在迷宫探索中，请先进入迷宫或使用 m21_maze_t=999 一键全开`;
  const rch = Number(s.run.chapter);
  const ch = chapterSt(rch);
  if (rch === 1571) handleCh1TriggerId(conn, ch, s.run, evId);
  else if (rch === 1572) handleCh2TriggerId(conn, ch, s.run, evId);
  else if (rch === 1573) handleCh3TriggerId(conn, ch, s.run, evId);
  return `已触发迷宫事件 ${evId}（chapter=${rch}）`;
}

function gmVisitAllTiles(conn) {
  const s = st();
  const targets = s.run ? [Number(s.run.chapter)] : [1571, 1572, 1573];
  for (const cid of targets) {
    const ch = chapterSt(cid);
    const mp = D.MAPS[D.CHAPTERS[cid].mapID];
    const set = new Set(ch.visited);
    for (const pStr of Object.keys(mp.nodes)) set.add(Number(pStr));
    ch.visited = Array.from(set);
    if (conn) conn.sendToc('m_maze_explore_change_toc', { chapter_id: cid, explore: 100 });
  }
  saveState();
  pushRedPoints(conn);
  if (s.run && conn) sendMazeEnter(conn, 0);
  return `迷宫探索率已设为 100%（chapters=[${targets.join(',')}]）`;
}

function gmUnlockAllLayers(conn) {
  const s = st();
  const targets = s.run ? [Number(s.run.chapter)] : [1571, 1572, 1573];
  for (const cid of targets) {
    const ch = chapterSt(cid);
    ch.opened = CH_OPEN;
    ch.layerMask = cid === 1571 ? 0xFF : 0x03;
    const mp = D.MAPS[D.CHAPTERS[cid].mapID];
    for (let a = 1; a <= mp.entries.length; a++) unlockArea(ch, a);
    if (s.run && Number(s.run.chapter) === cid && conn) pushLayer(conn, ch.layerMask);
  }
  saveState();
  pushRedPoints(conn);
  return `已开启迷宫全部层级与区域（chapters=[${targets.join(',')}]）`;
}

function gmRollPool(conn, rawPoolId, rawTimes) {
  const poolId = Number(rawPoolId) || 1;
  const times = Math.max(1, Math.min(50, Math.floor(Number(rawTimes) || 1)));
  const pool = D.REWARDS_POOL[poolId];
  if (!pool || !pool.length) return `未知迷宫掉落池 poolId=${poolId}（共 ${Object.keys(D.REWARDS_POOL).length} 个池）`;
  const matPool = pool.filter(id => id !== D.ITEM_RANDOM_SR_PLACEHOLDER && id < 30000000 && id !== D.ITEM_STAR_SAND && id !== D.ITEM_MAZE_TICKET);
  const pairs = [];
  let sandTotal = 0;
  let srCount = 0;
  for (let i = 0; i < times; i++) {
    sandTotal += 15;
    if (pool.includes(D.ITEM_RANDOM_SR_PLACEHOLDER) && Math.random() < 0.25) {
      const stype = D.RANDOM_SR_EXPAND_POOL[Math.floor(Math.random() * D.RANDOM_SR_EXPAND_POOL.length)];
      pairs.push([30000000 + stype, 1]);
      srCount++;
    }
    if (matPool.length) {
      const pick = matPool[Math.floor(Math.random() * matPool.length)];
      pairs.push([pick, 1]);
    }
  }
  L.addScore(conn, D.SCORE_STAR_SAND, sandTotal);
  if (pairs.length) grantMazeItems(conn, pairs);
  saveState();
  return `迷宫池 ${poolId} 模拟 ${times} 次：星砂+${sandTotal}，物品 ${pairs.length} 件（含随机SR展开 ${srCount} 只）`;
}

module.exports = {
  handlers,
  st,
  chapterSt,
  chapterOpenState,
  isMazeUnlocked,
  isMazeCopyId,
  exploreRateOf,
  pushRedPoints,
  applyMazePersistenceToUnit,
  buildMazeTeamPayload,
  areaOfNode,
  encodeVisitedList,
  NODE_TO_AREA,
  AUTO_SKIP_THEATERS,
  settleBattleWon,
  onMazeBattleAbort,
  buildSnapshot,
  awardVitScores,
  gmTriggerEvent,
  gmVisitAllTiles,
  gmUnlockAllLayers,
  gmRollPool,
  ENABLED_CHAPTERS,
};
