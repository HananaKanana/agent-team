// macOS「辅助功能」权限：在 WorkBuddy 里启动 worker 时，靠它点发送按钮。
// 权限只能由用户在系统设置里打开，这里负责查、弹授权框、打开设置页
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'accessibility.jxa.js');
const PANE = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
const MENUBAR = 'com.ateam.menubar';

const exec = (file, args) => new Promise((done) => {
  execFile(file, args, { encoding: 'utf8', timeout: 10000 }, (err, stdout) => done(err ? null : stdout));
});
async function ask(mode) {
  try { return JSON.parse(await exec('osascript', ['-l', 'JavaScript', SCRIPT, mode])); } catch { return null; }
}

// 返回 { trusted, name }；查不出来（不是 Mac、脚本出错）返回 null，不当成没授权
export async function checkAccessibility() {
  if (process.platform !== 'darwin') return null;
  const r = await ask('check');
  return r && { trusted: r.trusted, bundle: r.bundle, name: r.name || '运行 ateam serve 的程序' };
}

// 没授权时弹系统授权框，并打开设置页。返回同上
export async function requestAccessibility() {
  const now = await checkAccessibility();
  if (!now || now.trusted) return now;
  // 签名变过的旧记录：列表里显示开着，其实不生效，开关也救不回来。清掉让系统重新登记。只清 ateam 自己的，不动终端的
  if (now.bundle === MENUBAR) await exec('tccutil', ['reset', 'Accessibility', MENUBAR]);
  await ask('request');
  await exec('open', [PANE]);
  return now;
}
