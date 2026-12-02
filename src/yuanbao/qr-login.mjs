// 扫码登录：本机 Chromium（Chrome / Edge）里打开元宝网页，用户自己用微信或 QQ 扫，
// 站点走完 OAuth 后会把登录态写进 localStorage，插件通过 CDP 读出来。
//
// 为什么不自己拼 qrconnect + /api/open/cauth/login：
//   · cauth 只认站点运行时才知道的 appId（wx12b75947931a04ec 那种是开放平台 appid，
//     不是 cauth 的 appId），猜错就是「参数错误(无效appid)」；
//   · 微信和 QQ 是两套授权流程，站点改版就得重写。
// 让站点自己登录、插件只拿结果，协议变化对插件透明。
//
// 浏览器用独立临时 profile：不碰用户日常浏览器，不依赖它是否已登录；
// 登录完成后关窗口、删 profile，token 只进 magpie 的账号库。

import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import net from "node:net"

export const LOGIN_URL = "https://yuanbao.tencent.com/"

/** 登录态在网页 localStorage 里的键。新版网页用 yb_*；hun_yuan_qyn_* 是旧键，保留兼容。 */
export const TOKEN_KEYS = ["yb_token", "hun_yuan_qyn_token"]
export const USER_ID_KEYS = ["yb_user_id", "hun_yuan_qyn_user_id"]
/** 登录资料缓存（含 userId / nickName），上面两个键都读不到时兜底 */
export const AUTH_INFO_KEY = "LOCAL_AUTH_INFO_KEY_yuanbao.tencent.com"

/** CDP 不可用 / 登录窗口异常 */
export class QrLoginError extends Error {
  constructor(message) {
    super(message)
    this.name = "QrLoginError"
  }
}

/**
 * 找出可用的 Chromium 浏览器。显式路径优先，其次环境变量，最后常见安装位置。
 * @param {string} [explicit]
 * @returns {string} 找到的可执行文件；没有则空串
 */
export function findBrowser(explicit) {
  for (const p of browserCandidates(explicit)) {
    try {
      if (existsSync(p)) return p
    } catch {
      /* 忽略无权限路径 */
    }
  }
  return ""
}

/** @param {string} [explicit] */
export function browserCandidates(explicit) {
  const env = process.env
  const out = []
  if (explicit) out.push(explicit)
  if (env.MAGPIE_YUANBAO_BROWSER) out.push(env.MAGPIE_YUANBAO_BROWSER)

  if (process.platform === "win32") {
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean)
    for (const root of roots) {
      out.push(join(root, "Google/Chrome/Application/chrome.exe"))
      out.push(join(root, "Microsoft/Edge/Application/msedge.exe"))
    }
  } else if (process.platform === "darwin") {
    out.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    )
  } else {
    out.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
    )
  }
  return [...new Set(out.map((p) => String(p || "").trim()).filter(Boolean))]
}

/** 让系统分配一个空闲端口（CDP 需要具体端口号） */
async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = addr && typeof addr === "object" ? addr.port : 0
      srv.close(() => (port ? resolve(port) : reject(new Error("没有拿到空闲端口"))))
    })
  })
}

async function httpJson(url, timeoutMs = 1500) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return await res.json()
}

async function connectWs(wsUrl, timeoutMs = 8000) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new QrLoginError("CDP WebSocket 握手超时")), timeoutMs)
    ws.addEventListener("open", () => {
      clearTimeout(timer)
      resolve()
    })
    ws.addEventListener("error", () => {
      clearTimeout(timer)
      reject(new QrLoginError("CDP WebSocket 连接失败"))
    })
  })

  let nextId = 1
  /** @type {Map<number, {resolve: Function, reject: Function}>} */
  const pending = new Map()
  ws.addEventListener("message", (ev) => {
    let msg
    try {
      msg = JSON.parse(typeof ev.data === "string" ? ev.data : "")
    } catch {
      return
    }
    if (!msg || typeof msg.id !== "number") return
    const slot = pending.get(msg.id)
    if (!slot) return
    pending.delete(msg.id)
    if (msg.error) slot.reject(new Error(`CDP ${msg.error.message ?? "error"}`))
    else slot.resolve(msg.result)
  })

  function send(method, params = {}, timeout = 20_000) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`CDP ${method} 超时`))
      }, timeout)
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }

  return {
    ws,
    send,
    async evaluate(expression) {
      const result = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      })
      if (result?.exceptionDetails) {
        const d = result.exceptionDetails
        throw new Error(`页面脚本异常：${d.exception?.description ?? d.text ?? "unknown"}`)
      }
      return result?.result?.value
    },
    close() {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    },
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** 等 Chrome 把 DevTools 端口开起来；浏览器提前退出要立刻报错 */
async function waitForDevtools(port, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastErr
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new QrLoginError("浏览器启动后立即退出（可能被安全软件拦截，或浏览器路径不对）")
    }
    try {
      return await httpJson(`http://127.0.0.1:${port}/json/version`, 1200)
    } catch (err) {
      lastErr = err
      await sleep(250)
    }
  }
  throw new QrLoginError(`等不到浏览器的调试端口 127.0.0.1:${port}（${lastErr?.message ?? lastErr}）`)
}

