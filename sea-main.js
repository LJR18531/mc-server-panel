'use strict';
// SEA（Single Executable Application）引导：把 node.exe 改成"双击就能跑的面板"时，注入的是这一小段。
//
// 为什么不是把 server-panel.js 整个塞进 exe：面板要读同目录的 ui.html / 几个 json、还要用
// process.execPath 起 build-item-assets.js 和 selftest.js。把注入脚本做成"按 node 的方式加载外部 js"，
// server-panel.js 一行都不用改，__dirname、require('./zip-lite.js')、子进程全部照旧。
//
// 参数形状（Node 24 实测）：SEA 启动时 process.argv = [exe, exe, ...用户参数]，
// 第二个 exe 是注入脚本自己的路径，不是参数；而面板用 process.execPath + [script.js, ...] 起子进程时，
// 形状是 [exe, exe, script.js, ...]。两种都先归一化，再决定"这是面板"还是"这是要跑的脚本"。
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const exe = process.execPath;
const exeDir = path.dirname(exe);
const req = createRequire(exe);

let args = process.argv.slice(1);
while (args.length && path.resolve(args[0]) === path.resolve(exe)) args = args.slice(1);

const looksLikeScript = a => typeof a === 'string' && /\.(?:js|cjs)$/i.test(a);
let script, rest;

if (args.length && looksLikeScript(args[0])) {
  script = path.resolve(args[0]);
  rest = args.slice(1);
  let st;
  try { st = fs.statSync(script); } catch (e) {}
  if (!st || !st.isFile()) {
    console.error(path.basename(exe) + ": Cannot find module '" + args[0] + "'");
    process.exit(1);
  }
} else {
  script = path.join(exeDir, 'server-panel.js');
  rest = args;
  if (!fs.existsSync(script)) {
    console.error(path.basename(exe) + ': 缺少运行文件 ' + script + '（把面板压缩包解压完整再双击）');
    process.exit(1);
  }
}

process.argv = [exe, script, ...rest];
req(script);
