// 元宝客户端桥：从运行中的桌面客户端取登录态、设备指纹、uskey
//
// 元宝的 /api/chat 带风控：每个请求必须带
//   X-Uskey / X-Bus-Params-Md5 / X-Timestamp
// 这一组由客户端原生 DTMP 的 kQimei 模型现签（一次一签），JS 侧没有算法可复刻。
// 所以本插件不重写签名，而是通过 CDP 让客户端自己签 —— 这也是它必须依赖
// 「打补丁的客户端在跑」的原因。
//
// 设备头同理来自客户端原生 get_data_report_params + localStorage 里的指纹缓存。

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { connectCdp, waitForCdp, CdpUnavailable } from "./cdp.mjs"

/** 登录态缺失 / 客户端未登录 */
export class AuthMissing extends Error {
  constructor(message) {
    super(message)
    this.name = "AuthMissing"
    this.signIn = "expired"
  }
}

/** 读取插件选项（兼容中英文键、环境变量） */
export function resolveConfig(options = {}) {
  const opt = options && typeof options === "object" ? options : {}
  const exePath = String(
    opt["客户端路径"] || opt.exePath || process.env.MAGPIE_YUANBAO_EXE || "",
  ).trim()
  const port = Number(opt["CDP 端口"] || opt.cdpPort || process.env.MAGPIE_YUANBAO_CDP_PORT || 9222) || 9222
  const networkType = String(opt["网络类型"] || opt.networkType || process.env.MAGPIE_YUANBAO_NET || "").trim()
  const launchWaitMs = Number(opt["启动等待毫秒"] || opt.launchWaitMs || 25_000) || 25_000
  // 扫码登录：浏览器路径可显式指定；超时按秒写，默认 5 分钟
  const browserPath = String(
    opt["登录浏览器"] || opt.browserPath || process.env.MAGPIE_YUANBAO_BROWSER || "",
  ).trim()
  const qrTimeoutSec = Number(opt["扫码超时秒"] || opt.qrTimeoutSec || process.env.MAGPIE_YUANBAO_QR_TIMEOUT || 300)
  const qrTimeoutMs = (Number.isFinite(qrTimeoutSec) && qrTimeoutSec > 0 ? qrTimeoutSec : 300) * 1000
  return { exePath, port, networkType, launchWaitMs, browserPath, qrTimeoutMs }
}

/** 一个进程里只保留一条 CDP 会话；断线自动重连 */
let session = null

/**
 * 拿到可用的 CDP 会话。必要时启动打过补丁的客户端。
 *
 * @param {ReturnType<typeof resolveConfig>} cfg
 */
export async function ensureSession(cfg) {
  if (session) {
    try {
      if (await session.cdp.hasTauri()) return session.cdp
    } catch {
      /* 页面已关闭 → 重连 */
    }
    try {
      session.cdp.close()
    } catch {
      /* ignore */
    }
    session = null
  }

  let cdp
  try {
    cdp = await connectCdp({ port: cfg.port })
    if (!(await cdp.hasTauri())) {
      cdp.close()
      throw new CdpUnavailable("调试端口上的页面没有 Tauri IPC")
    }
  } catch (err) {
    if (!cfg.exePath) {
      throw new CdpUnavailable(
        `${err?.message ?? err}\n没有配置「客户端路径」，无法自动启动。` +
          `请在插件选项里填打好补丁的 yuanbao.exe，或手动启动后再试。`,
      )
    }
    if (!existsSync(cfg.exePath)) {
      throw new CdpUnavailable(
        `配置的客户端不存在：${cfg.exePath}\n` +
          `先运行 npm run setup-runtime 生成补丁副本，或把「客户端路径」改成实际路径。`,
      )
    }
    launchApp(cfg.exePath)
    cdp = await waitForCdp({ port: cfg.port, timeoutMs: cfg.launchWaitMs })
  }

  session = { cdp, at: Date.now() }
  return cdp
}

/** 启动客户端（分离进程，magpie 退出不影响它） */
function launchApp(exePath) {
  const child = spawn(exePath, [], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
    cwd: exePath.replace(/[\\/][^\\/]+$/, ""),
  })
  child.unref()
}

/** 把异常里的 CDP 会话丢弃，下次自动重连 */
export function dropSession() {
  if (!session) return
  try {
    session.cdp.close()
  } catch {
    /* ignore */
  }
  session = null
}

/**
 * 读一次客户端上下文：登录态 + 设备指纹。
 *
 * 返回的字段名与元宝请求头一一对应，见 headers.mjs。
 *
 * @param {any} cdp
 */
