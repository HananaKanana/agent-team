// 服务端执行 git。全部用 execFile，不经过 shell。
//
// 支持两种布局：
// - 单仓库：项目目录本身在一个 git 仓库里（最常见）。
// - 多仓库：项目目录不是仓库，但下面一层有若干仓库，比如 myapp/ 下的 web/、api/。
// 任务路径都相对于项目目录写；提交时按路径找到它所属的仓库，在那个仓库里提交。
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';

// 真实路径。Windows 上用 native：会把短文件名（C:\Users\ADMINI~1）展开成长文件名、盘符和大小写也和磁盘一致，
// 和 git rev-parse --show-toplevel 报的路径才对得上；JS 版不展开短文件名，算相对路径会算出 ..\..\ 而把任务路径整个跳过
const realpath = process.platform === 'win32' ? realpathSync.native : realpathSync;
import { stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

const LOCK_RETRIES = 3;
const LOCK_WAIT_MS = 500;

function run(cwd, args) {
  return new Promise((resolvePromise, reject) => {
    execFile('git', args, { cwd }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolvePromise({ stdout, stderr });
      }
    });
  });
}

// index.lock 冲突（比如 leader 同时在执行 git）时短暂等待后重试
async function git(cwd, args) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(cwd, args);
    } catch (err) {
      if (attempt < LOCK_RETRIES && /index\.lock/.test(err.stderr ?? '')) {
        await new Promise((r) => setTimeout(r, LOCK_WAIT_MS));
        continue;
      }
      throw err;
    }
  }
}

async function repoTop(dir) {
  try {
    const { stdout } = await run(dir, ['rev-parse', '--show-toplevel']);
    return stdout.trim();
  } catch {
    return null;
  }
}

// 返回 { mode: 'single', top } 或 { mode: 'multi', repos: ['api', 'web'] }；两种都不是就报错
export async function detectRepos(root) {
  const top = await repoTop(root);
  if (top) return { mode: 'single', top };
  const repos = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (existsSync(join(root, entry.name, '.git'))) repos.push(entry.name);
  }
  if (repos.length === 0) {
    throw new Error('当前目录不是 git 仓库，下面一层也没有 git 仓库。请先运行 git init，或者在包含多个仓库的上级目录里启动。');
  }
  return { mode: 'multi', repos: repos.sort() };
}

// 兼容旧调用：只检查，不关心布局
export async function ensureGitRepo(root) {
  await detectRepos(root);
}

// 第一次在项目里启动时把 .ateam/ 加进项目的 .gitignore，只加这一次：
// 在 .ateam/ 里留一个标记，之后用户从 .gitignore 删掉这一行（想把 .ateam/ 提交进仓库）就不再加回去。
// 不管提不提交，.ateam/ 里都放一份自己的 .gitignore，排除端口文件和写盘的临时文件。
export function ensureGitignore(root) {
  const dir = join(root, '.ateam');
  mkdirSync(dir, { recursive: true });
  // .ateam/ 自带的 .gitignore：卡和需求（board.json、demos/、archive/）、项目规则、测试报告模板要提交；一直在变的运行状态、端口、临时文件、
  // 老版本状态文件的备份不提交。老项目缺的行补上
  const own = join(dir, '.gitignore');
  const want = ['port', '*.tmp', 'runtime.json', 'state.json.bak', 'serve.log', 'usage-daily.json', '.DS_Store', 'claude-worker.json'];
  const have = existsSync(own) ? readFileSync(own, 'utf8') : '# ateam 自动生成：卡和需求（board.json、demos/、archive/）、项目规则、测试报告模板提交；运行状态、端口、临时文件、服务日志不提交\n';
  const lines = have.split(/\r?\n/).map((l) => l.trim());
  const missing = want.filter((w) => !lines.includes(w));
  if (missing.length || !existsSync(own)) writeFileSync(own, `${have}${have.endsWith('\n') ? '' : '\n'}${missing.join('\n')}${missing.length ? '\n' : ''}`);
}
// 把任务路径（相对于项目目录）按所属仓库分组：Map<仓库根, { label, paths: 相对于仓库根的路径[] }>
// 路径可能还不存在（首次提交前目录没建），就往上找最近的已存在目录来判断仓库。
// 不属于任何仓库的路径跳过。label 是仓库相对于项目目录的位置（单仓库时为空串）。
async function groupByRepo(root, paths) {
  const realRoot = realpath(root);
  const groups = new Map();
  for (const p of paths) {
    const abs = resolve(realRoot, p);
    let existing = abs;
    while (!existsSync(existing) && existing !== dirname(existing)) existing = dirname(existing);
    let probe = existing;
    try {
      if (!(await stat(existing)).isDirectory()) probe = dirname(existing);
    } catch {
      continue;
    }
    const top = await repoTop(probe);
    if (!top) continue;
    const realTop = realpath(top);
    // 真实路径：existing 部分取 realpath，剩下还不存在的部分原样接上
    const realAbs = join(realpath(existing), relative(existing, abs));
    const rel = relative(realTop, realAbs) || '.';
    // 不保留结尾的「/」：目录写成「dir/」再配上 :(exclude) 排除时，git 会漏掉里面的新文件
    // （git 2.54 实测，有的仓库 :(exclude,top) 也不行）；不带斜杠的「dir」一样只匹配这个目录
    if (rel.startsWith('..')) continue;
    if (!groups.has(realTop)) {
      const label = relative(realRoot, realTop);
      groups.set(realTop, { label: label.startsWith('..') ? '' : label.split(sep).join('/'), paths: [] });
    }
    groups.get(realTop).paths.push(rel);
  }
  return groups;
}

