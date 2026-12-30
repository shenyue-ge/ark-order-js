// 体力（vit）：顶栏数值/上限、宿舍研究所产出领取、买体力、道具使用、出击扣体力。
//
// 依据真机新版客户端（tools/bc_cmp/vit_new/ 是 tools/lua_remote/bc 的反编译产物）：
//  - 体力 = role_scores[id=5]，但顶栏读 GlobalData.vit，而 initData 不会把 scoreDic[5] 同步过去
//    → **登录必须推 m_vit_update_toc{vit, buy_time}**，否则顶栏恒 0；
//  - 上限只能靠服务端推 m_dynamic_limit_toc{silver, vit}（客户端的 tos 是空存根）；
//  - m_vit_buy_toc / m_item_use_toc 客户端都不更新 GlobalData → 变化后必须补推 m_vit_update_toc；
//  - 出击消耗 = 出战誓灵 costVit 之和（客户端只把文字染红，不拦截），不足回 m_common_error_toc{262006}。
const { S, saveState } = require('../state');
const L = require('../lib');
const { log, getScore, pushAssetChange, pushGoodsUpdate, grantGoods, normSlots,
  bagTypeOf, bagSizeOf } = L;
const V = require('../data/vit_data');
const GD = require('../data/guide_data');
const BD = require('../data/relic_box_data');

const now = () => Math.floor(Date.now() / 1000);
const dayKey = () => new Date().toLocaleDateString('sv');
const vs = () => S.vitState;

// ---- 体力读写与下发 ----
function getVit() { return getScore(V.SCORE_VIT); }
function setVit(v) {
  if (!S.roleAsset.scores) S.roleAsset.scores = {};
  S.roleAsset.scores[V.SCORE_VIT] = Math.max(0, Math.floor(Number(v) || 0));
}
function pushVit(conn) {
  conn.sendToc('m_vit_update_toc', { vit: getVit(), buy_time: vs().buyTime || 0 });
}
// 上限：两个字段必须同时给（客户端 updateVitAndMoneyMax 会拼字符串，任一为 nil 就崩）。
// 口径 = 等级基础上限（Lv1=1000/999999，每升 1 级 +50/+5000）+ 星图 36/37（Lv5 精确跳档）+ 祭坛 buff 8/9（+100/档）
function computeLimits() {
  const GD_GROW = require('../data/grow_data');
  const GR = require('./grow'); // 延迟 require 解 vit↔grow 循环依赖
  let altarVit = 0, altarSilver = 0;
  try {
    const ab = require('./altar').allyBuffs();
    altarVit = Number(ab && ab.vitMax) || 0;
    altarSilver = Number(ab && ab.silverMax) || 0;
  } catch (e) { /* 循环依赖窗口期忽略 */ }
  const lv = (S.roleAsset && S.roleAsset.level) || 1;
  return {
    silver: V.baseSilverMaxOf(lv) + GD_GROW.starValueOf(37, GR.starLv(37)) + altarSilver,
    vit: V.baseVitMaxOf(lv) + GD_GROW.starValueOf(36, GR.starLv(36)) + altarVit,
  };
}
function pushLimit(conn) {
  const lim = computeLimits();
  if (conn) conn.sendToc('m_dynamic_limit_toc', lim);
  return lim;
}
function addVit(conn, delta) {
  setVit(getVit() + Number(delta || 0));
  saveState();
  if (conn) pushVit(conn);
  return getVit();
}

// 每日重置买体力次数
function checkVitReset(conn) {
  const st = vs();
  if (st.buyDay !== dayKey()) {
    st.buyDay = dayKey();
    st.buyTime = 0;
    saveState();
    if (conn) pushVit(conn);
    log('[vit] 跨天重置买体力次数');
  }
}

// ---- 研究所产出（bd 1 用爱发电=体力、bd 2 信仰充值=金币）----
// 官方模型：按小时产出、有储存上限、玩家点气泡领取（没有"体力每 N 分钟自动回 1 点"这种机制）
// 星图基建加成（CfgGrow）：bd1 → 33 电容扩充（储存 +50/级）+ 35 加强电流（产量 +2/级）；
// bd2 → 32 仓库扩建（储存 +150/级）+ 34 信仰加倍（产量 +5/级）
function studyPending(bdId) {
  const cfg = V.studyEffect(bdId, (S.dormState.buildings && S.dormState.buildings[bdId]) || 1);
  if (!cfg) return null;
  const GD_GROW = require('../data/grow_data');
  const GE = GD_GROW.EFFECT;
  const GR = require('./grow'); // 延迟 require 解 vit↔grow 循环依赖
  if (bdId === 1) {
    cfg.maxStore += GD_GROW.starValueOf(33, GR.starLv(33));
    cfg.perHour += GR.starLv(35) * GE.VIT_GEN_PER_LV;
  } else if (bdId === 2) {
    cfg.maxStore += GD_GROW.starValueOf(32, GR.starLv(32));
    cfg.perHour += GR.starLv(34) * GE.SILVER_GEN_PER_LV;
  }
  const st = vs();
  if (!st.studyAt) st.studyAt = {};
  if (!st.studyAt[bdId]) { st.studyAt[bdId] = now(); saveState(); }
  const elapsed = Math.max(0, now() - st.studyAt[bdId]);
  const num = Math.min(cfg.maxStore, Math.floor(elapsed * cfg.perHour / 3600));
  return { num, cfg, elapsed };
}
// 家具头顶气泡（客户端 HouseMgr.updateBuildingReward 按 id 存，体力必须是 bd_id=1）
function pushStudyNotify(conn, bdId) {
  const p = studyPending(bdId);
  if (!p) return;
  conn.sendToc('m_building_reward_notify_toc', {
    id: bdId,
    reward: p.num > 0 ? [{ id: p.cfg.item, val: p.num }] : [],
  });
}

