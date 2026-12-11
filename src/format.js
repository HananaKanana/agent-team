// 把任务、事件、状态渲染成给大模型读的 markdown 文本。
// worker skill 依赖 formatWait 的标题文本，修改时要同步 skills/ateam-worker/SKILL.md。
import { stepsLabel } from './demo.js';
import { architectureSection, checksSection, designGuide, designSection, devGuide, isArchitectRole, isDevRole, isUxRole, uiSection, uxGuide } from './dev-guide.js';

const STATUS = {
  pending: '待领取',
  working: '进行中',
  asking: '等待答复',
  submitted: '待 review',
  approved: '已通过',
  held: '已挂起',
  cancelled: '已作废',
  // 演播卡
  ready: '待演播',
  queued: '等待开始',
  demoing: '进行中',
  wrapping: '收尾中',
};

const RUN_OUTCOME = { done: '跑完', stopped: '叫停', interrupted: '中断' };
const RUN_MODE = { rehearsal: '预演', show: '演播' };
// 演播卡的预演状态
const rehearsalFlag = (t) => (!t.rehearsedAt ? '未预演' : t.mayChange ? '已预演，页面可能有变动' : '已预演');
function runText(r) {
  const slow = r.slowSteps?.length ? `；慢档：第 ${r.slowSteps.join('、')} 步` : '';
  const only = r.steps?.length ? `（${stepsLabel(r.steps)}）` : '';
  return `${formatTime(r.startedAt)} ${RUN_MODE[r.mode] ?? '演播'}${only} ${RUN_OUTCOME[r.outcome] ?? '进行中'}${slow}`;
}

// 演播卡一行摘要：脚本、预演状态、次数、上一次的结果
function demoLine(t) {
  const runs = t.runs ?? [];
  const last = runs[runs.length - 1];
  const lastText = last ? `，上次 ${runText(last)}` : '';
  return `- ${t.id} [${STATUS[t.status] ?? t.status}，${rehearsalFlag(t)}] ${t.title}（${t.role}，脚本 ${t.script}，已运行 ${runs.length} 次${lastText}）`;
}

const JOB_STATUS = {
  planning: '规划中',
  active: '进行中',
  awaiting_acceptance: '待用户验收',
  accepted: '已验收',
  cancelled: '已作废',
};

const pad = (n) => String(n).padStart(2, '0');

export function formatTime(ts) {
  const d = new Date(ts);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function ago(ts, now = Date.now()) {
  const sec = Math.max(0, Math.round((now - ts) / 1000));
  if (sec < 60) return `${sec} 秒前`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
  return `${Math.floor(sec / 3600)} 小时前`;
}

function statusLabel(status) {
  return STATUS[status] ? `${status}（${STATUS[status]}）` : status;
}

function oneLine(text) {
  return String(text ?? '').replace(/\s*\n\s*/g, ' / ');
}

// review 摘要：先看这张表决定细看哪几个文件，省得每个文件都打开
export function formatReview(files) {
  if (!files?.length) return '';
  const add = files.reduce((n, f) => n + f.add, 0);
  const del = files.reduce((n, f) => n + f.del, 0);
  const outside = files.filter((f) => f.outside);
  const lines = [`## review 摘要：${files.length} 个文件，+${add} −${del}`, ''];
  for (const f of [...files].sort((a, b) => (b.add + b.del) - (a.add + a.del))) {
    const n = f.binary ? '二进制' : `+${f.add} −${f.del}`;
    const flag = `${f.created ? '  新文件' : ''}${f.outside ? '  ⚠ 不在任务路径里' : ''}`;
    lines.push(`- \`${f.file}\`  ${n}${flag}`);
  }
  if (outside.length) lines.push('', `⚠ ${outside.length} 个文件不在任务路径里：先确认是不是该改的。`);
  lines.push('', '先按这张表挑改动大的、关键的文件细看（git show <提交号> -- <文件>），小改动扫一眼就行。', '');
  return lines.join('\n') + '\n';
}

// 开发卡有提交、还没跑过 review 编译：提醒 leader 先 ateam review build（历史里 review 编译的记录以「review 编译」开头）
export function needsReviewBuild(task) {
  return isDevRole(task.role) && task.commits?.length > 0 && !task.history.some((h) => h.type === 'check' && h.actor === 'lead' && h.text.startsWith('review 编译'));
}
const REVIEW_BUILD_HINT = (id) => `先 ateam review build ${id} 编译这张卡的提交（不要自己建 worktree 敲命令；还没配编译命令时它会说明怎么用 ateam review config 配）`;

export function formatTask(task) {
  if (task.kind === 'demo') return formatDemoTask(task);
  const lines = [];
  lines.push(`- 状态：${statusLabel(task.status)}`);
  lines.push(`- 角色：${task.role}`);
  lines.push(`- 处理人：${task.assignee ?? '无'}`);
  lines.push(`- 允许改动的路径：${task.paths.map((p) => `\`${p}\``).join('、')}（只改这些路径；路径外的改动不会被提交）`);
  lines.push(`- 依赖：${task.dependsOn.length ? task.dependsOn.join('、') : '无'}`);
  if (task.accounts?.length) lines.push(`- 测试账号：${task.accounts.join('、')}`);
  lines.push(`- 打回次数：${task.rejectCount}`);
  lines.push('');
  lines.push('## 验收标准');
  lines.push('');
  if (task.acceptance.length) task.acceptance.forEach((a, i) => lines.push(`${i + 1}. ${a}`));
  else lines.push('（未填写）');
  lines.push('');
  lines.push('## 描述');
  lines.push('');
  lines.push(task.description?.trim() || '（无）');
  lines.push('');
  lines.push('## 提交');
  lines.push('');
  if (task.commits.length) task.commits.forEach((c) => lines.push(`- ${c}`));
  else lines.push('（暂无）');
  if (task.status === 'submitted' && needsReviewBuild(task)) lines.push('', `**review：${REVIEW_BUILD_HINT(task.id)}，再 ateam approve 或 ateam reject。**`);
  lines.push('');
  if (task.critiques?.length) {
    lines.push('## 审卡意见');
    lines.push('');
    for (const c of task.critiques) {
      const basis = c.basis ? `（依据：${oneLine(c.basis)}）` : '';
      const reply = c.reply ? `；leader${c.replyKind === 'agree' ? '同意' : c.replyKind === 'dispute' ? '不同意' : ''}：${oneLine(c.reply)}` : '';
      const ruling = c.ruling ? `；用户决定：${oneLine(c.ruling)}` : '';
      const done = c.doneText ? `；已改：${oneLine(c.doneText)}` : '';
      const because = c.because ? `（重新审：${c.because}）` : '';
      const replyBasis = c.replyBasis ? `（依据：${oneLine(c.replyBasis)}）` : '';
      lines.push(`- #${c.id} [${CRITIQUE_STATUS[c.status] ?? c.status}] ${c.by}${because}：${oneLine(c.text)}${basis}${reply}${replyBasis}${ruling}${done}`);
    }
    lines.push('');
  }
  lines.push('## 历史');
  lines.push('');
  for (const h of task.history) {
    const commit = h.commit ? `（提交 ${h.commit}）` : '';
    lines.push(`- ${formatTime(h.ts)} [${h.type}] ${h.actor}：${oneLine(h.text)}${commit}`);
  }
  return lines.join('\n');
}

function formatDemoTask(task) {
  const lines = [
    `- 类型：演播卡`,
    `- 状态：${statusLabel(task.status)}，${rehearsalFlag(task)}`,
    `- 角色：${task.role}`,
    `- 处理人：${task.assignee ?? '无'}`,
    `- 脚本：\`${task.script}\``,
    '',
    '## 最近的运行',
    '',
  ];
  const runs = (task.runs ?? []).slice(-3).reverse();
  if (!runs.length) lines.push('（还没运行过）');
  for (const r of runs) {
    const saved = r.saved ? `；操作记录${r.commit ? `已提交 ${r.commit}` : '没有改动'}` : '';
    lines.push(`- ${runText(r)} ${r.by}${r.result ? `：${oneLine(r.result)}` : ''}${saved}`);
  }
  lines.push('', '## 历史', '');
  for (const h of task.history) {
    const commit = h.commit ? `（提交 ${h.commit}）` : '';
    lines.push(`- ${formatTime(h.ts)} [${h.type}] ${h.actor}：${oneLine(h.text)}${commit}`);
  }
  return lines.join('\n');
}

const DELIVERY_LABEL = { rejected: '打回意见', answer: 'leader 答复', note: '补充说明' };

const CRITIQUE_STATUS = {
  open: '等 leader 回复', proposed: 'leader 同意，等用户确认', disputed: 'leader 不同意，等用户裁决',
  redo: '用户已决定，等 leader 照做', resolved: '已处理', closed: '用户决定不改',
  overruled: '用户维持原样', // 旧数据
};

