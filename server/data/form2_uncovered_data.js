// ??? form=2 ???????? tools/audit_form2_uncovered.js 924 ??? 100% ??????????
//
// ?????? ItemConfig.isToBag ?? form?{1,3}?form=2 ??????? S.bagGoods ?????????
// ???? form=2??? 30000000..03 / ?? score_items / ???? / ??? / ???? / ??? / V.ITEM_USE?
// ???????????????? 924 ?? GM ?????m_role_freeshop_get_goods_tos??????
// ?????????????
//
// ??? EX_TICKET_IDS?60000017 / 60000021 / 60000199 ?????????
// ???????????form=2, link=0??? GM ????????????? EX ?????? +1?
const SI = require('./score_items');
const TK = require('./servant_token_data');
const TDB = require('./title_data');
const ART = require('./artwork_data');
const V = require('./vit_data');
const HD = require('./head_data');

const EX_TICKET_IDS = new Set([60000017, 60000021, 60000199]);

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
  PURE_FORM2_PREFIXES,
  MIXED_UNCOVERED_FORM2,
  isExTicket,
  isCoveredForm2,
  isUncoveredForm2,
};