// 登录同步：体力值 + 上限 + 两个产出气泡（不推的话顶栏体力恒 0、MAX 恒 0）
function onLogin(conn) {
  checkVitReset(conn);
  pushVit(conn);
  const lim = pushLimit(conn);
  pushStudyNotify(conn, 1);
  pushStudyNotify(conn, 2);
  log(`[vit] 登录同步：体力 ${getVit()}/${lim.vit}，金币上限 ${lim.silver}，今日已买 ${vs().buyTime || 0} 次`);
}

// ---- 出击扣体力 ----
// 消耗 = 出战队伍（主队 field + 副队 bench）中誓灵 costVit 之和（客户端 FormationMgr.getTeamCost 同口径，
// 它还会跳过 hp=0 的誓灵，本地服誓灵不带残血状态 → 全算）
function sortieCost(lastId) {
  const f = S.formations[lastId] || S.formations[1] || {};
  const ids = normSlots(f.field).concat(normSlots(f.bench)).filter(id => id > 0);
  let cost = 0;
  for (const id of ids) {
    const b = S.servants.find(s => Number(s.id) === Number(id));
    if (b) cost += V.costVitOf(b.type);
  }
  return cost;
}
// 出击前扣体力：不足 → 回 m_common_error_toc{262006}（客户端 ErrorConfig 弹"体力不足"）并返回 false
// teamIds：单队号或队伍号数组（二百八十二·续 D：多队出击 CopySortiePanel maxTeam=2，扣全部
// 出战队伍之和——官方口径"出战誓灵 costVit 之和"按队扩展；只扣 firstId 会让第二队白进关）。
// 不足时**整单拒绝不扣**（不部分扣费）。
function spendSortieVit(conn, teamIds) {
  const list = (Array.isArray(teamIds) ? teamIds : [teamIds]).map(Number).filter(n => n > 0);
  const seen = new Set();
  let cost = 0;
  for (const t of list) {
    if (seen.has(t)) continue;
    seen.add(t);
    cost += sortieCost(t);
  }
  if (cost <= 0) return true;
  if (getVit() < cost) {
    conn.sendToc('m_common_error_toc', { code: V.ERR_VIT_NOT_ENOUGH });
    log(`[vit] 出击被拒：体力不足（需 ${cost}，有 ${getVit()}）`);
    return false;
  }
  addVit(conn, -cost);
  // 官方口径：每消耗 1 点体力 = 1 点结社本周贡献
  require('./family').addContribution(conn, cost);
  // 活动扩展：体力消耗派生货币（乞巧灵巧/圣诞袜/便当/巧克力/诗文断章，各 10:1）
  try { require('./act_extra').actEvent(conn, 'vit', cost, null); } catch (e) { /* 忽略 */ }
  log(`[vit] 出击扣体力 ${cost}（队伍 [${list.join(',') || '无'}]）→ 余 ${getVit()}`);
  return true;
}
// R71 胜利结算安全扣体力（曜日副本等"进场校验、胜利实扣"路径共用）：
// 战斗期间若外部途径扣过体力导致余额略低于挂账 cost，按当前余额安全钳制不拒发奖励；
// actual<=0 时不误触结社贡献与活动体力任务，防止白刷。
function chargeVitSafe(conn, cost) {
  const need = Math.max(0, Math.floor(Number(cost) || 0));
  if (need <= 0) return 0;
  const actual = Math.min(getVit(), need);
  if (actual <= 0) return 0;
  addVit(conn, -actual);
  require('./family').addContribution(conn, actual);
  try { require('./act_extra').actEvent(conn, 'vit', actual, null); } catch (e) { /* 忽略 */ }
  log(`[vit] 结算扣体力 ${actual}${actual < need ? `（挂账 ${need}，按余额钳制）` : ''} → 余 ${getVit()}`);
  return actual;
}

