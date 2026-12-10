// 工具后 hook：会话绑定、浏览器守卫、ego-browser profile 分配

import { isBrowserRole } from '../format.js';
import { changed, now, state } from './core.js';
import { addHistory, findAgent, getTask } from './common.js';
import { touch } from './workers.js';
import { isDemo } from './demo.js';
import { ask } from './work.js';
import { answer } from './review.js';
import { AteamError } from '../errors.js';

const KEEP_HOOK_SESSIONS = 300; // 编号 → 会话的历史，统计卡的 token 用量时用
// hook 只知道会话，不知道 worker 编号，从 worker 自己跑的 ateam --as 命令里学到。
// 记在 agent 上，随 runtime.json 落盘，服务重启后不用等 worker 再调用一次 ateam
export function bindHookSession(session, agentId) {
  const agent = findAgent(agentId);
  if (!agent || agent.hookSession === session) return;
  // 同一个会话换了编号重新加入：旧编号不再认这个会话
  for (const a of state.agents) if (a.hookSession === session) delete a.hookSession;
  agent.hookSession = session;
  // 另记一份历史：编号会让给新 worker、下线一天后 hookSession 也会清掉，统计旧卡的 token 用量还要用
  const log = (state.hookSessions ??= []);
  if (!log.some((x) => x.agentId === agentId && x.session === session)) {
    log.push({ agentId, session, at: now() });
    if (log.length > KEEP_HOOK_SESSIONS) log.splice(0, log.length - KEEP_HOOK_SESSIONS);
  }
  changed();
}
// hook 记下的编号 → 会话（含历史）
export function boundSessions() {
  const out = [...(state.hookSessions ?? [])].map(({ agentId, session }) => ({ agentId, session }));
  for (const a of state.agents) if (a.hookSession && !out.some((x) => x.session === a.hookSession)) out.push({ agentId: a.id, session: a.hookSession });
  return out;
}
export function agentIdOfHookSession(session) {
  return state.agents.find((a) => a.hookSession === session)?.id ?? null;
}
// 浏览器操作前的 hook 来问：能把浏览器拉到前面的操作放不放行。只有演播卡（用户正看着）可以；
// 其他时候不许激活，新开标签页每个 worker 只放行一次（开了就一直用它）。action：activate / open
export function browserGuard(session, action) {
  const agentId = agentIdOfHookSession(session);
  const agent = agentId && findAgent(agentId);
  if (!agent || agent.status !== 'online') return {};
  const task = agent.currentTask && getTask(agent.currentTask);
  if (task && isDemo(task)) return {};
  if (!isBrowserRole(task?.role ?? agent.role)) {
    return { deny: `浏览器只给测试卡和界面设计卡用，${task ? `${task.id} 是 ${task.role} 卡` : `你的角色是 ${agent.role}`}：自查只做编译、构建、跑项目已有的测试和代码审阅，不打开浏览器验证页面，也不为验证起服务做端到端。功能验证交给测试卡；提交时如实写验证到哪一步。确实需要看页面，用 ateam ask --as ${agent.id} 说明原因。` };
  }
  if (action === 'use') return {};
  if (action === 'activate') {
    return { deny: `不允许把标签页或浏览器切到前面：这会抢走用户正在用的窗口的焦点，只有演播卡可以。直接在后台标签页里操作（点击、输入、核对、截图都不需要它在前面）。确实操作不了，用 ateam ask --as ${agent.id} 请用户切过去，不要换别的办法置顶。` };
  }
  if (action === 'open' && agent.tabOpened) {
    return { deny: `你已经开过一个标签页，再开会抢走用户的焦点。先列出标签页，用你自己的那个，换页面就在它里面跳转。确实没有了（被关掉、浏览器重启过），运行 ateam tab-lost --as ${agent.id} 后再开一次。` };
  }
  if (action === 'open') {
    agent.tabOpened = true;
    changed();
  }
  return {};
}
// worker 自己的标签页没了（被关、浏览器重启）：下一次新开放行
export function tabLost(agentId) {
  const agent = touch(agentId);
  delete agent.tabOpened;
  changed();
  return agent;
}
// ego-browser 测试用 profile 分配。服务从 ego 读出 profile 列表，只传进来在看板「设置」里登记过账号的 profile
// 和名称以 ateam 开头、还没登记的 profile（account 为 null，按账号分时排在登记过的后面，分到的卡标 unregistered），标着「需要登录」的不传。
// 一个 profile 同时只给一个 worker：被别的 worker 进行中的卡（含预演、演播）占着、或被本机别的项目占着就不给。
// 本项目的占用直接按卡的状态算，卡提交、作废、收回或 worker 下线后状态一变就自然空出来，不单独记释放。
// 卡写了账号（--account ceshi,admin）：每个账号各分一个登着这个账号的 profile，凑齐了才派（见 accountBlock）。
// 没写账号的卡分一个 profile。优先级：这张卡上次用的（打回重做、预演后演播，登录状态和空间都在）→ 这个 worker 手上别的卡在用的
// → 这个 worker 上次用的 → 第一个空闲的。都被占：返回 { shared: true }，worker 用默认 profile，可能和别人共用登录状态
const EGO_ACTIVE = ['working', 'asking', 'demoing', 'wrapping'];
let egoSource = () => ({ list: [], foreign: new Map(), all: [] });
// 服务启动时设置：list 可分配的 profile [{ id, name, account }]；foreign 别的项目占着的 Map<id, { project, task, agent }>；
// all 登记过账号的全部 profile（含需要登录的，带 login: true），用来说明为什么等
export function setEgoSource(fn) { egoSource = fn; }
export const taskProfiles = (t) => [t.egoProfile, ...(t.egoMore ?? [])].filter(Boolean);
const active = (t) => !t.egoShared && EGO_ACTIVE.includes(t.status) && t.assignee && taskProfiles(t).length;
// 本项目正占着的 profile（写进整机共享的占用记录）
export function heldEgoProfiles() {
  return state.tasks.filter(active).flatMap((t) => taskProfiles(t).map((p) => ({ id: p.id, task: t.id, agent: t.assignee })));
}
function heldBy(task, agentId, foreign) {
  const local = new Map(state.tasks.filter((t) => t !== task && active(t) && t.assignee !== agentId).flatMap((t) => taskProfiles(t).map((p) => [p.id, { task: t.id, agent: t.assignee }])));
  return (id) => local.get(id) ?? foreign.get(id) ?? null;
}
// 写了账号的卡：有账号凑不齐空闲的 profile（被占、需要登录）时先不派，返回 { account, by: [{ name, login?, project?, task?, agent? }] }；能派返回 null。
// 某个账号一个登记的 profile 都没有：等也等不到，不拦，派卡输出里会说明
export function accountBlock(task, agentId = null) {
  const accounts = task.accounts ?? [];
  if (!accounts.length) return null;
  const { list, foreign, all = list } = egoSource();
  const held = heldBy(task, agentId, foreign);
  const used = new Set();
  for (const account of accounts) {
    const pool = all.filter((p) => p.account === account);
    if (!pool.length) continue;
    const pick = pool.find((p) => !p.login && list.some((x) => x.id === p.id) && !held(p.id) && !used.has(p.id));
    if (pick) { used.add(pick.id); continue; }
    return { account, by: pool.map((p) => ({ name: p.name, ...(p.login ? { login: true } : held(p.id) ?? {}) })) };
  }
  return null;
}
export function assignEgoProfile(taskId, agentId, list = egoSource().list, foreign = egoSource().foreign) {
  if (!list?.length) return null;
  const task = getTask(taskId);
  const agent = findAgent(agentId);
  const held = heldBy(task, agentId, foreign);
  const used = new Set();
  const before = taskProfiles(task);
  const mine = state.tasks.filter((t) => t !== task && active(t) && t.assignee === agentId).flatMap(taskProfiles).map((p) => p.id);
  const pickFrom = (pool) => {
    const free = (id) => id && pool.some((p) => p.id === id) && !held(id) && !used.has(id);
    const id = [...before.map((p) => p.id), ...mine, agent?.egoProfile].find(free) ?? pool.find((p) => free(p.id))?.id;
    if (id) used.add(id);
    return id ? list.find((p) => p.id === id) : null;
  };
  const accounts = task.accounts ?? [];
  const picks = [];
  const missing = [];
  if (accounts.length) {
    for (const account of accounts) {
      const bound = list.filter((p) => p.account === account);
      // 老规则（没登记账号）下 profile 没有账号：分一个，worker 自己用这个账号登录
      const p = pickFrom(bound.length ? bound : list.filter((x) => !x.account));
      if (p) picks.push({ id: p.id, name: p.name, account, ...(p.account ? {} : { unregistered: true }) }); else missing.push(account);
    }
  } else {
    const p = pickFrom(list);
    if (p) picks.push({ id: p.id, name: p.name, account: p.account ?? null, ...(p.account ? {} : { unregistered: true }) });
  }
  if (!picks.length) {
    if (!task.egoShared) {
      task.egoShared = true;
      addHistory(task, 'profile', agentId, `测试用的 ego profile（${list.map((p) => p.name).join('、')}）均被占用或不可用，本次使用默认 profile，可能与其他 worker 共用登录状态`);
      changed();
    }
    return { shared: true, names: list.map((p) => p.name), missing };
  }
  const sig = (arr) => arr.map((p) => `${p.id}/${p.account ?? ''}`).join(',');
  if (sig(before) !== sig(picks) || task.egoShared) {
    task.egoProfile = picks[0];
    if (picks.length > 1) task.egoMore = picks.slice(1); else delete task.egoMore;
    delete task.egoShared;
    const desc = picks.map((p) => `「${p.name}」${p.account ? `（账号 ${p.account}）` : ''}`).join('、');
    addHistory(task, 'profile', agentId, before.length ? `测试用的 ego profile 改为${desc}` : `测试使用 ego profile ${desc}`);
    changed();
  }
  if (agent && agent.egoProfile !== picks[0].id) { agent.egoProfile = picks[0].id; changed(); }
  return { id: picks[0].id, name: picks[0].name, account: picks[0].account, all: picks, missing };
}
// worker 在没登记账号的 profile 里登录好、核对过头像：ateam login-ok 把账号名登记到看板的账号表（服务写表），下次按账号直接分。
// 返回要登记的 { profile, account }；这个 profile 已登记成别的账号时不改（那是登录失效，用 login-needed）
export function loginOk(agentId, account = '') {
  const agent = findAgent(agentId);
  const task = agent?.currentTask && getTask(agent.currentTask);
  if (!task || !['working', 'asking', 'demoing', 'wrapping'].includes(task.status)) throw new AteamError('BAD_STATE', '你手上没有进行中的任务。');
  const mine = taskProfiles(task);
  if (!mine.length) throw new AteamError('BAD_STATE', `${task.id} 没有分配测试用的 ego profile，不需要登记账号。`);
  account = String(account ?? '').trim();
  if (!account) throw new AteamError('INVALID', `请用 --account 写明你核对过的账号名（右上角头像 / 用户名对应的账号），例如 ateam login-ok --as ${agentId} --account ceshi。只写账号名，不写口令。`);
  const profile = mine.length === 1 ? mine[0] : mine.find((p) => p.account === account);
  if (!profile) throw new AteamError('INVALID', `${task.id} 分到的 profile 里没有要用账号 ${account} 的：${mine.map((p) => `「${p.name}」${p.account ?? ''}`).join('、')}。`);
  if (!profile.unregistered && profile.account && profile.account !== account) throw new AteamError('INVALID', `「${profile.name}」登记的是账号 ${profile.account}，头像对不上请用 ateam login-needed --as ${agentId} 标成需要登录，不要改登记。`);
  return { task, profile, account };
}
// 账号登记好了：卡上记的 profile 不再算未登记
export function loginRegistered(taskId, profileId, account, agentId) {
  const task = getTask(taskId);
  const p = taskProfiles(task).find((x) => x.id === profileId);
  if (!p) return;
  p.account = account;
  delete p.unregistered;
  addHistory(task, 'profile', agentId, `已把 ego profile「${p.name}」登记为账号 ${account}`);
  changed();
}
// worker 领卡后核对登录状态：右上角头像 / 用户名对不上，或停在登录页 → ateam login-needed。
// 标出是哪个 profile（服务把它记进整机共享的「需要登录」，不再分给别人），再以「需要用户处理」的提问通知 leader 转告用户
export function loginWait(agentId, account = '', note = '') {
  const agent = findAgent(agentId);
  const task = agent?.currentTask && getTask(agent.currentTask);
  if (!task || !['working', 'asking', 'demoing'].includes(task.status)) throw new AteamError('BAD_STATE', '你手上没有进行中的任务。');
  const mine = taskProfiles(task);
  if (!mine.length) throw new AteamError('BAD_STATE', `${task.id} 没有分配测试用的 ego profile，登录问题直接用 ateam ask --as ${agentId} 说明。`);
  account = String(account ?? '').trim();
  const profile = account ? mine.find((p) => p.account === account) : mine.length === 1 ? mine[0] : null;
  if (!profile) throw new AteamError('INVALID', account ? `${task.id} 分到的 profile 里没有账号 ${account}：${mine.map((p) => `「${p.name}」${p.account ?? ''}`).join('、')}。` : `${task.id} 分到了 ${mine.length} 个 profile，请用 --account 指明是哪个账号：${mine.map((p) => p.account).join('、')}。`);
  note = String(note ?? '').trim();
  task.loginWait = profile.id;
  const who = profile.account ? `账号 ${profile.account}` : '测试账号';
  ask(agentId, `ego profile「${profile.name}」的登录已失效${note ? `（${note}）` : ''}，需要用户在 ego lite 中切到「${profile.name}」重新登录${who}。登录后请在看板「设置 → 测试账号」中点「已登录」（会自动答复我），或直接答复。`, true);
  return { task, profile };
}
// 用户在看板点了「已登录」：本项目里等这个 profile 登录的提问自动答复
export function loginDone(profileId, name = '') {
  const done = [];
  for (const t of state.tasks) {
    if (t.loginWait !== profileId) continue;
    delete t.loginWait;
    if (t.status === 'asking') { answer(t.id, `用户已在 ego profile「${name || profileId}」重新登录，请刷新页面、确认头像对得上后继续。`, 'user'); done.push(t.id); }
  }
  if (done.length) changed();
  return done;
}
