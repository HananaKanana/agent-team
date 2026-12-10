// review 编译（ateam review build T?）：按设置「review 编译命令」算出这张卡要跑哪些命令、在哪个目录、检出哪个提交。
// 每行一条命令；行首 [web/,packages/] 表示只在这张卡的提交改到这些路径时才跑；# 开头的行忽略。
// worktree 目录：设置「review 编译目录」，{task} 换成卡号；空 = 系统临时目录下的 ateam-review-<卡号>

import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AteamError } from '../errors.js';
import { commitStats } from '../git.js';
import { layout, root, store } from './context.js';

export function parseReviewBuild(text) {
  return String(text ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const m = l.match(/^\[([^\]]*)\]\s*(.+)$/);
    if (!m) return { command: l, when: [] };
    return { command: m[2].trim(), when: m[1].split(/[,，\s]+/).map((p) => p.trim().replace(/^\.\//, '').replace(/\/+$/, '')).filter(Boolean) };
  });
}
const touches = (files, prefixes) => files.some((f) => prefixes.some((p) => f === p || f.startsWith(`${p}/`)));

export async function reviewBuildPlan(id) {
  const task = store.getTask(id);
  if (task.kind === 'demo') throw new AteamError('INVALID', `${task.id} 是演播卡，没有代码可编译。`);
  if (!task.commits?.length) throw new AteamError('BAD_STATE', `${task.id} 没有提交，没有可编译的代码。`);
  const cfg = store.config();
  const lines = parseReviewBuild(cfg.reviewBuild);
  if (!lines.length) throw new AteamError('INVALID', '还没有配置 review 编译命令。请把项目规则（ateam rules）里 review 时的编译步骤整理成命令，用 ateam review config --cmd "[server/] <后端编译命令>" --cmd "[web/] <前端编译命令>" 写入（每条一个 --cmd，行首 [路径] 表示只在任务改到这个路径时运行；worktree 需要放在固定位置时加 --dir /path/review-{task}），之后再运行 ateam review build。配置会显示在看板「设置 → review」里，用户可以修改。');
  // 每个仓库取这张卡最后一个提交：同一张卡的提交是先后叠上去的，最后一个就是交付时的样子
  const last = new Map();
  for (const c of task.commits) {
    const at = c.lastIndexOf('@');
    last.set(at > 0 ? c.slice(0, at) : '', at > 0 ? c.slice(at + 1) : c);
  }
  const files = (await commitStats(root, task.commits).catch(() => [])).map((f) => f.file);
  const run = lines.filter((l) => !l.when.length || touches(files, l.when));
  const skipped = lines.filter((l) => !run.includes(l));
  const dir = resolve(root, (cfg.reviewDir.trim() || join(tmpdir(), 'ateam-review-{task}')).replace(/\{task\}/g, task.id).replace(/^~(?=\/|$)/, process.env.HOME ?? '~'));
  return {
    taskId: task.id, root, multi: layout.mode === 'multi',
    checkouts: [...last.entries()].map(([repo, sha]) => ({ repo, sha })),
    dir, files, commands: run, skipped, timeoutMin: cfg.submitCheckMin,
  };
}
