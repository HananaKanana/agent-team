// ego-browser 测试用 profile 的整机共享信息，本机所有项目的 ateam 服务共用一个文件（~/.config/ateam/ego-profiles.json）：
// - tables：账号表，每张表 { accounts, login }。默认每个项目一张；登录同一套账号的项目（比如单点登录的几个系统）可以共用一张
//   - accounts：profile 登录的是哪个测试账号（只记账号名，不记口令），看板「设置」里填
//   - login：登录失效、等用户重新登录的 profile（worker 领卡后核对头像对不上时标的），用户在看板点「已登录」前不再分配
// - share：项目目录 → 账号表编号。没写的项目用自己的目录当编号（自己一张表）
// - held：各项目正在占用哪些 profile。ego 的 profile 是整台电脑共用的，不管账号表是不是同一张，同一时间只给一张卡用。
//   每个服务定时写自己的那份（带时间），超过 HELD_TTL 没更新的当作服务已停止、不算占用

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { AteamError } from './errors.js';
import { configDir, readProjects } from './install.js';

const file = () => join(configDir(), 'ego-profiles.json');
const HELD_TTL = 3 * 60 * 1000;
const HEARTBEAT = 60 * 1000;
export const ACCOUNT_RE = /^[\p{L}\p{N}_.@+-]{1,40}$/u;

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
function read() {
  try {
    const j = JSON.parse(readFileSync(file(), 'utf8'));
    const tables = {};
    for (const [k, t] of Object.entries(obj(j.tables))) tables[k] = { accounts: obj(t?.accounts), login: obj(t?.login) };
    const d = { tables, share: obj(j.share), held: obj(j.held) };
    // 早先整机只有一张表（顶层的 accounts / login）：留着，第一个读到它的项目接过去
    if (Object.keys(obj(j.accounts)).length || Object.keys(obj(j.login)).length) d.legacy = { accounts: obj(j.accounts), login: obj(j.login) };
    return d;
  } catch { return { tables: {}, share: {}, held: {} }; }
}
function write(d) {
  mkdirSync(configDir(), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  const { legacy, ...rest } = d;
  writeFileSync(tmp, `${JSON.stringify({ ...rest, ...(legacy ? { accounts: legacy.accounts, login: legacy.login } : {}) }, null, 2)}\n`);
  renameSync(tmp, file());
}
const groupOf = (d, root) => d.share[resolve(root)] ?? resolve(root);
// 这个项目的账号表（没有就建一张空的；整机老表在这时接过来）
function tableOf(d, root) {
  const g = groupOf(d, root);
  if (!d.tables[g]) {
    d.tables[g] = d.legacy ?? { accounts: {}, login: {} };
    delete d.legacy;
  }
  return d.tables[g];
}
function update(root, fn) {
  const d = read();
  const out = fn(tableOf(d, root), d);
  write(d);
  return out;
}

// profile id → 账号名（本项目用的那张表）
export function profileAccounts(root) {
  const d = read();
  return d.tables[groupOf(d, root)]?.accounts ?? (d.legacy?.accounts ?? {});
}
export function setProfileAccount(root, id, account) {
  id = String(id ?? '').trim();
  account = String(account ?? '').trim();
  if (!id) throw new AteamError('INVALID', '缺少 profile。');
  if (account && !ACCOUNT_RE.test(account)) throw new AteamError('INVALID', '账号名只能包含字母、数字、汉字和 _ . @ + -，不超过 40 个字符；只填账号名，不要填口令。');
  return update(root, (t) => {
    if (account) t.accounts[id] = account; else delete t.accounts[id];
    // 换了账号：原来的「需要登录」不再适用
    if (t.login[id] && t.login[id].account !== account) delete t.login[id];
    return t.accounts;
  });
}

// 需要用户登录的 profile：id → { account, project, task, agent, at, note }
export function loginFlags(root) {
  const d = read();
  return d.tables[groupOf(d, root)]?.login ?? (d.legacy?.login ?? {});
}
export function markLogin(root, id, info) {
  update(root, (t) => { t.login[String(id)] = { ...info, at: Date.now() }; });
}
export function clearLogin(root, id) {
  return update(root, (t) => {
    const was = t.login[String(id)] ?? null;
    delete t.login[String(id)];
    return was;
  });
}

// 共用账号表：本机登记的其他项目，以及哪些和本项目共用同一张表
export function shareView(root) {
  const d = read();
  const me = resolve(root);
  const g = groupOf(d, me);
  return readProjects().filter((p) => p.path !== me).map((p) => ({ name: p.name ?? basename(p.path), path: p.path, shared: groupOf(d, p.path) === g }));
}
// on = true：把对方（连同和它共用的项目）并进本项目的表，对方原来登记的账号补进来（本表已登记的 profile 以本表为准）；
// on = false：对方移出，带走一份当前的表，之后各改各的
export function setShared(root, other, on) {
  const me = resolve(root);
  other = resolve(String(other ?? ''));
  if (!readProjects().some((p) => p.path === other) || other === me) throw new AteamError('INVALID', '没有这个项目。');
  const d = read();
  const mine = tableOf(d, me);
  const g = groupOf(d, me);
  const og = groupOf(d, other);
  if (on) {
    if (og === g) return;
    const theirs = d.tables[og];
    if (theirs) {
      for (const [id, acc] of Object.entries(theirs.accounts)) if (!mine.accounts[id]) mine.accounts[id] = acc;
      for (const [id, f] of Object.entries(theirs.login)) if (!mine.login[id] && mine.accounts[id] === f.account) mine.login[id] = f;
      delete d.tables[og];
    }
    const members = new Set([other, ...Object.keys(d.share).filter((r) => d.share[r] === og)]);
    for (const r of members) d.share[r] = g;
    d.share[me] = g;
  } else {
    if (og !== g) return;
    const id = `t-${randomBytes(6).toString('hex')}`;
    d.tables[id] = JSON.parse(JSON.stringify(mine));
    d.share[other] = id;
  }
  write(d);
}

// 写本项目的占用：list = [{ id, task, agent }]。内容没变时每分钟写一次（心跳），空了就删掉本项目这条
let last = '';
let lastAt = 0;
export function publishHeld(root, list) {
  const key = resolve(root);
  const sig = JSON.stringify(list);
  if (sig === last && Date.now() - lastAt < HEARTBEAT) return;
  try {
    const d = read();
    if (list.length) d.held[key] = { name: basename(key), at: Date.now(), list };
    else if (d.held[key]) delete d.held[key];
    else { last = sig; lastAt = Date.now(); return; }
    write(d);
    last = sig;
    lastAt = Date.now();
  } catch {}
}

// 别的项目正占着的 profile：id → { project, task, agent }
export function foreignHeld(root) {
  const key = resolve(root);
  const out = new Map();
  for (const [path, h] of Object.entries(read().held)) {
    if (path === key || !h || Date.now() - (h.at ?? 0) > HELD_TTL || !Array.isArray(h.list)) continue;
    for (const p of h.list) if (p?.id && !out.has(p.id)) out.set(String(p.id), { project: h.name ?? basename(path), task: p.task ?? '', agent: p.agent ?? '' });
  }
  return out;
}
