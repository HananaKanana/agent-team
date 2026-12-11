#!/usr/bin/env node
// ateam 命令行：leader 和 worker 与服务交互的唯一方式。输出是给大模型读的 markdown 文本。
// 退出码：0 成功；1 业务错误；2 服务不可达。
import { formatDoctor } from '../src/doctor.js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { projectByName, readProjects } from '../src/install.js';
import {
  formatCards, formatError, formatEventLine, formatEvents, formatJob, formatJobs, formatStatus, formatTask, staffingHint, formatWait, formatReview, needsReviewBuild } from '../src/format.js';

// 服务地址：ATEAM_URL 优先；否则从当前目录往上找 .ateam/port（serve 启动时写下的实际端口，
// 7700 被别的项目占用时会自动换成 7701、7702……）；都没有就用 7700。
function findPortFile(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    const file = join(d, '.ateam', 'port');
    if (existsSync(file)) return file;
    if (d === dirname(d)) return null;
  }
}
// 当前目录属于哪个登记过的项目（往上找 .ateam/port 所在的目录）
function projectNameOf(dir) {
  const file = findPortFile(dir);
  const root = file ? dirname(dirname(file)) : resolve(dir);
  return readProjects().find((p) => p.path === root)?.name ?? basename(root);
}
function defaultBase() {
  const file = findPortFile(process.cwd());
  const port = file && Number(readFileSync(file, 'utf8').trim());
  return `http://127.0.0.1:${Number.isInteger(port) && port > 0 ? port : 7700}`;
}
let BASE = (process.env.ATEAM_URL || defaultBase()).replace(/\/+$/, '');
// 本机登记的项目（~/.config/ateam/projects.json）的服务地址：--project <项目名> 和 watch --projects 用
function projectBase(name) {
  const p = projectByName(name);
  if (!p) fail(`找不到项目 ${name}。本机登记的项目用 ateam projects 查看（每个项目运行过 ateam serve 才会登记）。`);
  let port = null;
  try { port = Number(readFileSync(join(p.path, '.ateam', 'port'), 'utf8').trim()); } catch {}
  if (!Number.isInteger(port) || port <= 0) fail(`项目 ${p.name}（${p.path}）的服务没有运行过，找不到端口。请用户在该项目里启动 ateam serve。`);
  return { name: p.name, base: `http://127.0.0.1:${port}` };
}
const RETRY_MS = Number(process.env.ATEAM_RETRY_SEC || 60) * 1000;
const RETRY_INTERVAL_MS = 2000;
const RETRYABLE = new Set(['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE']);
const DEFAULT_HOLD_SEC = 90;

const BOOLEAN_FLAGS = new Set(['no-commit', 'keep', 'clear', 'yes', 'user', 'follow', 'no-changes', 'all', 'user-approved', 'after-task', 'top', 'off', 'todo', 'demo', 'slow', 'stuck', 'lan', 'local', 'json', 'check', 'installer', 'remove']);
const REPEATABLE_FLAGS = new Set(['accept', 'cmd']);
// 本来就能写多个值（逗号分隔）的参数：写了几遍就合并，不悄悄只留最后一个
const LIST_FLAGS = new Set(['paths', 'after', 'account']);

const USAGE = `用法：ateam <命令> [参数]

服务
  ateam [--port 7700] [--lease 15] [--idle 3] [--local]（在项目根目录启动服务，同 ateam serve；默认局域网里的其他电脑也能打开看板，只能看不能改，--local 只让本机访问）
  ateam help（显示本说明）
  ateam version [--check]（版本和运行模式；--check 同时查有没有新版本）
  ateam update [--version X.Y.Z] [--check]（安装版：下载新版本安装包并打开安装程序；--version 可装回旧版本）
  ateam setup（重新链接 skill、安装 hook；安装包装完时会自动运行）
  ateam dev [on <源码仓库> | off]（开发模式：ateam 命令、skill 和 hook 改用源码仓库的代码 / 切回安装版）

worker
  ateam join --role <角色> [--id <编号>] [--name <名字>]
  ateam hook install [--platform dsh|workbuddy]（让 worker 干活中途就能看到留言）
  ateam wait --as <ID> [--timeout 90] [--round N]（--timeout 可以很长，比如后台运行时用 1800）
  ateam progress --as <ID> "<笔记>" [--expect <分钟>]
  ateam ack <回执号> --as <ID>（回执工具调用后收到的「# ateam 补充说明」）
  ateam tab-lost --as <ID>（自己的浏览器标签页没了，才需要；之后可以再开一次）
  ateam login-needed --as <ID> [--account <账号>] "<看到的情况>"（ego profile 的头像对不上或停在登录页：标成需要用户登录并通知 leader）
  ateam login-ok --as <ID> --account <账号>（在没登记账号的 ego profile 里登录好、核对过头像：把账号名登记到看板）
  ateam ask --as <ID> "<问题>" [--user]（--user：需要用户本人决定的问题，如技术选型）
  ateam submit --as <ID> "<总结>" [--no-changes]
  ateam demo step --as <ID> 3/12 "<这一步做什么>" [--slow]
  ateam demo end --as <ID> "<结果>" [--stuck]
  ateam demo save --as <ID> "<改了哪些操作记录>" [--no-changes]

leader
  ateam job new "<标题>" [--desc-file f.md] [--origin-file 用户原话.md] [--demo]
  ateam demo add --job J1 --title "..." --script docs/demo/x.md [--role test]
  ateam job edit J1 [--title "..."] [--desc-file f.md] [--origin-file f.md（只能给没有原话的老需求补）]
  ateam job accept J1 [J2...]
  ateam job hold J1 ["<原因>"] [--off]（整个需求暂停 / 恢复领取，用户要求时用）
  ateam job cancel J1 ["<原因>"] [--user-approved]（作废整个需求，必须用户明确同意）
  ateam task add --job J1 --role <角色> --paths a/,b/ [--after T1,T2] [--account ceshi,admin] --title "..." [--desc-file t.md] [--accept "..."]... [--top]
    --after 可写其他项目的卡：platform:T99（对方通过就放行）、platform:T99@pushed（对方通过并且已推送才放行）
    --account：测试卡要用的测试账号（只写账号名），ego-browser 时每个账号各分一个登着它的 profile，凑齐才派
  ateam task top T3 [--off]
  ateam task hold T3 ["<原因>"] [--off]（暂停 / 恢复领取，用户要求时用）
  ateam task edit T3 [--title "..."] [--role <角色>] [--desc-file f.md] [--accept "..."]... [--paths ...] [--after ...] [--account ...]（--account "" 清除）
  ateam release T3
  ateam cancel T3 ["<原因>"]
  ateam reclaim T3 ["<原因>"]
  ateam dismiss <编号>... | --role <角色> | --all [--after-task] [--user-approved]
  ateam watch [--timeout 90] [--follow] [--projects platform,ai-studio]（--projects：同时监听本机其他项目，每条事件前标项目名）
  ateam approve T3 ["<备注>"]
  ateam reject T3 "<修改意见>"
  ateam answer T3 "<答复>" [--user-approved]（worker 用 --user 问的，转达用户的决定时必须带上）
  ateam status [--job J1 | --all]
  ateam doctor                     自检：git 提交、.ateam 提交范围、测试浏览器配置
  ateam cards [--job J1] [--todo]
  ateam critique --as <ID> ok T5 [T6 ...] ／ issue T5 "<问题和建议>" --basis "<依据>" [--because "<重新审的原因>"]
  ateam critique agree T5 "<打算怎么改>" --basis "<依据>" ／ dispute T5 "<为什么不改>" --basis "<依据>" ／ done T5 "<改了什么>"
  ateam note T5 "<给正在做的 worker 的补充说明>"
  ateam message --to <ID> "<直接发给 worker 的消息，包括手上没有卡的>"
  ateam spawn --role <角色> [--name <名字>]   在设置的平台里新开一个 worker（看板「设置 → 自动启动 worker」开启后 leader 才能用）
  ateam rules [--role <角色>] | add "<一条规则>" [--role a,b] [--user-approved] | set --file rules.md [--user-approved]（改规则必须用户同意）
  ateam jobs [--all] [--grep <关键词>]
  ateam job show J1
  ateam show T3
  ateam report --job J1 --file report.md
  ateam leader-fix --job J1 "<改了什么>" [--task T3] [--commit <提交号> | --no-commit]（自己直接改了代码：登记到需求上，汇报自动列出，之后的测试卡一并测）
  ateam review build T3 [--keep]（按设置里的「review 编译命令」在临时 worktree 里编译这张卡的提交，报退出码和日志位置）
  ateam review config [--cmd "[web/] pnpm -C web -r build" ...] [--dir /path/review-{task}] [--clear]（查看或设置 review 编译命令和目录，--cmd 每条一个）
  ateam projects [rename <新项目名>]   本机登记的项目名和目录（跨项目依赖 --after <项目名>:T99 用）
  ateam sync [init [--name <名字>] [--remote origin] | off]   多人协作：看板同步到 git 远程的 ateam/<名字> 分支，看到同事的进度

任何命令加 --project <项目名> 就发给本机那个项目的服务（项目名见 ateam projects）。
服务地址：ATEAM_URL 优先，否则用项目里 .ateam/port 记下的端口（serve 自动选的），都没有就是 http://127.0.0.1:7700。`;

class CliError extends Error {}

function fail(message) {
  throw new CliError(message);
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--') || arg === '--') {
      positional.push(arg);
      continue;
    }
    let name = arg.slice(2);
    let value;
    const eq = name.indexOf('=');
    if (eq >= 0) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    if (value === undefined) {
      value = argv[++i];
      if (value === undefined) fail(`参数 --${name} 缺少值。运行 ateam help 查看用法。`);
    }
    if (REPEATABLE_FLAGS.has(name)) (flags[name] ??= []).push(value);
    else if (flags[name] === undefined) flags[name] = value;
    else if (LIST_FLAGS.has(name)) flags[name] = `${flags[name]},${value}`;
    else fail(`参数 --${name} 写了两遍（${flags[name]}、${value}），不知道用哪个。只写一遍。`);
  }
  return { flags, positional };
}

const splitList = (value) => String(value).split(',').map((s) => s.trim()).filter(Boolean);

function readTextFile(path, flag) {
  try {
    return readFileSync(resolve(process.cwd(), path), 'utf8');
  } catch {
    fail(`读取 ${flag} 指定的文件失败：${path}。请确认文件路径（相对当前目录）。`);
  }
}