// 道具产出发放（CfgItems.data）：体力/金币/水晶/御灵士经验直接进资产，**道具形态积分**
// （data/score_items.js：CfgScoreItem∩form=2，如礼包里的协会点数 31000009）落 role_scores，
// 其余按物品入包
// times 省略按 1（首通奖励等单份发放路径直接传一条 reward）
function grantItemRewards(conn, rewards, times) {
  const changed = [];
  const mul = Number(times) > 0 ? Number(times) : 1;
  let vitAdd = 0, silverAdd = 0, goldAdd = 0, roleExpAdd = 0;
  const scoreAdd = {}; // {scoreId: num}——同一批合并推送
  for (const r of rewards) {
    const num = r.num * mul;
    if (r.type === V.ITEM_VIT) vitAdd += num;
    else if (r.type === V.ITEM_SILVER) silverAdd += num;
    else if (r.type === V.ITEM_GOLD) goldAdd += num;
    else if (r.type === V.ITEM_ROLE_EXP) roleExpAdd += num; // 指挥官经验（2026-08-24 起等级系统已实装）
    else {
      const sid = L.scoreIdOfItem(r.type);
      if (sid) scoreAdd[sid] = (scoreAdd[sid] || 0) + num;
      else changed.push(...grantGoods(r.type, num, conn)); // conn 透传：誓灵代币类产出当场宣告（黄金史莱喵礼包等）
    }
  }
  if (silverAdd) S.roleAsset.silver += silverAdd;
  if (goldAdd) { S.roleAsset.gold_given += goldAdd; } // GlobalData.gold = gold + gold_given（D24②），只加 given 防双计
  if (vitAdd) setVit(getVit() + vitAdd);
  // 道具形态积分：落 role_scores（客户端读 getScore，入包会看不到也用不了）
  for (const [sid, num] of Object.entries(scoreAdd)) L.addScore(conn, Number(sid), num);
  // 指挥官经验：推送时序与战斗结算一致（exp_change 先、levelup 后）
  let roleR = null;
  if (roleExpAdd) {
    roleR = L.applyRoleExpGain(roleExpAdd);
    L.pushRoleExpChange(conn);
  }
  saveState();
  if (changed.length) pushGoodsUpdate(conn, changed, 3);
  if (silverAdd || goldAdd) pushAssetChange(conn);
  if (vitAdd) pushVit(conn);
  if (roleR && roleR.leveledUp) L.pushRoleLevelup(conn);
  return { vitAdd, silverAdd, goldAdd, roleExpAdd, changed, scoreAdd };
}

