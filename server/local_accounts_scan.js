// 本地多账号只读扫描模块（R88：本地结社搜索 / 本地协会拜访）
//
// 硬约束（指南 F 双管线 + E1/E2 隔离）：
//   1. 全文件严禁使用 BigInt 构造或 \d+n 字面量（32 位 Jint 2.11 无 BigInt，prepare_assets 会拦截）；
//   2. 严禁写入、修改任何其他账号的存档文件（全程只读 + try/catch 坏档容错）；
//   3. 角色 ID 派生返回十进制字符串（32 位 Jint 与 64 位 Node 的 etf.encodeLong 均无损兼容，
//      比对统一用 String(a) !== String(b)）；
//   4. 离线测试隔离：当 PS_STATE_FILE 生效且未显式调用 setScanRootForTest 时返回空列表，
//      防止真实 server/saves/ 干扰自动化测试。
const fs = require('fs');
const path = require('path');
const { log } = require('./log');
const stateMod = require('./state');
const FUR = require('./data/dorm_furniture_data');

const DEFAULT_ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');
const DEFAULT_SAVE_DIR = path.join(__dirname, 'saves');

let testRoot = null; // { saveDir, accounts } — 仅测试注入用
let cacheAt = 0;
let cacheKey = '';
let cacheRows = [];
const CACHE_TTL_MS = 2000;

// 纯 ES5 确定性 32 位哈希（零 Math.imul / 零 BigInt，32 位 Jint 与 64 位 Node 结果逐比特一致）
function hashStr32(str) {
  const s = String(str || '').toLowerCase();
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h = (h ^ s.charCodeAt(i)) >>> 0;
    // 16-bit 分片乘 16777619（FNV prime），每项严格 < 2^40，IEEE754 双精度无舍入误差
    const lo = (h & 0xffff) * 16777619;
    const hi = ((h >>> 16) * 16777619) & 0xffff;
    h = ((lo + (hi * 65536)) >>> 0);
  }
  return h >>> 0;
}

// 确定性结社 ID（30001..99999）：避开 NPC 结社 10001..10004 与旧固定值 20001
function deriveFamilyId(accountKey, usedSet) {
  const base = 30001;
  const span = 69999; // 30001..99999
  let fid = base + (hashStr32('fam:' + String(accountKey || '').toLowerCase()) % span);
  if (usedSet) {
    let guard = 0;
    while (usedSet.has(fid) && guard < span) {
      fid = base + ((fid - base + 1) % span);
      guard++;
    }
    usedSet.add(fid);
  }
  return fid;
}

// 确定性拜访 role_id（十进制字符串 "6000400000".."6001299999"），严格 !== L.roleId ("6000355922")
function deriveVisitRoleId(accountKey, usedSet) {
  const base = 6000400000;
  const span = 900000;
  let offset = hashStr32('role:' + String(accountKey || '').toLowerCase()) % span;
  let rid = String(base + offset);
  if (usedSet) {
    let guard = 0;
    while (usedSet.has(rid) && guard < span) {
      offset = (offset + 1) % span;
      rid = String(base + offset);
      guard++;
    }
    usedSet.add(rid);
  }
  return rid;
}

function setScanRootForTest(saveDir, accountsObj) {
  testRoot = { saveDir, accounts: accountsObj || {} };
  cacheAt = 0;
  cacheRows = [];
}

function resetScanRootForTest() {
  testRoot = null;
  cacheAt = 0;
  cacheRows = [];
}

function readAccountsMap() {
  if (testRoot) return testRoot.accounts || {};
  try {
    const raw = JSON.parse(fs.readFileSync(DEFAULT_ACCOUNTS_FILE, 'utf8'));
    return (raw && raw.accounts && typeof raw.accounts === 'object') ? raw.accounts : {};
  } catch (e) {
    return {};
  }
}