export async function readClientContext(cdp) {
  const snapshot = await cdp.evaluate(`(async () => {
    const out = { ok: false }
    try {
      const p = await window.__TAURI_INTERNALS__.invoke('get_data_report_params', {})
      out.report = (p && p.data) || null
    } catch (e) { out.reportError = String(e) }
    try {
      const all = JSON.parse(localStorage.getItem('yb_qimei_fingerprint_cache') || '{}')
      const key = out.report && out.report.app_key
      const fp = (key && all[key]) || Object.values(all)[0] || {}
      out.fp = fp
    } catch (e) { out.fpError = String(e) }
    try {
      out.token = localStorage.getItem('X-Token') || ''
      out.userId = localStorage.getItem('X-ID') || ''
      out.appVersion = localStorage.getItem('X-AppVersion') || ''
      out.channel = localStorage.getItem('X-Channel') || ''
      out.instanceId = localStorage.getItem('X-Instance-Id') || ''
      out.a3 = localStorage.getItem('X-A3') || ''
    } catch (e) { out.lsError = String(e) }
    try {
      const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection
      out.connType = (conn && conn.type) || ''
    } catch {}
    out.ok = true
    return out
  })()`)

  if (!snapshot?.ok) throw new Error("读取客户端上下文失败")
  if (!snapshot.token || !snapshot.userId) {
    throw new AuthMissing(
      "元宝客户端未登录（读不到 X-Token / X-ID）。请在客户端里扫码登录后再试，" +
        "登录后无需重启 magpie，直接重试即可。",
    )
  }

  const report = snapshot.report || {}
  const fp = snapshot.fp || {}
  return {
    userId: String(snapshot.userId),
    token: String(snapshot.token),
    appVersion: String(snapshot.appVersion || ""),
    channel: String(snapshot.channel || ""),
    instanceId: String(snapshot.instanceId || "1"),
    qimei36: String(report.qimei36 || snapshot.a3 || ""),
    osVersion: String(report.os_version || ""),
    manufacture: String(report.manufacture || ""),
    deviceModel: String(report.device_model || ""),
    deviceName: String(report.device_name || ""),
    appKey: String(report.app_key || ""),
    tridChannel: String(report.trid_channel || ""),
    h38: String(fp.h38 || ""),
    uuid: String(fp.uuid || ""),
    netType: String(snapshot.connType || ""),
  }
}

/**
 * 现签一组 X-Uskey / X-Bus-Params-Md5 / X-Timestamp。
 *
 * 注意：这一组和请求强绑定（服务端按时间窗校验，重复用同一组会被 21007 拒），
 * 所以每次上游请求都必须重新签。
 *
 * @param {any} cdp
 * @returns {Promise<{uskey: string, busParamsMd5: string, timestamp: number}>}
 */
export async function signUsKey(cdp) {
  const trio = await cdp.evaluate(`(async () => {
    const rid = 'biz_model_async_call_callback_kQimei_kGetUSKeyInfo_' + Math.random().toString(36).slice(2, 8)
    const r = await window.__TAURI_INTERNALS__.invoke('biz_model_async_call', {
      model: 'kQimei', method: 1, params: {}, callbackId: rid
    })
    let d = r
    if (r && typeof r.data === 'string') {
      try { d = JSON.parse(r.data) } catch { d = r }
    }
    const payload = (d && d.data) || {}
    return {
      code: d && d.code,
      uskey: payload.uskey || '',
      bus_params_md5: payload.bus_params_md5 || '',
      timestamp: payload.timestamp || 0,
    }
  })()`)

  if (!trio || trio.code !== 0 || !trio.uskey || !trio.bus_params_md5 || !trio.timestamp) {
    throw new Error(
      `客户端签名失败（kQimei code=${trio?.code ?? "?"}）。` +
        `常见原因：客户端尚未完成设备初始化，稍等几秒重试；仍失败请重启客户端。`,
    )
  }
  return { uskey: trio.uskey, busParamsMd5: trio.bus_params_md5, timestamp: Number(trio.timestamp) }
}

/**
 * 登录时读账号信息（昵称尽量取，取不到不阻塞）。
 *
 * @param {any} cdp
 */
export async function readAccountLabel(cdp) {
  try {
    const name = await cdp.evaluate(`(async () => {
      try {
        const raw = localStorage.getItem('X-UserName') || localStorage.getItem('X-NickName') || ''
        if (raw) return decodeURIComponent(raw)
      } catch {}
      try {
        const el = document.querySelector('[class*="user-name"], [class*="nickname"]')
        if (el && el.textContent) return el.textContent.trim()
      } catch {}
      return ''
    })()`)
    return String(name || "")
  } catch {
    return ""
  }
}
