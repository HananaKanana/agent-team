// 启动 worker、缺人时的启动角色、worker 换新会话、体检、ego-browser profile 列表

import { execFile } from 'node:child_process';
import { accessibilityCheck, runDoctor } from '../doctor.js';
import { WIN } from '../install.js';
import { PLATFORM_LABEL, spawnWorker } from '../spawn.js';
import { isBrowserRole } from '../format.js';
import { layout, root, store } from './context.js';
import { installInfo } from './install-info.js';
import { pushSoon } from './live.js';
import { usageReport } from './usage.js';
import { foreignHeld, loginFlags, profileAccounts, publishHeld, shareView } from '../ego-share.js';

export const spawnTimes = []; // 最近启动 worker 的时间，算上还没加入的
export let doctor = null; // 自检结果：启动后在后台跑一次，看板打开「待处理」、点「修复」时重跑
export async function recheck() {
  doctor = await runDoctor({ root, install: installInfo(), multi: layout.mode === 'multi', testBrowser: store.config().testBrowser, spawnPlatform: store.config().spawnPlatform });
  pushSoon();
}
// 提示着要开「辅助功能」权限时每 20 秒看一次，用户开好后提示自己消失
export async function recheckAccessibility() {
  if (!doctor?.some((c) => c.key === 'accessibility' && !c.ok)) return;
  const now = await accessibilityCheck(store.config().spawnPlatform);
  if (now && !now.ok) return;
  doctor = doctor.flatMap((c) => (c.key !== 'accessibility' ? [c] : now ? [now] : []));
  pushSoon();
}
// ego-browser 的 profile 列表（不含默认 profile，那是用户自己用的）。分给 worker 的是在看板「设置」里登记了账号的，
// 以及名称以 ateam 开头的（没登记时由 worker 自己登录，再用 ateam login-ok 登记账号名）；其余一律不碰。ego 没有新建 profile 的接口，
// 用户在 ego lite 里新建，看板「刷新」或过 5 分钟后重新读取。只在「测试用的浏览器」选了 ego-browser 时读
const EGO_PROFILE_TTL = 5 * 60 * 1000;
export let egoProfiles = { list: [], at: 0, error: null };
let egoLoading = null;
export function refreshEgoProfiles() {
  if (egoLoading) return egoLoading;
  egoLoading = new Promise((done) => {
    const bin = installInfo().egoBin;
    if (!bin) {
      egoProfiles = { list: [], at: Date.now(), error: '未找到 ego-browser 命令，请先安装 ego lite。' };
      return done();
    }
    // ego-browser nodejs 里 console.log 的输出走 stderr，两路都找；加前缀标记，免得混进别的提示行
    const code = 'console.log("ATEAM_PROFILES " + JSON.stringify(await profiles()))';
    // Windows 上 .cmd 要经过 cmd.exe 运行（Node 不让直接 execFile），参数自己加引号
    const [file, args, extra] = WIN && /\.cmd$/i.test(bin)
      ? ['cmd.exe', ['/d', '/s', '/c', `""${bin}" nodejs -e "${code.replace(/"/g, '\\"')}""`], { windowsVerbatimArguments: true }]
      : [bin, ['nodejs', '-e', code], {}];
    execFile(file, args, { timeout: 15000, windowsHide: true, ...extra }, (err, stdout, stderr) => {
      try {
        if (err) throw err;
        const line = `${stdout}\n${stderr}`.split('\n').find((l) => l.startsWith('ATEAM_PROFILES '));
        if (!line) throw new Error('ego-browser 没有返回 profile 列表');
        const all = JSON.parse(line.slice('ATEAM_PROFILES '.length));
        // 用户自己的 profile 固定是 id 为 Default 的那个；isDefault 标的是 ego 当前的默认 profile，worker 用过 ateam1 后会变成 ateam1，不能拿来排除
        const list = all.filter((p) => p && p.id != null && String(p.id) !== 'Default')
          .map((p) => ({ id: String(p.id), name: String(p.name) }))
          .sort((a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true }));
        egoProfiles = { list, at: Date.now(), error: null };
      } catch (e) {
        // 读失败时沿用上次读到的列表，免得 ego 临时没响应就全退回默认 profile
        egoProfiles = { list: egoProfiles.list, at: Date.now(), error: `读取 ego profile 失败：${String(e?.message ?? e).split('\n')[0].slice(0, 200)}` };
      }
      done();
    });
  }).finally(() => { egoLoading = null; pushSoon(); });
  return egoLoading;
}
function egoRaw() {
  if (store.config().testBrowser !== 'ego') return [];
  if (Date.now() - egoProfiles.at > EGO_PROFILE_TTL) refreshEgoProfiles().catch(() => {});
  return egoProfiles.list;
}
// 分配用：all 是登记过账号的 profile（老规则下是 ateam 开头的），login 标着需要用户登录；list 是其中现在能分的
export function egoSource() {
  const raw = egoRaw();
  const accounts = profileAccounts(root);
  const login = loginFlags(root);
  // 登记过账号的，加上名称以 ateam 开头、还没登记的（专门建给 ateam 用的，worker 自己登录后用 ateam login-ok 登记）
  const all = raw.filter((p) => accounts[p.id] || /^ateam/i.test(p.name))
    .map((p) => ({ ...p, account: accounts[p.id] ?? null, ...(accounts[p.id] && login[p.id] ? { login: true } : {}) }));
  return { all, list: all.filter((p) => !p.login), foreign: foreignHeld(root) };
}
export function egoProfileList() {
  return egoSource().list;
}
// 看板「设置 → 测试用 profile」：每个 profile 的账号、是否需要登录、被谁占着（本项目或别的项目）
export function egoView() {
  if (store.config().testBrowser !== 'ego') return null;
  const raw = egoRaw();
  const accounts = profileAccounts(root);
  const login = loginFlags(root);
  const foreign = foreignHeld(root);
  const mine = new Map(store.heldEgoProfiles().map((h) => [h.id, h]));
  const legacy = !raw.some((p) => accounts[p.id]);
  const rows = raw.map((p) => {
    const h = mine.get(p.id) ?? foreign.get(p.id);
    return {
      id: p.id, name: p.name, account: accounts[p.id] ?? '',
      active: !!accounts[p.id] || /^ateam/i.test(p.name),
      ...(login[p.id] ? { login: login[p.id] } : {}),
      ...(h ? { holder: { project: h.project ?? null, task: h.task, agent: h.agent } } : {}),
    };
  });
  return { ...egoProfiles, list: rows, legacy, share: shareView(root) };
}
// 本项目占着的 profile 写进整机共享的记录（内容没变时每分钟心跳一次）
export function publishEgo() {
  if (store.config().testBrowser !== 'ego') return publishHeld(root, []);
  publishHeld(root, store.heldEgoProfiles());
}