// ---- 遗物箱开箱（圣器遗物箱 / 核心遗物箱 / 原初圣器遗物箱）----
// 这批箱子 CfgItems.data = {}（产出在官方服务端），此前服务端没有产出表 → 点开箱后只回
// m_common_reply_toc，客户端毫无反应（2026-09-12 真机日志实证）。
// 产出表见 data/relic_box_data.js（按箱子短描述还原：Lv 档位 + 权重）。
const BAG_FULL_CODE = 31045; // 兜底通用满包码；分包优先走 L.bagFullErrorCode（20/58/61/71/77）
// 誓灵产出（神迹箱 / 神秘箱子的「概率获得誓灵」）：与 summon.js 同口径
//   makeServantBrief 建卡 → 入 S.servants → m_servant_update_toc{new, reward_type=5}
//   （reward_type=5 = ServantConst.REWARD_TYPE_SUMMON → 客户端 ServantMgr.addServant + OutCardMgr 展示队列）
function grantServant(conn, type) {
  const t = Number(type);
  // is_first=图鉴未激活（先判后建卡：makeServantBrief 会激活图鉴）。不再叠加稀有度条件——
  // NEW 角标语义就是"首次获得"，与客户端图鉴列表同源
  const first = require('./handbook').isUnlocked(t) ? 0 : 1;
  const brief = require('./servant').makeServantBrief(t);
  // 非法 type：makeServantBrief 已拒绝并记日志。绝不入列也绝不推送（毒化客户端类型计数表 →
  // 祭坛 updateRankList 索引 nil 崩）；返回 null 让调用方当作"本次未产出誓灵"处理
  if (!brief) return null;
  require('./servant').grantServantBrief(brief);
  // reward_type 选择（客户端 ServantModule.m_servant_update_toc 实证）：
  //   · 5 = REWARD_TYPE_SUMMON（抽卡）在 ServantConst.isShowRewardType 的**排除表 {2,5,7,8,9}** 里
  //     → 不会自动弹 OutCard 面板（抽卡是由 SummonResultPanel 显式唤起的），开箱用会变成"静默发誓灵"。
  //   · 2 = REWARD_TYPE_COPY（本服 collab/dream/map_fight 在用）同样不自动弹，且还要 is_first/5星 才入队。
  //   · 取 6：落到 else 分支 → 无条件 addNewServants，且 isShowRewardType(6)=true
  //     → OutCardModule.preloadThenOpenPanel() 自动弹出获得动画。
  conn.sendToc('m_servant_update_toc', {
    new: [{ servant: brief, is_first: first }],
    update: [], del: [], reward_type: 6,
  });
  return brief;
}
// 返回 true = 已处理并回包（调用方直接 return）；false = 数量非法，交给通用分支
function openRelicBox(conn, g, want) {
  const typeId = Number(g.type_id);
  const maxUse = V.ITEM_MAX_USE[typeId] || 99;
  const times = Math.min(want, Number(g.cur_num) || 0, maxUse);
  if (times <= 0) return false;
  // 引导箱（组 40 背包引导必用 21000000）：组 51「装备生命核心」未完成前**固定给生命核心**，
  // 否则随机给成其他属性会让引导停在组 51 反复教（见 guide_data.js）
  const gs = S.guideState;
  const guideFixed = (gs && Number(typeId) === 21000000
    && !(gs.done || []).includes(GD.GUIDE_BOX_FIXED_UNTIL_GROUP)) ? GD.GUIDE_BOX_FIXED_CORE : 0;
  const opened = [];
  const servants = [];
  const skinTocs = [];
  let totalVit = 0, totalSilver = 0, totalGold = 0, totalRoleExp = 0;
  const aggregatedItems = {}; // { typeId: num }
  let used = 0;
  let blockedBagType = 0;

  for (let i = 0; i < times; i++) {
    const r = BD.rollBox(typeId);
    if (!r) break;

    // 誓灵产出（不走背包，无格子限制）
    if (r.kind === 'servant') {
      grantServant(conn, r.servantType);
      servants.push(r.name || String(r.servantType));
      aggregatedItems[r.servantType + 30000000] = (aggregatedItems[r.servantType + 30000000] || 0) + 1;
      used++;
      continue;
    }

    // 皮肤产出（随机皮肤箱直接激活皮肤并推 m_servant_shop_active_skin_toc，不再往背包塞死皮肤道具）
    if (r.kind === 'skin') {
      if (r.skinId) {
        if (!S.skinState) S.skinState = { owned: [] };
        if (!S.skinState.owned) S.skinState.owned = [];
        const hadSkinBefore = S.skinState.owned.includes(r.skinId);
        if (!hadSkinBefore) S.skinState.owned.push(r.skinId);
        const SV = require('./servant');
        skinTocs.push({
          skin_type_id: r.skinId,
          gain_live: 0,
          gain_servant: SV.skinGainServantFlag(r.skinId, hadSkinBefore),
        });
      }
      if (r.itemId) {
        aggregatedItems[r.itemId] = (aggregatedItems[r.itemId] || 0) + 1;
      }
      used++;
      continue;
    }

    // 复合奖励产出（红包/礼包/体力/金币/水晶等）
    if (r.kind === 'multi' || Array.isArray(r.rewards)) {
      const res = grantItemRewards(conn, r.rewards, 1);
      totalVit += res.vitAdd;
      totalSilver += res.silverAdd;
      totalGold += res.goldAdd;
      totalRoleExp += res.roleExpAdd;
      opened.push(...res.changed);
      for (const rw of r.rewards) {
        if (rw.type !== V.ITEM_VIT && rw.type !== V.ITEM_SILVER && rw.type !== V.ITEM_GOLD && rw.type !== V.ITEM_ROLE_EXP) {
          aggregatedItems[rw.type] = (aggregatedItems[rw.type] || 0) + (Number(rw.num) || 1);
        }
      }
      used++;
      continue;
    }

    // 单个物品/圣器/核心/信仰/元素
    const rid = guideFixed || r.typeId;
    const bt = bagTypeOf(rid);
    if (L.EQUIP_BAG_TYPES.has(bt) && L.freeBagSlots(bt) <= 0) {
      blockedBagType = bt;
      break; // 圣器/核心/信仰/元素背包满（仅计未装备）：停止，不吞箱
    }
    const got = grantGoods(rid, r.count || 1, conn);
    // level 覆盖只用于核心（color-2 = 核心初始 Lv）；信仰有自身的等级表（FaithVO.lv = spec_data.level，
    // 一律从 Lv1 起），若沿用 color-2 会让紫箱开出 Lv2、金箱开出 Lv3 信仰，与描述"稀有度"不符。
    if (r.level && bagTypeOf(rid) !== 7) got.forEach(x => { x.level = r.level; });
    opened.push(...got);
    aggregatedItems[rid] = (aggregatedItems[rid] || 0) + (r.count || 1);
    used++;
  }

  if (used <= 0) {
    const code = blockedBagType ? L.bagFullErrorCode(blockedBagType) : BAG_FULL_CODE;
    conn.sendToc('m_common_error_toc', { code });
    log(`[bag] 开箱 ${typeId} 被拒：背包(${blockedBagType || '?'})已满（剩余 0 格，code=${code}）`);
    return true; // 已回包，别再走通用分支
  }

  g.cur_num = Number(g.cur_num) - used;
  const delBox = g.cur_num <= 0;
  if (delBox) S.bagGoods = S.bagGoods.filter(x => x !== g);
  pushGoodsUpdate(conn, [g], delBox ? 2 : 3);

  // 资产与体力变更推送
  if (totalVit > 0) pushVit(conn);
  if (totalSilver > 0 || totalGold > 0) pushAssetChange(conn);

  // 产出**数据包**（type=3）：grantGoods 只进服务端存档，客户端 BagMgr 全靠推送同步——
  // 缺这条则背包/核心选择列表里永远没有刚开出的圣器/核心。
  // 堆叠类道具批量开箱（如迷之闪耀结晶 10 连）多次命中同一 type_id 会返回同一对象引用，按 id 去重避免重复发包。
  const dedupedOpened = [];
  const seenOpenedIds = new Set();
  for (const x of opened) {
    if (!x) continue;
    const key = Number(x.id);
    if (key > 0 && seenOpenedIds.has(key)) continue;
    if (key > 0) seenOpenedIds.add(key);
    dedupedOpened.push(x);
  }
  if (dedupedOpened.length) pushGoodsUpdate(conn, dedupedOpened, 3);

  // 奖励弹窗载体：客户端 m_goods_update_toc 仅 type=1(GOODS_OP_NEW) 才 openGetItemsPanel
  // （UPDATE 分支只改背包数据），不弹窗"开箱"看起来就像没反应。先落数据再补 type=1 弹窗。
  const popupGoods = [];
  if (totalGold > 0) popupGoods.push({ id: 0, type_id: V.ITEM_GOLD, cur_num: totalGold, bag_type: 1 });
  if (totalSilver > 0) popupGoods.push({ id: 0, type_id: V.ITEM_SILVER, cur_num: totalSilver, bag_type: 1 });
  if (totalVit > 0) popupGoods.push({ id: 0, type_id: V.ITEM_VIT, cur_num: totalVit, bag_type: 1 });
  for (const [tid, cnt] of Object.entries(aggregatedItems)) {
    const numId = Number(tid);
    const found = opened.find(x => x.type_id === numId);
    popupGoods.push({
      id: found ? found.id : 0,
      type_id: numId,
      cur_num: cnt,
      bag_type: bagTypeOf(numId),
    });
  }
  if (popupGoods.length) pushGoodsUpdate(conn, popupGoods, 1);

  let hbSkinDirty = false;
  if (skinTocs.length) {
    const hb = require('./handbook');
    for (const stoc of skinTocs) {
      if (hb.onSkinObtained(stoc.skin_type_id)) hbSkinDirty = true;
    }
  }
  saveState();
  for (const stoc of skinTocs) conn.sendToc('m_servant_shop_active_skin_toc', stoc);
  if (hbSkinDirty) require('./handbook').pushSkinRedPoints(conn);
  conn.sendToc('m_item_use_toc', {
    gid: g.id, rest: delBox ? 0 : g.cur_num, usenum: used,
    type_id: typeId, op_type: 0,
  });

  const goodsDesc = dedupedOpened.map(x => `${BD.nameOf(x.type_id)}${x.level > 1 ? `(Lv${x.level})` : ''}`);
  if (servants.length) servants.forEach(n => goodsDesc.push(`誓灵·${n}`));
  if (skinTocs.length) skinTocs.forEach(s => goodsDesc.push(`皮肤·${s.skin_type_id}`));
  if (totalGold) goodsDesc.push(`水晶+${totalGold}`);
  if (totalSilver) goodsDesc.push(`金币+${totalSilver}`);
  if (totalVit) goodsDesc.push(`体力+${totalVit}`);
  log(`[bag] 开箱 ${typeId}×${used}：获得 ${goodsDesc.join(' ') || '(无)'}`
    + (guideFixed ? '（引导期固定生命核心）' : ''));
  return true;
}