// 测试卡常见的毛病：一进浏览器就忘了报进度，看板上一直没动静，15 分钟后还会被当成停住
export const isTestRole = (role) => /^(test|qa|测试)$/i.test(String(role ?? '').trim());
// 能用浏览器的卡：测试卡（操作页面验收）、界面设计卡（只看现状和自己的设计稿）
export const isBrowserRole = (role) => isTestRole(role) || isUxRole(role);
// 测试报告放哪：任务路径里直接写了 .md 文件就用它，否则放在第一个路径下面。报告一律是 Markdown
export function testReportPath(task) {
  const ext = '.md';
  const paths = (task.paths ?? []).map((p) => String(p).replace(/\/+$/, ''));
  const file = paths.find((p) => p.toLowerCase().endsWith(ext.toLowerCase()));
  if (file) return file;
  return paths[0] ? `${paths[0]}/${task.id}-测试报告${ext}` : `${task.id}-测试报告${ext}`;
}

// 测试报告模板的占位符：{{卡号}} {{标题}} {{测试人}} {{验收标准}}（编号列表），
// {{#每条}}…{{/每条}} 按验收标准重复，里面用 {{序号}} {{验收标准}}。验收标准里的 | 转义，免得把表格拆开
export function fillTestTemplate(text, task, agentId) {
  const acc = task.acceptance?.length ? task.acceptance : ['<这张卡没写验收标准，按描述自己列出要测的点>'];
  const one = (a) => oneLine(a).replace(/\|/g, '\\|');
  return String(text)
    .replace(/\{\{#每条\}\}\n?([\s\S]*?)\{\{\/每条\}\}\n?/g, (_, block) => acc.map((a, i) => block.replace(/\{\{序号\}\}/g, String(i + 1)).replace(/\{\{验收标准\}\}/g, one(a))).join(''))
    .replace(/\{\{卡号\}\}/g, task.id)
    .replace(/\{\{标题\}\}/g, task.title)
    .replace(/\{\{测试人\}\}/g, agentId)
    .replace(/\{\{验收标准\}\}/g, acc.map((a, i) => `${i + 1}. ${one(a)}`).join('\n'));
}

// ateam 自带的测试报告模板。项目可以在看板「管理 → 测试用例」里改，存在 .ateam/test-template.md
export const DEFAULT_TEST_TEMPLATE = `# {{卡号}} 测试报告：{{标题}}

- 测试人：{{测试人}}
- 环境：<被测地址>，视口 <宽x高>，账号：<角色名，不写口令>
- 时间：开始 <MM-DD HH:mm> / 结束 —
- 用例审核：未审
- 结论：进行中

## 汇总

| # | 验收标准 | 结果 |
|---|---|---|
{{#每条}}
| {{序号}} | {{验收标准}} | 未测 |
{{/每条}}

## 用例

{{#每条}}
### {{序号}}. {{验收标准}}

- 结果：未测
- 测试数据：<要造什么，统一用「测试-」开头；不需要写「无」>
- 步骤：
  1. <打开哪个页面>
  2. <点什么、填什么>
- 期望：<页面上应该看到什么>
- 实际：
- 问题（不通过时填）：

{{/每条}}
## 测试数据清理

- <造过的数据逐条列出>：已删除 / 保留（原因）

## 遗留问题与建议

- 无
`;

// withTemplate：领卡、接手时附模板；答复、打回、重复 wait 时只提醒流程，不再整份重复
function testProgressRule(agentId, task, withTemplate = true, tpl = null) {
  const n = task.acceptance?.length || 'N';
  const file = testReportPath(task);
  // 项目改过模板（比如按客户要求的格式）：按它写，栏目和写法不改；ateam 的流程照旧
  const custom = !!tpl?.custom;
  const reworked = task.rejectCount > 0 || task.history?.some((h) => h.type === 'answered' && /用例/.test(h.text ?? ''));
  return [
    '',
    '## 测试流程（按顺序做，每一步都留在磁盘上，掉线了接手的人能接着做）',
    '',
    custom
      ? `1. **建报告**：这个项目规定了自己的测试报告格式（比如客户要求的），**栏目、顺序、写法都按下面的模板来，不要改成别的格式、不要加删栏目**。下面是按这张卡填好的内容，原样存成 \`${file}\`。每条验收标准都要在报告里有对应的用例，结果那一栏没开始的写「未测」。`
      : `1. **建报告**：把下面的模板原样存成 \`${file}\`（已经按这张卡填好了验收标准，每条「未测」）。`,
    `2. **设计用例**：每条验收标准补上测试数据、步骤、期望；正常流程之外，容易出问题的边界、异常、权限情况${custom ? '按模板的编号方式补成单独的用例' : '作为 1a、1b… 补在对应条目下面'}。结果都还是「未测」。写完运行 ateam ask --as ${agentId} "用例已写好，请审核：${file}"，然后 ateam wait 等答复。**答复「用例通过」才开测**；有修改意见就改完再 ask 一次。${reworked ? '（这张卡的用例已经审过的话——历史里有「用例通过」的答复——只要不改用例，就不用再审，直接执行。）' : ''}`,
    `3. **逐条执行**：开始操作浏览器前报一次 ateam progress --as ${agentId} "开始测：<先测哪条>"。**每测完一条，先把结果（通过 / 不通过、实际看到的、问题）写进报告，再报进度**：ateam progress --as ${agentId} "第 1/${n} 条 通过：<看到了什么>，已写入报告"。测到一半要停，先在报告里标「测到一半：<到哪了>」。`,
    custom
      ? '4. **收尾**：清理造的数据（模板里有对应栏目就写在那，没有就写进提交说明）；按模板填好结论、汇总这类栏目，再 ateam submit。'
      : '4. **收尾**：清理造的数据并在「测试数据清理」里逐条写明；填好开头的结论、结束时间和汇总表，再 ateam submit。',
    '',
    '**⚠ 测试时最容易忘的事：报进度。** 在浏览器里操作不会调用 ateam，服务看不到你在干活；用户在看板上也只能看到进度笔记。两次进度之间不要超过 5 分钟；一条要测很久（等数据、等定时任务）先带 --expect <分钟> 报备。宁可多报，不要少报。',
    '',
    ...(withTemplate ? [custom ? '### 报告模板（项目规定的格式）' : '### 报告模板', '', '````markdown', fillTestTemplate(tpl?.text ?? DEFAULT_TEST_TEMPLATE, task, agentId).trimEnd(), '````'] : []),
  ];
}

// 「## 浏览器」一节：用哪个浏览器由 ateam 指定（看板设置），worker 不自己挑。
// ego-browser 的 skill 自己写着「默认优先用它」，所以两种都要明说不用另一个
const EGO_URL = 'https://lite.ego.app';
// 被测程序自己调起系统默认浏览器（如 macOS 的 open 打开 Safari）时，worker 容易顺手在那个浏览器里确认、关标签页
const FOREIGN_BROWSER = (tool, agentId) => `被测程序自己打开了系统默认浏览器（Safari 等）时，**不要在那个浏览器里做任何操作**，也不要用 AppleScript、computer-use 等办法确认或关掉它：把终端打印的地址拿到${tool}里打开，接着判定。「会自动打开浏览器」这类条目以终端启动日志为准，要确认页面确实弹出来了就 \`ateam ask${agentId ? ` --as ${agentId}` : ''}\` 请用户看一眼，那个标签页也由用户关。`;
export function browserSection(choice, { space, agentId, demo = false, profile = null, accounts = [] } = {}) {
  const accountLine = accounts.length ? `这张卡要用的测试账号：${accounts.map((a) => `**${a}**`).join('、')}（口令按项目约定，不写进报告和提交）。` : null;
  if (choice === 'ego') {
    // profile：服务分给这个 worker 独占的测试用 profile（卡写了几个账号就有几个，在 profile.all 里）。空间名带上 profile 名：
    // profileId 只在新建空间时生效，换了 profile 就是另一个空间，不会误用旧空间的登录状态
    const own = profile && !profile.shared;
    const list = own ? (profile.all ?? [profile]) : [];
    const spaceOf = (p) => `${space}-${p.name.replace(/\s+/g, '-')}`;
    const callOf = (p) => `taskSpace("${spaceOf(p)}", { profileId: "${p.id}" })`;
    // 登记过账号的 profile 由用户登录好；没登记账号的（名称以 ateam 开头）由 worker 自己用测试账号登录，核对头像后 ateam login-ok 登记
    const registered = list.length && list.every((p) => p.account && !p.unregistered);
    const fresh = list.filter((p) => p.unregistered);
    const spaces = list.length > 1
      ? [`2. 这张卡要同时用 ${list.length} 个账号，每个账号一个 TaskSpace，掉线重来也用这些名字和参数接着用；换页面在各自的页面里 \`goto\`，不要每个地址新开页面：`,
        ...list.map((p) => `   - 账号 ${p.account}：\`${callOf(p)}\``)]
      : list.length
        ? [`2. 这张卡只用一个 TaskSpace：\`${callOf(list[0])}\`${list[0].account ? `（登录的是账号 **${list[0].account}**）` : ''}，掉线重来也用这个名字和参数接着用；换页面在同一个页面里 \`goto\`，不要每个地址新开页面。`]
        : [`2. 这张卡只用一个 TaskSpace，名字用卡号：\`taskSpace("${space}")\`，掉线重来也用这个名字接着用；换页面在同一个页面里 \`goto\`，不要每个地址新开页面。`];
    const names = list.map((p) => `「${p.name}」`).join('、');
    const login = registered
      ? [`4. ${names}由 ateam 分给你独占，用户已经在里面登录好了对应的账号。**开工前先核对**：在${list.length > 1 ? '每个空间' : '空间'}里打开被测网站，看右上角的头像 / 用户名是不是对应的账号。对不上、或停在登录页：**不要自己登录、不要换 profile**，运行 \`ateam login-needed --as ${agentId}${list.length > 1 ? ' --account <账号>' : ''} "<看到的情况>"\`，它会把这个 profile 标成「需要登录」并通知用户，收到答复后刷新页面、再核对一次再继续。测试中途被踢回登录页也这样处理。**不要调用 \`profiles()\` 自己挑。**`]
      : own
        ? [`4. ${names}由 ateam 分给你独占，登录状态只属于你。${list.some((p) => !p.unregistered) ? `其中${list.filter((p) => !p.unregistered).map((p) => `「${p.name}」`).join('、')}用户已登录好对应账号，开工前核对右上角头像，对不上就运行 \`ateam login-needed --as ${agentId} --account <账号>\`，不要自己登录。` : ''}${fresh.map((p) => `「${p.name}」`).join('、')}还没登记账号：被测网站没登录就${accounts.length ? `用测试账号 **${fresh.map((p) => p.account).filter(Boolean).join('、') || accounts.join('、')}**` : '用测试账号'}自己登录（口令按项目约定，没有约定就 \`ateam ask --as ${agentId}\` 问），不用 \`handOff\` 找用户。**登录好后核对右上角头像 / 用户名，确认是这个账号，再运行 \`ateam login-ok --as ${agentId} --account <账号名>\`**${fresh.length > 1 ? '（每个 profile 各运行一次）' : ''}，把账号名登记到看板（只登记账号名，不写口令），之后要用这个账号的卡会直接分到这个 profile。**不要调用 \`profiles()\` 自己挑，也不要换别的 profile。**`]
        : [`4. 被测网站没登录：\`await task.handOff()\` 后运行 ateam ask --as ${agentId} "请在 ego 浏览器里登录 <网站>${accounts.length ? `（账号 ${accounts.join('、')}）` : ''}"，等答复后用 \`takeOverTaskSpace\` 接回同一个空间。`];
    const missing = profile?.missing?.length
      ? [`   注意：账号 ${profile.missing.join('、')} 没有登记对应的 profile（或都不可用），先 \`ateam ask --as ${agentId}\` 请用户在看板「设置 → 测试账号」里登记或重新登录，不要用别的账号顶替。`]
      : [];
    return [
      '',
      '## 浏览器：ego-browser',
      '',
      `用户在看板设置里选了 **ego-browser**。这次**只用 ego-browser**，不用 dsh-cdp、WorkBuddy 自带的浏览器插件或 Claude in Chrome。`,
      ...(accountLine && !registered ? [accountLine] : []),
      '1. 开工前先加载 **ego-browser skill**（平台里没装这个 skill 就运行 `ego-browser skill` 命令看同一份指南），按指南操作（脚本用 `ego-browser nodejs` 运行）。命令找不到就 `ateam ask` 请用户安装 ego lite（' + EGO_URL + '，装好后会自己把 skill 链接好），不要换别的浏览器。',
      ...spaces,
      `3. 不碰用户自己的标签页（\`openedBy\` 不是你的就不关、不操作），也不碰没分给你的 profile。${demo ? '' : '不要用 `page.cdp` / `task.cdp` 发 `Page.bringToFront`、`Target.activateTarget` 这类把页面切到前面的命令（会被拦下）。'}`,
      ...login,
      ...(profile?.shared ? [`   注意：测试用的 profile（${profile.names.join('、')}）都被占用，这次用默认 profile，**可能与其他 worker 共用登录状态**：被测项目「新登录作废旧会话」时会互相踢下线，被踢后重新登录再继续，不要当成被测功能的问题。`] : []),
      ...missing,
      `5. ${demo ? '收尾时（演播收尾或预演保存后）' : '提交前'}对${list.length > 1 ? '每个空间' : '这个空间'}调用 \`await task.finish({ keep: [] })\` 收掉。`,
      `6. ${FOREIGN_BROWSER(' ego-browser ', agentId)}`,
    ];
  }
  return [
    '',
    '## 浏览器：平台自带',
    '',
    ...(accountLine ? [accountLine] : []),
    '用户在看板设置里选了**平台自带的浏览器工具**：DeepSeek Harness 用 dsh-cdp（连接和自检见 `browser-cdp-setup` skill），WorkBuddy 用它自带的 Chrome 插件，Claude Code 用 Claude in Chrome（`mcp__claude-in-chrome__*`，只用 `tabs_create_mcp` 开一个自己的标签页，之后在里面 `navigate`）。这次**不要用 ego-browser**，即使它的 skill 说优先用它。',
    FOREIGN_BROWSER('上面指定的浏览器工具', agentId),
  ];
}

// 演播照录的工具走：操作记录里写的「工具：」是 ego-browser 就用它，否则按平台自带
function recordedTool(script) {
  const m = script?.text?.match(/^\s*工具[：:]\s*(.+)$/m);
  if (!m) return null;
  return /ego/i.test(m[1]) ? 'ego' : 'platform';
}

// 非测试卡：自查只做编译、构建、既有测试和代码审阅，浏览器只给测试卡用（hook 也会拦）
const DEV_NO_BROWSER = '自查只做编译、构建、跑项目已有的测试和代码审阅；**不要打开浏览器验证页面**（dsh-cdp、chrome-agent.sh、ego-browser、WorkBuddy 的浏览器工具、Claude in Chrome 都不用，会被 hook 拒绝），也不为了验证去起服务、用 curl 或脚本做端到端。功能验证由测试卡在浏览器里做；提交时如实写验证到哪一步。';

function footer(agentId, task, kind, tpl, browser, egoProfile, result = {}) {
  const work = task && task.kind !== 'demo';
  const fresh = ['task', 'resume', 'handoff', 'own', 'rejected'].includes(kind);
  return [
    '',
    '',
    '---',
    '**现在就开始做。** 不要先停下来向用户汇报「领到了任务」，也不要问用户要不要开始；直接读代码、改代码。',
    '做完提交后立即回到 ateam wait，整个过程中不要结束本轮回复。',
    '',
    `进度：ateam progress --as ${agentId} "..."`,
    `完成：ateam submit --as ${agentId} "<总结>"（第一行一句话说清做了什么，会作为 git 提交标题；下面再写文件、验证等细节）`,
    ...(task && task.kind !== 'demo' && !isBrowserRole(task.role) ? [DEV_NO_BROWSER] : []),
    ...(work && isDevRole(task.role) && fresh ? [...architectureSection(result.architecture, kind !== 'rejected'), ...designSection(result.designs, kind !== 'rejected'), ...uiSection(result.uis, { full: kind !== 'rejected' }), ...devGuide(agentId, task.role, kind !== 'rejected'), ...checksSection(result.submitChecks)] : []),
    ...(work && isArchitectRole(task.role) && fresh ? [...architectureSection(result.architecture, kind !== 'rejected'), ...designGuide(agentId, task, kind !== 'rejected')] : []),
    ...(work && isUxRole(task.role) && fresh ? uxGuide(agentId, task, kind !== 'rejected') : []),
    ...(task && task.kind !== 'demo' && isBrowserRole(task.role) && browser ? browserSection(browser, { space: task.id, agentId, profile: egoProfile, accounts: task.accounts ?? [] }) : []),
    ...(work && isTestRole(task.role) && fresh ? uiSection(result.uis, { test: true }) : []),
    ...(work && isTestRole(task.role) && fresh && result.leaderFixes?.length ? ['', '## leader 直接修改（一并测试）', '', 'leader 在这个需求里直接改过下面这些代码，没有对应的开发卡。和这张卡的验收标准相关的，测试时一并覆盖，报告里单列结果：', ...result.leaderFixes.map((f) => `- ${f.text}${f.taskId ? `（${f.taskId}）` : ''}${f.commit ? `，提交 ${f.commit}` : ''}`)] : []),
    ...(task && task.kind !== 'demo' && isTestRole(task.role) ? testProgressRule(agentId, task, ['task', 'handoff', 'own'].includes(kind), tpl) : []),
  ].join('\n');
}

function deliverySection(delivery) {
  if (!delivery) return '';
  const label = delivery.by === 'user' && delivery.kind === 'answer' ? '用户直接答复（用户本人说的，以它为准）' : (DELIVERY_LABEL[delivery.kind] ?? delivery.kind);
  return `\n\n## 未送达的消息\n\n**${label}**：\n\n${delivery.text}`;
}

const HOLDING_REASON = {
  submitted: '已提交，等 leader review',
  asking: '已提问，等 leader 答复',
};

function waitingLines(waiting) {
  if (!waiting) return [];
  if (waiting.frozen) return [`正在演播 ${waiting.frozen.taskId} ${waiting.frozen.title}，派发已暂停，结束后继续派发。`];
  if (waiting.holding) {
    const why = HOLDING_REASON[waiting.holding.status] ?? waiting.holding.status;
    const lines = [`你手上的任务 ${waiting.holding.id} ${why}。`];
    if (waiting.leaving) lines.push('leader 安排你做完这个任务（通过）后下线，到时会收到「# 已下线」。在那之前照常等待和修改。');
    return lines;
  }
  if (waiting.critic && !waiting.leaveAsked) return ['所有的卡都审过了，等 leader 加新卡或改卡。'];
  if (waiting.leaveAsked) {
    return ['你已经空闲了一段时间，系统已替你向 leader 申请下线。leader 同意的话你会收到「# 已下线」；在那之前照常等待，也可能会派新任务过来。'];
  }
  if (!waiting.blocked?.length) return ['你这个角色目前没有待领取的任务，等 leader 派新任务。'];
  return [
    '你这个角色的任务都在等别的卡：',
    ...waiting.blocked.map((t) => (t.account
      ? `- ${t.id} ${t.title}：要用账号 ${t.account.account}，登着它的 profile 都不可用（${t.account.by.map((b) => `${b.name}${b.login ? ' 需要用户重新登录' : b.task ? ` 被${b.project ? ` ${b.project} 的` : ''} ${b.task} 占用` : ''}`).join('、')}），空出来再派`
      : t.clash
      ? (t.clash.unpushed
        ? `- ${t.id} ${t.title}：和同事 ${t.clash.peer} 已通过、但还没推送到远程的 ${t.clash.id} 改同一批文件，等他推送后再派`
        : `- ${t.id} ${t.title}：和 ${t.clash.assignee} 正在做的 ${t.clash.id} 改同一批文件，等它交了再派`)
      : `- ${t.id} ${t.title}：等依赖 ${t.waitingFor.map((d) => `${d.id}（${d.ext ? '其他项目，' : ''}${STATUS[d.status] ?? d.status}${d.pushed && d.status === 'approved' ? '，等推送' : ''}）`).join('、')}`)),
  ];
}

// round：这是第几次空等。下一条命令带上递增的 --round，让每次调用的命令和输出都不一样，
// 避免 agent 平台把「同一条命令连续重复」判成死循环而强制停下。
// timeout：这次 wait 的 --timeout，写进下一条命令，后台长等待才能接着用同样的方式挂
export function formatWait(result, agentId, waiting, round = 0, timeout) {
  if (!result) {
    const why = waitingLines(waiting);
    const next = round + 1;
    const d = new Date();
    return [
      `暂无任务（第 ${next} 轮等待，${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}）。`,
      ...(timeout ? [
        `请立即用和这次相同的方式运行下一轮：ateam wait --as ${agentId} --timeout ${timeout} --round ${next}。后台运行时启动后立刻结束本轮，收到完成通知时才读输出。`,
      ] : [
        `如果你的 bash 工具有 run_in_background 参数（DeepSeek Harness、WorkBuddy、Claude Code 都有）：后台运行 ateam wait --as ${agentId} --timeout 1800 --round ${next}，然后立刻结束本轮，不要读取或等待后台输出，收到完成通知时才读。不要再前台循环。`,
        `没有这个参数才前台运行：ateam wait --as ${agentId} --round ${next}`,
      ]),
      '',
      ...(why.length ? [...why, ''] : []),
      '这是正常的等待，不是工作结束：leader 随时可能派任务、打回或答复。',
      '不要向用户总结或提问，也不要自己改轮次号（每次都不同是正常的）。除了后台等待，不要结束本轮。只有用户明确叫你停下时才停。',
    ].join('\n');
  }
  if (result.kind === 'message') {
    return `# 消息\n\n${result.text}\n\n标着「用户直接说」的是用户本人说的，以它为准。照做即可；要你回话的，直接在你自己的窗口里简短回复（用户看得到），不要用 ateam message 或 ateam status。处理完回到 ateam wait --as ${agentId}（后台运行）。`;
  }
  if (result.kind === 'asking_note') {
    return `# 补充说明（${result.task.id}）\n\n${result.text}\n\n标着「用户直接说」的是用户本人说的，以它为准。你的提问还在等答复，看完继续运行 ateam wait --as ${agentId}。`;
  }
  if (result.kind === 'critique_list') {
    return formatCritiqueList(result.tasks, agentId, result.jobs);
  }
  if (result.kind === 'cancelled') {
    return `# 任务 ${result.task?.id ?? ''} 已作废\n\n${result.text}`;
  }
  if (result.kind === 'demo' || result.kind === 'demo_stopped' || result.kind === 'demo_wrap') {
    return formatDemoWait(result, agentId);
  }
  if (result.kind === 'dismissed' && result.rotate) {
    return [
      '# 已下线（换新会话）',
      '',
      `你这个会话的上下文已有约 ${result.rotate} 万 token，继续领卡每次调用都要重读这些内容。手上的卡已经完成，ateam 会开一个新的 worker 接着领卡，不需要你做什么。`,
      '',
      '现在请停止：不要再调用 ateam 命令，也不要重新 join。用一两句话告诉用户「已下线，换新会话继续」就可以结束本轮了。',
    ].join('\n');
  }
  if (result.kind === 'dismissed') {
    return [
      '# 已下线',
      '',
      'leader 安排你下线，工作结束。',
      '',
      '现在请停止：不要再调用 ateam 命令，也不要重新 join。用一两句话告诉用户「已下线」就可以结束本轮了。',
    ].join('\n');
  }
  const { kind, task, delivery } = result;
  const title = `${task.id}：${task.title}`;
  let out;
  switch (kind) {
    case 'task':
      out = `# 新任务 ${title}\n\n${formatTask(task)}${deliverySection(delivery)}`;
      break;
    case 'resume':
      out = `# 继续任务 ${title}\n\n${formatTask(task)}${deliverySection(delivery)}`;
      break;
    case 'handoff':
      out = `# ⚠ 接手任务 ${title}\n\n`
        + '上一位 worker 中途掉线。先阅读下方历史，再在任务路径所在的 git 仓库里运行 git log --oneline -5 和 git status 了解现状（多仓库时用 git -C <仓库目录> ...），在已有改动基础上继续，不要从头做起。\n\n'
        + (task.kind !== 'demo' && isTestRole(task.role) ? `这是测试卡：先读已有的测试报告 \`${testReportPath(task)}\`（没有就按下面流程从第 1 步建）。用例还没审过（历史里没有「用例通过」的答复）就先把用例写完提交审核；审过了就接着执行：已经标了通过 / 不通过的条目不要重测，从第一条「未测」或「测到一半」的接着测，结果继续写进同一份报告，并在测试人那一栏注明「接手：你的编号，从第 N 条开始」。\n\n` : '')
        + `${formatTask(task)}${deliverySection(delivery)}`;
      break;
    case 'own':
      out = `# 继续任务 ${title}（你掉线前在做的）\n\n`
        + '你刚才被判定掉线，这个任务退回过待领取，没人接手，现在还给你。先在任务路径所在的仓库里运行 git status，确认改动还和你离开时一样，再接着做。\n\n'
        + `${formatTask(task)}${deliverySection(delivery)}`;
      break;
    case 'back': {
      const rejected = delivery?.kind === 'rejected';
      out = `# 转做前放下的任务回来了 ${title}\n\n`
        + `leader 不在线时你放下这张卡、转做了别的卡；现在 leader ${rejected ? '打回了它' : '答复了你的提问'}，交回给你接着做。`
        + '你中间做过别的卡：先在任务路径所在的仓库里 git status、git log --oneline -5 看清现状，只改这张卡的路径。\n\n'
        + (rejected ? `## 修改意见（第 ${task.rejectCount} 次打回）\n\n${delivery.text}\n\n逐条修改后再次提交。\n\n` : `## 答复${delivery?.by === 'user' ? '（用户直接答复）' : ''}\n\n${delivery?.text ?? ''}\n\n按答复继续。\n\n`)
        + `## 任务\n\n${formatTask(task)}`;
      break;
    }
    case 'rejected':
      out = `# 打回 ${task.id}（第 ${task.rejectCount} 次）\n\n`
        + `## 修改意见\n\n${delivery?.text ?? ''}\n\n逐条修改后再次提交。\n\n`
        + `## 任务 ${title}\n\n${formatTask(task)}`;
      break;
    case 'answer':
      out = `# 答复 ${task.id}${delivery?.by === 'user' ? '（用户直接答复，以它为准）' : ''}\n\n${delivery?.text ?? ''}\n\n按答复继续完成任务 ${title}。`;
      break;
    default:
      out = `# ${kind} ${title}\n\n${formatTask(task)}`;
  }
  if (result.parked?.length) {
    out += `\n\n## 你转做前放下的卡：${result.parked.join('、')}\n\nleader 现在不在线，这些卡在等答复或 review，先放着，**不要再改它们的文件**。leader 回来处理后，答复或打回会作为新任务交回给你；通过了就不用管。`;
  }
  if (result.job) {
    out += `\n\n## 所属需求 ${result.job.id}：${result.job.title}\n\n${result.job.description}`;
  }
  if (result.rules) {
    out += `\n\n## 项目规则（每个任务都必须遵守）\n\n${result.rules}`;
  }
  return out + footer(agentId, task, kind, result.testTemplate, result.browser, result.egoProfile, result);
}

// 演播卡的指令：预演 / 演播、被叫停、收尾。标题文本 skill 里有引用
const OPS_FORMAT = [
  '操作记录写在脚本的「## 操作记录」段。最开头一行「视口：<宽>x<高>」（就是这次调好的视口）。然后按「## 演示步骤」的编号每步一条，标题写「### <编号>. <简述>」，下面三样都要有：',
  '- **工具：** 一行，写动作块是给哪个浏览器工具用的（「工具：browser-cdp」「工具：ego-browser」或 WorkBuddy 的「工具：Browser」）。演播时按这一行选浏览器，换工具要重新预演。',
  '- **动作块：** 一个 ```actions 代码块，用你当前浏览器工具的命令格式，把这一步的点击、输入、按键、等待写全，**下次演播要能一次执行完**（比如一串连续执行的命令）。按元素找目标（选择器、按钮文字、角色 + 名字），**不要录坐标**；名称里的 {时间} 照原样写。',
  '- **预期：** 一行，这一步做完页面上应该看到什么，要能用工具确定地核对（比如「出现提示『保存成功』」「表格第一行是『演示-雷达 {时间}』」「地址变成 /equip/list」），不写「页面正常」这种看不出对错的话。**录的时候实际核对一次**，确认对得上。',
  '- 造数据、跳转页面、提交表单这类「做错了后面全错」的步骤，标题末尾加【核对】。',
  '- 例：',
  '    ### 3. 新建装备【核对】',
  '    工具：browser-cdp',
  '    ```actions',
  '    <这一步的命令，一次执行完>',
  '    ```',
  '    预期：列表第一行出现「演示-现场气象站 {时间}」，右上角提示「保存成功」',
  '- 预演跑完时服务会检查：开头有视口行，每个演示步骤都有「### N.」条目、```actions 动作块和「预期：」行，缺了 demo end 会被拒绝并列出问题。',
];
// 视口：预演和演播都由 worker 用自己的浏览器工具调到目标尺寸
const viewportRule = (vp, agentId) => `**先调视口**：用你的浏览器工具把页面视口（以页面里的 innerWidth / innerHeight 为准）调到 **${vp}**：先读页面视口和窗口的尺寸，按差值设**真实窗口**大小，再读一次确认。只改页面视口、不改窗口的做法不行（页面会以为自己比窗口宽，内容溢出到窗口外）。调不了（比如屏幕不够大）就停住：ateam demo end --as ${agentId} --stuck "视口调不到 ${vp}：<原因>"。`;
function formatDemoWait(result, agentId) {
  const { kind, task, script } = result;
  const mode = script?.mode ?? task.runs?.[task.runs.length - 1]?.mode ?? 'show';
  const rehearsal = mode === 'rehearsal';
  const word = rehearsal ? '预演' : '演播';
  const title = `${task.id}：${task.title}`;
  const scriptBlock = script
    ? (script.error ? `\n\n**${script.error}**。请通知用户。` : `\n\n## 脚本 \`${script.path}\`（共 ${script.steps} 步）\n\n${script.text.trim()}`)
    : '';
  const save = `ateam demo save --as ${agentId} "<记了或改了哪些操作>"`;
  const commitLines = [
    '**只改「## 操作记录」段，不要改「## 准备」「## 演示步骤」「## 清理」三段**，改了会被拒绝提交。',
    `然后运行 ${save}，服务只提交这个脚本文件。操作记录没有改动就加 --no-changes。提交后回到 ateam wait。`,
  ];
  // 预演按设置选浏览器（录下来的就是这个工具）；演播、收尾照录的工具走，没录过才按设置
  const tool = rehearsal ? (result.browser ?? 'platform') : (recordedTool(script) ?? result.browser ?? 'platform');
  const browserLines = result.browser ? browserSection(tool, { space: task.id, agentId, demo: true, profile: tool === 'ego' ? result.egoProfile : null, accounts: task.accounts ?? [] }) : [];
  const report = `每开始一步，先报告：ateam demo step --as ${agentId} <第几步>/<总步数> "<这一步做什么>"。步数用脚本里的编号（用户的提词按这个编号取讲解），不要自己重新编号。`;
  const common = [
    '浏览器必须在前台、用户看得见。遵守项目规则和用户的浏览器规则，不用 headless / 后台浏览器。',
    '名称里的 {时间} 换成当前时间；演播造的数据都用「演示-」开头。',
    '**不要提问，不要停下来等人。**',
    '**不要把浏览器拉到最前面**：点击、输入、等待、核对、截图之前都不要「激活 / 切到前台」标签页或窗口，那样会抢走用户正在用的窗口的焦点；窗口不在最前面时这些操作照样能做。开场新开一个自己的标签页（这是整场唯一一次置顶，用户要看着演播页面），不要复用之前开过的旧标签页，它可能压在别的标签页后面、用户看不到；整场都在这个标签页里操作，换页面就在它里面跳转，收尾时关掉它。',
    '**视口调好之后，整场不再改窗口大小和位置、不缩放页面**（用户看的就是这个尺寸）。元素点不到：先滚动到能看见（在弹窗、抽屉里就滚它自己的滚动区域；用浏览器工具点击时一般会自动滚到元素那里）；有东西挡着（提示框、下拉层、浮层）先关掉；还不行才算这一步走不通，按走不通处理，不要拉大或挪动窗口。',
    `如果 demo step 的输出是「# ${word}已叫停」：立刻停手，停在当前页面，按那条输出做。`,
    '如果 demo step 的输出是「# 演播已暂停」：用户在讲解，这一步先别做。不操作浏览器、不截图，原样运行输出里给的那条命令等待；用户点继续后它返回「已记录」，再接着做这一步（这是唯一可以停下来等的情况）。',
  ];
  let out;
  if (kind === 'demo' && rehearsal) {
    out = [
      `# 预演 ${title}`,
      '',
      '这是**预演**，不对客户。目的是把每一步走通，并把**具体怎么操作**写进脚本的「## 操作记录」段，之后的演播照着它快速执行。慢没关系，要准。',
      '',
      '## 预演规则',
      '',
      ...[
        viewportRule(script?.viewport ?? '1600x800', agentId),
        `先按「## 准备」段检查状态（有上次残留的「演示-」数据，按准备段处理）。**「## 操作记录」已经清空**，这次从头写，每一步都要在 ${script?.viewport ?? '1600x800'} 下实际走通、核对过才写进去。${script?.oldViewport && !script?.legacy ? `上一版（视口 ${script.oldViewport}）可以用 git show HEAD:${script.path} 看，只作参考，不要照抄。` : ''}预演跑完才提交新记录；没跑完（走不通、被叫停）服务会把操作记录还原成上一版。`,
        report,
        '每一步都确认走通了（预期对得上），再做下一步。每步之间按脚本写的秒数停留。',
        '**每走通一步，就马上把这一步写进「## 操作记录」**（不要等到最后）：',
        ...OPS_FORMAT.map((l) => `   ${l}`),
        ...common,
        `某一步怎么也走不通（功能没了、页面报错、数据不对）：停在当前页面，ateam demo end --as ${agentId} --stuck "<卡在第几步、为什么>"。`,
        `全部走通：ateam demo end --as ${agentId} "<结果>"，然后按收到的「# 预演收尾」做。`,
      ].map(((n) => (l) => (l.startsWith('   ') ? l : `${++n}. ${l}`))(0)),
    ].join('\n') + browserLines.join('\n') + scriptBlock;
  } else if (kind === 'demo') {
    const only = script?.only?.length ? script.only : null;
    out = [
      `# 演播 ${title}`,
      '',
      only
        ? `用户正在给客户现场演播，**这一场只演${stepsLabel(only)}**，你在用户前台的浏览器里按脚本顺序操作这几步，用户在旁边讲解。**要快**：照「## 操作记录」直接做，不要每步都截图、琢磨。`
        : '用户正在给客户现场演播，你在用户前台的浏览器里按脚本**从头到尾顺序操作**，用户在旁边讲解。**要快**：照「## 操作记录」直接做，不要每步都截图、琢磨。',
      '',
      ...(only ? [
        '## 只演部分步骤',
        '',
        `- 这一场只演${stepsLabel(only)}。没列出的步骤**完全不做**，也不要 demo step。`,
        '- **不要执行「## 准备」段**：准备段会清掉上一场留下的「演示-」数据，而这些数据正是接着演要用的。只调好视口（见下面的规则），再确认当前页面能接上第一步。',
        '- 跳过的步骤留下的数据和页面由用户保证。某一步要用的数据不在、页面接不上，就按对不上处理：这一步切慢档；慢档也走不通就停住，--stuck 的说明里写清缺了什么。',
        `- demo step 照样用脚本里的原编号和总步数（比如 ${only[0]}/${script.steps}）。`,
        `- 选中的最后一步（第 ${only[only.length - 1]} 步）跑完就 demo end。`,
        '',
      ] : []),
      '## 演播规则',
      '',
      ...[
        script && !script.hasOps
          ? '⚠ 这张卡的「## 操作记录」是空的（还没预演写过）。这次只能按预演的方式慢慢走，并把每步写进操作记录；提醒用户以后先预演。'
          : `先通读「## 操作记录」${only ? '' : '，按「## 准备」段检查状态'}。`,
        viewportRule(script?.viewport ?? '1600x800', agentId),
        report,
        '**快档（默认）**：报到后把这一步的动作块**一次执行完**（{时间} 换成当前时间），然后**核对「预期：」**。对得上就进下一步，不截图、不琢磨；脚本写了要停几秒的，核对完再停。',
        '**核对**：标了【核对】的步骤，核对预期之外再截一张图自己看一眼。其他步骤不截图。',
        `**慢档**：动作报错、找不到元素、或预期对不上，这一步切慢档：看页面、找元素、想办法把这一步走通，这一步的 demo step 加 --slow（比如 ateam demo step --as ${agentId} 3/12 "新建装备" --slow），把新的动作块和预期写回「## 操作记录」，走通后回到快档继续。`,
        `**停住**：慢档也走不通（功能没了、页面报错、数据不对），停在当前页面，ateam demo end --as ${agentId} --stuck "<卡在第几步、为什么>"。`,
        ...common,
        `全部跑完：ateam demo end --as ${agentId} "<结果：哪些步走了慢档、为什么>"，然后按收到的「# 演播收尾」做。`,
      ].map((l, i) => `${i + 1}. ${l}`),
    ].join('\n') + browserLines.join('\n') + scriptBlock;
  } else if (kind === 'demo_stopped') {
    out = [
      `# ${word}已叫停 ${title}`,
      '',
      `用户叫停了${word}。**立刻停手，停在当前页面，不要再操作浏览器，也不要清理数据**（客户可能还在看）。`,
      '',
      ...(rehearsal
        ? ['预演没跑完，这次写的操作记录不保存，服务会还原成上一版，你不用再写。', `直接运行 ateam demo save --as ${agentId} "预演被叫停"，然后回到 ateam wait。`]
        : ['这次走了慢档的步骤，把新做法更新进「## 操作记录」；没有就不用改。', ...commitLines]),
    ].join('\n') + browserLines.join('\n') + scriptBlock;
  } else {
    const done = result.outcome === 'done';
    const only = result.steps?.length ? result.steps : null;
    // 部分演播：跑到了最后一步才清理整场的数据；只演了中间几步就不清理，留给下一场接着用
    const reachedEnd = !only || (script?.steps > 0 && only.includes(script.steps));
    out = [
      `# ${word}收尾 ${title}`,
      '',
      done && !reachedEnd
        ? `这一场只演了${stepsLabel(only)}，没跑到最后一步，**不要清理数据**，留给下一场接着用。`
        : done
        ? `${word}已经跑完。先执行脚本的「## 清理」段：只删名称以「演示-」开头、且标了【数据：清理】的数据，别的一概不动。${only ? '这一场是从中间开始演的，有的数据这一场没造过，找不到就跳过。' : ''}`
        : `这次${word}${result.outcome === 'interrupted' ? '没走通，停住了' : '被叫停了'}，**不要清理数据**，残留留给下次的「## 准备」段处理。`,
      '',
      ...(rehearsal && !done
        ? ['预演没跑完，这次写的操作记录不保存，服务会还原成上一版，你不用再写。', `直接运行 ateam demo save --as ${agentId} "<没走通的原因>"，然后回到 ateam wait。`]
        : [
          rehearsal
            ? '确认「## 操作记录」每一步都写全了（格式见下），有遗漏补上。'
            : '把走了慢档的步骤的新做法和新动作块更新进「## 操作记录」（覆盖原来那条，动作块格式见预演规则）；没有走慢档就不用改，直接 --no-changes。',
          ...(rehearsal ? OPS_FORMAT : []),
          ...commitLines,
        ]),
    ].join('\n') + browserLines.join('\n') + scriptBlock;
  }
  if (result.rules) out += `\n\n## 项目规则（每个任务都必须遵守）\n\n${result.rules}`;
  return `${out}\n\n---\n**现在就开始。** 不要先向用户汇报，也不要问用户要不要开始。整个过程中不要结束本轮回复，做完回到 ateam wait --as ${agentId}。`;
}

// 给审卡 worker 的待审清单
function formatCritiqueList(tasks, agentId, jobs = []) {
  const lines = [`# 待审的卡（${tasks.length} 张）`, ''];
  lines.push('**你只读不写：不要修改、新建、删除项目里的任何文件，也不要运行会改文件的命令（git、npm install、构建、格式化、代码生成都不行）。** 你的改动没人提交，会混进别的 worker 的提交里。发现代码问题就写进审卡意见，由 leader 派人改。', '');
  lines.push('逐张审：对照所属需求的说明、设计文档、同需求的其他卡，以及现有代码，找卡本身的问题。');
  lines.push('看全部的卡（包括审过的，用来查冲突）：ateam cards，或 ateam cards --job J1。', '');
  for (const j of jobs) {
    if (!j.origin?.trim() && !j.description?.trim()) continue;
    lines.push(`## 需求 ${j.id} ${j.title}`, '');
    if (j.origin?.trim()) lines.push('### 用户原话（以它为准）', '', j.origin.trim(), '');
    if (j.description?.trim()) lines.push('### 需求说明', '', j.description.trim(), '');
  }
  for (const t of tasks) {
    lines.push(`## ${t.id}：${t.title}（需求 ${t.jobId}${t.edited ? '，leader 改过，再审一次' : ''}）`, '', formatTask(t), '');
  }
  lines.push('---');
  lines.push(`没问题：ateam critique --as ${agentId} ok T1 T2 ...（可以一次标多张）`);
  lines.push(`有问题：ateam critique --as ${agentId} issue T1 "<问题在哪、为什么是问题、建议怎么改>" --basis "<依据：用户原话的哪一句、设计文档哪一段、代码哪个文件第几行、命令的实际输出>"`);
  lines.push('没有依据、只是「我觉得」的意见不要提。');
  lines.push(`发现和已经审过的旧卡冲突：对旧卡也提 issue，加上 --because "和 T12 冲突"（会记进历史）`);
  lines.push(`全部标完后运行 ateam wait --as ${agentId} 等新卡。除了后台等待，不要结束本轮回复。`);
  return lines.join('\n');
}

// ateam cards：全部能审的卡
export function formatCards(cards, { todo = false } = {}) {
  if (!cards.length) return todo ? '没有待审的卡。' : '没有可审的卡（已作废的卡和已验收需求里的卡不审）。';
  const lines = [`# ${todo ? '待审的卡' : '全部的卡'}（${cards.length} 张）`, ''];
  for (const t of cards) {
    const mark = t.reviewed ? '已审' : (t.edited ? '改过，待再审' : '待审');
    lines.push(`## ${t.id}：${t.title}（需求 ${t.jobId}，${mark}）`, '', formatTask(t), '');
  }
  return lines.join('\n').trimEnd();
}

const EVENT_HINT = {
  critique: (e) => `先不要改卡。ateam show ${e.taskId} 看意见和依据，想清楚后回复，都要带依据：同意就 ateam critique agree ${e.taskId} "<打算怎么改>" --basis "<依据>"，不同意就 ateam critique dispute ${e.taskId} "<理由>" --basis "<依据>"。由用户在看板上决定`,
  critique_ruling: (e) => `用户已决定，照做：待领取/已挂起的卡 ateam task edit ${e.taskId} ... 改；进行中的 ateam note ${e.taskId} "<补充说明>" 告诉 worker；已完成的加修复任务。做完 ateam critique done ${e.taskId} "<改了什么>"`,
  question: (e) => `回答：ateam answer ${e.taskId} "<答复>"`,
  ext_dep_met: () => '不用操作，卡会照常派发；需要人手时按缺人提醒启动 worker',
  spawn_joined: () => '不用操作，它会自己领卡',
  spawn_timeout: () => '告诉用户看一下刚启动的窗口（是否打开、是否停在登录或授权提示上）；需要的话再 ateam spawn 一次',
  user_reply: (e) => (e.kind === 'answer'
    ? `用户已经直接答复，worker 会收到，你不用再 answer。用户的答复改变了任务要求的话，同步改卡（ateam task edit）或 ateam note ${e.taskId} 补充`
    : e.kind === 'review'
      ? `review ${e.taskId} 时按用户这句话核对：用户要改的，ateam reject ${e.taskId} 把要求写进修改意见；打回后 worker 也会看到用户原话`
      : `已送给 worker（当前操作结束或下一次调用 ateam 时收到），了解即可；需要配合调整就 ateam note ${e.taskId}`),
  user_message: (e) => (e.taskId ? `已作为 ${e.taskId} 的补充说明送给 worker，了解即可；需要配合调整就 ateam note ${e.taskId}` : '已送给 worker，了解即可；用户的话影响你的安排就相应调整'),
  worker_auto_leave: () => '你不在时它空闲太久，已自动下线。之后这个角色缺人时照常处理（看 ateam status 的「缺人」）',
  task_hold: (e) => (e.by === 'user'
    ? (e.on ? '用户不想现在做这张卡，它不会被派发。依赖它的卡也会一直等着，排进度和汇报时算上；要改顺序或作废，先问用户' : '用户恢复了这张卡的派发，照常排进度')
    : ''),
  job_hold: (e) => (/^用户/.test(e.text)
    ? (/暂停/.test(e.text) ? '用户暂停了整个需求的派发：待领取的卡都不派，进行中的照常做完。汇报时说明，别催 worker 去领' : '用户恢复了整个需求的派发，照常推进')
    : ''),
  staffing_needed: (e) => (e.full
    ? `在线 worker 已达上限（${e.online}/${e.maxWorkers}），不要再启动：等别的 worker 空闲下线后再开；确实急需就告诉用户可以在看板「设置」里调高上限`
    : e.leaderSpawn
    ? `近期还要做这些卡的话：ateam spawn --role ${e.role} 启动一个 worker，开完告诉用户；不打算做就暂停领取或作废这些卡`
    : `请用户开一个 ${e.role} worker 的窗口，或在看板「worker」页点该角色的「启动」（用户没有允许你自动启动 worker）；不打算做就暂停领取或作废这些卡`),
  leader_spawn: (e) => (e.on
    ? '某个角色有待领取的卡、却没有在线 worker 时，你可以 ateam spawn --role <角色> 自己启动，一次一个；ateam status 的「缺人」一节列出了要开的角色'
    : '以后缺人时照旧请用户开窗口，或请用户在看板「worker」页点「启动」，不要再运行 ateam spawn'),
  leader_back: () => '这些卡的 worker 多半已经在做别的卡了。答复或打回后卡会自动交回原 worker（它不在线就换人接手），你照常 answer / approve / reject 就行',
  submitted: (e) => `review：ateam show ${e.taskId}${e.build ? `，${REVIEW_BUILD_HINT(e.taskId)}` : ''}，然后 ateam approve ${e.taskId} 或 ateam reject ${e.taskId} "<修改意见>"`,
  task_held: (e) => `处理：ateam task edit ${e.taskId} ... 后 ateam release ${e.taskId}，或自己修改后 ateam approve ${e.taskId}`,
  leave_request: (e) => (e.last
    ? `它是 ${e.role} 角色最后一个 worker，下线需要你和用户都同意：近期不会再有 ${e.role} 任务的话，先问用户，用户同意后 ateam dismiss ${e.agentId} --user-approved；要留着就不用管，它会继续等待`
    : `由你决定，不要问用户：近期不会再有 ${e.role} 任务就 ateam dismiss ${e.agentId}（即使它是这个角色唯一的 worker，用户已在设置里允许，之后缺人再开）；还会有就不用管，它会继续等待${e.blocked?.length ? `。有卡在等依赖的，看依赖多快能通过：依赖已在 review、马上要通过的留着它；还要做很久的就让它下线，依赖通过后缺人时你会收到 staffing_needed 再开` : ''}`),
  worker_stale: (e) => `不要自己收回。问用户 ${e.agentId} 的窗口还在不在（看板上也会弹框问用户）：还在就不用管；用户确认窗口没了，才 ateam reclaim ${e.taskId}`,
  worker_offline: (e) => (e.taskId ? `任务 ${e.taskId} 已退回待领取；用 ateam status 确认，需要时提醒用户开新的 worker 窗口` : ''),
};

export function formatEventLine(e) {
  const subject = [e.jobId, e.taskId, e.agentId].filter(Boolean).join(' ');
  return `${formatTime(e.ts)} [${e.type}]${subject ? ` ${subject}` : ''}：${oneLine(e.text)}`;
}

export function formatEvents(events) {
  if (!events.length) return '暂无新事件。请再次运行：ateam watch';
  const lines = [`# 新事件（${events.length} 条）`, ''];
  for (const e of events) {
    lines.push(`- ${formatEventLine(e)}`);
    const hint = EVENT_HINT[e.type]?.(e);
    if (hint) lines.push(`  - ${hint}`);
  }
  return lines.join('\n');
}

const PENDING_HINT = {
  submitted: (t) => `review：ateam show ${t.id}${needsReviewBuild(t) ? `，${REVIEW_BUILD_HINT(t.id)}` : ''}`,
  asking: (t) => {
    const q = [...t.history].reverse().find((h) => h.type === 'asked');
    return `问题：${oneLine(q?.text ?? '')} —— 回答：ateam answer ${t.id} "<答复>"`;
  },
  held: (t) => `已打回 ${t.rejectCount} 次，挂起：ateam task edit ${t.id} ... 后 ateam release ${t.id}，或自己修改后 ateam approve ${t.id}`,
};

// 默认不列出已验收的需求（只给编号），免得需求越积越多、撑满 leader 的上下文；--job 或 --all 时照常列出
// 缺人提示：哪些角色有能领的卡却没有 worker，以及 leader 该自己开还是请用户开。没有缺人时返回空串
export function staffingHint(staffing) {
  if (!staffing?.needs?.length) return '';
  const list = staffing.needs.map((n) => `${n.role}（${n.tasks.join('、')}）`).join('；');
  const how = staffing.full
    ? `在线 worker 已有 ${staffing.online} 个，达到用户设定的上限（${staffing.maxWorkers} 个），不要再启动，也不要催用户开：等其他角色的 worker 做完空闲下线后再开；确实急需的话，告诉用户可以在看板「设置」里调高上限。`
    : staffing.leaderSpawn
    ? `你可以自己启动：${staffing.needs.map((n) => `ateam spawn --role ${n.role}`).join('；')}（每个角色一个，开完告诉用户）。`
    : '请用户开窗口，或在看板「worker」页点该角色的「启动」（用户没有允许你自动启动 worker）。';
  return `## 缺人\n\n这些角色有能领的卡，但没有在线 worker：${list}。${how}`;
}

export function formatStatus(state, pending, jobId, root, repos, showAll = false) {
  const now = Date.now();
  const accepted = jobId || showAll ? [] : state.jobs.filter((j) => j.status === 'accepted');
  const cancelledJobs = jobId || showAll ? [] : state.jobs.filter((j) => j.status === 'cancelled');
  const jobs = jobId ? state.jobs.filter((j) => j.id === jobId) : state.jobs.filter((j) => !accepted.includes(j) && !cancelledJobs.includes(j));
  const jobIds = new Set(jobs.map((j) => j.id));
  const lines = ['# ateam 状态', ''];
  if (root) lines.push(`项目目录：${root}`, '');
  if (state.stale) lines.push('⚠ ateam 的代码已更新，服务还在跑旧代码：请提醒用户重启 ateam serve（看板提示条上的「重启」按钮、菜单栏 ateam 图标的「重启服务」，或在终端 Ctrl+C 后重新运行）。', '');
  if (repos?.length) lines.push(`多仓库模式，包含 git 仓库：${repos.join('、')}。提交号形如「仓库@提交号」，review 用 git -C <仓库> show <提交号>`, '');

  const mine = pending.filter((t) => jobIds.has(t.jobId));
  lines.push(`## 待你处理（${mine.length}）`, '');
  if (mine.length) {
    for (const t of mine) lines.push(`- ${t.id} [${t.status}] ${t.title} —— ${PENDING_HINT[t.status]?.(t) ?? ''}`);
  } else {
    lines.push('（无）');
  }
  // 依赖已作废的卡：永远等不到依赖完成，不会被派发（老数据才会出现），要 leader 去掉这个依赖
  const byId = new Map(state.tasks.map((t) => [t.id, t]));
  const deadDeps = state.tasks.filter((t) => jobIds.has(t.jobId) && (t.status === 'pending' || t.status === 'held')
    && t.dependsOn.some((d) => byId.get(d)?.status === 'cancelled'));
  if (deadDeps.length) {
    lines.push('', `## 依赖已作废的卡（${deadDeps.length}），永远不会被派发`, '');
    for (const t of deadDeps) {
      const dead = t.dependsOn.filter((d) => byId.get(d)?.status === 'cancelled');
      const keep = t.dependsOn.filter((d) => !dead.includes(d));
      lines.push(`- ${t.id} [${t.status}] ${t.title}：依赖的 ${dead.join('、')} 已作废 —— 去掉这个依赖：ateam task edit ${t.id} --after "${keep.join(',')}"（这张卡也不要了就 ateam cancel ${t.id}）`);
    }
  }
  const critiqued = state.tasks.filter((t) => (t.critiques ?? []).some((c) => c.status === 'open' || c.status === 'redo'));
  if (critiqued.length) {
    lines.push('', `## 审卡意见待你处理（${critiqued.length}）`, '');
    for (const t of critiqued) {
      const redo = t.critiques.filter((c) => c.status === 'redo');
      if (redo.length) {
        lines.push(`- ${t.id} [${t.status}] ${t.title}（用户已决定，照做）：${redo.map((c) => oneLine(c.instruction)).join('；')} —— 做完 ateam critique done ${t.id} "<改了什么>"`);
      } else {
        const open = t.critiques.filter((c) => c.status === 'open');
        lines.push(`- ${t.id} [${t.status}] ${t.title}（等你回复，先别改卡）：${open.map((c) => oneLine(c.text)).join('；')} —— ateam critique agree ${t.id} "<打算怎么改>" --basis "<依据>" 或 dispute ${t.id} "<理由>" --basis "<依据>"`);
      }
    }
  }
  const awaitingUser = state.tasks.filter((t) => (t.critiques ?? []).some((c) => c.status === 'proposed' || c.status === 'disputed'));
  if (awaitingUser.length) lines.push('', `另有 ${awaitingUser.length} 张卡的审卡意见在等用户决定：${awaitingUser.map((t) => t.id).join('、')}（不用你做什么）`);
  const undelivered = state.events.filter((e) => !e.delivered).length;
  if (undelivered) lines.push('', `另有 ${undelivered} 条未读事件：ateam watch`);

  lines.push('', '## worker', '');
  const agents = state.agents.filter((a) => !a.hidden);
  if (agents.length) {
    for (const a of agents) {
      const online = a.status === 'online' ? (a.stale ? '在线，但很久没动静（可能停了，等用户确认）' : '在线') : (a.dismissed ? '已下线' : '掉线');
      const task = (a.currentTask ? `，当前任务 ${a.currentTask}` : '，空闲') + (a.dismiss ? '，做完后下线' : '');
      const who = a.name ? `${a.name}（${a.id}）` : a.id;
      lines.push(`- ${who}，角色 ${a.role}，${online}${task}，上次心跳 ${ago(a.lastSeenAt, now)}`);
    }
  } else {
    lines.push('（还没有 worker 加入）');
  }

  lines.push('', '## 需求', '');
  if (accepted.length) lines.push(`已验收 ${accepted.length} 个，不再列出：${accepted.map((j) => j.id).join('、')}（翻看历史：ateam jobs，单个需求：ateam job show J1）`, '');
  if (cancelledJobs.length) lines.push(`已作废 ${cancelledJobs.length} 个，不再列出：${cancelledJobs.map((j) => j.id).join('、')}`, '');
  if (!jobs.length) lines.push(jobId ? `（找不到需求 ${jobId}）` : (accepted.length || cancelledJobs.length ? '（没有进行中的需求）' : '（还没有需求）'));
  for (const j of jobs) {
    const tasks = state.tasks.filter((t) => t.jobId === j.id);
    const live = tasks.filter((t) => t.status !== 'cancelled');
    if (j.demo) {
      lines.push(`### ${j.id} ${j.title} [演播] 演播卡 ${live.length} 张`, '', ...live.map(demoLine), '');
      continue;
    }
    const done = live.filter((t) => t.status === 'approved').length;
    const hold = j.onHold ? ` 【暂停领取${j.onHold.reason ? `：${j.onHold.reason}` : ''}，待领取的卡不派发；ateam job hold ${j.id} --off 恢复】` : '';
    lines.push(`### ${j.id} ${j.title} [${JOB_STATUS[j.status] ?? j.status}] 已通过 ${done}/${live.length}${hold}`, '');
    for (const t of live) {
      const named = state.agents.find((a) => a.id === t.assignee)?.name;
      const who = t.assignee ? `，${named ? `${named}（${t.assignee}）` : t.assignee}` : '';
      const flags = [t.assignTo && (t.status === 'pending' || t.status === 'held') ? `用户指派给 ${t.assignTo}` : '', t.priority && t.status === 'pending' ? '优先' : '', t.onHold && (t.status === 'pending' || t.status === 'held') ? `暂停领取${t.onHold.reason ? `（${t.onHold.reason}）` : ''}` : '', t.parked ? `${t.assignee} 转做别的卡了（处理后交回它）` : '', t.returnTo && t.status === 'pending' ? `留给 ${t.returnTo}` : '', t.handoff && !t.returnTo ? '待接手' : '', t.rejectCount ? `打回 ${t.rejectCount} 次` : ''].filter(Boolean).join('，');
      lines.push(`- ${t.id} [${statusLabel(t.status)}] ${t.title}（${t.role}${who}）${flags ? ` ${flags}` : ''}`);
    }
    const cancelled = tasks.filter((t) => t.status === 'cancelled');
    if (cancelled.length) lines.push(`- 已作废：${cancelled.map((t) => t.id).join('、')}`);
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

// 需求列表：每个需求一行，用来翻看历史（status 默认不列已验收的需求）。
// filter：'accepted' 只看已结束的（已验收、已作废），'all' 全部；keyword 在标题、说明、汇报、任务标题里查找。
export function formatJobs(state, { filter = 'accepted', keyword = '' } = {}) {
  let jobs = state.jobs.slice().reverse();
  if (filter === 'accepted') jobs = jobs.filter((j) => j.status === 'accepted' || j.status === 'cancelled');
  const kw = keyword.trim().toLowerCase();
  if (kw) {
    jobs = jobs.filter((j) => [j.title, j.description, j.report,
      ...state.tasks.filter((t) => t.jobId === j.id).map((t) => t.title)]
      .some((text) => String(text ?? '').toLowerCase().includes(kw)));
  }
  const what = filter === 'accepted' ? '已结束的需求（已验收、已作废）' : '需求';
  const head = `# ${what}（${jobs.length}）${kw ? `，包含「${keyword.trim()}」` : ''}`;
  if (!jobs.length) return `${head}\n\n（没有）`;
  const lines = [head, ''];
  for (const j of jobs) {
    const tasks = state.tasks.filter((t) => t.jobId === j.id && t.status !== 'cancelled');
    const when = j.status === 'accepted' && j.acceptedAt ? `，${formatTime(j.acceptedAt)} 验收`
      : j.status === 'cancelled' && j.cancelledAt ? `，${formatTime(j.cancelledAt)} 作废${j.cancelReason ? `：${j.cancelReason}` : ''}` : '';
    lines.push(j.demo
      ? `- ${j.id} ${j.title} [演播] 演播卡 ${tasks.length} 张`
      : `- ${j.id} ${j.title} [${JOB_STATUS[j.status] ?? j.status}${when}] 任务 ${tasks.length} 个`);
  }
  lines.push('', '看某个需求的说明、任务、提交和汇报：ateam job show J1');
  return lines.join('\n');
}

// 一个需求的完整档案：说明、任务（含提交号）、汇报
export function formatJob(state, job) {
  const tasks = state.tasks.filter((t) => t.jobId === job.id);
  const lines = [`# ${job.id} ${job.title}`, ''];
  lines.push(`- 状态：${job.demo ? '演播需求' : JOB_STATUS[job.status] ?? job.status}`);
  if (job.createdAt) lines.push(`- 创建：${formatTime(job.createdAt)}`);
  if (job.acceptedAt) lines.push(`- 验收：${formatTime(job.acceptedAt)}`);
  if (job.cancelledAt) lines.push(`- 作废：${formatTime(job.cancelledAt)}${job.cancelReason ? `，原因：${job.cancelReason}` : ''}`);
  lines.push('', '## 用户原话', '', job.origin?.trim() || '（没有存）');
  lines.push('', '## 说明', '', job.description?.trim() || '（无）', '', '## 任务', '');
  if (!tasks.length) lines.push('（无）');
  for (const t of tasks) {
    if (t.kind === 'demo') { lines.push(demoLine(t)); continue; }
    const commits = t.commits.length ? `，提交 ${t.commits.join('、')}` : '';
    lines.push(`- ${t.id} [${statusLabel(t.status)}] ${t.title}（${t.role}，路径 ${t.paths.join('、')}${commits}）`);
  }
  lines.push('', '任务详情和历史：ateam show T1', '', '## 汇报', '', job.report?.trim() || '（还没有汇报）');
  const crit = tasks.flatMap((t) => (t.critiques ?? []).map((c) => ({ t, c })));
  if (crit.length) {
    lines.push('', '## 审卡改动', '');
    for (const { t, c } of crit) {
      lines.push(`- ${t.id} #${c.id} [${CRITIQUE_STATUS[c.status] ?? c.status}]：${oneLine(c.text)}${c.ruling ? ` → ${oneLine(c.ruling)}` : ''}${c.doneText ? ` → 已改：${oneLine(c.doneText)}` : ''}`);
    }
  }
  return lines.join('\n');
}

export function formatError(code, message) {
  if (code === 'INTERNAL') return `错误：服务内部错误：${message}。请通知用户。`;
  return `错误：${message}`;
}