function requireAs(flags) {
  if (!flags.as) fail('缺少 --as <worker 编号>。如果还没加入团队，请先运行 ateam join --role <角色>。');
  return flags.as;
}

function requireArg(value, what, example) {
  if (!value) fail(`缺少${what}。示例：${example}`);
  return value;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Unreachable extends Error {}

class ServerError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// 连不上服务（或连接被重置）时每 2 秒重试，从第一次失败起累计约 60 秒。
// holdSec：wait/watch 的挂起时长；断线重连后只挂起剩余时长，总时长不超过它。
// 这条命令带了 --as：是 worker 发的，服务不把它算成 leader 的活动（有的命令请求体里不带 as）
let CURRENT_AS = '';

async function request(method, path, body, holdSec, base = BASE) {
  const started = Date.now();
  let firstFailure = null;
  for (;;) {
    if (holdSec) {
      const remaining = Math.ceil(holdSec - (Date.now() - started) / 1000);
      body = { ...body, timeout: Math.max(1, remaining) };
    }
    try {
      const res = await fetch(base + path, {
        method,
        // x-ateam-cli：让服务区分命令行和看板（leader 是否在线只看命令行的活动）
        headers: { ...(body ? { 'content-type': 'application/json' } : {}), 'x-ateam-cli': '1', ...(CURRENT_AS ? { 'x-ateam-as': CURRENT_AS } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json();
      if (!data.ok) throw new ServerError(data.code, data.message);
      return data;
    } catch (err) {
      if (err instanceof ServerError) throw err;
      if (!RETRYABLE.has(err?.cause?.code ?? err?.code)) throw err;
      firstFailure ??= Date.now();
      if (Date.now() - firstFailure >= RETRY_MS) throw new Unreachable();
      await sleep(RETRY_INTERVAL_MS);
    }
  }
}

function holdSeconds(flags) {
  if (flags.timeout === undefined) return DEFAULT_HOLD_SEC;
  const sec = Number(flags.timeout);
  if (!Number.isFinite(sec) || sec <= 0) fail('--timeout 必须是正数（秒）。');
  return sec;
}

// 新任务和别的任务改同一批文件、又没有先后依赖：两个 worker 可能同时改同一个文件
function overlapWarning(task, overlaps) {
  if (!overlaps?.length) return '';
  const lines = ['', '', `⚠ 路径重叠：${task.id} 和下面的任务会改同一批文件，又没有先后依赖，可能被两个 worker 同时改：`];
  // 同事看板里的卡（多人协作）：不能设依赖，单独说
  const peers = overlaps.filter((t) => t.peer);
  overlaps = overlaps.filter((t) => !t.peer);
  // 对方暂停领取（卡或整个需求）：它现在不会派发，让它排到新卡后面才对，不该让新卡等它
  const paused = (t) => !!(t.onHold || t.jobOnHold);
  if (peers.length) {
    lines.push(...peers.map((t) => `- 同事 ${t.peer} 的 ${t.id} ${t.title}（${t.status}${t.assignee ? `，${t.assignee} 在做` : ''}${t.stale ? '，对方超过 2 小时未同步' : ''}，路径 ${t.paths.join('、')}）`));
    lines.push(`同事的卡不能设依赖。派卡时会自动等对方正在改的卡交了再派（对方超过 2 小时未同步时不等）；改动较大的，请告诉用户和 ${[...new Set(peers.map((t) => t.peer))].join('、')} 商量先后。`);
    if (!overlaps.length) return lines.join('\n');
    lines.push('本机的：');
  }
  for (const t of overlaps) {
    const who = t.assignee ? `，${t.assignee} 在做` : '';
    lines.push(`- ${t.id} ${t.title}（${t.status}${who}${paused(t) ? '，暂停领取中' : ''}，路径 ${t.paths.join('、')}）`);
  }
  const active = overlaps.filter((t) => !paused(t));
  const held = overlaps.filter(paused);
  lines.push('同时改同一个文件，提交时会把对方改到一半的内容一起带进去，或者互相冲突。建议：');
  if (active.length) lines.push(`- 让 ${task.id} 排在后面：ateam task edit ${task.id} --after ${[...new Set([...task.dependsOn, ...active.map((t) => t.id)])].join(',')}；或者把它们合成一个任务。`);
  if (held.length) lines.push(`- 暂停领取的 ${held.map((t) => t.id).join('、')} 现在不会派发：给它们加依赖、排到 ${task.id} 后面（ateam task edit <编号> --after ${task.id}，记得带上它原有的依赖），不要让 ${task.id} 等它们。`);
  lines.push('- 确定改的是文件里互不相干的部分，也可以不管。');
  return lines.join('\n');
}

// 卡的路径落在别人负责的目录里（.ateam/owners.md，多人协作）
function ownerWarning(owners) {
  if (!owners?.length) return '';
  return ['', '', '⚠ 目录归属：这张卡改到了同事负责的目录：', ...owners.map((o) => `- ${o.path} 归 ${o.names.join('、')}`),
    '只是提醒，不影响派卡。改动较大的，请告诉用户先和负责人商量。'].join('\n');
}

// 两个地址都要试：macOS 上别的服务占着 *:7700（局域网模式）时，单试 127.0.0.1 也能成功，
// 以为端口空着，真正监听 0.0.0.0 时才报被占用；反过来 --local 的服务占着 127.0.0.1 时单试 0.0.0.0 也一样
function portFreeOn(port, host) {
  return new Promise((ok) => {
    const probe = createServer();
    probe.once('error', () => ok(false));
    probe.listen(port, host, () => probe.close(() => ok(true)));
  });
}
async function portFree(port) {
  return await portFreeOn(port, '0.0.0.0') && await portFreeOn(port, '127.0.0.1');
}

// 端口上跑的是不是 ateam、项目目录是哪个
async function ateamRootAt(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(1500) });
    const data = await res.json();
    return data?.ok ? data.root : null;
  } catch {
    return null;
  }
}

// 从 wanted 开始找空闲端口。本项目的服务已经在跑就报错，不重复启动。
// 用 --port 明确指定的端口被占用时也报错，不自动换。
async function pickPort(wanted, explicit) {
  const here = resolve(process.cwd());
  for (let port = wanted; port < wanted + 20 && port <= 65535; port++) {
    if (await portFree(port)) return port;
    let root = await ateamRootAt(port);
    // 占着端口却不是 ateam 服务：可能是同时启动的另一个 ateam 在试探端口或刚开始监听，稍等再看
    for (let i = 0; !root && i < 4; i++) {
      await new Promise((r) => setTimeout(r, 300));
      if (await portFree(port)) return port;
      root = await ateamRootAt(port);
    }
    if (root && resolve(root) === here) fail(`这个项目的 ateam 服务已经在运行：http://127.0.0.1:${port}。不用再启动；要重启的话，点看板提示条上的「重启」或菜单栏（Windows 上是右下角托盘）ateam 图标里的「重启服务」，或在原来的终端里按 Ctrl+C 后重新运行。`);
    if (explicit) fail(`端口 ${port} 被占用${root ? `（另一个项目 ${root} 的 ateam 服务）` : ''}。换一个端口，或者去掉 --port 让它自动找空闲端口。`);
  }
  fail(`${wanted} 到 ${wanted + 19} 的端口都被占用了。请用 --port 指定一个空闲端口。`);
}

// 从 worker 跑的 shell 命令里认出它的编号。只认命令开头的 ateam，避免把 grep 参数、文件内容里的文字当成编号
const AS_IN_COMMAND = /(?:^|[;&|\n(]\s*)(?:\S*\/)?ateam\s[^\n;&|]*?--as[ =]["']?([\w.-]+)/;

function workerIdFromTool(payload) {
  if (!/bash|shell|exec|command|terminal/i.test(String(payload.tool_name ?? ''))) return undefined;
  for (const value of Object.values(payload.tool_input ?? {})) {
    const m = typeof value === 'string' && value.match(AS_IN_COMMAND);
    if (m) return m[1];
  }
  return undefined;
}

// agent 平台（DSH、WorkBuddy 等）每次工具调用后运行，输入输出是 Claude Code 的 hook 格式。任何失败都安静退出：不能因为 ateam 不在就影响 agent 干活。
// 不带 x-ateam-cli 头：这不是 leader 的活动；不在 ateam 项目里（没有 .ateam/port）时不发请求，
// 否则默认端口可能连到别的项目的服务。
async function postToolHook() {
  if (!process.env.ATEAM_URL && !findPortFile(process.cwd())) return '';
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    const res = await fetch(`${BASE}/api/hook/post-tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: payload.session_id, as: workerIdFromTool(payload) }),
      signal: AbortSignal.timeout(2000),
    });
    const delivery = (await res.json()).delivery;
    if (!delivery) return '';
    const additionalContext = delivery.cancel
      ? `# ateam：任务 ${delivery.taskId} 已作废\n\n${delivery.cancel}`
      : delivery.stop
        ? `# ateam：立即停手（${delivery.taskId}）\n\n${delivery.stop}`
        : `# ateam 补充说明（${delivery.taskId}）\n\n${delivery.note}\n\n按这条说明调整你的做法（标着「用户直接说」的是用户本人说的，以它为准）。${delivery.ackId ? `\n\n看完马上运行 ateam ack ${delivery.ackId} --as ${delivery.agentId ?? '<你的编号>'} 回执。回执只是告诉 ateam 你收到了，不代替说明里要你做的事：说明里要你回复、汇报或做别的，照做（回复就直接在你自己的窗口里说）。然后接着干活。不回执的话，提交时会再给你看一遍。` : ''}`;
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } });
  } catch {
    return '';
  }
}

// 加卡、通过之后可能有角色缺人：服务旧、接口没有时安静跳过
async function staffing() {
  try {
    return await request('GET', '/api/staffing');
  } catch {
    return null;
  }
}

function withStaffing(s) {
  const hint = staffingHint(s);
  return hint ? `\n\n${hint}` : '';
}

function isInside(dir, root) {
  try {
    const from = realpathSync(root);
    const to = realpathSync(dir);
    return to === from || to.startsWith(`${from}/`);
  } catch {
    return true;
  }
}

// 读后台输出之前运行：wait 还挂着时读输出只会让本轮结束不了，白白消耗 token，所以拦下。
// wait 结束后 worker 被唤醒，这时不再拦
async function preJobOutputHook() {
  if (!process.env.ATEAM_URL && !findPortFile(process.cwd())) return '';
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    const res = await fetch(`${BASE}/api/hook/waiting`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: payload.session_id }),
      signal: AbortSignal.timeout(2000),
    });
    if (!(await res.json()).waiting) return '';
    const permissionDecisionReason = 'ateam wait 还在后台等待，现在读输出没有内容。不要再读取或等待它，立刻结束本轮回复。有任务、答复或消息时平台会通知并唤醒你，收到通知后再读。';
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason } });
  } catch {
    return '';
  }
}

