// 在 agent 平台里新开一个 worker 会话并发出开场提示词。
// - DeepSeek Harness：通过 ateam 自带的 DSH 插件（dsh-plugin/），它只接受带密钥的本机请求
// - WorkBuddy：它的任务链接只把提示词和工作目录填进输入框、不发送（有意的安全设计），
//   所以填好后再由 ateam 点发送按钮（Mac 用 workbuddy-send.jxa.js，Windows 模拟按一次回车）。Mac 上要求
//   运行 ateam serve 的程序（ateam 或终端）有「辅助功能」权限，没有权限时停在「已填好」，请用户自己发送
// - Claude Code：新开一个终端窗口运行 claude，提示词直接带在命令里。ateam 的 hook 经 --settings 只给这个会话
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestAccessibility } from './accessibility.js';
import { AteamError } from './errors.js';
import { ensureGitignore } from './git.js';
import { claudeWorkerSettings } from './hook-install.js';

export const PLATFORM_LABEL = { dsh: 'DeepSeek Harness', workbuddy: 'WorkBuddy', claude: 'Claude Code' };

const TOKEN = /^[A-Za-z0-9_-]{1,40}$/;
const NOT_INSTALLED = 'DeepSeek Harness 上还没有安装 ateam 的启动插件。请在终端运行 ateam hook install --platform dsh（看板「管理 → 安装」第 ③ 步）。';

function launchKey() {
  try {
    return readFileSync(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'ateam-launch.key'), 'utf8').trim();
  } catch {
    throw new AteamError('BAD_STATE', NOT_INSTALLED);
  }
}

const WIN = process.platform === 'win32';

// Windows：netstat 列出监听中的本机端口和进程号，tasklist 找出 DeepSeek Harness 的进程
function dshPortsWin() {
  let net = '', tasks = '';
  try {
    net = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    tasks = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  } catch {}
  const pids = new Set();
  for (const line of tasks.split(/\r?\n/)) {
    const m = line.match(/^"([^"]+)","(\d+)"/);
    if (m && /deepseek|dsh/i.test(m[1])) pids.add(m[2]);
  }
  const ports = [];
  for (const line of net.split(/\r?\n/)) {
    // 监听中的行对端是 0.0.0.0:0 / [::]:0；状态那一列在中文系统上可能是本地化的文字，不看它
    const m = line.trim().match(/^TCP\s+(?:127\.0\.0\.1|\[::1\]):(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)$/i);
    if (m && pids.has(m[2])) ports.push(Number(m[1]));
  }
  return [...new Set(ports)];
}

