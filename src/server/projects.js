// 多项目：看板页头的项目切换和「全部项目」总览。本机登记的项目（~/.config/ateam/projects.json）各自运行一个服务，
// 由当前服务去读它们的 /api/summary 再交给看板（浏览器不直接连别的端口，没有跨端口访问的限制）

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readProjects } from '../install.js';
import { root } from './context.js';

const TIMEOUT_MS = 1500;
// 看板只需要这些：待处理事项、在线 worker、进行中的需求和进度、有没有人开着它的看板
function brief(s) {
  return {
    attention: s.attention ?? 0,
    items: (s.items ?? []).map(({ key, text, hash }) => ({ key, text, hash })),
    workers: s.workers ?? 0, working: s.working ?? 0, accept: s.accept ?? 0,
    jobs: s.jobs ?? [], viewers: s.viewers ?? 0, leader: s.leader ?? null,
  };
}
async function remote(p) {
  let port = null;
  try { port = Number(readFileSync(join(p.path, '.ateam', 'port'), 'utf8').trim()); } catch {}
  if (!Number.isInteger(port) || port <= 0) return { running: false };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/summary`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const json = await res.json();
    // 端口可能已被别的项目的服务用上：只认目录对得上的
    if (!json.ok || resolve(json.root ?? '') !== p.path) return { running: false, port };
    return { running: true, port, summary: brief(json) };
  } catch { return { running: false, port }; }
}
export async function liveProjects(selfSummary, selfPort) {
  const self = resolve(root);
  const list = readProjects().filter((p) => p.path);
  const rows = await Promise.all(list.map(async (p) => {
    const base = { name: p.name ?? p.path.split(/[\\/]/).pop(), path: p.path, lastUsed: p.lastUsed ?? 0 };
    if (p.path === self) return { ...base, self: true, running: true, port: selfPort, summary: brief(selfSummary()) };
    return { ...base, ...(await remote(p)) };
  }));
  // 当前项目在前，其余运行中的在前、按名字排
  return rows.sort((a, b) => (b.self ? 1 : 0) - (a.self ? 1 : 0) || (b.running - a.running) || a.name.localeCompare(b.name, 'zh'));
}