// 从工具调用认出浏览器操作（会抢焦点的、以及非测试角色不该用的）。只有认出来才去问服务，普通命令不多一次请求。
// 辅助函数常写成 c activate、cdp.sh cmd activate；读文件、报进度时提到这些词的不算
const CDP_HELPER = String.raw`(?:^|[\s;&|(])(?:c|cmd|cdp|\S*cdp\.sh(?:\s+cmd)?)\s+['"]?`;
const ACTIVATE_IN_COMMAND = new RegExp(String.raw`cmd=activate\b|\bbringToFront\b|\bactivateTarget\b|/json/activate\b|osascript[^\n]*\bactivate\b|\bopen\s+-a\s+[^\n]*(?:Chrome|Chromium)|${CDP_HELPER}activate\b`);
const OPEN_IN_COMMAND = new RegExp(String.raw`cmd=open\b|${CDP_HELPER}open\b`);
// 其余用浏览器的办法：只拦非测试角色（服务端按角色判断）
const USE_IN_COMMAND = /\/api\/dsh-cdp\b|[?&]cmd=[a-z]|chrome-agent\.sh\b|(?:^|[\s;&|(\/])ego-browser(?:\.exe|\.cmd)?(?=\s|$|['"])|--remote-debugging-port\b/;
const ONLY_MENTIONS = /^\s*(?:(?:cd\s+\S+\s*&&\s*)?(?:ateam|\S*\/ateam|grep|rg|cat|echo|sed|head|tail|less)\s)/;

function browserAction(payload) {
  const input = payload.tool_input ?? {};
  const name = String(payload.tool_name === 'DeferExecuteTool' ? input.toolName ?? '' : payload.tool_name ?? '');
  if (name === 'mcp__browser__tab_focus') return 'activate';
  if (name === 'mcp__browser__tabs_new') return 'open';
  if (name.startsWith('mcp__browser__')) return 'use';
  // Claude in Chrome（Claude Code 的 worker）：没有切到前台的工具，新开标签页算 open
  if (name === 'mcp__claude-in-chrome__tabs_create_mcp') return 'open';
  if (name.startsWith('mcp__claude-in-chrome__')) return 'use';
  if (!/^(bash|shell)$/i.test(name)) return null;
  const command = String(input.command ?? '');
  if (ONLY_MENTIONS.test(command)) return null;
  if (ACTIVATE_IN_COMMAND.test(command)) return 'activate';
  if (OPEN_IN_COMMAND.test(command)) return 'open';
  return USE_IN_COMMAND.test(command) ? 'use' : null;
}

// 提交检查：开发卡提交前在本机依次运行项目配置的命令（看板「设置 → 提交检查」）。
// 在 worker 这边跑：编译可能要几分钟，不能占着服务；用的也是 worker 自己终端的环境。
// 返回通过的命令列表（没配置时返回 null）；有一条不通过就报告服务、打印输出末尾并退出，不提交
async function runSubmitChecks(as) {
  const plan = await request('POST', '/api/submit-check/plan', { as });
  if (!plan.commands?.length) return null;
  const limitMs = plan.timeoutMin * 60000;
  const expect = Math.min(180, plan.timeoutMin * plan.commands.length);
  await request('POST', '/api/progress', { as, text: `运行提交检查（${plan.commands.length} 条命令）`, expect }).catch(() => {});
  const env = {
    ...process.env,
    ATEAM_TASK_ID: plan.taskId,
    ATEAM_TASK_PATHS: plan.paths.join('\n'),
    ATEAM_CHANGED_FILES: plan.files.join('\n'),
  };
  const passed = [];
  for (const command of plan.commands) {
    const started = Date.now();
    const r = spawnSync(command, { cwd: plan.root, env, shell: true, encoding: 'utf8', timeout: limitMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    const secs = Math.round((Date.now() - started) / 1000);
    if (r.status === 0) { passed.push(`${command}（${secs} 秒）`); continue; }
    const timedOut = r.error?.code === 'ETIMEDOUT' || (r.status === null && r.signal);
    const why = timedOut ? `超过 ${plan.timeoutMin} 分钟未结束` : r.error ? r.error.message : `退出码 ${r.status}`;
    await request('POST', '/api/submit-check/fail', { as, command, detail: why }).catch(() => {});
    const lines = `${r.stdout ?? ''}${r.stderr ?? ''}`.trimEnd().split(/\r?\n/);
    const tail = lines.slice(-80).join('\n');
    const outside = plan.files.length ? '' : '\n（任务路径里没有检测到改动。）';
    fail([
      `提交检查未通过，没有提交 ${plan.taskId}。`,
      '',
      `命令：${command}`,
      `结果：${why}`,
      ...(passed.length ? [`已通过：${passed.join('；')}`] : []),
      '',
      `输出（最后 ${Math.min(80, lines.length)} 行）：`,
      '```',
      tail || '（没有输出）',
      '```',
      '',
      `按输出修改后再运行 ateam submit。问题出在任务路径（${plan.paths.join('、')}）以外的文件（比如别的 worker 正在改的），不要去改它们，用 ateam ask --as ${as} 说明情况。检查命令本身跑不起来（找不到命令、环境问题）也用 ateam ask。${outside}`,
    ].join('\n'));
  }
  return passed;
}

async function preBrowserHook() {
  if (!process.env.ATEAM_URL && !findPortFile(process.cwd())) return '';
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    const action = browserAction(payload);
    if (!action) return '';
    const res = await fetch(`${BASE}/api/hook/browser-guard`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: payload.session_id, action }),
      signal: AbortSignal.timeout(2000),
    });
    const { deny } = await res.json();
    if (!deny) return '';
    return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: deny } });
  } catch {
    return '';
  }
}

