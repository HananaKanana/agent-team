// ego-browser 测试用 profile 的整机共享信息，本机所有项目的 ateam 服务共用一份（~/.config/ateam/ego-profiles.json）：
// - accounts：profile 登录的是哪个测试账号（只记账号名，不记口令），看板「设置」里填
// - login：登录失效、等用户重新登录的 profile（worker 领卡后核对头像对不上时标的），用户在看板点「已登录」前不再分配
// - held：各项目正在占用哪些 profile。ego 的 profile 是整台电脑共用的，只看自己项目的占用会和别的项目抢同一个 profile。
//   每个服务定时写自己的那份（带时间），超过 HELD_TTL 没更新的当作服务已停止、不算占用

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { AteamError } from './errors.js';
import { configDir } from './install.js';

const file = () => join(configDir(), 'ego-profiles.json');
const HELD_TTL = 3 * 60 * 1000;
const HEARTBEAT = 60 * 1000;
export const ACCOUNT_RE = /^[\p{L}\p{N}_.@+-]{1,40}$/u;

function read() {
  try {
    const j = JSON.parse(readFileSync(file(), 'utf8'));
    const obj = (v) => (v && typeof v === 'object' ? v : {});
    return { accounts: obj(j.accounts), login: obj(j.login), held: obj(j.held) };
  } catch { return { accounts: {}, login: {}, held: {} }; }
}
function write(d) {
  mkdirSync(configDir(), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(d, null, 2)}\n`);
  renameSync(tmp, file());
}

// profile id → 账号名
export function profileAccounts() {
  return read().accounts;
}
export function setProfileAccount(id, account) {
  id = String(id ?? '').trim();
  account = String(account ?? '').trim();
  if (!id) throw new AteamError('INVALID', '缺少 profile。');
  if (account && !ACCOUNT_RE.test(account)) throw new AteamError('INVALID', '账号名只能包含字母、数字、汉字和 _ . @ + -，不超过 40 个字符；只填账号名，不要填口令。');
  const d = read();
  if (account) d.accounts[id] = account; else delete d.accounts[id];
  // 换了账号：原来的「需要登录」不再适用
  if (d.login[id] && d.login[id].account !== account) delete d.login[id];
  write(d);
  return d.accounts;
}

// 需要用户登录的 profile：id → { account, project, task, agent, at, note }
export function loginFlags() {
  return read().login;
}
export function markLogin(id, info) {
  const d = read();
  d.login[String(id)] = { ...info, at: Date.now() };
  write(d);
}
export function clearLogin(id) {
  const d = read();
  const was = d.login[String(id)] ?? null;
  if (!was) return null;
  delete d.login[String(id)];
  write(d);
  return was;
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