function calcProsperity(furnitures) {
  let sum = 0;
  for (const f of (Array.isArray(furnitures) ? furnitures : [])) {
    const tid = Number(f && f.type_id) || 0;
    sum += Number((FUR.FURNITURE[tid] || {}).point) || 0;
  }
  return sum;
}

function buildAvatarFromSave(save) {
  const servants = Array.isArray(save && save.servants) ? save.servants : [];
  const helperId = save && save.helperState && Number(save.helperState.lastHelper);
  const lead = servants.find(s => Number(s && s.id) === helperId) || servants[0] || null;
  const skin = (lead && Number(lead.skin_id)) || (lead && Number(lead.type) ? Number(lead.type) * 100 + 1 : 133100301);
  const hs = save && save.headState && save.headState.use;
  const base = { use: 1, face: 1, head: 0, skin, border: 0, costume: [] };
  if (hs && typeof hs === 'object') {
    base.border = Number(hs.border) || 0;
    if (Number(hs.useType) === 2 && Number(hs.head) > 0) {
      base.use = 2;
      base.head = Number(hs.head);
      base.face = 0;
    } else if (Number(hs.face) > 0) {
      base.face = Number(hs.face);
    }
  }
  return base;
}

function buildTitlesFromSave(save) {
  const ts = save && save.titleState;
  if (!ts || typeof ts !== 'object') return [];
  const out = [];
  if (Number(ts.usePre) > 0) out.push(Number(ts.usePre));
  if (Number(ts.useSuf) > 0) out.push(Number(ts.useSuf));
  return out;
}

function buildDormServantsFromSave(save) {
  const ds = save && save.dormState;
  const servants = Array.isArray(save && save.servants) ? save.servants : [];
  const rest = (ds && Array.isArray(ds.servants)) ? ds.servants : [];
  return rest.map(r => {
    const sid = Number(r && r.servant_id) || 0;
    const b = servants.find(x => Number(x && x.id) === sid);
    const skinId = (b && Number(b.skin_id)) || (b && Number(b.type) ? Number(b.type) * 100 + 1 : 133100301);
    return {
      servant_id: sid,
      slot: Number(r && r.slot) || 1,
      skin_id: skinId,
      pos: r && r.pos != null ? Number(r.pos) : 1,
      reward: [],
    };
  }).filter(x => x.servant_id > 0);
}