// 这个角色在哪个平台启动：设置里「改用 Claude Code」的角色走 claude，其余走默认平台
export function platformFor(role) {
  const cfg = store.config();
  return cfg.claudeSpawn && cfg.claudeRoles.includes(String(role ?? '').trim().toLowerCase()) ? 'claude' : cfg.spawnPlatform;
}
// 启动参数：explicit 是用户当场选的平台（不退回）；按设置走的 Claude Code 本机没装时退回默认平台
export function spawnOptions(role, explicit = null) {
  const cfg = store.config();
  const platform = explicit ?? platformFor(role);
  const fallback = !explicit && platform === 'claude' ? cfg.spawnPlatform : null;
  // Claude Code 上的界面设计、测试卡用「平台自带」浏览器时开 Claude in Chrome
  const browser = platform === 'claude' && cfg.testBrowser === 'platform' && isBrowserRole(role);
  return { platform, fallback, browser };
}

// 菜单栏「启动 worker」可选的角色：标准角色 + 未完成的卡和在线 worker 用到的角色；缺人的标出来（与看板「worker」页一致）
const STANDARD_ROLES = [['product', '产品'], ['architect', '架构'], ['ux', '设计'], ['frontend', '前端'], ['backend', '后端'], ['test', '测试'], ['critic', '审卡']];
export function spawnRoles() {
  const st = store.state;
  const roles = new Map(STANDARD_ROLES.map(([key, label]) => [key, { role: key, label }]));
  for (const t of st.tasks) if (t.status !== 'approved' && t.status !== 'cancelled') { const k = t.role.trim().toLowerCase(); if (!roles.has(k)) roles.set(k, { role: t.role, label: null }); }
  for (const a of st.agents) if (!a.hidden) { const k = a.role.trim().toLowerCase(); if (!roles.has(k)) roles.set(k, { role: a.role, label: null }); }
  const needs = new Set(store.staffingNeeds().needs.map((n) => n.role.trim().toLowerCase()));
  const online = st.agents.filter((a) => a.status === 'online');
  const platform = store.config().spawnPlatform;
  return {
    platform: PLATFORM_LABEL[platform],
    // 菜单栏「启动 worker → 角色 → 平台」用：全部平台，每个角色的默认平台见 roles[].platformKey
    platforms: Object.entries(PLATFORM_LABEL).map(([key, label]) => ({ key, label })),
    // 缺人的排前面；不在默认平台启动的角色带上平台名
    roles: [...roles].map(([k, r]) => ({ ...r, platform: PLATFORM_LABEL[platformFor(k)], platformKey: platformFor(k), needed: needs.has(k), online: online.filter((a) => a.role.trim().toLowerCase() === k).length })).sort((a, b) => b.needed - a.needed),
  };
}

