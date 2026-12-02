// 极简 CDP 客户端：只做 Runtime.evaluate
//
// 为什么不用 playwright：插件要能在任意 magpie 进程里跑，不额外装几十 MB 依赖。
// Node 22+ 自带全局 WebSocket，够用。
//
// WebView2 只有在启动参数里带 --remote-debugging-port 才会开这个端口 ——
// 元宝自己设置了 additional_browser_args，环境变量 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
// 会被忽略，所以必须用打好补丁的 exe（scripts/setup-runtime.mjs）。

const DEFAULT_PORT = 9222

/** CDP 不可用（没启动/没打补丁/端口不对） */
export class CdpUnavailable extends Error {
  constructor(message) {
    super(message)
    this.name = "CdpUnavailable"
  }
}

/**
 * 连接元宝客户端的 WebView2。
 *
 * @param {{port?: number, host?: string, timeoutMs?: number}} [opts]
 * @returns {Promise<CdpSession>}
 */
export async function connectCdp(opts = {}) {
  const host = opts.host || "127.0.0.1"
  const port = Number(opts.port) || DEFAULT_PORT
  const listUrl = `http://${host}:${port}/json/list`
  let targets
  try {
    const res = await fetch(listUrl, { signal: AbortSignal.timeout(opts.timeoutMs ?? 3000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    targets = await res.json()
  } catch (err) {
    throw new CdpUnavailable(
      `连不上元宝客户端的调试端口 ${host}:${port}（${err?.message ?? err}）。` +
        `请启动打好补丁的客户端，或运行 npm run setup-runtime 生成一份。`,
    )
  }

  const pages = (Array.isArray(targets) ? targets : []).filter(
    (t) => t && t.type === "page" && typeof t.url === "string" && t.url.includes("tencent.yuanbao"),
  )
  if (!pages.length) {
    throw new CdpUnavailable("调试端口开着，但没有找到 tencent.yuanbao 页面（客户端可能还在加载）。")
  }
  // 优先主聊天页：window.__TAURI_INTERNALS__ 在所有页面都有，聊天页最稳定
  const target =
    pages.find((t) => /\/chat\b/.test(t.url) || t.url.includes("conversation=")) || pages[0]

  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new CdpUnavailable("CDP WebSocket 握手超时")), opts.timeoutMs ?? 5000)
    ws.addEventListener("open", () => {
      clearTimeout(timer)
      resolve()
    })
    ws.addEventListener("error", (e) => {
      clearTimeout(timer)
      reject(new CdpUnavailable(`CDP WebSocket 连接失败：${e?.message ?? "unknown"}`))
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

  /** @param {string} method @param {Record<string, unknown>} [params] */
  function send(method, params = {}) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`CDP ${method} 超时`))
      }, 20_000)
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
    target,
    /**
     * 在页面主世界里执行一段 async 表达式，返回 JSON 值。
     * @param {string} expression
     */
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
    /** 页面里是否存在 Tauri IPC（说明这是元宝自己的 WebView，不是普通浏览器） */
    async hasTauri() {
      return Boolean(await this.evaluate("Boolean(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke)"))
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

/**
 * 等 CDP 起来（客户端刚启动时页面还没就绪）。
 *
 * @param {{port?: number, host?: string, timeoutMs?: number, intervalMs?: number}} opts
 */
export async function waitForCdp(opts = {}) {
  const deadline = Date.now() + (opts.timeoutMs ?? 25_000)
  const interval = opts.intervalMs ?? 700
  let lastErr
  while (Date.now() < deadline) {
    try {
      const cdp = await connectCdp({ ...opts, timeoutMs: 1500 })
      if (await cdp.hasTauri()) return cdp
      cdp.close()
      lastErr = new Error("页面里没有 Tauri IPC")
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, interval))
  }
  throw new CdpUnavailable(
    `等了 ${Math.round((opts.timeoutMs ?? 25_000) / 1000)} 秒仍连不上元宝调试端口：${lastErr?.message ?? lastErr}`,
  )
}