// 扫描全部其他本地账号（只读，不含当前登录账号）
function scanLocalAccounts() {
  // 离线测试隔离：PS_STATE_FILE 启用且未注入测试目录时返回空，防真实 saves/ 干扰旧冒烟
  if (process.env.PS_STATE_FILE && !testRoot) return [];

  const curAcc = String(stateMod.currentAccountName() || '').toLowerCase();
  const nowMs = Date.now();
  if (!testRoot && cacheKey === curAcc && (nowMs - cacheAt) < CACHE_TTL_MS) {
    return cacheRows;
  }

  const accounts = readAccountsMap();
  const saveDir = testRoot ? testRoot.saveDir : DEFAULT_SAVE_DIR;
  const keys = Object.keys(accounts).sort();
  const usedFamilyIds = new Set([10001, 10002, 10003, 10004, 20001]);
  const usedRoleIds = new Set(['6000355922']);
  const rows = [];

  for (const key of keys) {
    const acc = accounts[key];
    if (!acc || typeof acc !== 'object') continue;
    const lowKey = String(key || acc.name || '').toLowerCase();
    if (!lowKey) continue;
    // 先按确定性顺序为所有账号分配/占位 ID，确保不同账号在线时同一个目标账号的 ID 保持恒定
    const assignedRoleId = deriveVisitRoleId(lowKey, usedRoleIds);
    const assignedFamId = deriveFamilyId(lowKey, usedFamilyIds);
    if (curAcc && lowKey === curAcc) continue;

    const saveName = acc.save || (lowKey + '.json');
    const fp = path.join(saveDir, saveName);
    let save = null;
    try {
      if (!fs.existsSync(fp)) continue;
      save = JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch (e) {
      log(`[scan] 跳过不可读账号存档 ${saveName}：${e && e.message}`);
      continue;
    }
    if (!save || typeof save !== 'object') continue;

    const roleName = String(save.roleName || acc.name || lowKey);
    const roleLevel = Math.max(1, Number(save.roleAsset && save.roleAsset.level) || 1);
    const ds = (save.dormState && typeof save.dormState === 'object') ? save.dormState : {};
    const dormLv = Math.min(3, Math.max(1, Number(ds.lv) || 1));
    const furnitures = Array.isArray(ds.furnitures)
      ? ds.furnitures.map(f => ({
        fur_id: Number(f && f.fur_id) || 0,
        type_id: Number(f && f.type_id) || 0,
        pos: Number(f && f.pos) || 0,
      })).filter(f => f.fur_id > 0 && f.type_id > 0)
      : [];
    const prosperity = calcProsperity(furnitures);
    const useTheme = Math.min(5, Math.max(1, Number(ds.useTheme) || 1));
    const fsData = (save.familyState && typeof save.familyState === 'object') ? save.familyState : null;
    let family = null;
    if (fsData && Number(fsData.familyId) > 0 && String(fsData.name || '').trim() && !Number(fsData.isNpcFamily)) {
      const rawFid = Number(fsData.familyId);
      // 老存档写死 20001 或与已有 ID 冲突时，统一映射到确定性唯一 ID（30001..99999）
      const resolvedFid = (rawFid === 20001 || rawFid <= 20000) ? assignedFamId : rawFid;
      const members = Array.isArray(fsData.members) ? fsData.members : [];
      family = {
        familyId: resolvedFid,
        name: String(fsData.name).trim(),
        lv: Math.max(1, Number(fsData.lv) || 1),
        exp: Math.max(0, Number(fsData.exp) || 0),
        intro: String(fsData.intro || ''),
        style: Number(fsData.style) || 1,
        logo: Number(fsData.logo) || 10,
        autoAccept: Number(fsData.autoAccept) ? 1 : 0,
        ownerName: String(fsData.ownerName || roleName),
        ownerLv: roleLevel,
        ownerAvatar: buildAvatarFromSave(save),
        memberNum: 1 + members.length,
        notices: Array.isArray(fsData.notices) ? fsData.notices : [],
        members: members.map(m => Object.assign({}, m)),
        sourceAccount: lowKey,
      };
    }

    rows.push({
      accountKey: lowKey,
      roleId: assignedRoleId,
      roleName,
      roleLevel,
      lastLoginAt: Number(acc.lastLoginAt) || 0,
      titles: buildTitlesFromSave(save),
      avatar: buildAvatarFromSave(save),
      dorm: {
        lv: dormLv,
        name: String(ds.name || ''),
        slots: Math.max(0, Number(ds.slots) || 0),
        furnitures,
        servants: buildDormServantsFromSave(save),
        prosperity,
        useTheme,
      },
      family,
    });
  }

  rows.sort((a, b) => (b.lastLoginAt - a.lastLoginAt) || a.accountKey.localeCompare(b.accountKey));
  if (!testRoot) {
    cacheAt = nowMs;
    cacheKey = curAcc;
    cacheRows = rows;
  }
  return rows;
}

function scanLocalFamilies() {
  return scanLocalAccounts().map(r => r.family).filter(Boolean);
}

function scanLocalDorms(limit) {
  const max = Math.max(1, Number(limit) || 20);
  return scanLocalAccounts().slice(0, max);
}

function findLocalDormByRoleId(rid) {
  const target = String(rid || '');
  if (!target) return null;
  return scanLocalAccounts().find(r => String(r.roleId) === target) || null;
}

module.exports = {
  hashStr32,
  deriveFamilyId,
  deriveVisitRoleId,
  scanLocalAccounts,
  scanLocalFamilies,
  scanLocalDorms,
  findLocalDormByRoleId,
  setScanRootForTest,
  resetScanRootForTest,
};
