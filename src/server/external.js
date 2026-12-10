// 跨项目依赖：--after platform:T99（对方的卡通过就放行）、platform:T99@pushed（通过并且提交已推送到远程才放行，推送即部署时测试卡用）。
// 项目名按整机登记的「项目名 → 目录」（~/.config/ateam/projects.json）找，直接读对方的看板文件，对方的服务没开也能查。
// 巡检时（约 20 秒一次）刷新一遍，状态交给 store 判断派发；刚满足时推一条事件给 leader

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AteamError } from '../errors.js';
import { loadState } from '../persist.js';
import { projectByName, projectName } from '../install.js';
import { root, store } from './context.js';

export const EXT_RE = /^([^:\s]+):(T\d+)(@pushed)?$/i;
export function parseExt(dep) {
  const m = String(dep).match(EXT_RE);
  return m ? { project: m[1], task: m[2].toUpperCase(), pushed: !!m[3] } : null;
}
const norm = (p) => `${p.project}:${p.task}${p.pushed ? '@pushed' : ''}`;

// 读对方项目里的一张卡：先只读 board.json（进行中的需求都在这），找不到再读全部（已验收的需求在 archive/）
function readTask(dir, id) {
  const data = join(dir, '.ateam');
  try {
    const board = JSON.parse(readFileSync(join(data, 'board.json'), 'utf8'));
    const hit = (board.tasks ?? []).find((t) => t.id === id);
    if (hit) return { task: hit, job: (board.jobs ?? []).find((j) => j.id === hit.jobId) };
  } catch {}
  try {
    const st = loadState(data);
    const t = st?.tasks.find((x) => x.id === id);
    return t ? { task: t, job: st.jobs.find((j) => j.id === t.jobId) } : null;
  } catch { return null; }
}

// 提交是否已经在远程分支上（推送过）。多仓库项目的提交写成 仓库@提交号
const git = (cwd, args) => new Promise((done) => execFile('git', args, { cwd, timeout: 10000 }, (err, stdout) => done(err ? null : stdout)));
async function pushedAll(dir, commits) {
  for (const c of commits) {
    const [repo, sha] = c.includes('@') ? c.split('@') : [null, c];
    const out = await git(repo ? join(dir, repo) : dir, ['branch', '-r', '--contains', sha]);
    if (!out?.trim()) return false;
  }
  return true;
}

// 校验 leader 写的依赖：项目名要登记过、卡要存在、没作废。本项目自己的名字写成 <本项目>:T5 当本地依赖
export function normalizeDeps(list) {
  if (!Array.isArray(list)) return list;
  const self = projectName(root).toLowerCase();
  return list.map((d) => {
    const p = parseExt(String(d).trim());
    if (!p) {
      if (String(d).includes(':')) throw new AteamError('INVALID', `依赖 ${d} 的写法不对。跨项目依赖写成 <项目名>:<卡号>（对方通过就放行）或 <项目名>:<卡号>@pushed（对方通过并且已推送才放行），例如 platform:T99@pushed。`);
      return d;
    }
    if (p.project.toLowerCase() === self) return p.task;
    const proj = projectByName(p.project);
    if (!proj) throw new AteamError('INVALID', `找不到项目 ${p.project}。本机登记的项目名用 ateam projects 查看（每个项目运行过 ateam serve 才会登记）。`);
    const hit = existsSync(proj.path) && readTask(proj.path, p.task);
    if (!hit) throw new AteamError('INVALID', `项目 ${proj.name}（${proj.path}）里找不到卡 ${p.task}。`);
    if (hit.task.status === 'cancelled') throw new AteamError('INVALID', `项目 ${proj.name} 的 ${p.task} 已作废，不能依赖它。`);
    return norm({ ...p, project: proj.name });
  });
}

// 刷新所有没结束的卡用到的跨项目依赖，交给 store；刚满足的推事件给 leader
let checking = false;
export async function checkExternal() {
  if (checking) return;
  checking = true;
  try {
    const deps = new Set();
    // 没结束的卡都算（已派出的卡详情里也要显示对方的状态）；放行和事件只看待领取、已挂起的，见 store 的 setExternalDeps
    for (const t of store.state.tasks) {
      if (['approved', 'cancelled'].includes(t.status)) continue;
      for (const d of t.dependsOn) if (parseExt(d)) deps.add(d);
    }
    const out = new Map();
    for (const d of deps) {
      const p = parseExt(d);
      const proj = projectByName(p.project);
      if (!proj) { out.set(d, { ok: false, error: `本机没有登记项目 ${p.project}` }); continue; }
      const hit = readTask(resolve(proj.path), p.task);
      if (!hit) { out.set(d, { ok: false, error: `${proj.name} 里找不到 ${p.task}` }); continue; }
      const { task } = hit;
      const approved = task.status === 'approved';
      const pushed = approved && (!p.pushed || !task.commits?.length || await pushedAll(proj.path, task.commits));
      out.set(d, { ok: approved && pushed, status: task.status, title: task.title, pushed: p.pushed ? pushed : undefined, project: proj.name });
    }
    store.setExternalDeps(out);
  } finally {
    checking = false;
  }
}