const commands = {
  async hook({ flags, positional }) {
    if (positional[0] === 'post-tool') return postToolHook();
    if (positional[0] === 'pre-job-output') return preJobOutputHook();
    if (positional[0] === 'pre-browser') return preBrowserHook();
    if (positional[0] !== 'install' && positional[0] !== 'uninstall') fail('用法：ateam hook install ／ uninstall [--platform dsh|workbuddy] [--profile <名字>] [--dsh-version <版本号>]');
    const { installHook, uninstallHook } = await import('../src/hook-install.js');
    try {
      return positional[0] === 'install' ? installHook(flags) : uninstallHook(flags);
    } catch (err) {
      // agent 平台的沙箱只允许写项目目录，改不了用户目录下的平台配置
      const denied = /EPERM|EACCES|operation not permitted|permission denied/i.test(`${err.code ?? ''} ${err.message}`);
      if (denied) {
        const cmd = `ateam hook ${positional[0]}${flags.platform ? ` --platform ${flags.platform}` : ''}`;
        fail(`没有权限修改 agent 平台的配置（${err.message.split('\n')[0]}）。当前终端受 agent 平台的沙箱限制。请在看板「帮助 → 安装」第 ③ 步点「安装」，或在普通终端里运行：${cmd}`);
      }
      fail(`${err.message}\n没有安装成功不影响工作：留言仍在下一次调用 ateam 时送达，继续主循环即可。`);
    }
  },
  async serve({ flags }) {
    const { startServer } = await import('../src/server.js');
    const wanted = Number(flags.port ?? 7700);
    const leaseMin = Number(flags.lease ?? process.env.ATEAM_LEASE_MIN ?? 15);
    if (!Number.isInteger(wanted) || wanted <= 0 || wanted > 65535) fail('--port 必须是 1-65535 的整数。');
    const idleMin = Number(flags.idle ?? process.env.ATEAM_IDLE_MIN ?? 3);
    if (!Number.isFinite(leaseMin) || leaseMin <= 0) fail('--lease 必须是正数（分钟）。');
    if (!Number.isFinite(idleMin) || idleMin <= 0) fail('--idle 必须是正数（分钟）。');
    // 默认局域网里的其他电脑也能打开看板（只读）；--local（或 --host 127.0.0.1）只让本机访问。--lan、--host 0.0.0.0 是老写法，等于默认
    if (flags.host !== undefined && flags.host !== '0.0.0.0' && flags.host !== '127.0.0.1') fail('--host 只支持 0.0.0.0（默认，局域网可只读访问）或 127.0.0.1（同 --local，仅本机）。');
    if (flags.local && (flags.lan || flags.host === '0.0.0.0')) fail('--local 和 --lan / --host 0.0.0.0 不能同时用。');
    const lan = !flags.local && flags.host !== '127.0.0.1';
    const explicit = flags.port !== undefined;
    let port = await pickPort(wanted, explicit);
    let server;
    try {
      // 没指定 --port 时，监听那一刻端口被别的进程抢先（比如别的项目重启的间隙），startServer 自己往后换端口
      server = await startServer({ root: process.cwd(), port, autoPort: !explicit, leaseMin, idleMin, lan, argv: process.argv.slice(2) });
      port = server.ateamPort;
    } catch (err) {
      // 两个启动同时进行（比如重启的间隙又点了「启动」）：检查时端口还空着，监听时被另一个抢先。
      // 抢到的是本项目的服务就不算出错
      if (err.code === 'EADDRINUSE') {
        const root = await ateamRootAt(port);
        if (root && resolve(root) === resolve(process.cwd())) {
          console.log(`这个项目的 ateam 服务已经在运行（同时启动了两次，另一次先启动成功）：http://127.0.0.1:${port}。不用再启动。`);
          process.exit(0);
        }
      }
      fail(err.message);
    }
    const layout = server.ateamLayout;
    const repos = layout?.mode === 'multi'
      ? `\n多仓库模式，包含 git 仓库：${layout.repos.join('、')}（任务路径写成「仓库目录/子路径」，比如 ${layout.repos[0]}/src/）`
      : '';
    const moved = port !== wanted ? `\n端口 ${wanted} 已被占用，自动改用 ${port}。这个项目目录里的 ateam 命令会自动找到它，不用设置 ATEAM_URL。` : '';
    const lanLines = server.ateamLan
      ? `\n局域网访问已开启（只读）。同一局域网里的其他电脑用下面的地址打开看板，只能看、不能改；所有操作只能在本机看板或命令行里做（不想开放就加 --local）：\n${server.ateamLan.map((u) => `  ${u}`).join('\n') || '  （没找到局域网 IP）'}`
      : '';
    return `ateam 服务已启动：http://127.0.0.1:${port}（看板同地址）${moved}${lanLines}\n项目目录：${process.cwd()}（任务路径相对于这里，worker 的改动必须在这个目录里）${repos}`;
  },

  async version({ flags }) {
    const { version, mode, modeLabel, devRepo } = await import('../src/install.js');
    const info = { version: version(), mode: mode(), devRepo: mode() === 'dev' ? devRepo() : null };
    if (flags.check && info.mode === 'installed') {
      const { check } = await import('../src/update.js');
      const r = await check();
      Object.assign(info, { latest: r.latest, newer: r.newer, error: r.error });
    }
    if (flags.json) return JSON.stringify(info);
    const lines = [`ateam ${info.version} · ${modeLabel(info.mode)}`];
    if (flags.check && info.mode !== 'installed') lines.push(info.mode === 'dev' ? '开发模式不检查更新，用 git pull 更新源码。' : '不是安装版，不检查更新。');
    if (info.error) lines.push(info.error);
    else if (info.newer) lines.push(`有新版本 ${info.latest}，运行 ateam update 安装。`);
    else if (info.latest) lines.push('已是最新版本。');
    return lines.join('\n');
  },

  async update({ flags }) {
    const { mode } = await import('../src/install.js');
    if (mode() !== 'installed') fail(mode() === 'dev' ? '当前是开发模式，代码来自源码仓库，用 git pull 更新；要改用安装版先运行 ateam dev off。' : '当前不是安装版，请下载安装包安装。');
    const { check, install } = await import('../src/update.js');
    if (flags.check) {
      const r = await check();
      if (flags.json) return JSON.stringify({ current: r.current, latest: r.latest, newer: r.newer, error: r.error });
      if (r.error) fail(r.error);
      return r.newer ? `有新版本 ${r.latest}（当前 ${r.current}）。\n\n${r.releases[0].notes || '（没有更新说明）'}` : `已是最新版本 ${r.current}。`;
    }
    let shown = -1;
    try {
      const r = await install(flags.version ? String(flags.version) : undefined, ({ received, total }) => {
        const pct = total ? Math.floor((received / total) * 100) : -1;
        if (pct >= 0 && pct !== shown && pct % 10 === 0) { shown = pct; process.stderr.write(`下载中 ${pct}%\n`); }
      });
      return process.platform === 'win32'
        ? `已下载 ${r.version} 并通过校验，正在后台安装（托盘图标会消失片刻后重新出现）。装好后重启正在运行的 ateam 服务。`
        : `已下载 ${r.version} 并通过校验，已打开安装程序：按提示输入管理员密码完成安装，然后重启正在运行的 ateam 服务。`;
    } catch (err) {
      fail(err.message);
    }
  },

  async setup({ flags }) {
    const { setup, teardown } = await import('../src/install.js');
    return flags.remove ? teardown() : setup({ installer: !!flags.installer });
  },

  async dev({ positional }) {
    const { devOn, devOff, mode, modeLabel } = await import('../src/install.js');
    try {
      if (positional[0] === 'on') return devOn(positional[1]);
      if (positional[0] === 'off') return devOff();
      if (positional[0]) fail('用法：ateam dev [on <源码仓库路径> | off]');
      return `当前：${modeLabel(mode())}`;
    } catch (err) {
      if (err instanceof CliError) throw err;
      fail(err.message);
    }
  },

  async join({ flags }) {
    const role = requireArg(flags.role, '角色', 'ateam join --role frontend');
    const { agent, root } = await request('POST', '/api/join', { role, name: flags.name ?? '', id: flags.id ?? '' });
    const named = agent.name ? `，名字 ${agent.name}` : '';
    const head = agent.rejoined
      ? `已重新加入团队，沿用原编号 **${agent.id}**（角色 ${agent.role}${named}）。之后每条命令都要带 --as ${agent.id}。`
      : `已加入团队。你的 worker 编号是 **${agent.id}**（角色 ${agent.role}${named}）。之后每条命令都要带 --as ${agent.id}。`;
    return [
      head,
      ...(agent.refused ? [`（${agent.refused}，所以分配了新编号 ${agent.id}，之后用新编号。）`] : []),
      // 开场提示词不写项目目录了，工作目录选错时在这里拦一下：找不到 .ateam/port 会连到默认端口上别的项目
      ...(root && !isInside(process.cwd(), root) ? ['', `⚠ 你的工作目录 ${process.cwd()} 不在这个服务的项目目录 ${root} 里，加入的可能是别的项目。立即告诉用户，等用户确认后再继续。`] : []),
      '',
      `下一步：有 run_in_background 就后台运行 ateam wait --as ${agent.id} --timeout 1800，然后立刻结束本轮，收到完成通知时才读输出；没有才前台运行 ateam wait --as ${agent.id}。`,
    ].join('\n');
  },

  async wait({ flags }) {
    const as = requireAs(flags);
    // 长等待拆成多次短请求：服务端单次最多挂 110 秒，Node fetch 也有 5 分钟的响应头超时
    const until = Date.now() + holdSeconds(flags) * 1000;
    let data;
    for (;;) {
      const left = (until - Date.now()) / 1000;
      data = await request('POST', '/api/wait', { as }, Math.max(1, Math.min(left, DEFAULT_HOLD_SEC)));
      if (data?.result || data?.superseded || until - Date.now() < 1000) break;
    }
    // 同一 worker 又跑了一条 wait：这条让位，不再和它互相顶掉
    if (data?.superseded) return `这次等待已被另一条 ateam wait --as ${as} 取代，不需要处理。`;
    const round = Number.parseInt(flags.round ?? '0', 10);
    return formatWait(data?.result ?? null, as, data?.waiting, Number.isFinite(round) && round > 0 ? round : 0, flags.timeout);
  },

  async 'tab-lost'({ flags }) {
    const as = requireAs(flags);
    await request('POST', '/api/tab-lost', { as });
    return '已记录。可以再新开一个标签页，开了之后就一直用它。';
  },

  async ack({ flags, positional }) {
    const as = requireAs(flags);
    const id = requireArg(positional[0], '回执号', `ateam ack T5-1 --as ${as}`);
    const r = await request('POST', '/api/ack', { as, id });
    if (r.acked) return `已回执 ${id}。接着干活。`;
    if (r.newer) return `${id} 之后又有新的补充说明（回执号 ${r.newer}），内容见工具调用后的「# ateam 补充说明」；看完运行 ateam ack ${r.newer} --as ${as}。`;
    return `${id} 不需要回执了（你已经在别处看到过这条说明）。接着干活。`;
  },

  async progress({ flags, positional }) {
    const as = requireAs(flags);
    const text = requireArg(positional[0], '进度笔记', `ateam progress --as ${as} "改完了 web/login.js"`);
    const { task } = await request('POST', '/api/progress', { as, text, expect: flags.expect });
    const busy = flags.expect ? `接下来 ${Math.min(Number(flags.expect), 180)} 分钟内不调用 ateam 也不会被当成停住。` : '';
    const note = task.note ? `\n\n# 补充说明\n\n${task.note}\n\n按这条说明调整你的做法（标着「用户直接说」的是用户本人说的，以它为准）。` : '';
    const test = /^(test|qa|测试)$/i.test(String(task.role ?? '').trim()) ? '核对完下一条验收标准，先把结果写进报告，再报一次进度（两次之间不超过 5 分钟）。' : '';
    return `已记录 ${task.id} 的进度。${busy}${test}继续工作；完成后运行：ateam submit --as ${as} "<做了什么、怎么验证的>"${note}`;
  },

  async ask({ flags, positional }) {
    const as = requireAs(flags);
    const text = requireArg(positional[0], '问题', `ateam ask --as ${as} "接口返回的日期用什么格式？"`);
    const forUser = !!flags.user;
    const { task } = await request('POST', '/api/ask', { as, text, forUser });
    return forUser
      ? `已就 ${task.id} 提交给用户决定（经 leader 转给用户，或用户在看板上直接答复）。请运行 ateam wait --as ${as} 等待答复，不要猜，也不要先按自己的推荐写下去。`
      : `已就 ${task.id} 向 leader 提问。请运行 ateam wait --as ${as} 等待答复，不要猜。`;
  },

  async 'login-needed'({ flags, positional }) {
    const as = requireAs(flags);
    const { task, profile } = await request('POST', '/api/login-needed', { as, account: flags.account ?? '', text: positional[0] ?? '' });
    return `已把 ego profile「${profile.name}」${profile.account ? `（账号 ${profile.account}）` : ''}标成需要用户登录，并就 ${task.id} 通知 leader 转告用户。请运行 ateam wait --as ${as} 等待答复；收到后刷新页面、确认头像对得上再继续，不要自己登录或换 profile。`;
  },

  async 'login-ok'({ flags }) {
    const as = requireAs(flags);
    const { task, profile } = await request('POST', '/api/login-ok', { as, account: flags.account ?? '' });
    return `已把 ego profile「${profile.name}」登记为账号 ${profile.account}（看板「设置 → 测试账号」里可见，只记账号名）。之后要用这个账号的测试卡会直接分到这个 profile。继续做 ${task.id}。`;
  },

  async projects({ positional }) {
    if (positional[0] === 'rename') {
      const name = requireArg(positional[1], '新项目名', 'ateam projects rename platform');
      const r = await request('POST', '/api/projects/rename', { name });
      return `已把项目 ${r.path} 的名字由 ${r.before} 改为 ${r.name}。其他项目里写着 ${r.before}:T.. 的依赖要改成 ${r.name}:T..（ateam task edit <编号> --after ...）。`;
    }
    const { self, projects } = await request('GET', '/api/projects');
    const rows = projects.map((p) => `- ${p.name ?? '（未命名，运行一次 ateam serve 后登记）'}${p.name === self ? '（本项目）' : ''}：${p.path}`);
    return [`本机登记的项目（跨项目依赖写成 <项目名>:<卡号>，如 ${projects.find((p) => p.name && p.name !== self)?.name ?? 'platform'}:T99 或 …:T99@pushed）：`, ...rows, '', '改本项目的名字：ateam projects rename <新名字>'].join('\n');
  },

  async submit({ flags, positional }) {
    const as = requireAs(flags);
    const summary = requireArg(positional[0], '提交总结', `ateam submit --as ${as} "完成登录页，手工验证了表单校验"`);
    const noChanges = !!flags['no-changes'];
    const checks = noChanges ? null : await runSubmitChecks(as);
    const { task, commit } = await request('POST', '/api/submit', { as, summary, noChanges, ...(checks ? { checks } : {}) });
    const what = commit ? `提交 ${commit}` : '无代码改动';
    const passed = checks?.length ? `提交检查全部通过（${checks.length} 条）。` : '';
    return `${passed}已提交 ${task.id}（${what}），等待 leader review。请运行：ateam wait --as ${as}`;
  },

  async 'job new'({ flags, positional }) {
    const title = requireArg(positional[0], '需求标题', 'ateam job new "用户登录"');
    const description = flags['desc-file'] ? readTextFile(flags['desc-file'], '--desc-file') : '';
    const origin = flags['origin-file'] ? readTextFile(flags['origin-file'], '--origin-file') : (flags.origin ?? '');
    const { job } = await request('POST', '/api/jobs', { title, description, origin, demo: !!flags.demo });
    if (job.demo) return `已创建演播需求 ${job.id}：${job.title}\n\n下一步：ateam demo add --job ${job.id} --title "..." --script docs/demo/<名字>.md（脚本先写好并提交）`;
    return `已创建需求 ${job.id}：${job.title}\n\n下一步：ateam task add --job ${job.id} --role <角色> --paths <路径> --title "..." --desc-file <文件> --accept "..."`;
  },

  // 用户在对话里说「J1 验收通过」时由 leader 运行；用户也可以在看板上直接点「验收通过」
  async 'job accept'({ positional }) {
    if (positional.length === 0) fail('请指定需求编号。示例：ateam job accept J1 J2');
    const { jobs } = await request('POST', '/api/jobs/accept', { ids: positional });
    return `已验收通过：${jobs.map((j) => `${j.id} ${j.title}`).join('、')}。`;
  },

  // 作废整个需求：只有用户明确要求时运行；先不带 --user-approved 看会作废哪些卡，用户同意后再带上
  async 'job cancel'({ flags, positional }) {
    const id = requireArg(positional[0], '需求编号', 'ateam job cancel J1 "方向变了，不做了" --user-approved');
    const { job, cancelled } = await request('POST', '/api/jobs/cancel', { id, text: positional[1] ?? '', userApproved: !!flags['user-approved'] });
    return `已作废需求 ${job.id}：${job.title}。连带作废 ${cancelled.length} 张卡${cancelled.length ? `：${cancelled.map((t) => t.id).join('、')}` : ''}；已通过的卡和代码保留。正在做这些卡的 worker 下次调用 ateam 时会收到停手通知。`;
  },

  async 'job edit'({ flags, positional }) {
    const jobId = requireArg(positional[0], '需求编号', 'ateam job edit J1 --desc-file job.md');
    const body = { jobId };
    if (flags.title !== undefined) body.title = flags.title;
    if (flags['desc-file'] !== undefined) body.description = readTextFile(flags['desc-file'], '--desc-file');
    if (flags['origin-file'] !== undefined) body.origin = readTextFile(flags['origin-file'], '--origin-file');
    if (body.title === undefined && body.description === undefined && body.origin === undefined) fail('请提供 --title、--desc-file 或 --origin-file。示例：ateam job edit J1 --desc-file job.md');
    const { job } = await request('POST', '/api/jobs/edit', body);
    return `已修改需求 ${job.id}：${job.title}（说明 ${job.description.length} 字）`;
  },

  async 'task add'({ flags }) {
    const body = {
      jobId: requireArg(flags.job, '需求编号 --job', 'ateam task add --job J1 ...'),
      role: requireArg(flags.role, '角色 --role', 'ateam task add --role backend ...'),
      paths: splitList(requireArg(flags.paths, '路径 --paths', 'ateam task add --paths server/ ...')),
      title: requireArg(flags.title, '任务标题 --title', 'ateam task add --title "登录接口" ...'),
      description: flags['desc-file'] ? readTextFile(flags['desc-file'], '--desc-file') : '',
      acceptance: flags.accept ?? [],
      dependsOn: flags.after ? splitList(flags.after) : [],
      accounts: flags.account ? splitList(flags.account) : [],
      top: !!flags.top,
    };
    const { task, overlaps, owners } = await request('POST', '/api/tasks', body);
    const deps = task.dependsOn.length ? `，依赖 ${task.dependsOn.join('、')}` : '';
    const top = `${task.priority ? '，优先' : ''}${task.accounts?.length ? `，测试账号 ${task.accounts.join('、')}` : ''}`;
    return `已添加任务 ${task.id}：${task.title}（角色 ${task.role}，路径 ${task.paths.join('、')}${deps}${top}，验收标准 ${task.acceptance.length} 条）${overlapWarning(task, overlaps)}${ownerWarning(owners)}${withStaffing(await staffing())}`;
  },

  // 设为优先：同角色的 worker 下一个先领它；--off 取消
  async 'task top'({ flags, positional }) {
    const id = requireArg(positional[0], '任务编号', 'ateam task top T5');
    const { task } = await request('POST', '/api/tasks/priority', { id, top: !flags.off });
    if (!task.priority) return `已取消 ${task.id} 的优先，按编号顺序派发。`;
    const waiting = task.dependsOn.length ? `（它依赖 ${task.dependsOn.join('、')}，依赖通过后才会派发）` : '';
    return `已把 ${task.id} 设为优先：${task.role} 角色的 worker 下一个先领它${waiting}。正在做别的任务的 worker 不会被打断。`;
  },

  // 暂停领取：用户要求时才用。卡留在待领取但不派发，--off 恢复
  async 'task hold'({ flags, positional }) {
    const id = requireArg(positional[0], '任务编号', 'ateam task hold T5 "等接口定下来"');
    const { task } = await request('POST', '/api/tasks/hold', { id, on: !flags.off, text: positional[1] ?? '' });
    return task.onHold
      ? `已暂停 ${task.id} 的领取：卡留在待领取，worker 不会领到它（ateam task hold ${task.id} --off 恢复）。`
      : `已恢复 ${task.id} 的领取，按派发顺序派发。`;
  },

  async 'job hold'({ flags, positional }) {
    const id = requireArg(positional[0], '需求编号', 'ateam job hold J5 "先停一下，等用户确认方向"');
    const { job } = await request('POST', '/api/jobs/hold', { id, on: !flags.off, text: positional[1] ?? '' });
    return job.onHold
      ? `已暂停需求 ${job.id} 的领取：它下面待领取的卡（包括之后新加的）都不会派发；正在做的卡不受影响（ateam job hold ${job.id} --off 恢复）。`
      : `已恢复需求 ${job.id} 的领取。`;
  },

  async 'task edit'({ flags, positional }) {
    const id = requireArg(positional[0], '任务编号', 'ateam task edit T3 --desc-file t.md');
    const body = { id };
    if (flags.title !== undefined) body.title = flags.title;
    if (flags.role !== undefined) body.role = flags.role;
    if (flags['desc-file'] !== undefined) body.description = readTextFile(flags['desc-file'], '--desc-file');
    if (flags.accept !== undefined) body.acceptance = flags.accept;
    if (flags.paths !== undefined) body.paths = splitList(flags.paths);
    if (flags.after !== undefined) body.dependsOn = splitList(flags.after);
    if (flags.account !== undefined) body.accounts = splitList(flags.account);
    const { task, overlaps, owners } = await request('POST', '/api/tasks/edit', body);
    const next = task.status === 'held' ? `\n\n下一步：ateam release ${task.id}` : '';
    const told = ['working', 'asking', 'submitted'].includes(task.status) ? `${task.assignee ?? 'worker'} 正拿着这张卡：改动已作为补充说明发给它（当前操作结束或下一次调用 ateam 时收到，提交前一定会看到），不用再 ateam note。` : '';
    return `已修改任务 ${task.id}。${told}${overlapWarning(task, overlaps)}${ownerWarning(owners)}${next}`;
  },

  async dismiss({ flags, positional }) {
    const body = { ids: positional, role: flags.role ?? '', all: !!flags.all, userApproved: !!flags['user-approved'], afterTask: !!flags['after-task'] };
    if (!body.all && !body.role && body.ids.length === 0) {
      fail('请指定要下线的 worker。示例：ateam dismiss frontend-2 ／ ateam dismiss --role frontend ／ ateam dismiss --all');
    }
    const { dismissed } = await request('POST', '/api/dismiss', body);
    if (dismissed.length === 0) return '没有符合条件的在线 worker。';
    const now = dismissed.filter((d) => !d.later);
    const later = dismissed.filter((d) => d.later);
    const lines = [];
    if (later.length) lines.push(`做完手上的任务（通过或作废）后下线，期间不领新任务：${later.map((d) => `${d.id}（${d.later}）`).join('、')}。`);
    if (!now.length) return lines.join('\n');
    lines.push(`已让 ${now.length} 个 worker 下线：${now.map((d) => d.id).join('、')}。`);
    const returned = dismissed.filter((d) => d.returned).map((d) => `${d.returned}（${d.id}）`);
    const submitted = dismissed.filter((d) => d.submitted).map((d) => d.submitted);
    if (returned.length) lines.push(`- 进行中的任务已退回待领取，等同角色的 worker 接手，已有改动保留：${returned.join('、')}`);
    if (submitted.length) lines.push(`- 已提交待 review 的任务照常 review：${submitted.join('、')}（打回的话会交给别人接手）`);
    lines.push('正在等任务的 worker 会马上收到通知；正在写代码的，下一次调用 ateam 命令时收到。');
    return lines.join('\n');
  },

  async reclaim({ positional }) {
    const id = requireArg(positional[0], '任务编号', 'ateam reclaim T3 "原窗口 token 用完了"');
    const { task, agentId } = await request('POST', '/api/reclaim', { id, text: positional[1] ?? '' });
    return `已收回 ${task.id}${agentId ? `（原 worker ${agentId} 已标记掉线）` : ''}，任务退回待领取，同角色（${task.role}）的空闲 worker 会以「接手任务」领走，在已有改动上继续。`;
  },

  async cancel({ positional }) {
    const id = requireArg(positional[0], '任务编号', 'ateam cancel T3 "改由 backend 角色做，见 T12"');
    const { task } = await request('POST', '/api/cancel', { id, text: positional[1] ?? '' });
    // 正在等任务的 worker 马上收到；正在写代码的，下一次调用 ateam 命令（按规则最多约 5 分钟一次）时收到
    const who = task.cancelledWhileHeld
      ? `。${task.assignee} 手上拿着它：等待中的话马上收到作废通知，正在写代码的话下一次调用 ateam 命令时收到（一般几分钟内）。它会停手、不提交，并还原已做的改动`
      : '';
    return `已作废 ${task.id}。它不再派发，也不计入进度和汇报${who}。`;
  },

  async release({ positional }) {
    const id = requireArg(positional[0], '任务编号', 'ateam release T3');
    const { task } = await request('POST', '/api/release', { id });
    return `已把 ${task.id} 放回待领取，打回次数清零。`;
  },

  async watch({ flags }) {
    const timeout = holdSeconds(flags);
    // 一个 leader 管几个项目：--projects a,b 同时监听这些项目（加上当前项目），每条事件前标项目名
    if (flags.projects) {
      const self = { name: projectNameOf(process.cwd()), base: BASE };
      const list = [self, ...splitList(flags.projects).map(projectBase).filter((p) => p.base !== BASE)];
      const once = async (p) => (await request('POST', '/api/watch', {}, timeout, p.base))?.events ?? [];
      if (!flags.follow) {
        const all = await Promise.all(list.map((p) => once(p).then((ev) => ev.map((e) => ({ ...e, text: `[${p.name}] ${e.text}` }))).catch(() => [{ ts: Date.now(), type: 'unreachable', text: `[${p.name}] 服务不可达` }])));
        return formatEvents(all.flat().sort((a, b) => a.ts - b.ts));
      }
      // 各项目各自长轮询；某个项目的服务停了不影响其他项目，恢复后接着收
      await Promise.all(list.map(async (p) => {
        let down = false;
        for (;;) {
          try {
            for (const e of await once(p)) process.stdout.write(`[${p.name}] ${formatEventLine(e)}\n`);
            if (down) { process.stdout.write(`[${p.name}] 服务已恢复\n`); down = false; }
          } catch (err) {
            if (!(err instanceof Unreachable)) throw err;
            if (!down) process.stdout.write(`[${p.name}] 服务不可达，恢复后继续监听\n`);
            down = true;
            await sleep(30000);
          }
        }
      }));
    }
    if (!flags.follow) {
      const data = await request('POST', '/api/watch', {}, timeout);
      return formatEvents(data?.events ?? []);
    }
    for (;;) {
      const data = await request('POST', '/api/watch', {}, timeout);
      for (const e of data?.events ?? []) process.stdout.write(`${formatEventLine(e)}\n`);
    }
  },

  async approve({ positional }) {
    const id = requireArg(positional[0], '任务编号', 'ateam approve T3 "备注"');
    const { task } = await request('POST', '/api/approve', { id, text: positional[1] ?? '' });
    const unbuilt = needsReviewBuild(task) ? `\n注意：${task.id} 通过前没有运行 ateam review build 编译。以后 review 开发卡，先 ateam review build <任务> 编译通过再 approve；还没配编译命令就按项目规则用 ateam review config 配上。` : '';
    return `已通过 ${task.id}。${unbuilt}${withStaffing(await staffing())}`;
  },

  async reject({ positional }) {
    const id = requireArg(positional[0], '任务编号', 'ateam reject T3 "<修改意见>"');
    const text = requireArg(positional[1], '修改意见', `ateam reject ${id} "web/login.js 缺少空密码校验"`);
    const { task } = await request('POST', '/api/reject', { id, text });
    if (task.status === 'held') {
      return `已打回 ${task.id}（第 ${task.rejectCount} 次），任务已转为挂起。请改写任务（ateam task edit ${task.id} ...）后 ateam release ${task.id}，或自己修改后 ateam approve ${task.id}。`;
    }
    const where = task.status === 'working' ? `修改意见将送达 ${task.assignee}` : '原 worker 已掉线，任务退回待领取，修改意见会交给接手的 worker';
    return `已打回 ${task.id}（第 ${task.rejectCount} 次），${where}。`;
  },

  async answer({ flags, positional }) {
    const id = requireArg(positional[0], '任务编号', 'ateam answer T3 "<答复>"');
    const text = requireArg(positional[1], '答复', `ateam answer ${id} "用 ISO 8601 格式"`);
    const { task } = await request('POST', '/api/answer', { id, text, userApproved: !!flags['user-approved'] });
    const where = task.status === 'working' ? `将送达 ${task.assignee}` : '提问者已掉线，答复会交给接手的 worker';
    return `已答复 ${task.id}，${where}。`;
  },

  // 项目规则：每个任务派给 worker 时按角色附上（## ALL 段给所有人，## <角色> 段只给这些角色）。
  // 改规则必须用户同意：先不带 --user-approved 运行，把服务给出的改动说明给用户看
  // 多人协作：看板同步到 ateam/<名字> 分支（见 src/sync.js）
  async sync({ flags, positional }) {
    const sub = positional[0];
    const ago = (t) => (t ? `${Math.max(0, Math.round((Date.now() - t) / 60000))} 分钟前` : '还没有');
    const show = (s) => {
      const lines = [s.enabled ? `看板同步：已开启，名字 ${s.name}，远程 ${s.remote}，分支 ateam/${s.name}` : '看板同步：未开启（ateam sync init 开启）'];
      if (s.enabled) lines.push(`上次推送 ${ago(s.pushedAt)}，上次拉取 ${ago(s.fetchedAt)}${s.error ? `\n同步出错：${s.error}` : ''}`);
      const c = s.code;
      if (c && !c.detached && !c.noUpstream) lines.push(`代码分支 ${c.branch}：${c.ahead ? `领先远程 ${c.ahead} 个提交（未推送）` : '无未推送的提交'}，${c.behind ? `落后远程 ${c.behind} 个提交` : '与远程同步'}${c.autoPush ? '；自动推送已开' : ''}${c.autoPull ? '；自动拉取已开' : ''}${c.error ? `\n${c.error}` : ''}`);
      if (s.tracked) lines.push(`看板文件仍在 git 仓库中被跟踪（${s.tracked} 个文件），同事拉代码后会读到你的看板。再运行一次 ateam sync init 即可停止跟踪（同步成功时自动完成）。`);
      if (s.peers?.length) {
        lines.push('', '同事：');
        for (const p of s.peers) {
          const busy = (p.tasks ?? []).filter((t) => t.status === 'working' || t.status === 'asking');
          const unpushed = (p.tasks ?? []).filter((t) => t.unpushed).map((t) => t.id);
          const state = { busy: '工作中', idle: '在线', offline: '离线', stopped: '已停止' }[p.state];
          lines.push(`- ${p.name}：${state ? `${state}，` : ''}${ago(p.at)}同步${p.away ? '（超过 2 小时未同步，他的卡不再拦派卡）' : ''}${unpushed.length ? `，${unpushed.join('、')} 已通过但未推送` : ''}${p.newer ? '，对方 ateam 版本较新，请升级后查看' : ''}${busy.length ? `，正在做 ${busy.map((t) => `${t.id}${t.overlap.length ? `（和本机 ${t.overlap.join('、')} 路径重叠）` : ''}`).join('、')}` : ''}`);
        }
      } else if (s.enabled) lines.push('', '还没有同事的看板。');
      return lines.join('\n');
    };
    if (!sub) return show((await request('GET', '/api/sync')).sync);
    if (sub === 'off') {
      const s = (await request('POST', '/api/sync', { enabled: false })).sync;
      return `已停止看板同步。远程的 ateam/${s.name || '<名字>'} 分支保留；不需要了可以运行：git push ${s.remote} --delete ateam/${s.name || '<名字>'}`;
    }
    if (sub !== 'init') fail('用法：ateam sync [init [--name <名字>] [--remote origin] | off]');
    const body = { enabled: true };
    if (typeof flags.name === 'string') body.name = flags.name;
    if (typeof flags.remote === 'string') body.remote = flags.remote;
    const r = await request('POST', '/api/sync', body);
    const out = [show(r.sync)];
    if (r.untrack && !r.untrack.nothing) out.push('', `已提交 ${r.untrack.sha}：看板文件（${r.untrack.count} 个）不再随代码提交，本地文件保留；.ateam/.gitignore 已加上这几项。这个提交还没推送，照常推送即可；同事拉到后，其 ateam 会自动开启看板同步。`);
    if (r.untrackError) out.push('', r.untrackError);
    return out.join('\n');
  },

  async rules({ flags, positional }) {
    const sub = positional[0];
    const approved = !!flags['user-approved'];
    if (!sub) {
      const role = flags.role ? String(flags.role).trim() : '';
      const info = await request('GET', `/api/rules${role ? `?role=${encodeURIComponent(role)}` : ''}`);
      let out;
      if (role) {
        out = info.forRole.trim() ? `# ${role} 收到的项目规则\n\n${info.forRole.trim()}` : `${role} 目前收不到任何项目规则。`;
      } else {
        out = info.rules.trim()
          ? `# 项目规则（派发时按角色附上）\n\n${info.rules.trim()}`
          : '还没有项目规则。添加：ateam rules add "提交前先跑一遍编译" [--role <角色>]（需要用户同意），或 ateam rules set --file rules.md';
      }
      if (info.unreceived?.length) out += `\n\n这些段目前没有角色会收到：${info.unreceived.join('、')}（现有角色：${info.roles.join('、') || '无'}）。全员段的小标题只认 ## ALL。`;
      if (info.needsTidy) out += '\n\n规则还没按角色分段，各角色都会收到全部规则；可以向用户提议整理（先给用户看哪条归哪段，用户同意后 ateam rules set --file … --user-approved）。';
      return out;
    }
    if (sub === 'add') {
      const line = requireArg(positional[1], '规则', 'ateam rules add "不写新的测试代码" [--role test]');
      const roles = flags.role ? splitList(flags.role) : [];
      const { section } = await request('POST', '/api/rules/add', { text: line, roles, userApproved: approved });
      return `已加到 ${section} 段。之后派发的${roles.length ? ` ${roles.join('、')} ` : '所有'}任务会带上（ateam rules 查看全部）。`;
    }
    if (sub === 'set') {
      const file = requireArg(flags.file, '规则文件 --file', 'ateam rules set --file rules.md');
      try {
        const { rules } = await request('POST', '/api/rules', { text: readTextFile(file, '--file'), userApproved: approved });
        return rules.trim() ? '已更新项目规则。之后派发的任务按角色带上。' : '已清空项目规则。';
      } catch (err) {
        if (err instanceof ServerError && err.code === 'NEEDS_USER') throw new ServerError(err.code, `${err.message}新内容：${file}`);
        throw err;
      }
    }
    fail('用法：ateam rules [--role <角色>] ／ ateam rules add "<一条规则>" [--role a,b] [--user-approved] ／ ateam rules set --file rules.md [--user-approved]');
  },

  async doctor() {
    const { checks } = await request('GET', '/api/doctor?fresh=1');
    return formatDoctor(checks);
  },

  async status({ flags }) {
    const { state, pending, root, repos, stale } = await request('GET', '/api/state');
    const { lead } = await request('GET', '/api/rules');
    const checks = lead ? `\n\n## leader 规则（项目规则 ## leader 段：review、自己改代码、推送时照做）\n\n${lead}` : '';
    const staff = staffingHint(await staffing());
    return `${formatStatus({ ...state, stale }, pending, flags.job, root, repos, !!flags.all)}${staff ? `\n\n${staff}` : ''}${checks}`;
  },

  // 审卡。审卡 worker：ateam critique --as critic-1 ok T5 T6 ／ issue T5 "<问题和建议>" [--because "和 T12 冲突"]
  // leader：ateam critique done T5 "<改了什么>" ／ dispute T5 "<为什么不改>"（交给用户裁决）
  async critique({ flags, positional }) {
    const [verb, ...rest] = positional;
    if (flags.as) {
      if (verb !== 'ok' && verb !== 'issue') fail(`用法：ateam critique --as ${flags.as} ok T5 [T6 ...] ／ ateam critique --as ${flags.as} issue T5 "<问题和修改建议>" --basis "<依据>" [--because "<重新审的原因>"]`);
      const ids = verb === 'ok' ? rest.filter((x) => /^T\d+$/i.test(x)) : rest.slice(0, 1);
      const text = verb === 'ok' ? rest.filter((x) => !/^T\d+$/i.test(x)).join(' ') : rest[1];
      const { tasks } = await request('POST', '/api/critique', { as: flags.as, ids: ids.map((x) => x.toUpperCase()), verdict: verb, text: text ?? '', because: flags.because ?? '', basis: flags.basis ?? '' });
      const what = verb === 'ok' ? '审卡通过' : '已提交审卡意见，leader 回复后交给用户决定';
      return `${what}：${tasks.map((t) => t.id).join('、')}。继续审下一张；都审完了运行 ateam wait --as ${flags.as}`;
    }
    if (!['agree', 'dispute', 'done'].includes(verb)) fail('用法：ateam critique agree T5 "<打算怎么改>" --basis "<依据>" ／ ateam critique dispute T5 "<为什么不改>" --basis "<依据>" ／ 用户决定后 ateam critique done T5 "<改了什么>"');
    const id = requireArg(rest[0], '任务编号', `ateam critique ${verb} T5 "..."`);
    const { task } = await request('POST', '/api/critique/handle', { id, action: verb, text: rest[1] ?? '', basis: flags.basis ?? '' });
    if (verb === 'done') return `已结案 ${task.id} 的审卡意见。`;
    return `已回复 ${task.id} 的审卡意见，交给用户在看板上决定。先不要改这张卡；用户决定后你会收到 critique_ruling 事件（按什么改），照做后 ateam critique done ${task.id} "<改了什么>"。用户选「不改」就不会有事件。`;
  },

  // 给正在做的 worker 补充说明，它下一次调用 progress / wait / submit 时收到
  async spawn({ flags }) {
    const role = requireArg(flags.role, '角色', 'ateam spawn --role frontend');
    const out = await request('POST', '/api/spawn', { role, name: flags.name });
    const where = { dsh: 'DeepSeek Harness', workbuddy: 'WorkBuddy', claude: 'Claude Code' }[out.platform] ?? out.platform;
    if (out.platform === 'claude') return `已新开终端窗口，在 Claude Code 中发出「${out.text}」。它加入后你的监听会收到 spawn_joined（带编号）；3 分钟内没加入会收到 spawn_timeout，不用自己去查。${out.note ? `\n${out.note}` : ''}`;
    const notice = out.notice ? `${out.notice}\n` : '';
    if (!out.sent) return `${notice}已在 ${where} 中填好「${out.text}」。${out.note ?? ''}发出后它加入时你的监听会收到 spawn_joined；3 分钟内没加入会收到 spawn_timeout。`;
    return `${notice}已在 ${where} 中新开会话${out.sessionId ? `（${out.sessionId}）` : ''}并发出「${out.text}」。它加入后你的监听会收到 spawn_joined（带编号）；3 分钟内没加入会收到 spawn_timeout，不用自己去查。${out.inWorkspace ? '' : '\n注意：DeepSeek Harness 里没有这个项目的工作区，会话不会列在左侧的项目名下面。'}`;
  },

  async message({ flags, positional }) {
    if (!flags.to) fail('缺少 --to <worker 编号>。示例：ateam message --to frontend-1 "<消息>"');
    const text = requireArg(positional[0], '消息', `ateam message --to ${flags.to} "<消息>"`);
    const { agentId, taskId } = await request('POST', '/api/message', { to: flags.to, text });
    return taskId ? `已作为 ${taskId} 的补充说明发给 ${agentId}。` : `已发给 ${agentId}，它的 ateam wait 会收到。`;
  },

  async note({ positional }) {
    const id = requireArg(positional[0], '任务编号', 'ateam note T5 "<补充说明>"');
    const { task } = await request('POST', '/api/note', { id, text: positional[1] ?? '' });
    return `已给 ${task.id} 的 worker（${task.assignee}）留了补充说明。启用了工具后 hook 时，它在当前操作结束后收到；否则在下一次调用 ateam 时收到。提交前一定会看到。`;
  },

  // 全部能审的卡（审卡用；leader 也能看）
  async cards({ flags }) {
    const q = new URLSearchParams();
    if (flags.job) q.set('job', flags.job);
    if (flags.todo) q.set('todo', '1');
    const { cards } = await request('GET', `/api/cards?${q}`);
    return formatCards(cards, { todo: !!flags.todo });
  },

  // 翻看历史需求：默认只列已验收的，--all 列全部；--grep 按关键词查
  async jobs({ flags }) {
    const { state } = await request('GET', '/api/state');
    return formatJobs(state, { filter: flags.all ? 'all' : 'accepted', keyword: flags.grep ?? '' });
  },

  async 'job show'({ positional }) {
    const id = requireArg(positional[0], '需求编号', 'ateam job show J3');
    const { state } = await request('GET', '/api/state');
    const job = state.jobs.find((j) => j.id === id);
    if (!job) fail(`找不到需求 ${id}。用 ateam jobs --all 查看所有需求。`);
    return formatJob(state, job);
  },

  async show({ positional }) {
    const id = requireArg(positional[0], '任务编号', 'ateam show T3');
    const { task, review, leadRules } = await request('GET', `/api/task?id=${encodeURIComponent(id)}&reader=leader`);
    const checks = leadRules ? `## review 时按项目规则（## leader 段）检查\n\n${leadRules}\n\n` : '';
    return `# ${task.id}：${task.title}（需求 ${task.jobId}）\n\n${formatReview(review)}${checks}${formatTask(task)}`;
  },

  async 'demo add'({ flags }) {
    const jobId = requireArg(flags.job, '--job', 'ateam demo add --job J5 --title "协议适配全流程" --script docs/demo/protocol.md');
    const title = requireArg(flags.title, '--title', 'ateam demo add --job J5 --title "协议适配全流程" --script docs/demo/protocol.md');
    const script = requireArg(flags.script, '--script', 'ateam demo add --job J5 --title "协议适配全流程" --script docs/demo/protocol.md');
    const { task } = await request('POST', '/api/demo/add', { jobId, title, script, role: flags.role ?? 'test' });
    return `已创建演播卡 ${task.id}：${task.title}（脚本 ${task.script}，角色 ${task.role}）。告诉用户：先在看板上点「开始预演」，空闲的 ${task.role} worker 会预演一遍并写出操作记录；预演跑完后才能「开始演播」。`;
  },

  async 'demo step'({ flags, positional }) {
    const as = requireAs(flags);
    const m = String(positional[0] ?? '').match(/^(\d+)\/(\d+)$/);
    if (!m) fail(`步数格式是「第几步/总步数」，比如：ateam demo step --as ${as} 3/12 "新建装备"`);
    const text = requireArg(positional[1], '这一步的说明', `ateam demo step --as ${as} 3/12 "新建装备"`);
    const data = await request('POST', '/api/demo/step', { as, n: Number(m[1]), total: Number(m[2]), text, slow: !!flags.slow, timeout: 50 });
    if (data.stopped) return formatWait({ kind: 'demo_stopped', task: data.task }, as);
    if (data.paused) {
      // 用户暂停了：原样再运行这条命令等着（带递增的 --round，免得被平台判成重复命令）
      const round = (Number.parseInt(flags.round ?? '0', 10) || 0) + 1;
      const q = (v) => `"${String(v).replace(/(["\\$`])/g, '\\$1')}"`;
      const again = `ateam demo step --as ${as} ${m[1]}/${m[2]} ${q(text)}${flags.slow ? ' --slow' : ''} --round ${round}`;
      const after = data.task.paused?.afterStep;
      return [
        '# 演播已暂停',
        '',
        `用户暂停了演播（${after ? `第 ${after} 步做完后` : '第一步开始前'}），第 ${m[1]} 步还没开始。**不要操作浏览器、不要截图**，立刻原样运行：`,
        '',
        `  ${again}`,
        '',
        `用户点「继续」后这条命令会直接返回「已记录第 ${m[1]}/${m[2]} 步」，你接着做第 ${m[1]} 步；如果又输出「# 演播已暂停」，就照它给的命令再运行。不要结束、不要向用户汇报。`,
      ].join('\n');
    }
    return `已记录第 ${m[1]}/${m[2]} 步${flags.slow ? '（慢档）' : ''}。继续；全部跑完后运行 ateam demo end --as ${as} "<结果>"。`;
  },

  async 'demo end'({ flags, positional }) {
    const as = requireAs(flags);
    const result = requireArg(positional[0], '结果', `ateam demo end --as ${as} "12 步全部顺利"`);
    const { task } = await request('POST', '/api/demo/end', { as, result, stuck: !!flags.stuck });
    return `已记录 ${task.id} ${flags.stuck ? '停住' : '跑完'}，派发已恢复。现在运行 ateam wait --as ${as}，按收到的收尾说明做。`;
  },

  async 'demo save'({ flags, positional }) {
    const as = requireAs(flags);
    const summary = requireArg(positional[0], '总结', `ateam demo save --as ${as} "写了 12 步的操作记录"`);
    const { task, commit, restored } = await request('POST', '/api/demo/save', { as, summary, noChanges: !!flags['no-changes'] });
    const what = restored ? '预演没跑完，这次写的操作记录不保存，已还原成上一版' : commit ? `操作记录已提交 ${commit}` : '操作记录没有改动';
    return `演播卡 ${task.id} 收尾完成（${what}），已回到待演播。请运行：ateam wait --as ${as}`;
  },

  // review 编译的配置：leader 按项目规则里的编译步骤自己填（看板「设置 → review」里同一份）。不带参数时显示当前配置
  async 'review config'({ flags }) {
    const patch = {};
    if (flags.clear) Object.assign(patch, { reviewBuild: '', reviewDir: '' });
    if (flags.cmd) patch.reviewBuild = flags.cmd.map((c) => String(c).trim()).filter(Boolean).join('\n');
    if (flags.dir !== undefined) patch.reviewDir = String(flags.dir).trim();
    let cfg;
    if (Object.keys(patch).length) cfg = (await request('POST', '/api/settings', patch)).settings;
    else cfg = (await request('GET', '/api/state')).config;
    const cmds = String(cfg.reviewBuild ?? '').split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
    return [
      Object.keys(patch).length ? '已保存，看板「设置 → review」里同步显示。' : '当前的 review 编译配置：',
      '编译命令：', ...(cmds.length ? cmds.map((c) => `  ${c}`) : ['  （未配置）']),
      `编译目录：${cfg.reviewDir || '（系统临时目录）'}`,
      ...(Object.keys(patch).length ? [] : ['', '设置：ateam review config --cmd "[server/] <后端编译命令>" --cmd "[web/] <前端编译命令>" [--dir /path/review-{task}]（--cmd 会整体替换原有命令）']),
    ].join('\n');
  },

  // review 编译：在临时 worktree 里检出这张卡的提交，按设置里的命令逐条编译，报退出码和日志位置，用完删掉 worktree
  async 'review build'({ flags, positional }) {
    const id = requireArg(positional[0], '任务编号', 'ateam review build T12');
    const plan = await request('GET', `/api/review-build/plan?id=${encodeURIComponent(id)}`);
    const log = join(tmpdir(), `ateam-review-${plan.taskId}.log`);
    writeFileSync(log, `# ateam review build ${plan.taskId}\n`);
    const append = (text) => { try { appendFileSync(log, text); } catch {} };
    const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
    // worktree：单仓库放在 dir；多仓库每个仓库放在 dir/<仓库>，命令在 dir 下运行
    const trees = plan.checkouts.map((c) => ({ ...c, repoDir: c.repo ? join(plan.root, c.repo) : plan.root, at: c.repo ? join(plan.dir, c.repo) : plan.dir }));
    const cleanup = () => {
      for (const t of trees) {
        git(t.repoDir, ['worktree', 'remove', '--force', t.at]);
        git(t.repoDir, ['worktree', 'prune']);
      }
    };
    for (const t of trees) {
      // 上次没清掉的同名 worktree 先删；目录存在但不是 worktree 的不动，报错让人看
      if (existsSync(t.at)) {
        const r = git(t.repoDir, ['worktree', 'remove', '--force', t.at]);
        if (r.status !== 0 && existsSync(t.at)) { cleanup(); fail(`${t.at} 已存在且不是这个仓库的 worktree，没有动它。请确认后删掉，或在看板「设置 → review」里换一个「review 编译目录」。`); }
      }
      const r = git(t.repoDir, ['worktree', 'add', '--detach', t.at, t.sha]);
      append(`$ git worktree add --detach ${t.at} ${t.sha}\n${r.stdout ?? ''}${r.stderr ?? ''}\n`);
      if (r.status !== 0) { cleanup(); fail(`建 worktree 失败（${t.repo ? `${t.repo}@` : ''}${t.sha}）：${(r.stderr || r.stdout || '').trim().split('\n').pop()}`); }
    }
    const env = { ...process.env, ATEAM_TASK_ID: plan.taskId, ATEAM_CHANGED_FILES: plan.files.join('\n'), ATEAM_REVIEW_DIR: plan.dir };
    const results = [];
    let failed = null;
    for (const { command } of plan.commands) {
      const started = Date.now();
      append(`\n$ ${command}\n`);
      const r = spawnSync(command, { cwd: plan.dir, env, shell: process.env.SHELL || true, encoding: 'utf8', timeout: plan.timeoutMin * 60000, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
      const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
      append(out);
      const sec = Math.round((Date.now() - started) / 1000);
      const timedOut = r.error?.code === 'ETIMEDOUT' || (r.status === null && r.signal);
      const why = r.status === 0 ? '' : timedOut ? `超过 ${plan.timeoutMin} 分钟未结束` : r.error ? r.error.message : `退出码 ${r.status}`;
      results.push({ command, code: r.status ?? -1, sec, ...(why ? { why } : {}) });
      append(`\n# ${why || '通过'}（${sec} 秒）\n`);
      if (r.status !== 0) { failed = { command, why, tail: out.trimEnd().split(/\r?\n/).slice(-40).join('\n') }; break; }
    }
    if (!flags.keep) cleanup();
    await request('POST', '/api/review-build/record', { id: plan.taskId, ok: !failed, results, log }).catch(() => {});
    const lines = [
      `# review 编译 ${plan.taskId}：${failed ? '未通过' : '通过'}`,
      '',
      `检出：${plan.checkouts.map((c) => `${c.repo ? `${c.repo}@` : ''}${c.sha}`).join('、')} → ${plan.dir}${flags.keep ? '（已保留，用完 git worktree remove）' : '（已删除）'}`,
      ...results.map((r) => `- ${r.code === 0 ? '通过' : '未通过'}：\`${r.command}\`（${r.why || '退出码 0'}，${r.sec} 秒）`),
      ...(plan.skipped.length ? [`- 跳过（这张卡没改到对应路径）：${plan.skipped.map((l) => `\`${l.command}\``).join('、')}`] : []),
      ...(!plan.commands.length ? ['没有要运行的命令：这张卡改的文件不在任何一条命令的路径范围里。'] : []),
      `完整日志：${log}`,
    ];
    if (failed) lines.push('', `输出（最后 40 行）：`, '```', failed.tail || '（没有输出）', '```', '', `编译不过就打回：ateam reject ${plan.taskId} "<把报错和要改的地方写清楚>"。确认是环境问题（不是这张卡的代码）再按情况处理。`);
    return lines.join('\n');
  },

  // leader 自己直接改了代码：登记到需求上（汇报自动列出，之后的测试卡一并测）
  async 'leader-fix'({ flags, positional }) {
    const jobId = requireArg(flags.job, '需求编号 --job', 'ateam leader-fix --job J5 "修正登录页的跳转地址" [--task T12] [--commit a1b2c3d]');
    const text = requireArg(positional[0], '修改说明', `ateam leader-fix --job ${jobId} "修正登录页的跳转地址"`);
    let commit = flags.commit ?? '';
    // 不写 --commit：取当前仓库最新的提交（leader 一般刚提交完就登记）
    if (!commit && !flags['no-commit']) {
      const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' });
      if (r.status === 0) commit = r.stdout.trim();
    }
    const { job, fix } = await request('POST', '/api/leader-fix', { jobId, text, commit, taskId: flags.task ?? '' });
    return `已登记到需求 ${job.id}（共 ${job.leaderFixes.length} 条 leader 直接修改${fix.commit ? `，提交 ${fix.commit}` : ''}）。写汇报时会自动附上「leader 直接修改」一节；这个需求之后派出的测试卡会看到这些改动并一并测试。`;
  },

  async report({ flags }) {
    const jobId = requireArg(flags.job, '需求编号 --job', 'ateam report --job J1 --file report.md');
    const file = requireArg(flags.file, '汇报文件 --file', 'ateam report --job J1 --file report.md');
    const { job } = await request('POST', '/api/report', { jobId, report: readTextFile(file, '--file') });
    return `已提交需求 ${job.id} 的汇报，需求进入待用户验收。请在对话里把汇报告诉用户。`;
  },
};

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  if (typeof flags.as === 'string') CURRENT_AS = flags.as;
  // --project <项目名>：这条命令发给本机另一个项目的服务（leader 管几个项目时不用切目录）
  if (typeof flags.project === 'string' && !process.env.ATEAM_URL) BASE = projectBase(flags.project).base;
  let name = positional.shift();
  if (name === 'help' || flags.help) {
    console.log(USAGE);
    return 0;
  }
  // 只输入 ateam（可带 --port 等参数）就是启动服务
  if (!name) name = 'serve';
  if (name === 'job' || name === 'task' || name === 'demo' || name === 'review') name = `${name} ${positional.shift() ?? ''}`;
  const command = commands[name];
  if (!command) fail(`未知命令：${name.trim()}。\n\n${USAGE}`);
  const out = await command({ flags, positional });
  if (out) console.log(out);
  return 0;
}

main().then(
  (code) => { if (code) process.exitCode = code; },
  (err) => {
    if (err instanceof Unreachable) {
      console.log(`错误：服务不可达（${BASE}），请通知用户。`);
      process.exitCode = 2;
    } else if (err instanceof ServerError) {
      console.log(formatError(err.code, err.message));
      process.exitCode = 1;
    } else if (err instanceof CliError) {
      console.log(`错误：${err.message}`);
      process.exitCode = 1;
    } else {
      console.log(formatError('INTERNAL', err?.message ?? String(err)));
      process.exitCode = 1;
    }
  },
);
