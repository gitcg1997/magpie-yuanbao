#!/usr/bin/env node
// 生成一份「开了 CDP 调试端口」的元宝客户端副本
//
// 为什么要打补丁：元宝给 WebView2 传了自己的 additional_browser_args，
// 这种情况下环境变量 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 会被忽略，
// 只能改 exe 里那串参数本身。补丁是**等长替换**（只把参数换成
// --remote-debugging-port=9222 + 空格填充），不改变 PE 结构。
//
// 原始安装目录只读、不动；副本默认落在 %LOCALAPPDATA%\magpie-yuanbao\runtime。
//
// 用法：
//   node scripts/setup-runtime.mjs
//   node scripts/setup-runtime.mjs --src "E:\Program Files\Tencent\Yuanbao" --dest "D:\yb-cdp"
//
// ⚠ 复制前请先退出元宝客户端（文件被占用会复制失败）。

import { cpSync, existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { homedir } from "node:os"

const ARG_PATTERN = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection"
const REPLACEMENT = "--remote-debugging-port=9222"

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1]
  return fallback
}

function defaultSource() {
  const candidates = [
    process.env.YUANBAO_DIR,
    "E:\\Program Files\\Tencent\\Yuanbao",
    "C:\\Program Files\\Tencent\\Yuanbao",
    join(process.env.LOCALAPPDATA || "", "Programs", "Tencent", "Yuanbao"),
  ].filter(Boolean)
  return candidates.find((p) => existsSync(join(p, "yuanbao.exe"))) || candidates[0]
}

const src = resolve(arg("src", defaultSource()))
const dest = resolve(arg("dest", join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "magpie-yuanbao", "runtime")))

const srcExe = join(src, "yuanbao.exe")
if (!existsSync(srcExe)) {
  console.error(`找不到源客户端：${srcExe}\n用 --src 指定元宝安装目录。`)
  process.exit(1)
}

console.log(`源目录 : ${src}`)
console.log(`目标   : ${dest}`)

if (existsSync(dest)) {
  console.log("目标目录已存在：只更新 exe 补丁，不重新复制整棵树。")
  mkdirSync(dest, { recursive: true })
  copyFileSync(srcExe, join(dest, "yuanbao.exe"))
} else {
  mkdirSync(dest, { recursive: true })
  console.log("复制客户端（约 200MB，首次会慢一点）…")
  cpSync(src, dest, {
    recursive: true,
    force: true,
    filter: (from) => !/[\\/][^\\/]+\.lock$/i.test(from),
  })
}

const exePath = join(dest, "yuanbao.exe")
const buf = readFileSync(exePath)
const needle = Buffer.from(ARG_PATTERN, "utf8")
const repl = Buffer.from(REPLACEMENT.padEnd(ARG_PATTERN.length, " "), "utf8")
if (repl.length !== needle.length) throw new Error("内部错误：替换串长度不一致")

let count = 0
let idx = 0
while ((idx = buf.indexOf(needle, idx)) !== -1) {
  repl.copy(buf, idx)
  idx += needle.length
  count++
}

if (count > 0) {
  // 备份只在第一次做：yuanbao.exe.orig 是未打补丁的原件
  const backup = join(dest, "yuanbao.exe.orig")
  if (!existsSync(backup)) writeFileSync(backup, readFileSync(exePath))
  writeFileSync(exePath, buf)
  console.log(`已打补丁：替换 ${count} 处参数（等长），备份在 ${backup}`)
} else if (buf.indexOf(Buffer.from(REPLACEMENT, "utf8")) !== -1) {
  console.log("exe 已经是补丁版本，跳过。")
} else {
  console.error("没有找到目标参数串 —— 客户端版本可能变了。请把版本号反馈给插件作者。")
  process.exit(2)
}

console.log(`
完成。接下来：
  1) 关闭所有元宝窗口（原始版和副本不能同时用同一份 WebView2 配置）
  2) 启动：${exePath}
  3) 验证调试端口：curl http://127.0.0.1:9222/json/version
  4) 在元宝里登录后，把插件选项「客户端路径」填成上面这个 exe
`)
