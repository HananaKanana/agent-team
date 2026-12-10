// 多项目：页头的项目切换按钮和「全部项目」总览。本机每个项目各有一个服务和看板，这里把它们放到一处看：
// 每个项目的待处理事项、在线 worker、进行中的需求和进度；点项目或事项在当前标签页切过去。
// 别的项目有新的待处理事项、又没有人开着它的看板时，由这里替它发浏览器通知

import { data } from './state.js';
import { el, fill, icon, modalHead } from './util.js';

const POLL_MS = 10000;
const NOTIFY_SETTLE_MS = 20000;
let projects = [];
export let projectsOpen = false;
const btn = document.getElementById('proj-btn');
const box = document.getElementById('proj-pop');

const others = () => projects.filter((p) => !p.self && p.running);
const otherCount = () => others().reduce((n, p) => n + (p.summary?.attention ?? 0), 0);
// 切到别的项目：同一台电脑上不同端口，地址栏的主机名沿用当前的（本机或局域网地址）
const urlOf = (p, hash = '') => `${location.protocol}//${location.hostname}:${p.port}/${hash ? `#${hash}` : ''}`;
function go(p, hash = '') {
  if (p.self) {
    closeProjects();
    if (hash) location.hash = hash;
    return;
  }
  location.href = urlOf(p, hash);
}

async function load() {
  try {
    const res = await fetch('/api/projects/live', { cache: 'no-store' });
    const json = await res.json();
    if (!json.ok) return;
    projects = json.projects;
  } catch { return; }
  renderProjectButton();
  if (projectsOpen) renderProjects();
  notifyOthers();
}

// 页头按钮：当前项目名；只有一个项目时也显示（点开能看到没在运行的项目）。别的项目有待处理事项时带红色计数
export function renderProjectButton() {
  if (!btn) return;
  const name = data?.project || String(data?.root ?? '').split(/[\\/]/).filter(Boolean).pop() || '';
  if (!name) { btn.hidden = true; return; }
  btn.hidden = false;
  const n = otherCount();
  fill(btn, el('span', { class: 'proj-name' }, name), n ? el('span', { class: 'proj-dot', title: `其他项目有 ${n} 项待处理` }, String(n)) : null, icon('chev-down', 'proj-chev'));
  btn.title = n ? `切换项目 · 其他项目有 ${n} 项待处理` : '切换项目';
  btn.setAttribute('aria-expanded', String(projectsOpen));
}

function projectCard(p) {
  const s = p.summary;
  const att = s?.attention ?? 0;
  const head = el('div', { class: 'pc-head' },
    el('span', { class: `pc-state${p.running ? ' on' : ''}`, title: p.running ? '运行中' : '未运行' }),
    el('b', { class: 'pc-name' }, p.name),
    p.self ? el('span', { class: 'pc-tag' }, '当前') : null,
    el('span', { class: 'pc-meta' }, p.running
      ? `${s.workers} 个 worker${s.working ? ` · ${s.working} 张进行中` : ''}`
      : '未运行'),
    att ? el('span', { class: 'pc-att', title: `${att} 项待处理` }, String(att)) : null);
  if (!p.running) {
    return el('div', { class: 'pc off', title: `${p.path}\n服务未运行，可在菜单栏中启动` }, head, el('div', { class: 'pc-path' }, p.path));
  }
  const jobs = (s.jobs ?? []).slice(0, 4).map((j) => el('button', {
    class: 'pc-job', type: 'button', title: `${j.id} ${j.title}`,
    onclick: (e) => { e.stopPropagation(); go(p, j.id); },
  },
  el('span', { class: 'pc-jid' }, j.id),
  el('span', { class: 'pc-jt' }, j.title),
  j.status === 'awaiting_acceptance' ? el('span', { class: 'pc-acc' }, '待验收')
    : el('span', { class: 'pc-bar', style: `--p:${j.total ? Math.round((j.done / j.total) * 100) : 0}%` }),
  el('span', { class: 'pc-num' }, `${j.done}/${j.total}`)));
  const more = (s.jobs?.length ?? 0) > 4 ? el('div', { class: 'pc-more' }, `另有 ${s.jobs.length - 4} 个需求`) : null;
  const items = (s.items ?? []).slice(0, 5).map((i) => el('button', {
    class: 'pc-item', type: 'button',
    onclick: (e) => { e.stopPropagation(); go(p, i.hash); },
  }, el('span', { class: 'pc-bul' }), el('span', null, i.text)));
  const extra = (s.items?.length ?? 0) > 5 ? el('div', { class: 'pc-more' }, `另有 ${s.items.length - 5} 项`) : null;
  const empty = !jobs.length && !items.length ? el('div', { class: 'pc-empty' }, '没有进行中的需求') : null;
  return el('div', {
    class: `pc${p.self ? ' self' : ''}`, role: 'button', tabindex: '0',
    onclick: () => go(p),
    onkeydown: (e) => { if (e.key === 'Enter') go(p); },
  }, head, items.length ? el('div', { class: 'pc-items' }, items, extra) : null, jobs.length ? el('div', { class: 'pc-jobs' }, jobs, more) : null, empty);
}

