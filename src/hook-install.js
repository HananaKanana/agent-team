// 给 agent 平台装工具后 hook：DSH 走官方桥接包，WorkBuddy 写 settings.json。
// 重复运行是安全的；改动都在 ateam 标记过的条目里，不碰别人的配置。
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WIN = process.platform === 'win32';

const BRIDGE = '@deepseek-ai/dsh-hooks-claude-code';
const PROTOCOL = '@deepseek-ai/dsh-hook-protocol';
const BEGIN = '# ateam hook begin';
const END = '# ateam hook end';
const POST_TOOL = 'hook post-tool';
const PRE_JOB_OUTPUT = 'hook pre-job-output';
const PRE_BROWSER = 'hook pre-browser';
// 可能抢焦点的工具：跑 shell 命令的（dsh-cdp 经 curl 调用），和 WorkBuddy 的浏览器工具（可能包在 DeferExecuteTool 里）
const BROWSER_TOOLS = '^(bash|Bash|shell|Shell|DeferExecuteTool|mcp__browser__.*)$';
// 读后台输出的工具：DSH 是 job_output，WorkBuddy 是 TaskOutput
const JOB_OUTPUT_TOOLS = '^(job_output|TaskOutput)$';
const MANUAL = '文档：agent-team 仓库的 docs/worker-hook-setup.md。';

// ateam 自带的 DSH 插件：让 ateam spawn 能在 DSH 里新开 worker 会话
const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), '..', 'dsh-plugin', 'index.js');

const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');

// 写真实路径：从 npm link 的软链（~/.npm-global/bin/ateam 之类）启动时，argv[1] 是软链，
// 装了安装包后软链会被删掉，hook 就找不到程序了
function hookCommand(sub) {
  let script = process.argv[1];
  try { script = realpathSync(script); } catch {}
  // Windows 上 hook 可能由 cmd 也可能由 PowerShell 执行：PowerShell 把带引号的路径当成字符串而不是命令，
  // 所以路径里没有空格时不加引号（安装目录 %LOCALAPPDATA%\Programs\ateam 一般没有空格），两边都能运行
  if (WIN && !/\s/.test(process.execPath + script)) return `${process.execPath} ${script} ${sub}`;
  return `"${process.execPath}" "${script}" ${sub}`;
}

function dshHooks() {
  return {
    PostToolUse: [{ hooks: [{ type: 'command', command: hookCommand(POST_TOOL), timeout: 5 }] }],
    PreToolUse: [
      { matcher: JOB_OUTPUT_TOOLS, hooks: [{ type: 'command', command: hookCommand(PRE_JOB_OUTPUT), timeout: 5 }] },
      { matcher: BROWSER_TOOLS, hooks: [{ type: 'command', command: hookCommand(PRE_BROWSER), timeout: 5 }] },
    ],
  };
}

// WorkBuddy 把非 0 退出当成拦截，node 路径随它升级失效时不能影响 worker，所以兜底成功退出。
// Windows 上 hook 命令不一定经过 sh（可能是 cmd 或 PowerShell），不加 sh 的写法；hook 子命令自己总是成功退出
function workbuddyHooks() {
  const safe = (sub) => [{ type: 'command', command: WIN ? hookCommand(sub) : `${hookCommand(sub)} 2>/dev/null || true`, timeout: 5 }];
  return {
    PostToolUse: [{ hooks: safe(POST_TOOL) }],
    PreToolUse: [
      { matcher: JOB_OUTPUT_TOOLS, hooks: safe(PRE_JOB_OUTPUT) },
      { matcher: BROWSER_TOOLS, hooks: safe(PRE_BROWSER) },
    ],
  };
}

