// ??? form=2 ???????? tools/audit_form2_uncovered.js 924 ??? 100% ??????????
//
// ?????? ItemConfig.isToBag ?? form?{1,3}?form=2 ??????? S.bagGoods ?????????
// ???? form=2??? 30000000..03 / ?? score_items / ???? / ??? / ???? / ??? / V.ITEM_USE?
// ???????????????? 924 ?? GM ?????m_role_freeshop_get_goods_tos??????
// ?????????????
//
// 特例 EX_TICKET_IDS：60000021 / 60000199 两件无归属历史活动挑战券（form=2, link=0），
// 在 GM 商店购买时转化为 EX 挑战次数 +1；
// ⚠️ 60000017 已还原为『晨曦之终·冥黯之始』第三章挑战券（scoreId=20，自动走 score_items 收口）。
const SI = require('./score_items');
const TK = require('./servant_token_data');
const TDB = require('./title_data');
const ART = require('./artwork_data');
const V = require('./vit_data');
const HD = require('./head_data');

const EX_TICKET_IDS = new Set([60000021, 60000199]);

// 纪念家具道具（form=2 展示壳 → 协会真实家具 typeId + 重复折现银币）：
// 1) 『晨曦之终·冥黯之始』点唱机与『Do』~『Do+』八音块（真机 CfgItems × CfgHouseFurniture 实证）
// 2) 『方舟指令×Vsinger』远音定制全系列 19 件家具（R103 / D-G1-A′ 收口，dupSilver 沿用晨曦之终 2000/1000 档位）
const FURNITURE_ITEM_MAP = {
  45000005: { furId: 200007, dupSilver: 2000, name: '点唱机' },
  45000006: { furId: 200008, dupSilver: 1000, name: '『Do』' },
  45000007: { furId: 200009, dupSilver: 1000, name: '『Re』' },
  45000008: { furId: 200010, dupSilver: 1000, name: '『Mi』' },
  45000009: { furId: 200011, dupSilver: 1000, name: '『Fa』' },
  45000010: { furId: 200012, dupSilver: 1000, name: '『So』' },
  45000011: { furId: 200013, dupSilver: 1000, name: '『Ra』' },
  45000012: { furId: 200014, dupSilver: 1000, name: '『Si』' },
  45000013: { furId: 200015, dupSilver: 1000, name: '『Do+』' },
  // Vsinger（远音）全系列 19 件（45000017/18 CfgItems.data=[] 按 CfgHouseFurniture 对应 200017/200018）
  45000017: { furId: 200017, dupSilver: 2000, name: '远音大舞台' },
  45000018: { furId: 200018, dupSilver: 2000, name: '天钿(家具)' },
  45010006: { furId: 10006, dupSilver: 2000, name: '远音墙纸' },
  45020006: { furId: 20006, dupSilver: 2000, name: '远音地板' },
  45030021: { furId: 30021, dupSilver: 1000, name: '远音店门' },
  45030022: { furId: 30022, dupSilver: 1000, name: '远音装饰画' },
  45040061: { furId: 40061, dupSilver: 1000, name: '远音扭蛋机' },
  45040062: { furId: 40062, dupSilver: 1000, name: '远音杂物架' },
  45040063: { furId: 40063, dupSilver: 1000, name: '远音星桌' },
  45040064: { furId: 40064, dupSilver: 1000, name: '远音水晶屏' },
  45040065: { furId: 40065, dupSilver: 1000, name: '远音小音箱' },
  45040066: { furId: 40066, dupSilver: 1000, name: '远音大音箱' },
  45040067: { furId: 40067, dupSilver: 1000, name: '远音架子鼓' },
  45040068: { furId: 40068, dupSilver: 1000, name: '远音键盘' },
  45040069: { furId: 40069, dupSilver: 1000, name: '远音贝斯' },
  45040070: { furId: 40070, dupSilver: 1000, name: '远音玩具琴' },
  45040071: { furId: 40071, dupSilver: 1000, name: '远音矮凳' },
  45040072: { furId: 40072, dupSilver: 1000, name: '远音地毯' },
  45045020: { furId: 45020, dupSilver: 1000, name: '远音白鹤芋' },
};

// 协会主题解锁道具（form=2 展示壳 → dorm.js THEMES 主题 ID + 重复折现银币）
const THEME_ITEM_MAP = {
  40000002: { themeId: 4, dupSilver: 3000, name: '大河的馈赠' },
};

// 25/40/42/45/46/47 ???? CfgItems ? 100% ? form=2???? form=1/3 ???
const PURE_FORM2_PREFIXES = new Set([25, 40, 42, 45, 46, 47]);

// ????31 / 60 / 61?????? form=2 ?????? 117 ??? audit_form2_uncovered.js ???
const MIXED_UNCOVERED_FORM2 = new Set([
  31000000, 31000069, 60000012, 60000013, 60000014, 60000015, 60000041, 60000044, 60000053, 60000061,
  60000065, 60000067, 60000069, 60000089, 60000107, 60000107, 60000114, 60000116, 60000119, 60000123,
  60000124, 60000127, 60000129, 60000130, 60000133, 60000135, 60000137, 60000146, 60000147, 60000148,
  60000149, 60000150, 60000151, 60000152, 60000153, 60000154, 60000155, 60000156, 60000157, 60000158,
  60000159, 60000164, 60000165, 60000166, 60000167, 60000169, 60000170, 60000171, 60000172, 60000173,
  60000174, 60000176, 60000181, 60000182, 60000183, 60000184, 60000185, 60000186, 60000187, 60000188,
  60000189, 60000190, 60000191, 60000192, 60000193, 60000194, 60000195, 60000196, 60000197, 60000198,
  60000199, 60000200, 60000201, 60000202, 60000203, 60000206, 60000207, 60000208, 60000209, 60000210,
  60000211, 60000212, 60000213, 60000214, 60000215, 60000216, 60000217, 60000218, 60000219, 60000220,
  60000221, 60000222, 60000223, 60000224, 60000225, 60000226, 60000227, 60000230, 60000231, 60000232,
  60000234, 60000235, 60000236, 60000237, 60000239, 60000240, 60000241, 60000242, 60000246, 60000247,
  61002000, 61002001, 61002002, 61002004, 61002005, 61002006, 61002007,
]);

function isExTicket(typeId) {
  return EX_TICKET_IDS.has(Number(typeId));
}

function isCoveredForm2(typeId) {
  const id = Number(typeId);
  return (id >= 30000000 && id <= 30000010)
    || !!SI.scoreIdOfItem(id)
    || TK.isServantToken(id)
    || TDB.isTitleBox(id)
    || ART.isArtworkMat(id)
    || HD.isFrameItem(id)
    || !!FURNITURE_ITEM_MAP[id]
    || !!THEME_ITEM_MAP[id]
    || !!V.ITEM_USE[id];
}

function isUncoveredForm2(typeId) {
  const id = Number(typeId);
  if (!id || isCoveredForm2(id)) return false;
  if (PURE_FORM2_PREFIXES.has(Math.floor(id / 1000000))) return true;
  return MIXED_UNCOVERED_FORM2.has(id);
}

module.exports = {
  EX_TICKET_IDS,
  FURNITURE_ITEM_MAP,
  THEME_ITEM_MAP,
  PURE_FORM2_PREFIXES,
  MIXED_UNCOVERED_FORM2,
  isExTicket,
  isCoveredForm2,
  isUncoveredForm2,
};