// ---- 皮肤道具（22001xxx，link=1, form=3, data={}）背包使用激活 ----
// 老存档/自选皮肤箱/GM m21_goods 落进背包的皮肤道具，此前因 CfgItems.data={} 点「使用」静默无效。
// 使用后激活对应 skinId、推 m_servant_shop_active_skin_toc（gain_servant 对齐三档契约）并消耗道具。
function resolveSkinIdOfItem(itemId) {
  const id = Number(itemId);
  if (!(id >= 22000000 && id < 23000000)) return 0;
  const HD = require('../data/handbook_data');
  const th = (HD.THEME_SKINS || []).find(s => Number(s.item) === id);
  if (th && th.skin) return Number(th.skin);
  const SV = require('./servant');
  const mapped = SV.SKIN_CFG && SV.SKIN_CFG.itemToSkin && SV.SKIN_CFG.itemToSkin[String(id)];
  if (mapped) return Number(mapped);
  for (const arr of Object.values((SV.SKIN_CFG && SV.SKIN_CFG.types) || {})) {
    const it = Array.isArray(arr) && arr.find(x => Number(x.actItemID) === id);
    if (it && it.skinID) return Number(it.skinID);
  }
  return 0;
}
function useSkinItem(conn, g, want, opType) {
  const typeId = Number(g.type_id);
  const skinId = resolveSkinIdOfItem(typeId);
  if (!skinId) return false;
  const cur = Number(g.cur_num) || 0;
  const times = Math.min(Math.max(1, Number(want) || 1), cur);
  if (times <= 0) return false;
  if (!S.skinState) S.skinState = { owned: [] };
  if (!S.skinState.owned) S.skinState.owned = [];
  const hadSkinBefore = S.skinState.owned.includes(skinId);
  if (!hadSkinBefore) S.skinState.owned.push(skinId);
  g.cur_num = cur - times;
  const del = g.cur_num <= 0;
  if (del) S.bagGoods = S.bagGoods.filter(x => x !== g);
  const hb = require('./handbook');
  const hbSkinDirty = hb.onSkinObtained(skinId);
  saveState();
  pushGoodsUpdate(conn, [g], del ? 2 : 3);
  const SV = require('./servant');
  conn.sendToc('m_servant_shop_active_skin_toc', {
    skin_type_id: skinId,
    gain_live: 0,
    gain_servant: SV.skinGainServantFlag(skinId, hadSkinBefore),
  });
  if (hbSkinDirty) hb.pushSkinRedPoints(conn);
  conn.sendToc('m_item_use_toc', {
    gid: g.id, rest: del ? 0 : g.cur_num, usenum: times,
    type_id: typeId, op_type: opType || 0,
  });
  log(`[bag] 使用皮肤道具 ${typeId}×${times} → 激活皮肤 ${skinId}${hadSkinBefore ? '（已拥有）' : ''}`);
  return true;
}

