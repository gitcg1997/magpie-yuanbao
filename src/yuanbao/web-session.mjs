// 「网页版」会话：只要 token + userId，签名由 web-qimei 在本地完成
//
// 网页版登录态存在 localStorage（新版网页）：
//   yb_token    → X-Token          （旧版：hun_yuan_qyn_token）
//   yb_user_id  → X-ID             （旧版：hun_yuan_qyn_user_id）
//
// 请求头沿用桌面客户端那套（服务端按 X-AppVersion 校验版本）；
// 设备头里的 h38 / uuid 用网页 qimei 本地生成的，uskey 每请求现签。

import { buildHeaders, newTraceparent } from "./headers.mjs"
import { authedGet } from "./chat.mjs"
import { getWebSigner } from "./web-qimei.mjs"

/** 网页版当前版本号；服务端会按它做最低版本检查 */
export const WEB_APP_VERSION = "2.95.1"

export class WebAuthMissing extends Error {
  constructor(message) {
    super(message)
    this.name = "WebAuthMissing"
    this.signIn = "expired"
  }
}

/**
 * 解析用户粘贴的内容。兼容：
 *   - JSON {"token":"…","userId":"…"}（单行；CLI 的 Code: 输入框只收一行）
 *   - 单行 "token userId" / "token|userId" / "token,userId"
 *   - key=value，用换行 / ; / & 分隔（token=… / userId=… / x-token=… / x-id=…）
 *   - 两行：token 换行 userId（图形界面里粘贴多行时）
 */
export function parseWebSecret(raw) {
  const text = String(raw ?? "").trim()
  if (!text) throw new WebAuthMissing("没有收到登录信息")

  if (text.startsWith("{")) {
    try {
      const j = JSON.parse(text)
      const token = String(j.token || j["x-token"] || j.XToken || "").trim()
      const userId = String(j.userId || j.user_id || j["x-id"] || j.XID || j.id || "").trim()
      if (token) return { token, userId }
    } catch {
      /* 继续按文本解析 */
    }
  }

  // 单行粘贴是 CLI 的常态；能拆的只有分隔符，token 里不会有空格、; & , |
  const chunks = text
    .split(/[\r\n;&]+/)
    .map((s) => s.trim())
    .filter(Boolean)

  const fields = {}
  for (const line of chunks) {
    const m = line.match(/^\s*([A-Za-z_-]+)\s*[:=]\s*(.+?)\s*$/)
    if (m) fields[m[1].toLowerCase().replace(/_/g, "-")] = m[2]
  }
  const ft = fields["token"] || fields["x-token"]
  const fu = fields["userid"] || fields["user-id"] || fields["x-id"] || fields["id"]
  if (ft) return { token: ft, userId: fu || "" }

  if (chunks.length === 1) {
    const parts = chunks[0].split(/[\s|,]+/).map((s) => s.trim()).filter(Boolean)
    if (parts.length >= 2) return { token: parts[0], userId: parts[1] }
    return { token: chunks[0], userId: "" }
  }
  return { token: chunks[0], userId: chunks[1] || "" }
}

/** 服务端账号对象 → 插件上下文（字段与桌面 readClientContext 对齐） */
export function webContext(auth, device) {
  const meta = auth?.metadata ?? {}
  const h38 = String(device?.h38 || meta.h38 || "")
  return {
    userId: String(meta.userId || auth?.uid || ""),
    token: String(auth?.access || auth?.key || ""),
    appVersion: WEB_APP_VERSION,
    channel: "10065",
    instanceId: "1",
    qimei36: h38,
    osVersion: "Windows_11_Desktop",
    manufacture: "",
    deviceModel: "",
    deviceName: "",
    appKey: "",
    tridChannel: "",
    h38,
    uuid: String(device?.uuid || meta.uuid || h38),
    netType: "",
  }
}

/** loader / usage 共用的会话对象 */
export function createWebSession(auth, signer) {
  return {
    mode: "web",
    async context() {
      return webContext(auth, signer.device())
    },
    async freshHeaders() {
      const device = signer.device()
      const trio = signer.mint()
      const ctx = webContext(auth, device)
      return { ctx, headers: buildHeaders(ctx, trio, newTraceparent()) }
    },
  }
}

/** 登录校验：GET /api/getuserinfo → { userId, nickName, … } */
export async function webGetUserInfo(session) {
  const { response, json, text } = await authedGet(session, "/api/getuserinfo", 20_000)
  if (!response.ok) {
    const code = json?.error?.code ?? json?.code
    return { ok: false, status: response.status, code, message: json?.error?.message ?? text.slice(0, 160) }
  }
  const user = json?.data && typeof json.data === "object" ? { ...json, ...json.data } : json || {}
  return {
    ok: true,
    status: response.status,
    userId: String(user.userId || user.user_id || user.id || ""),
    nick: String(user.nickName || user.userName || user.nick_name || ""),
    raw: user,
  }
}

/** 用一段 token/userId 验证并生成 magpie 的登录结果 */
export async function webSignIn(rawSecret, { signer } = {}) {
  const { token, userId } = parseWebSecret(rawSecret)
  if (!userId) {
    throw new WebAuthMissing(
      "缺少 userId。CLI 只读一行：把 hun_yuan_qyn_token 和 hun_yuan_qyn_user_id 用空格或 | 连成一行再粘贴。",
    )
  }
  return await webSignInCredentials(token, userId, { signer })
}

/**
 * 已经拆好的 token/userId → 验证并生成 magpie 登录结果。
 * 扫码登录拿到的是两个独立字段，走这里。
 */
export async function webSignInCredentials(token, userId, { signer } = {}) {
  const t = String(token ?? "").trim()
  const u = String(userId ?? "").trim()
  if (!t) throw new WebAuthMissing("没有识别到 token；请粘贴 hun_yuan_qyn_token 和 hun_yuan_qyn_user_id")
  if (!u) throw new WebAuthMissing("缺少 userId（hun_yuan_qyn_user_id）")
  const s = signer || (await getWebSigner())
  const session = createWebSession({ access: t, uid: u, metadata: { mode: "web", userId: u } }, s)
  const info = await webGetUserInfo(session)
  if (!info.ok) {
    throw new WebAuthMissing(
      `网页版登录态验证失败（HTTP ${info.status}${info.code ? ` / ${info.code}` : ""}：${info.message}）。` +
        `请确认 token 与 userId 都是 yuanbao.tencent.com 同一账号、且网页里还能正常聊天。`,
    )
  }
  const realUid = info.userId || u
  const tail = realUid.slice(-6) || "unknown"
  return {
    type: "success",
    access: t,
    refresh: t,
    // 元宝 token 没有公开过期时间；失效时由 loader 的 401 触发重新登录
    expires: 0,
    accountId: info.nick ? `元宝·${info.nick}` : `元宝·${tail}`,
    uid: realUid,
    metadata: {
      mode: "web",
      userId: realUid,
      nick: info.nick || "",
      webVersion: WEB_APP_VERSION,
      h38: s.device().h38,
      uuid: s.device().uuid,
    },
  }
}