/** 找一个 page target；优先已经在元宝页上的 */
async function waitForPage(port, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastErr
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new QrLoginError("登录窗口已关闭")
    try {
      const list = await httpJson(`http://127.0.0.1:${port}/json/list`, 1500)
      const pages = (Array.isArray(list) ? list : []).filter(
        (t) => t && t.type === "page" && typeof t.webSocketDebuggerUrl === "string",
      )
      if (pages.length) {
        return pages.find((t) => String(t.url || "").includes("yuanbao.tencent.com")) || pages[0]
      }
    } catch (err) {
      lastErr = err
    }
    await sleep(250)
  }
  throw new QrLoginError(`浏览器里没有可用页面（${lastErr?.message ?? "超时"}）`)
}

// 点击「登录」按钮，把扫码弹窗叫出来。只点最内层、可见、文字完全匹配的元素。
const CLICK_LOGIN = `(() => {
  const text = (el) => ((el.innerText || el.textContent || "").trim())
  const match = /^(登录|立即登录|登录\\/注册|注册\\/登录)$/
  const all = [...document.querySelectorAll('button,a,div[role="button"],span')]
    .filter((el) => match.test(text(el)))
  const visible = all.filter((el) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"
  })
  const el = visible.sort((a, b) => text(a).length - text(b).length)[0]
  if (!el) return false
  el.click()
  return true
})()`

const READ_LOGIN = `(() => {
  try {
    const ls = window.localStorage
    const pick = (keys) => {
      for (const k of keys) {
        const v = ls.getItem(k)
        if (v) return v
      }
      return ""
    }
    let token = pick(${JSON.stringify(TOKEN_KEYS)})
    let userId = pick(${JSON.stringify(USER_ID_KEYS)})
    if (!userId) {
      // 扫码成功后站点还会写一份登录资料缓存；userId 从这里兜底
      try {
        const j = JSON.parse(ls.getItem(${JSON.stringify(AUTH_INFO_KEY)}) || "{}")
        userId = String(j.userId || "")
      } catch {}
    }
    return {
      token,
      userId,
      href: String(location.href || ""),
      ready: String(document.readyState || ""),
    }
  } catch (e) {
    return { token: "", userId: "", href: "", ready: "", error: String(e) }
  }
})()`

/** 读取当前页面的登录态（导出给测试/诊断用） */
export async function readLoginState(cdp) {
  return await cdp.evaluate(READ_LOGIN)
}

/**
 * 在已连上的页面里等扫码结果。
 *
 * @param {Awaited<ReturnType<typeof connectWs>>} cdp
 * @param {{timeoutMs?: number, child?: import("node:child_process").ChildProcess, intervalMs?: number,
 *          onReady?: (cdp: any) => Promise<void>|void}} [opts]
 */