// ---- 「神秘的礼物 Lv1/Lv2」开箱（28000024 / 28000025）----
// CfgItems.data 为空（官方由服务端随机），客户端描述「可随机获得一种蓝色/紫色礼物」。
// 此前既没有产出表、又被旧背包分页（28 前缀一刀切）塞进隐藏礼物包 → 既开不出东西，
// 又会让协会/宿舍送礼面板排序时 pairs(nil) 崩（2026-10-19 苏芸曦真机 5 次）。
// 分页已按白名单修正（lib.bagTypeOf），这里补上产出，避免变成"能在材料页看见但点了没反应"。
// 产出池 = CfgGift.preference 里同色那 11 件（28002xxx 蓝 / 28001xxx 紫）；
// 不含两件万能盒（28000000/28000001）——它们自带"命中任何心愿"语义，不该从随机礼物里出。
const MYSTERY_GIFT_BASE = { 28000024: 28002000, 28000025: 28001000 }; // 目标颜色档位起始 id（各 11 连号）
const MYSTERY_GIFT_SPAN = 11;
function openMysteryGift(conn, g, want) {
  const typeId = Number(g.type_id);
  const base = MYSTERY_GIFT_BASE[typeId];
  if (!base) return false;
  const maxUse = V.ITEM_MAX_USE[typeId] || 10; // 真机 bc maxUse=0 → ITEM_MAX_USE=0 falsy → 单次上限回退 10
  const times = Math.min(want, Number(g.cur_num) || 0, maxUse);
  if (times <= 0) return false;

  const agg = {}; // { typeId: 数量 }
  for (let i = 0; i < times; i++) {
    const pick = base + Math.floor(Math.random() * MYSTERY_GIFT_SPAN);
    agg[pick] = (agg[pick] || 0) + 1;
  }

  g.cur_num = Number(g.cur_num) - times;
  const del = g.cur_num <= 0;
  if (del) S.bagGoods = S.bagGoods.filter(x => x !== g);
  pushGoodsUpdate(conn, [g], del ? 2 : 3); // DEL 也要带 goods(id) 供客户端 delGoods

  const opened = [];
  for (const [tid, num] of Object.entries(agg)) opened.push(...grantGoods(Number(tid), Number(num), conn));
  // 产出数据包（type=3）：客户端 BagMgr 全靠推送同步，缺这条背包里看不到开出的礼物
  if (opened.length) pushGoodsUpdate(conn, opened, 3);
  // 弹窗载体（type=1 = GOODS_OP_NEW，客户端只有这个分支会 openGetItemsPanel）
  pushGoodsUpdate(conn, Object.entries(agg).map(([tid, num]) => {
    const f = opened.find(x => Number(x.type_id) === Number(tid));
    return { id: f ? f.id : 0, type_id: Number(tid), cur_num: Number(num), bag_type: bagTypeOf(Number(tid)) };
  }), 1);

  saveState();
  conn.sendToc('m_item_use_toc', {
    gid: g.id, rest: del ? 0 : g.cur_num, usenum: times, type_id: typeId, op_type: 0,
  });
  log(`[bag] 开礼物盒 ${typeId}×${times}：`
    + Object.entries(agg).map(([t, n]) => `${t}×${n}`).join(' '));
  return true;
}

// GM 面板「背包」页「提升背包/誓灵格子上限500」的语义适配（二百三十）。
// 官方按钮发 m21_goods=50000000=100=50000001=100=50000002=100——三个扩容道具各 100 个；
// 但 CfgItems 里三者 link=0，客户端 BaseItemVO.canUse=link~=0 ⇒ 「使用」按钮永不出现，
// 道具发出来就是死物（role.js 按精确签名截胡到本函数，不再发道具）。
// 语义：材料/圣器/核心/信仰/元素背包与誓灵小屋各 +500，复用官方扩容回执实时刷新。
// 存的是 base（bagSizeOf 的星图活加成不吸收），推送/回执报有效值。
function applyPanelExpand500(conn) {
  const STEP = 500;
  const EXPAND_PAGES = [1, 2, 4, 7, 9];
  const baseRaw = pg => (Number(S.bagSizes[pg]) > 0 ? Number(S.bagSizes[pg]) : L.defaultBagSizeOf(pg));
  for (const pg of EXPAND_PAGES) S.bagSizes[pg] = baseRaw(pg) + STEP;
  S.servantBagSize = (typeof S.servantBagSize === 'number' && S.servantBagSize > 0 ? S.servantBagSize : 100) + STEP;
  saveState();
  for (const pg of EXPAND_PAGES) conn.sendToc('m_extend_bag_toc', { bag_type: pg, content: bagSizeOf(pg) });
  conn.sendToc('m_servant_list_extend_toc', { size: S.servantBagSize });
  log(`[GM] 面板扩容500：材料→${bagSizeOf(1)} 圣器→${bagSizeOf(2)} 核心→${bagSizeOf(4)} 信仰→${bagSizeOf(7)} 元素→${bagSizeOf(9)} 誓灵小屋→${S.servantBagSize}`);
  return `材料/圣器/核心/信仰/元素背包与誓灵小屋上限各 +500`
    + `（材料 → ${bagSizeOf(1)}，圣器 → ${bagSizeOf(2)}，核心 → ${bagSizeOf(4)}，信仰 → ${bagSizeOf(7)}，元素 → ${bagSizeOf(9)}，小屋 → ${S.servantBagSize}）`;
}

