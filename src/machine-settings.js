// 本机通用的设置：存在 ~/.config/ateam/settings.json，本机所有项目的 ateam 服务共用一份。
// 现在只有「测试用的浏览器」：ego 的 profile 和账号登记本来就是整台电脑共用的，各项目分开选没有意义。
// 读的时候按文件修改时间缓存，别的项目改了，下次读到就生效

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir } from './install.js';

export const MACHINE_KEYS = ['testBrowser'];
const file = () => join(configDir(), 'settings.json');

let cache = { path: '', mtime: -1, data: {} };
export function machineSettings() {
  const path = file();
  let mtime = 0;
  try { mtime = statSync(path).mtimeMs; } catch { return {}; }
  if (cache.path === path && cache.mtime === mtime) return cache.data;
  let data = {};
  try {
    const j = JSON.parse(readFileSync(path, 'utf8'));
    if (j && typeof j === 'object') data = j;
  } catch {}
  cache = { path, mtime, data };
  return data;
}
// value 为 null 时删掉这一项（退回各项目自己的设置或默认值）
export function setMachineSetting(key, value) {
  const d = { ...machineSettings() };
  if (value === null) delete d[key]; else d[key] = value;
  mkdirSync(configDir(), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(d, null, 2)}\n`);
  renameSync(tmp, file());
  cache.mtime = -1;
}