export async function waitForWebToken(cdp, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || 300_000
  const intervalMs = Number(opts.intervalMs) || 1000
  const deadline = Date.now() + timeoutMs

  let clickedAt = 0
  let clicks = 0
  let lastHref = ""
  let onReadyDone = false

  while (Date.now() < deadline) {
    if (opts.child && opts.child.exitCode !== null) {
      throw new QrLoginError("登录窗口被关闭，扫码登录已取消")
    }
    if (cdp.ws.readyState !== 1) throw new QrLoginError("与登录页面的连接已断开")

    let state
    try {
      state = await cdp.evaluate(READ_LOGIN)
    } catch {
      await sleep(intervalMs)
      continue
    }
    if (!state || typeof state !== "object") {
      await sleep(intervalMs)
      continue
    }

    if (state.token) {
      // 站点先写 token 再写 userId，给 userId 留几秒
      if (state.userId) return { token: String(state.token), userId: String(state.userId), href: state.href }
      const uidDeadline = Date.now() + 5000
      while (Date.now() < uidDeadline) {
        await sleep(400)
        try {
          const s2 = await cdp.evaluate(READ_LOGIN)
          if (s2?.token && s2?.userId) {
            return { token: String(s2.token), userId: String(s2.userId), href: s2.href }
          }
        } catch {
          /* 页面可能正在跳转 */
        }
      }
      throw new QrLoginError("站点只写入了 token，没有写入 userId；请在网页里刷新后重试")
    }

    // 页面加载完成后注入测试钩子，然后尝试点「登录」叫出扫码框
    const onYuanbao = /yuanbao\.tencent\.com/.test(String(state.href || ""))
    if (!onReadyDone && state.ready === "complete" && onYuanbao) {
      onReadyDone = true
      try {
        await opts.onReady?.(cdp)
      } catch {
        /* 测试钩子失败不影响真实流程 */
      }
    }
    if (state.ready === "complete" && onYuanbao) {
      // 最多点两次：首次叫出弹窗，8 秒后补一次（站点偶尔把首屏按钮渲染得晚）。
      // 不再多点，避免反复点标题栏的「登录」把已经打开的弹窗关掉。
      if (clicks < 2 && (!clickedAt || Date.now() - clickedAt > 8000)) {
        clickedAt = Date.now()
        clicks += 1
        try {
          await cdp.evaluate(CLICK_LOGIN)
        } catch {
          /* 弹窗已经开着之类，忽略 */
        }
      }
    }
    lastHref = state.href || lastHref
    await sleep(intervalMs)
  }

  throw new QrLoginError(
    `等了 ${Math.round(timeoutMs / 1000)} 秒还没有完成扫码登录` +
      (lastHref ? `（页面停在 ${lastHref}）` : "") +
      "；重新运行登录命令即可。",
  )
}

/** 关掉浏览器。浏览器是独立临时 profile，杀掉进程树即可，不会影响用户日常浏览器。 */
async function stopBrowser(child, profile) {
  if (child && child.exitCode === null) {
    if (process.platform === "win32" && child.pid) {
      try {
        const taskkill = process.env.SystemRoot
          ? join(process.env.SystemRoot, "System32", "taskkill.exe")
          : "taskkill"
        const killer = spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        })
        killer.unref()
      } catch {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
      }
    } else {
      try {
        child.kill("SIGTERM")
      } catch {
        /* ignore */
      }
    }
    // 等它退出，最多 5 秒；之后强制不动了也无所谓，profile 在临时目录
    const deadline = Date.now() + 5000
    while (child.exitCode === null && Date.now() < deadline) await sleep(150)
  }
  if (profile) {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 })
        break
      } catch {
        await sleep(250)
      }
    }
  }
}

/**
 * 打开登录窗口，等用户扫码，返回站点写入的凭证。
 *
 * @param {{browserPath?: string, timeoutMs?: number, port?: number,
 *          onReady?: (cdp: any) => Promise<void>|void}} [opts]
 * @returns {Promise<{token: string, userId: string, href: string}>}
 */
export async function qrSignIn(opts = {}) {
  const exe = findBrowser(opts.browserPath)
  if (!exe) {
    throw new QrLoginError(
      "没有找到 Chrome 或 Edge。安装其中一个，或在插件选项「登录浏览器」里填浏览器 exe 的完整路径；" +
        "也可以改用「网页版 Token 导入」。",
    )
  }

  const port = Number(opts.port) || (await freePort())
  const profile = mkdtempSync(join(tmpdir(), "magpie-yb-login-"))
  // Chrome 136+ 只在非默认 profile + 显式端口时接受远程调试
  const args = [
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-extensions",
    "--disable-background-networking",
    "--remote-allow-origins=*",
    "--window-size=1024,860",
    "--new-window",
    LOGIN_URL,
  ]

  const child = spawn(exe, args, { stdio: "ignore", windowsHide: false })
  let cdp
  try {
    await waitForDevtools(port, child, 20_000)
    const page = await waitForPage(port, child, 15_000)
    cdp = await connectWs(page.webSocketDebuggerUrl)

    // 启动参数已经带了 URL；如果拿到的 target 不是元宝页，主动导航过去
    if (!String(page.url || "").includes("yuanbao.tencent.com")) {
      try {
        await cdp.send("Page.navigate", { url: LOGIN_URL })
      } catch {
        /* 导航失败时下面的轮询会给出具体状态 */
      }
    }

    return await waitForWebToken(cdp, {
      timeoutMs: opts.timeoutMs,
      child,
      onReady: opts.onReady,
    })
  } finally {
    try {
      cdp?.close()
    } catch {
      /* ignore */
    }
    await stopBrowser(child, profile)
  }
}