module.exports = {
  handlers: {
// 买体力（顶栏点体力按钮 → 确认花水晶）：每次 +400，每日 15 次，价格按今日已买次数取
// 注意 m_vit_buy_toc 客户端只弹 Tips 不更新数值 → 必须补推 m_vit_update_toc
m_vit_buy_tos(conn) {
  checkVitReset(conn);
  const st = vs();
  const times = st.buyTime || 0;
  if (times >= V.VIT_BUY.maxTimes) {
    log(`[vit] 买体力次数已用尽 ${times}/${V.VIT_BUY.maxTimes}`);
    conn.sendToc('m_common_reply_toc', { proto_id: 0 });
    return;
  }
  const cost = V.VIT_BUY.cost[times];
  if (S.roleAsset.gold + S.roleAsset.gold_given < cost) {
    log(`[vit] 买体力失败：水晶不足（需 ${cost}）`);
    conn.sendToc('m_common_reply_toc', { proto_id: 0 });
    return;
  }
  let rest = cost;
  const useGiven = Math.min(S.roleAsset.gold_given, rest);
  S.roleAsset.gold_given -= useGiven; rest -= useGiven;
  S.roleAsset.gold -= rest;
  st.buyTime = times + 1;
  setVit(getVit() + V.VIT_BUY.add);
  saveState();
  pushAssetChange(conn);
  conn.sendToc('m_vit_buy_toc', { vit: getVit(), buy_time: st.buyTime });
  pushVit(conn);
  log(`[vit] 买体力 +${V.VIT_BUY.add}（第 ${st.buyTime} 次，水晶 -${cost}）→ ${getVit()}`);
},
// 使用道具：按 CfgItems.data 发放（体力宝箱/金币袋等），扣包内数量；遗物箱走 openRelicBox
m_item_use_tos(conn, obj) {
  const gid = Number(obj && obj.gid);
  const g = S.bagGoods.find(x => Number(x.id) === gid);
  const want = Math.max(1, Number(obj && obj.usenum) || 1);
  if (!g) { log(`[bag] 使用道具失败：gid=${gid} 不在背包`); conn.sendToc('m_common_reply_toc', { proto_id: 0 }); return; }
  // 方舟指令卡道具（21905xxx 卡包 / 700000xx 单卡）：CfgItems.data 也是空的，
  // 但产出是**指令卡收藏**而不是背包道具 ⇒ 由 ark 侧按生成表发卡
  // （不实现就是"点了没反应"，玩家反馈「方舟研究后背包出现几个中阶指令，无法使用」）。
  // ⚠️ 必须排在 isBox 之前：历史上 relic_box_data 误把 21905000 当成 multi 箱
  //   （给 核心晶组Lv1×5 + 金币2000），会把卡包当遗物箱开掉。
  if (require('./ark').useCardItem(conn, g, want, Number(obj && obj.op_type) || 0)) return;
  // 遗物箱优先（21007001~08 / 21104000 的 CfgItems.data 只写了"小概率原初"那一项，
  // 直接走通用产出会变成必定给原初，与箱子描述不符 → 一律交给开箱表）
  if (BD.isBox(Number(g.type_id))) {
    if (openRelicBox(conn, g, want)) return;
  }
  // 神秘的礼物 Lv1/Lv2（CfgItems.data 为空，随机产出同色礼物）
  if (openMysteryGift(conn, g, want)) return;
  // 皮肤道具（22001xxx，CfgItems.data 为空，背包点击「使用」激活对应皮肤并消耗道具）
  if (useSkinItem(conn, g, want, Number(obj && obj.op_type) || 0)) return;
  // 双倍次数扩展器（31000058，CfgItems.data 为空，form=3, link=1，三百四十九；R70 上限随 DOUBLE_MAX_TIMES=30）：
  // 每消耗 1 个增加最多 10 次主线双倍持有次数（受 DOUBLE_MAX_TIMES 持有上限截断，不计入 buyUsed）。
  if (Number(g.type_id) === 31000058) {
    const SRH = require('./story_reward');
    const SRD = require('../data/story_reward_data');
    if (!SRH.doubleUnlocked()) {
      conn.sendToc('m_common_error_toc', { code: 262010 });
      log('[bag] 使用双倍次数扩展器(31000058)被拒：主线双倍未解锁（需通关 6-4）');
      return;
    }
    const s = SRH.st();
    const holdRoom = SRD.DOUBLE_MAX_TIMES - (Number(s.doubleTimes) || 0);
    if (holdRoom <= 0) {
      conn.sendToc('m_common_error_toc', { code: 262003 });
      SRH.pushDoubleInfo(conn);
      log(`[bag] 使用双倍次数扩展器(31000058)被拒：持有次数已达上限 ${SRD.DOUBLE_MAX_TIMES}`);
      return;
    }
    const maxNeed = Math.ceil(holdRoom / 10);
    const times = Math.min(want, Number(g.cur_num) || 0, maxNeed);
    if (times <= 0) {
      conn.sendToc('m_common_reply_toc', { proto_id: 0 });
      return;
    }
    const gain = Math.min(times * 10, holdRoom);
    g.cur_num = Number(g.cur_num) - times;
    const del = g.cur_num <= 0;
    if (del) S.bagGoods = S.bagGoods.filter(x => x !== g);
    s.doubleTimes = (Number(s.doubleTimes) || 0) + gain;
    saveState();
    pushGoodsUpdate(conn, [g], del ? 2 : 3);
    conn.sendToc('m_item_use_toc', {
      gid, rest: del ? 0 : g.cur_num, usenum: times,
      type_id: 31000058, op_type: Number(obj && obj.op_type) || 0,
    });
    SRH.pushDoubleInfo(conn, 1);
    log(`[bag] 使用双倍次数扩展器(31000058)×${times}：主线双倍 +${gain} → ${s.doubleTimes}/${SRD.DOUBLE_MAX_TIMES}（不占 buyUsed=${s.buyUsed}）`);
    return;
  }
  const rewards = V.ITEM_USE[Number(g.type_id)];
  const maxUse = V.ITEM_MAX_USE[Number(g.type_id)] || 99;
  const times = Math.min(want, Number(g.cur_num) || 0, maxUse);
  if (!rewards || times <= 0) {
    log(`[bag] 道具 ${g.type_id} 无使用产出（CfgItems.data 为空），不消耗`);
    conn.sendToc('m_common_reply_toc', { proto_id: 0 });
    return;
  }
  g.cur_num = Number(g.cur_num) - times;
  const del = g.cur_num <= 0;
  if (del) S.bagGoods = S.bagGoods.filter(x => x !== g);
  const res = grantItemRewards(conn, rewards, times);
  pushGoodsUpdate(conn, [g], del ? 2 : 3);   // DEL 也要带 goods(id) 供客户端 delGoods
  conn.sendToc('m_item_use_toc', {
    gid, rest: del ? 0 : g.cur_num, usenum: times,
    type_id: Number(g.type_id), op_type: Number(obj && obj.op_type) || 0,
  });
  log(`[bag] 使用道具 ${g.type_id}×${times}：体力+${res.vitAdd} 金币+${res.silverAdd} 水晶+${res.goldAdd} 物品${res.changed.length}项`
    + (Object.keys(res.scoreAdd).length ? ` 积分${Object.entries(res.scoreAdd).map(([k, v]) => `${k}+${v}`).join(',')}` : ''));
},
// 研究所产出领取（bd 1 体力 / bd 2 金币）：按上次领取时间累计，封顶储存上限
m_building_reward_tos(conn, obj) {
  const bdId = Number(obj && obj.bd_id) || 0;
  const p = studyPending(bdId);
  if (!p) { conn.sendToc('m_building_reward_toc', { bd_id: bdId, rewards: [] }); return; }
  if (p.num <= 0) {
    conn.sendToc('m_building_reward_toc', { bd_id: bdId, rewards: [] });
    pushStudyNotify(conn, bdId);
    return;
  }
  vs().studyAt[bdId] = now();
  if (p.cfg.item === V.ITEM_VIT) setVit(getVit() + p.num);
  else if (p.cfg.item === V.ITEM_SILVER) S.roleAsset.silver += p.num;
  saveState();
  conn.sendToc('m_building_reward_toc', { bd_id: bdId, rewards: [{ type: p.cfg.item, num: p.num }] });
  if (p.cfg.item === V.ITEM_VIT) pushVit(conn); else pushAssetChange(conn);
  pushStudyNotify(conn, bdId); // 领完气泡清空
  // 任务推进：cond 19「从协会领取一次体力/金币」（日常 10016/10017）
  const collectTag = p.cfg.item === V.ITEM_VIT ? '体力' : (p.cfg.item === V.ITEM_SILVER ? '金币' : '');
  if (collectTag) try { require('./activity').advanceMissions(conn, { dormCollect: collectTag }); } catch (e) { /* 忽略 */ }
  log(`[vit] 领取${p.cfg.name}产出 ${p.num}（${p.cfg.perHour}/时，上限 ${p.cfg.maxStore}，累计 ${Math.floor(p.elapsed / 60)} 分钟）`);
},
  },
  onLogin, getVit, setVit, addVit, pushVit, computeLimits, pushLimit, pushStudyNotify,
  sortieCost, spendSortieVit, chargeVitSafe, checkVitReset, studyPending, grantItemRewards, grantServant, applyPanelExpand500,
};