// git 命令一律不用 :(exclude) 排除写法：git 2.54 在「深层未跟踪新文件 + 排除写法」「目录写成 dir/ + 排除写法」
// 等组合下会静默不暂存（退出码 0、没有输出），新建的文件就漏交了。.ateam 改在这里按路径前缀自己过滤
const underAteam = (file, ateam) => !!ateam && (file === ateam || file.startsWith(`${ateam}/`));

// paths 里的改动（含新文件、删除），路径相对仓库根，不含 .ateam。staged：只看已暂存的
async function changedFiles(top, paths, ateam, staged = false) {
  const args = staged
    ? ['diff', '--cached', '--name-only', '--no-renames', '-z', '--', ...paths]
    : ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', ...paths];
  const { stdout } = await git(top, args);
  return stdout.split('\0').filter(Boolean).map((e) => (staged ? e : e.slice(3))).filter((p) => !underAteam(p, ateam));
}

// 在一个仓库里只提交 paths 内的改动，返回短提交号或 null（没有改动）。ateam：.ateam 相对仓库根的路径（不在这个仓库里为 null）
async function commitInRepo(top, paths, message, ateam) {
  // .ateam 原来就有暂存的改动（不是我们加的）就不碰；否则下面 add 带进来的再撤出暂存区
  const ateamStaged = ateam ? (await git(top, ['diff', '--cached', '--name-only', '--', ateam])).stdout.trim() !== '' : true;
  const valid = [];
  for (const p of paths) {
    try {
      await git(top, ['add', '-A', '--', p]);
      valid.push(p);
    } catch (err) {
      // 找不到文件不一定是没改动：worker 用 git rm 删掉的路径，磁盘和暂存区里都没有了，git add 会报
      // did not match any files，但删除已经暂存好了。照样留下，交给下面判断有没有暂存改动
      if (/did not match any files|are ignored by one of your \.gitignore/.test(err.stderr ?? '')) {
        valid.push(p);
        continue;
      }
      throw gitError('git add', err);
    }
  }
  if (!ateamStaged) await git(top, ['reset', '-q', '--', ateam]).catch(() => {});
  if (!valid.length) return null;
  // 按文件逐个列出来提交（不用目录 + 排除写法），--only 只提交这些文件，别处已暂存的改动不带上
  const files = await changedFiles(top, valid, ateam, true);
  if (files.length === 0) return null;
  try {
    await git(top, ['commit', '-m', message, '--only', '--', ...files]);
    const { stdout } = await git(top, ['rev-parse', '--short', 'HEAD']);
    return stdout.trim();
  } catch (err) {
    throw gitError('git commit', err);
  }
}

// .ateam 相对这个仓库根的路径；不在这个仓库里返回 null
function ateamIn(top, realRoot) {
  const rel = relative(top, join(realRoot, '.ateam')).split(sep).join('/');
  return rel && !rel.startsWith('..') ? rel : null;
}

