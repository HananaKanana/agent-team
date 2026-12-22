// 由 accessibility.js 用 osascript -l JavaScript 运行（不是 Node 模块）。参数：check 只查；request 没授权时弹系统的授权框。
// 输出一行 JSON：{ trusted, bundle, name }。授权算在「负责的程序」头上：菜单栏启动的服务是 ateam，终端里运行的是那个终端
ObjC.import('AppKit');
ObjC.import('ApplicationServices');
ObjC.bindFunction('AXIsProcessTrustedWithOptions', ['bool', ['id']]);
ObjC.bindFunction('responsibility_get_pid_responsible_for_pid', ['int', ['int']]);

function run([mode]) {
  const trusted = $.AXIsProcessTrustedWithOptions($({ AXTrustedCheckOptionPrompt: mode === 'request' }));
  let bundle = null;
  let name = null;
  try {
    const pid = Number($.responsibility_get_pid_responsible_for_pid($.NSProcessInfo.processInfo.processIdentifier));
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
    bundle = ObjC.unwrap(app.bundleIdentifier) ?? null;
    name = ObjC.unwrap(app.localizedName) ?? null;
  } catch {}
  return JSON.stringify({ trusted, bundle, name });
}