// Claude Code 启动的 worker：hook 只经 --settings 给这个会话，不写全局或项目设置（leader 也是 Claude Code、在同一个目录里）。
// 读后台输出的工具是 BashOutput / TaskOutput，浏览器是 Claude in Chrome
export function claudeWorkerSettings() {
  const hooks = workbuddyHooks();
  hooks.PreToolUse = [
    { ...hooks.PreToolUse[0], matcher: '^(BashOutput|TaskOutput)$' },
    { ...hooks.PreToolUse[1], matcher: '^(Bash|mcp__claude-in-chrome__.*)$' },
  ];
  // ateam 命令和读写文件不用每次确认；其他命令照常在终端里问用户
  return { hooks, permissions: { allow: ['Bash(ateam:*)', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Skill'] } };
}

function isOurEntry(entry) {
  return (entry?.hooks ?? []).some((h) => / hook (post-tool|pre-job-output|pre-browser)\b/.test(String(h?.command ?? '')));
}

function dshProfileDir(flags) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  const profile = flags.profile || process.env.DSH_PROFILE || 'desktop';
  const dir = join(home, 'profiles', profile);
  if (!existsSync(join(dir, 'cordis.yml'))) throw new Error(`找不到 DeepSeek Harness 配置目录：${dir}。用 --profile 指定 profile。`);
  return dir;
}

// Electron 的 app.asar：开头是头部长度，接着一段 JSON 目录，文件内容在头部之后。只取 package.json 的 version
function asarVersion(file) {
  try {
    const buf = readFileSync(file);
    const json = JSON.parse(buf.subarray(16, 16 + buf.readUInt32LE(12)).toString('utf8'));
    const entry = json.files?.['package.json'];
    if (!entry) return null;
    const start = 8 + buf.readUInt32LE(4) + Number(entry.offset);
    const version = JSON.parse(buf.subarray(start, start + entry.size).toString('utf8')).version;
    return /^\d+\.\d+\.\d+/.test(version ?? '') ? version : null;
  } catch {
    return null;
  }
}

function dshVersion(flags) {
  if (flags['dsh-version']) return flags['dsh-version'];
  if (process.platform === 'darwin') {
    try {
      return execFileSync('defaults', ['read', '/Applications/DeepSeek Harness.app/Contents/Info', 'CFBundleShortVersionString'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {}
  }
  if (WIN) {
    // exe 的「产品版本」是四段数字（0.2.2.0），丢了 -rc.5 这样的后缀，桥接包要的是完整版本：
    // 读安装目录 resources\app.asar 里 package.json 的 version。先找正在运行的主程序，再看常见安装位置
    const dirs = [];
    try {
      const exe = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        "Get-Process | Where-Object { $_.ProcessName -like 'DeepSeek*' -and $_.Path } | Select-Object -First 1 -ExpandProperty Path"],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 20000 }).trim();
      if (exe) dirs.push(dirname(exe));
    } catch {}
    for (const base of [join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs'), process.env.ProgramFiles].filter(Boolean)) {
      try { for (const n of readdirSync(base)) if (/deepseek/i.test(n)) dirs.push(join(base, n)); } catch {}
    }
    for (const d of dirs) {
      const v = asarVersion(join(d, 'resources', 'app.asar'));
      if (v) return v;
    }
  }
  throw new Error(`无法读取 DeepSeek Harness 版本${WIN ? '（Windows 上要先打开 DeepSeek Harness）' : ''}。在应用的「关于」里查看，然后用 --dsh-version <版本号> 重新运行。`);
}

// Windows 上命令的报错可能是系统代码页（中文系统是 GBK）而不是 UTF-8：不是合法 UTF-8 就按 GBK 解
function decodeOutput(buf) {
  if (!buf) return '';
  if (typeof buf === 'string') return buf;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch {}
  try { return new TextDecoder('gbk').decode(buf); } catch { return buf.toString('utf8'); }
}

// DSH 自带的 pnpm（bin/pnpm.cjs）。Mac 上在 ~/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm；
// 别的平台、别的版本位置可能不同：在 DSH 的运行时目录和安装目录里往下找几层
function bundledPnpm() {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  const known = join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs');
  if (existsSync(known)) return known;
  const roots = [join(dshHome, 'dsh-runtimes')];
  if (WIN) {
    const programs = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs');
    try { for (const n of readdirSync(programs)) if (/deepseek|dsh/i.test(n)) roots.push(join(programs, n)); } catch {}
    for (const pf of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)) {
      try { for (const n of readdirSync(pf)) if (/deepseek|dsh/i.test(n)) roots.push(join(pf, n)); } catch {}
    }
  }
  const search = (dir, depth) => {
    const hit = join(dir, 'pnpm', 'bin', 'pnpm.cjs');
    if (existsSync(hit)) return hit;
    if (depth <= 0) return null;
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const found = search(join(dir, e.name), depth - 1);
      if (found) return found;
    }
    return null;
  };
  for (const root of roots) {
    const found = search(root, 6);
    if (found) return found;
  }
  return null;
}

// 优先用 DSH 自带的 pnpm，用户机器上不一定装了
function pnpmAdd(dir, packages) {
  const bundled = bundledPnpm();
  // Windows 上系统装的 pnpm 是 pnpm.cmd，要经过 cmd.exe 运行
  const [file, ...args] = bundled ? [process.execPath, bundled] : WIN ? ['cmd.exe', '/d', '/c', 'pnpm'] : ['pnpm'];
  try {
    execFileSync(file, [...args, 'add', '-w', ...packages], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (err) {
    // pnpm 把错误原因写在 stdout，只看 stderr 会什么都看不到
    const output = `${decodeOutput(err.stdout)}\n${decodeOutput(err.stderr)}`.trim().split(/\r?\n/).filter((l) => l.trim()).slice(-15).join('\n');
    const hint = bundled ? '' : `\n没有找到 DeepSeek Harness 自带的 pnpm，本机也没有安装 pnpm。可以先安装 pnpm（npm install -g pnpm），或把 DeepSeek Harness 安装目录里 pnpm.cjs 的位置告诉维护者。`;
    throw new Error(`在 ${dir} 安装 hook 桥接包失败（${packages.join(' ')}）。pnpm 输出：\n${output || '（无输出）'}${hint}`);
  }
}

function stripBlock(text, begin, end) {
  const start = text.indexOf(begin);
  const stop = text.indexOf(end);
  if (start < 0 || stop < start) return text;
  return text.slice(0, start).trimEnd() + '\n' + text.slice(stop + end.length).replace(/^\n+/, '');
}

function stripPatchBlock(text) {
  return stripBlock(text, BEGIN, END);
}

function installDsh(flags) {
  // 插件文件不在时不能写配置：哈希会变成空内容的哈希，DSH 加载不到插件，按角色启动 worker 全部失败
  if (!existsSync(LAUNCHER)) throw new Error(`找不到 ateam 的启动插件 ${LAUNCHER}，ateam 安装不完整。请重新安装 ateam（或在源码仓库中运行）。`);
  const dir = dshProfileDir(flags);
  const version = dshVersion(flags);
  const patchFile = join(dir, 'cordis.patch.yml');
  // 配置内容变了就换文件名：DSH 只在 patch 变化时重新加载，文件名写在 patch 里
  const configFile = join(dir, 'ateam-hooks-4.json');
  const installed = JSON.parse(read(join(dir, 'package.json')) || '{}').dependencies?.[BRIDGE];
  const patch = read(patchFile);
  const config = JSON.stringify({ hooks: dshHooks() }, null, 2) + '\n';
  // 新插件必须放在 insert 里：只有 id 的条目是改已有的行，匹配不到会被 DSH 跳过。
  // 启动插件的 id 和地址都带上代码的哈希：DSH 会缓存已加载的模块，代码变了要换个新行才会重新加载
  const hash = createHash('sha256').update(read(LAUNCHER)).digest('hex').slice(0, 8);
  const launcher = `    - id: ateam-launcher-${hash}\n      name: '${pathToFileURL(LAUNCHER).href}?v=${hash}'\n`;
  const block = `${BEGIN}\n- insert:\n    - id: ateam-hooks\n      name: '${BRIDGE}'\n      config:\n        configPath: ${JSON.stringify(configFile)}\n${launcher}${END}\n`;
  if (installed === version && patch.includes(block) && read(configFile) === config) {
    return `hook 已安装（DeepSeek Harness ${version}），不需要操作。`;
  }
  // 版本必须和 DSH 完全一致（桥接包的 peer 依赖锁定了版本）
  if (installed !== version) pnpmAdd(dir, [`${BRIDGE}@${version}`, `${PROTOCOL}@${version}`]);
  writeFileSync(configFile, config);
  // 旧版本的配置文件 patch 里已经不引用了，顺手删掉
  for (const f of readdirSync(dir)) if (/^ateam-hooks(-\d+)?\.json$/.test(f) && join(dir, f) !== configFile) rmSync(join(dir, f), { force: true });
  if (!patch.includes(block)) {
    // 备份只留第一次的，它才是 ateam 动手之前的样子
    if (patch && !existsSync(`${patchFile}.bak.ateam`)) copyFileSync(patchFile, `${patchFile}.bak.ateam`);
    // 原地写（writeFileSync 不换文件）：换成新文件的话，DSH 监视的还是旧文件，感知不到修改
    writeFileSync(patchFile, `${stripPatchBlock(stripBlock(patch, '# ateam launcher begin', '# ateam launcher end')).trimEnd()}\n${block}`);
  }
  return `hook 和启动插件已写入 DeepSeek Harness 配置（${dir}），通常几十秒内自动生效，不用重启。如果一直不生效，由用户在菜单中点击「Restart App and Host」，这会打断所有会话，不要自己重启。${MANUAL}`;
}

function workbuddySettingsFile() {
  const candidates = [join(homedir(), '.workbuddy', 'settings.json'), join(homedir(), '.codebuddy', 'settings.json')];
  const file = candidates.find(existsSync);
  if (!file) throw new Error(`找不到 WorkBuddy 配置文件（${candidates.join('、')}）。请先启动一次 WorkBuddy。`);
  return file;
}

function readSettings(file) {
  try {
    return JSON.parse(read(file));
  } catch {
    throw new Error(`${file} 不是合法的 JSON，没有修改。`);
  }
}

function installWorkbuddy() {
  const file = workbuddySettingsFile();
  const settings = readSettings(file);
  const wanted = workbuddyHooks();
  const hasEntries = (event) => wanted[event].every((w) => (settings.hooks?.[event] ?? []).some((e) => isOurEntry(e) && e.hooks[0].command === w.hooks[0].command && e.matcher === w.matcher));
  if (hasEntries('PostToolUse') && hasEntries('PreToolUse')) return `hook 已安装（${file}），不需要操作。`;
  const ours = (settings.hooks?.PostToolUse ?? []).some(isOurEntry);
  copyFileSync(file, `${file}.bak.ateam`);
  settings.hooks = { ...settings.hooks };
  for (const event of Object.keys(wanted)) {
    settings.hooks[event] = [...(settings.hooks[event] ?? []).filter((e) => !isOurEntry(e)), ...wanted[event]];
  }
  writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  if (ours) return `hook 已安装（${file}），配置已更新，不需要操作。`;
  return `hook 已写入 ${file}，重启会话或在 /hooks 面板确认后生效。${MANUAL}`;
}

function uninstallDsh(flags) {
  const dir = dshProfileDir(flags);
  const patchFile = join(dir, 'cordis.patch.yml');
  const patch = read(patchFile);
  if (!patch.includes(BEGIN)) return 'DeepSeek Harness 上没有安装 ateam 的 hook。';
  writeFileSync(patchFile, stripPatchBlock(patch));
  return '已从 DeepSeek Harness 配置中移除 hook，通常几十秒内自动生效。补充说明回到下一次调用 ateam 时送达。';
}

function uninstallWorkbuddy() {
  const file = workbuddySettingsFile();
  const settings = readSettings(file);
  if (!(settings.hooks?.PostToolUse ?? []).some(isOurEntry) && !(settings.hooks?.PreToolUse ?? []).some(isOurEntry)) return 'WorkBuddy 上没有安装 ateam 的 hook。';
  for (const event of ['PostToolUse', 'PreToolUse']) {
    if (settings.hooks[event]) settings.hooks[event] = settings.hooks[event].filter((e) => !isOurEntry(e));
  }
  writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  return `已从 ${file} 移除 hook，重启会话后生效。`;
}

function platformOf(flags) {
  const platform = flags.platform || (process.env.DSH_PROFILE || process.env.DSH_WEB_URL ? 'dsh' : '');
  if (platform === 'dsh' || platform === 'workbuddy') return platform;
  throw new Error(platform
    ? `不支持自动安装 ${platform}。支持 Claude Code 格式 PostToolUse hook 的平台可以手工配置。${MANUAL}`
    : `认不出当前平台，用 --platform dsh 或 --platform workbuddy 指定。其他平台可以手工配置。${MANUAL}`);
}

// 测试浏览器：在 DSH 配置里给 dsh-cdp 写上 dataDir（测试专用 Chrome 的目录，必须是绝对路径）。
// 已有 dsh-cdp 条目就只改它的 dataDir，其余设置不动；没有就在末尾追加一条
export function configureCdp(flags = {}) {
  const dir = dshProfileDir(flags);
  const patchFile = join(dir, 'cordis.patch.yml');
  const dataDir = join(homedir(), '.chrome-agent');
  const patch = read(patchFile);
  const lines = patch.split('\n');
  const start = lines.findIndex((l) => /^- id:\s*['"]?dsh-cdp['"]?\s*$/.test(l));
  let next;
  if (start < 0) {
    next = `${patch.trimEnd()}${patch.trim() ? '\n' : ''}- id: dsh-cdp\n  name: '@dougen/dsh-cdp'\n  config:\n    dataDir: ${dataDir}\n`;
  } else {
    let end = start + 1;
    while (end < lines.length && !/^\S/.test(lines[end])) end++;
    const entry = lines.slice(start, end);
    const at = entry.findIndex((l) => /^\s+dataDir:/.test(l));
    const config = entry.findIndex((l) => /^  config:\s*$/.test(l));
    if (at >= 0) entry[at] = `${entry[at].match(/^\s+/)[0]}dataDir: ${dataDir}`;
    else if (config >= 0) entry.splice(config + 1, 0, `    dataDir: ${dataDir}`);
    else {
      // 条目末尾可能有空行，config 插在最后一行内容后面
      let last = entry.length;
      while (last > 1 && !entry[last - 1].trim()) last--;
      entry.splice(last, 0, '  config:', `    dataDir: ${dataDir}`);
    }
    next = [...lines.slice(0, start), ...entry, ...lines.slice(end)].join('\n');
  }
  if (next === patch) return `「${flags.profile || 'desktop'}」已配置，不需要操作。`;
  if (patch && !existsSync(`${patchFile}.bak.ateam`)) copyFileSync(patchFile, `${patchFile}.bak.ateam`);
  writeFileSync(patchFile, next);
  return `已在 ${patchFile} 中为 dsh-cdp 写入 dataDir: ${dataDir}。需在 DeepSeek Harness 菜单中点击「Restart App and Host」重启后生效，这会打断所有会话，请在 worker 空闲时操作。`;
}

export function installHook(flags) {
  return platformOf(flags) === 'dsh' ? installDsh(flags) : installWorkbuddy();
}

export function uninstallHook(flags) {
  return platformOf(flags) === 'dsh' ? uninstallDsh(flags) : uninstallWorkbuddy();
}