// 同一个会话连做几张卡，前面的对话一直留在上下文里，后面每次调用都要重读，越做越贵。
// 按会话记录看在线 worker 最近一次调用读入了多少（输入 + 缓存命中），超过设置就打标记：手上的卡通过后不再领新卡、下线，
// 服务马上开一个同角色的新 worker 接着领（rotateSpawn）。WorkBuddy 没有本机记录，不换
export async function checkRotate() {
  const limit = store.config().rotateCtx * 1e4;
  if (!limit) return;
  const online = store.state.agents.filter((a) => a.status === 'online' && !a.rotate && !a.dismiss && a.role.trim().toLowerCase() !== 'critic');
  if (!online.length) return;
  const r = await usageReport();
  const latest = new Map();
  for (const rec of r.collected?.records ?? []) {
    if (!rec.agentId || rec.snapshot) continue;
    const cur = latest.get(rec.agentId);
    if (!cur || rec.t > cur.t) latest.set(rec.agentId, rec);
  }
  for (const a of online) {
    const rec = latest.get(a.id);
    if (!rec || rec.t < (a.joinedAt ?? 0)) continue; // 编号让给了新会话、新会话还没调用过
    const ctx = rec.input + rec.cacheRead;
    if (ctx >= limit) store.markRotate(a.id, Math.round(ctx / 1e4));
  }
}
// 换下来的 worker 已下线：这个角色还有能领的卡就开一个新的接着做（和「启动」按钮相同，在设置选的平台里新建会话）；没有就不开，之后缺人照常提醒
export function rotateSpawn(role, oldId, ctx) {
  const st = store.state;
  const approved = new Set(st.tasks.filter((t) => t.status === 'approved').map((t) => t.id));
  const heldJobs = new Set(st.jobs.filter((j) => j.onHold).map((j) => j.id));
  const same = (x) => x.trim().toLowerCase() === role.trim().toLowerCase();
  const waiting = st.tasks.some((t) => t.status === 'pending' && same(t.role) && !t.onHold && !heldJobs.has(t.jobId) && t.dependsOn.every((d) => approved.has(d) || store.depOk(d)));
  console.log(`${oldId} 上下文约 ${ctx} 万 token，已下线换新会话${waiting ? `，正在启动新的 ${role} worker` : `；${role} 暂时没有能领的卡，不启动新 worker`}`);
  if (!waiting) return;
  spawnTimes.push(Date.now());
  spawnWorker({ root, role, ...spawnOptions(role) })
    .catch((err) => console.log(`启动新的 ${role} worker 失败：${err?.message ?? err}`));
}