// 只提交 paths 内的改动，每个涉及的仓库各提交一次。
// 返回 { commits: ['a1b2c3d'] }（单仓库）或 { commits: ['api@a1b2c3d', ...] }（多仓库）；都没有改动时返回 { nothing: true }。
// git 提交说明只写一行：[卡号] 一句话。取总结里第一行有内容的话（跳过「## 做了什么」这类小标题，去掉列表符号和加粗），
// 截到第一个句号或 60 字；取不到用卡的标题。完整总结在卡的时间线里，不重复进 git
export function commitTitle(id, summary, fallback = '') {
  const line = String(summary ?? '').split('\n')
    .map((l) => l.trim().replace(/^([-*+]|\d+[.)])\s+/, '').replace(/\*\*|__|`/g, '').trim())
    .find((l) => l && !/^#{1,6}(\s|$)/.test(l) && !/^(做了什么|总结|改动|变更|完成情况|说明)[:：]?$/.test(l)) ?? '';
  let title = line.split(/[。；;！!]/)[0].replace(/[:：，,\s]+$/, '').trim() || String(fallback).trim();
  if (title.length > 60) title = `${title.slice(0, 59)}…`;
  return `[${id}] ${title}`;
}

// 提交后路径里还有改动没进提交（不该有）：放在 leftover 里，调用方要报错，不能当成功。
// worker 的提交永远不带上 .ateam/：用户可能把 .ateam/ 提交进仓库，任务路径写得宽（比如 .）时
// 会把看板状态一起带进 worker 的提交
export async function commitPaths(root, paths, message) {
  const groups = await groupByRepo(root, paths);
  const realRoot = realpath(root);
  const commits = [];
  const leftover = [];
  for (const [top, { label, paths: repoPaths }] of groups) {
    const ateam = ateamIn(top, realRoot);
    const sha = await commitInRepo(top, repoPaths, message, ateam);
    if (sha) commits.push(label ? `${label}@${sha}` : sha);
    for (const p of await changedFiles(top, repoPaths, ateam)) leftover.push((label ? `${label}/` : '') + p);
  }
  if (!commits.length) return { nothing: true, leftover };
  return leftover.length ? { commits, leftover } : { commits };
}

// 任务路径内还没提交的改动文件（含新文件、删除），路径相对项目目录。提交检查用它告诉检查脚本这次改了哪些文件
export async function pendingFiles(root, paths) {
  const groups = await groupByRepo(root, paths);
  const realRoot = realpath(root);
  const out = [];
  for (const [top, { label, paths: repoPaths }] of groups) {
    for (const p of await changedFiles(top, repoPaths, ateamIn(top, realRoot))) out.push((label ? `${label}/` : '') + p);
  }
  return out;
}

// 任务路径内未提交改动（含新文件）的最新修改时间，没有改动时返回 null。
// 用作 worker 的「活动心跳」：worker 在写代码，文件就在变；token 用完窗口停了，文件也就不变了。
export async function latestChangeTime(root, paths) {
  const groups = await groupByRepo(root, paths);
  const realRoot = realpath(root);
  let latest = null;
  for (const [top, { paths: repoPaths }] of groups) {
    // 看板状态文件一直在变，不算 worker 的活动
    for (const file of await changedFiles(top, repoPaths, ateamIn(top, realRoot))) {
      try {
        const { mtimeMs } = await stat(join(top, file));
        if (latest === null || mtimeMs > latest) latest = mtimeMs;
      } catch {
        // 已删除的文件没有修改时间，忽略
      }
    }
  }
  return latest === null ? null : Math.floor(latest);
}

// 一组提交改了哪些文件、各改几行（review 摘要用）。commits 是 commitPaths 返回的提交号（多仓库带「仓库@」前缀）。
// 返回 [{ file, add, del, binary, created（新建的文件） }]，文件路径相对项目目录；读不到的提交跳过
export async function commitStats(root, commits) {
  const realRoot = realpath(root);
  const out = new Map();
  for (const c of commits) {
    const at = c.lastIndexOf('@');
    const repo = at > 0 ? c.slice(0, at) : '';
    const sha = at > 0 ? c.slice(at + 1) : c;
    const top = join(realRoot, repo);
    try {
      const { stdout } = await run(top, ['show', '--numstat', '--format=', '--no-renames', sha]);
      const { stdout: st } = await run(top, ['show', '--name-status', '--format=', '--no-renames', sha]);
      const added = new Set(st.split('\n').filter((l) => l.startsWith('A\t')).map((l) => (repo ? `${repo}/` : '') + l.slice(2)));
      for (const line of stdout.split('\n').filter(Boolean)) {
        const [a, d, ...rest] = line.split('\t');
        const file = (repo ? `${repo}/` : '') + rest.join('\t');
        const prev = out.get(file) ?? { file, add: 0, del: 0, binary: false, created: false };
        if (added.has(file)) prev.created = true;
        if (a === '-') prev.binary = true;
        else { prev.add += Number(a); prev.del += Number(d); }
        out.set(file, prev);
      }
    } catch {
      // 提交找不到（被改写过历史）：跳过
    }
  }
  return [...out.values()];
}

// 文件在所属仓库 HEAD 里的内容（path 相对项目目录），没有提交过返回 null
export async function headContent(root, path) {
  const [entry] = await groupByRepo(root, [path]);
  if (!entry) return null; // 不在任何仓库里
  const [top, { paths }] = entry;
  try {
    const { stdout } = await run(top, ['show', `HEAD:${paths[0].split(sep).join('/')}`]);
    return stdout;
  } catch {
    return null;
  }
}

function gitError(step, err) {
  const detail = (err.stderr || err.stdout || err.message || '').trim();
  return new Error(`${step} 失败：${detail}`);
}