// DSH 的本机服务端口每次启动都不同：从正在监听的端口里找
function dshPorts() {
  if (WIN) return dshPortsWin();
  let out = '';
  try {
    out = execFileSync('lsof', ['-nP', '-a', '-c', 'DeepSeek', '-iTCP', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {}
  return [...new Set([...out.matchAll(/^n(?:127\.0\.0\.1|\[::1\]|localhost):(\d+)$/gm)].map((m) => Number(m[1])))];
}

async function findLauncher(key) {
  const ports = dshPorts();
  if (!ports.length) throw new AteamError('BAD_STATE', 'DeepSeek Harness 没有在运行。请先打开 DeepSeek Harness。');
  for (const port of ports) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/ateam-launch`, { headers: { 'x-ateam-key': key }, signal: AbortSignal.timeout(1500) });
      // 只有插件自己回的 401 才是密钥不对；插件没加载时 DSH 本身也回 401（unauthorized），按「没装上」处理
      if (res.status === 401) {
        const body = await res.json().catch(() => null);
        if (body?.message === 'missing or wrong key') throw new AteamError('BAD_STATE', '启动插件的密钥不匹配。请在终端重新运行 ateam hook install --platform dsh。');
        continue;
      }
      if (res.ok && (await res.json()).ready) return port;
    } catch (err) {
      if (err instanceof AteamError) throw err;
    }
  }
  throw new AteamError('BAD_STATE', `DeepSeek Harness 里的 ateam 启动插件没有响应：可能还没安装（刚安装的话等几十秒再试），也可能是 DeepSeek Harness 升级后插件需要更新。请把 ateam 升级到最新版，再在终端运行 ateam hook install --platform dsh（看板「管理 → 安装」第 ③ 步）。`);
}

const WORKBUDDY_ID = 'com.tencent.workbuddy.mac';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function workbuddyRunning() {
  try {
    execFileSync('pgrep', ['-f', '/Applications/WorkBuddy.app/Contents/MacOS/'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const WORKBUDDY_SEND = join(dirname(fileURLToPath(import.meta.url)), 'workbuddy-send.jxa.js');
const WORKBUDDY_WHY = {
  denied: '缺少「辅助功能」权限',
  'not-running': 'WorkBuddy 没有在运行',
  'not-filled': '没有等到提示词填入输入框',
  'no-cwd': '工作目录没有切换到本项目，请先核对',
  'no-button': '没有找到发送按钮，可能是 WorkBuddy 的界面有变化',
  'not-cleared': '点击发送后提示词仍在输入框中',
};

// Windows：打开 workbuddy:// 链接（系统按协议交给 WorkBuddy），填好提示词和工作目录后模拟按一次回车
function openLinkWin(link) {
  execFileSync('rundll32', ['url.dll,FileProtocolHandler', link], { stdio: 'ignore', windowsHide: true });
}
function workbuddyRunningWin() {
  try {
    return /workbuddy/i.test(execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }));
  } catch { return false; }
}

async function spawnWorkbuddyWin(root, text) {
  // 冷启动时送到的链接会被丢掉：没在运行就先用不带参数的链接把它打开，等它就绪
  if (!workbuddyRunningWin()) {
    try { openLinkWin('workbuddy://'); } catch { throw new AteamError('BAD_STATE', '没有找到 WorkBuddy，请先安装并登录。'); }
    for (let i = 0; i < 30 && !workbuddyRunningWin(); i++) await sleep(500);
    await sleep(6000);
  }
  openLinkWin(`workbuddy://task?${new URLSearchParams({ action: 'start', prompt: text, cwd: root })}`);
  await sleep(2500);
  return pressEnterInWorkbuddyWin();
}

// 和 Mac 一样：只在 WorkBuddy 确实是前台窗口时按回车，免得按到别的窗口里。
// PowerShell 读前台窗口所属的进程名，是 WorkBuddy 就用 SendKeys 发一次回车（Windows 不需要额外授权）
const ENTER_PS = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class AteamFg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
"@
$pid0 = 0
[void][AteamFg]::GetWindowThreadProcessId([AteamFg]::GetForegroundWindow(), [ref]$pid0)
$name = (Get-Process -Id $pid0 -ErrorAction SilentlyContinue).ProcessName
if ($name -notmatch 'workbuddy') { Write-Output "front:$name"; exit 0 }
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
Write-Output 'sent'
`;

function pressEnterInWorkbuddyWin() {
  try {
    // 多行脚本、带引号：用 -EncodedCommand（UTF-16LE 的 Base64）传，免得命令行转义出错
    const encoded = Buffer.from(ENTER_PS, 'utf16le').toString('base64');
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 20000 }).trim();
    if (out.endsWith('sent')) return { sent: true };
    return { sent: false, reason: 'WorkBuddy 没有切到最前面' };
  } catch {
    return { sent: false, reason: '模拟按键失败' };
  }
}

// 没有权限时替用户打开授权页。leader 会连着自动启动几个 worker，10 分钟内只打开一次
let axAskedAt = 0;
async function askAccessibility() {
  if (Date.now() - axAskedAt < 10 * 60 * 1000) return null;
  axAskedAt = Date.now();
  return requestAccessibility();
}

async function spawnWorkbuddy(root, text) {
  if (WIN) return spawnWorkbuddyWin(root, text);
  if (process.platform !== 'darwin') throw new AteamError('INVALID', '在 WorkBuddy 中自动启动 worker 目前只支持 macOS 和 Windows。');
  // 冷启动时送到的链接会被丢掉：先把 WorkBuddy 打开，等它就绪
  if (!workbuddyRunning()) {
    try {
      execFileSync('open', ['-b', WORKBUDDY_ID], { stdio: 'ignore' });
    } catch {
      throw new AteamError('BAD_STATE', '没有找到 WorkBuddy，请先安装并登录。');
    }
    for (let i = 0; i < 30 && !workbuddyRunning(); i++) await sleep(500);
    await sleep(6000);
  }
  const link = `workbuddy://task?${new URLSearchParams({ action: 'start', prompt: text, cwd: root })}`;
  // 最长等十几秒，不能用同步调用：会卡住整个服务
  const out = await new Promise((done) => {
    execFile('osascript', ['-l', 'JavaScript', WORKBUDDY_SEND, link, text, basename(root)], { encoding: 'utf8', timeout: 40000 }, (_err, stdout) => {
      try { done(JSON.parse(stdout)); } catch { done({ sent: false }); }
    });
  });
  if (out.sent) return { sent: true };
  const ax = out.why === 'denied' ? await askAccessibility() : null;
  return { sent: false, denied: out.why === 'denied', app: ax?.name ?? 'ateam', reason: WORKBUDDY_WHY[out.why] ?? '自动发送失败' };
}

// 找 claude 命令，返回绝对路径（找不到返回 null）。ateam serve 常由菜单栏程序启动，自己的 PATH 不全；
// 用户往往只在 ~/.zshrc 里把 ~/.local/bin 加进 PATH，非交互的登录 shell 读不到，所以先看常见的安装位置，再用交互式 shell 找
function findClaude() {
  const home = homedir();
  const known = WIN
    ? [join(home, '.local', 'bin', 'claude.exe'), join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm', 'claude.cmd')]
    : [join(home, '.local', 'bin', 'claude'), join(home, '.claude', 'local', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
  const hit = known.find((f) => existsSync(f));
  if (hit) return hit;
  try {
    if (WIN) return execFileSync('where', ['claude'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000 }).split(/\r?\n/).map((l) => l.trim()).find(Boolean) || null;
    const out = execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', 'command -v claude'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 });
    return out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('/')).pop() || null;
  } catch {
    return null;
  }
}
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// browser：界面设计、测试卡用「平台自带」浏览器时加 --chrome（Claude in Chrome）
function spawnClaude(claude, root, text, role, browser) {
  ensureGitignore(root);
  const dir = join(root, '.ateam');
  mkdirSync(dir, { recursive: true });
  const settings = join(dir, 'claude-worker.json');
  writeFileSync(settings, JSON.stringify(claudeWorkerSettings(), null, 2) + '\n');
  const chrome = browser ? ' --chrome' : '';
  if (WIN) {
    // 路径里不会有双引号；chcp 65001 让窗口里的中文正常显示
    const cmd = `start "ateam ${role}" /D "${root}" cmd /k "chcp 65001 >nul & "${claude}" --settings "${settings}"${chrome} "${text}""`;
    execFileSync('cmd', ['/d', '/s', '/c', `"${cmd}"`], { stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
    return;
  }
  if (process.platform !== 'darwin') throw new AteamError('INVALID', '在 Claude Code 中自动启动 worker 目前只支持 macOS 和 Windows。');
  const command = `cd ${shq(root)} && ${shq(claude)} --settings ${shq(settings)}${chrome} ${shq(text)}`;
  try {
    execFileSync('osascript', ['-e', 'on run argv', '-e', 'tell application "Terminal"', '-e', 'activate', '-e', 'do script (item 1 of argv)', '-e', 'end tell', '-e', 'end run', command],
      { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 20000 });
  } catch (err) {
    const denied = /-1743|not allowed|不允许/i.test(String(err.stderr ?? err.message));
    throw new AteamError('BAD_STATE', denied
      ? '没有权限控制「终端」。请在「系统设置 → 隐私与安全性 → 自动化」中允许运行 ateam serve 的程序控制「终端」，然后重试。'
      : `没能打开终端窗口：${String(err.stderr || err.message).trim()}`);
  }
}

// platform：dsh / workbuddy / claude。fallback：选 Claude Code 但本机没装时改用的平台（按设置自动走时给；用户当场选的不给，直接报错）
export async function spawnWorker({ root, role, name, platform = 'dsh', fallback = null, browser = false }) {
  if (!PLATFORM_LABEL[platform]) throw new AteamError('INVALID', `不支持在 ${platform} 中自动启动 worker。`);
  role = String(role ?? '').trim();
  name = name ? String(name).trim() : undefined;
  if (!TOKEN.test(role)) throw new AteamError('INVALID', '角色只能包含字母、数字、- 和 _，比如 frontend。');
  if (name !== undefined && !TOKEN.test(name)) throw new AteamError('INVALID', '名字只能包含字母、数字、- 和 _。');
  let notice;
  if (platform === 'claude') {
    const claude = findClaude();
    if (claude) {
      const text = `使用 ateam-worker skill，角色 ${role}${name ? `，名字 ${name}` : ''}`;
      spawnClaude(claude, root, text, role, browser);
      return { platform, sessionId: null, inWorkspace: true, text, sent: true };
    }
    if (!fallback) throw new AteamError('BAD_STATE', '没有找到 Claude Code（claude 命令）。请先安装 Claude Code，或改用其他平台启动。');
    notice = `没有找到 Claude Code（claude 命令），已改用 ${PLATFORM_LABEL[fallback]}。`;
    platform = fallback;
    console.log(`启动 ${role} worker：${notice}`);
  }
  const out = await spawnOther({ root, role, name, platform });
  return notice ? { ...out, notice } : out;
}

async function spawnOther({ root, role, name, platform }) {
  if (platform === 'workbuddy') {
    const text = `使用 ateam-worker skill，角色 ${role}${name ? `，名字 ${name}` : ''}`;
    const { sent, reason, denied, app } = await spawnWorkbuddy(root, text);
    return { platform, sessionId: null, inWorkspace: true, text, sent, ...(sent ? {} : { note: WIN ? `提示词和工作目录已填入 WorkBuddy 的输入框，但没有自动发送（${reason}）。请在 WorkBuddy 中按回车发送。` : `提示词和工作目录已填入 WorkBuddy 的输入框，但没有自动发送（${reason}）。请在 WorkBuddy 中点击发送。${denied ? `要自动发送，请在系统设置的「隐私与安全性 → 辅助功能」中打开 ${app} 的开关，只需设置一次。` : ''}` }) };
  }
  const key = launchKey();
  const port = await findLauncher(key);
  const res = await fetch(`http://127.0.0.1:${port}/api/ateam-launch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ateam-key': key },
    body: JSON.stringify({ cwd: root, role, ...(name ? { name } : {}) }),
    signal: AbortSignal.timeout(40_000),
  });
  const out = await res.json().catch(() => ({}));
  if (!out.ok) throw new AteamError('BAD_STATE', `DeepSeek Harness 没能开出会话：${out.message ?? res.status}`);
  return { platform, sessionId: out.sessionId, inWorkspace: !!out.workspaceId, text: out.text, sent: true };
}
