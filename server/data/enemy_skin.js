'use strict';
// 敌方誓灵按等级推导进化阶段与外观皮肤（纯数据层，避免 data → handler 反向依赖）。
//
// 口径实证（调研-关卡敌人外观未随等级进化.md）：
//   - 客户端 ServantUtil.getStarLv：star<=2→15 / 3→35 / 4→55 / 5→75
//     ⇒ Lv 1~14 → 2★（way=0 初始皮）、15~34 → 3★（way=3）、35~54 → 4★（way=4）、55+ → 5★（way=5）。
//   - 严禁算术拼接 type*100+step：全库 329 只 skin_config.json 存在 9 只高星换骨架前缀
//     （贝希摩斯 1134010→113401103/04、提尔/爱丽丝/猫又/凤凰-稚羽/鲲/荷鲁斯/赛特/玉子烧）、
//     1 只 getWayID 偏移 +1（加百列 1141028）、联动/后期共皮 110 项及无表怪（2011001..004 / 1521014）。
const fs = require('fs');
const path = require('path');

let SKIN_CFG = { types: {}, itemToSkin: {} };
try {
  SKIN_CFG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'skin_config.json'), 'utf8'));
} catch (_) {}

// 普通/进化皮肤（actItemID===0）的官方 getWayID 归一化（与 servant.js 共用单一真相源）：
// 全库 329 只誓灵中唯独加百列（1141028）在真机 CfgServantSkin 中整体偏移 +1（1/4/5/6，getWayStr 仍为初始/3/4/5星）。
// 若该 type 的普通皮含 getWayID===1，则减 1 还原到 0/3/4/5；其余 328 只原样返回。
function ordinarySkinWayOf(list, sk) {
  if (!sk || Number(sk.actItemID) !== 0) return -1;
  const w = Number(sk.getWayID);
  const shifted = Array.isArray(list) && list.some(x => Number(x.actItemID) === 0 && Number(x.getWayID) === 1);
  return shifted ? w - 1 : w;
}

// 敌方等级 → 对应进化星级（ServantUtil.getStarLv 门槛：15 / 35 / 55）
function enemyStarOfLevel(level) {
  const lv = Math.max(1, Number(level) || 1);
  if (lv >= 55) return 5;
  if (lv >= 35) return 4;
  if (lv >= 15) return 3;
  return 2;
}

// 按星级查普通/进化皮（查 skin_config.json；未命中回落 way=0；无表怪回落 type*100+1）
function ordinarySkinOfStar(type, star) {
  const t = Number(type) || 0;
  if (!t) return 0;
  const s = Math.max(2, Math.min(5, Math.floor(Number(star) || 2)));
  const wantWay = s <= 2 ? 0 : s;
  const skins = (SKIN_CFG && SKIN_CFG.types && (SKIN_CFG.types[t] || SKIN_CFG.types[String(t)])) || null;
  if (Array.isArray(skins) && skins.length) {
    const hit = skins.find(sk => ordinarySkinWayOf(skins, sk) === wantWay)
      || skins.find(sk => ordinarySkinWayOf(skins, sk) === 0);
    if (hit && Number(hit.skinID) > 0) return Number(hit.skinID);
  }
  return t * 100 + 1;
}

// 敌方皮肤总口：显式 overrideSkin > 0 优先 → 按等级查进化皮 → 兜底 type*100+1
function enemySkinOf(type, level, overrideSkin) {
  const ov = Number(overrideSkin) || 0;
  if (ov > 0) return ov;
  return ordinarySkinOfStar(type, enemyStarOfLevel(level));
}

module.exports = {
  SKIN_CFG,
  ordinarySkinWayOf,
  enemyStarOfLevel,
  ordinarySkinOfStar,
  enemySkinOf,
};
