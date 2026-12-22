// 由 spawn.js 用 osascript -l JavaScript 运行（不是 Node 模块）：打开 WorkBuddy 的任务链接，等提示词填进输入框，
// 再通过「辅助功能」接口点它的发送按钮。不模拟回车：链接填好后焦点不一定在输入框里，回车会按到别的按钮上；
// 点按钮不看焦点、不要求 WorkBuddy 在最前面，也不会误按到别的窗口。
// 工作目录比提示词晚选中，太早点会在 WorkBuddy 的默认目录里开会话，所以要等目录下拉框显示本项目。
// 参数：任务链接、提示词、项目目录名。输出一行 JSON：{ sent: true } 或 { sent: false, why: 'denied' | 'not-running' | 'not-filled' | 'no-cwd' | 'no-button' | 'not-cleared' }
ObjC.import('AppKit');
ObjC.import('ApplicationServices');
ObjC.bindFunction('AXIsProcessTrusted', ['bool', []]);
ObjC.bindFunction('AXUIElementCreateApplication', ['id', ['int']]);
ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id *']]);
ObjC.bindFunction('AXUIElementSetAttributeValue', ['int', ['id', 'id', 'id']]);
ObjC.bindFunction('AXUIElementPerformAction', ['int', ['id', 'id']]);

const BUNDLE = 'com.tencent.workbuddy.mac';
const YES = $.NSNumber.numberWithBool(true);

function attr(el, name) {
  const ref = Ref();
  return $.AXUIElementCopyAttributeValue(el, $(name), ref) === 0 ? ref[0] : null;
}
function text(value) {
  const s = value ? ObjC.unwrap(value) : '';
  return typeof s === 'string' ? s : '';
}

// 界面里有没有填着这段提示词的输入框、工作目录有没有选中本项目，以及可点的发送按钮
function scan(app, prompt, folder) {
  const stack = [app];
  const buttons = [];
  let filled = false;
  let cwd = false;
  for (let n = 0; stack.length && n < 5000; n++) {
    const el = stack.pop();
    const role = text(attr(el, 'AXRole'));
    if (role === 'AXTextArea' && text(attr(el, 'AXValue')).includes(prompt)) filled = true;
    if (role === 'AXPopUpButton' && text(attr(el, 'AXTitle')).trim() === folder) cwd = true;
    if (role === 'AXButton' && /^(发送|send)$/i.test(text(attr(el, 'AXDescription')) || text(attr(el, 'AXTitle')))) {
      const enabled = attr(el, 'AXEnabled');
      if (enabled && ObjC.unwrap(enabled)) buttons.push(el);
    }
    const kids = attr(el, 'AXChildren');
    if (kids) for (let i = kids.count - 1; i >= 0; i--) stack.push(kids.objectAtIndex(i));
  }
  return { filled, cwd, buttons };
}

function run([link, prompt, folder]) {
  const ws = $.NSWorkspace.sharedWorkspace;
  const before = Number(ws.frontmostApplication.processIdentifier);
  ws.openURL($.NSURL.URLWithString(link));
  // 没有权限时链接照样打开，用户自己点发送
  if (!$.AXIsProcessTrusted()) return JSON.stringify({ sent: false, why: 'denied' });
  const running = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(BUNDLE);
  if (!running.count) return JSON.stringify({ sent: false, why: 'not-running' });
  const pid = Number(running.objectAtIndex(0).processIdentifier);
  const app = $.AXUIElementCreateApplication(pid);
  // Electron 程序默认不提供界面结构，要先打开这个开关
  $.AXUIElementSetAttributeValue(app, $('AXManualAccessibility'), YES);

  // 连续两次都就绪才点，避开界面刚切换的瞬间
  let seen;
  let ready = 0;
  const deadline = Date.now() + 12000;
  do {
    delay(0.5);
    seen = scan(app, prompt, folder);
    ready = seen.filled && seen.cwd && seen.buttons.length === 1 ? ready + 1 : 0;
  } while (ready < 2 && Date.now() < deadline);
  if (ready < 2) {
    // 发送按钮找不到、或有好几个分不清是哪个时也不点
    return JSON.stringify({ sent: false, why: !seen.filled ? 'not-filled' : !seen.cwd ? 'no-cwd' : 'no-button' });
  }
  $.AXUIElementPerformAction(seen.buttons[0], $('AXPress'));

  let sent = false;
  for (let i = 0; i < 6 && !sent; i++) {
    delay(0.5);
    sent = !scan(app, prompt, folder).filled;
  }
  if (!sent) return JSON.stringify({ sent: false, why: 'not-cleared' });
  // WorkBuddy 收到链接会自己跳到最前面：发完把用户原来的窗口切回来
  if (before !== pid) $.AXUIElementSetAttributeValue($.AXUIElementCreateApplication(before), $('AXFrontmost'), YES);
  return JSON.stringify({ sent: true });
}