export function renderProjects() {
  if (!box) return;
  if (!projectsOpen) { box.hidden = true; box.replaceChildren(); return; }
  const r = btn.getBoundingClientRect();
  box.style.left = `${Math.max(12, r.left)}px`;
  box.style.setProperty('--arrow-x', `${Math.max(16, r.width / 2 - 5)}px`);
  box.classList.toggle('again', !box.hidden);
  const running = projects.filter((p) => p.running).length;
  fill(box, el('div', { class: 'modal proj-modal', onclick: (e) => e.stopPropagation() },
    modalHead(`全部项目（${running}/${projects.length} 运行中）`, closeProjects),
    el('div', { class: 'modal-body proj-list' }, projects.length ? projects.map(projectCard) : el('p', { class: 'hint' }, '正在读取……'))));
  box.hidden = false;
}
export function toggleProjects() {
  projectsOpen = !projectsOpen;
  renderProjectButton();
  renderProjects();
  if (projectsOpen) load();
}
export function closeProjects() {
  if (!projectsOpen) return;
  projectsOpen = false;
  renderProjectButton();
  renderProjects();
}

// 替没人开着看板的项目发通知：新出现、持续 20 秒以上的待处理事项（和本项目的通知同一规则），第一次读到的不发
const seen = new Map(); // `${项目}|${key}` → 首次看到的时间
const done = new Set();
let primed = false;
function notifyOthers() {
  const live = new Set();
  for (const p of others()) {
    for (const i of p.summary.items ?? []) {
      const k = `${p.path}|${i.key}`;
      live.add(k);
      if (!seen.has(k)) { seen.set(k, Date.now()); if (!primed) done.add(k); }
    }
  }
  for (const k of [...seen.keys()]) if (!live.has(k)) { seen.delete(k); done.delete(k); }
  primed = true;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  for (const p of others()) {
    if (p.summary.viewers > 0) continue; // 它的看板开着，由它自己通知
    const fresh = (p.summary.items ?? []).filter((i) => { const k = `${p.path}|${i.key}`; return !done.has(k) && Date.now() - seen.get(k) >= NOTIFY_SETTLE_MS; });
    if (!fresh.length) continue;
    for (const i of fresh) done.add(`${p.path}|${i.key}`);
    const body = fresh.length === 1 ? fresh[0].text : `${fresh.length} 项待处理：${fresh.map((i) => i.text).join('；')}`;
    try {
      const n = new Notification(`ateam · ${p.name}`, { body, tag: `ateam-${p.name}`, silent: true });
      n.onclick = () => { window.focus(); n.close(); go(p, fresh[0].hash); };
    } catch {}
  }
}

if (btn) {
  btn.addEventListener('click', (e) => { e.stopPropagation(); toggleProjects(); });
  load();
  setInterval(load, POLL_MS);
}
