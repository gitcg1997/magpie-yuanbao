// 元宝上游调用：建会话 + 发消息（SSE）
//
// 两个端点都受风控保护：每次请求都要一组新的 uskey / timestamp，并且
// X-Traceparent 必须唯一（重复 = 21007「回答拉取失败」）。

import { API_BASE, DEFAULT_AGENT_ID } from "../context.mjs"
import { AuthMissing, readClientContext, signUsKey } from "./bridge.mjs"
import { buildHeaders, newTraceparent } from "./headers.mjs"
import { UpstreamError } from "./sse.mjs"

/** 建会话：POST /api/user/agent/conversation/create  {"agentId"} → {"id": cid} */
export async function createConversation({ cdp, session, agentId = DEFAULT_AGENT_ID }) {
  const r = await authedPost(session || cdp, "/api/user/agent/conversation/create", { agentId }, 30_000)
  if (!r.response.ok) throw httpError(r.response.status, r.json, r.text, "建会话")
  const cid = r.json && (r.json.id || r.json.data?.cid || r.json.data?.id)
  if (!cid) throw new UpstreamError(`建会话返回里没有 id：${r.text.slice(0, 200)}`, { raw: r.text })
  return { cid: String(cid), ctx: r.ctx }
}

/** 桌面客户端会话：ctx 和签名都从 CDP 现取 */
export function cdpSession(cdp) {
  return {
    mode: "client",
    context: () => readClientContext(cdp),
    async freshHeaders() {
      const ctx = await readClientContext(cdp)
      const trio = await signUsKey(cdp)
      return { ctx, headers: buildHeaders(ctx, trio, newTraceparent()) }
    },
  }
}

/** 兼容旧的「直接传 cdp」调用；新代码传 session（网页版/客户端通用） */
function sessionOf(cdpOrSession) {
  return cdpOrSession && typeof cdpOrSession.freshHeaders === "function" ? cdpOrSession : cdpSession(cdpOrSession)
}

/**
 * 带设备签名和登录态发一个 JSON POST（现签 uskey + 唯一 traceparent）。
 *
 * @returns {Promise<{response: Response, json: any, text: string, ctx: any}>}
 */
export async function authedPost(cdpOrSession, path, body, timeoutMs = 30_000) {
  const session = sessionOf(cdpOrSession)
  const { ctx, headers } = await session.freshHeaders()
  const response = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* 非 JSON 响应留给调用方判断 */
  }
  return { response, json, text, ctx }
}

/**
 * 带设备签名和登录态发一个 GET（额度查询等只读接口）。
 *
 * @returns {Promise<{response: Response, json: any, text: string, ctx: any}>}
 */
export async function authedGet(cdpOrSession, path, timeoutMs = 30_000) {
  const session = sessionOf(cdpOrSession)
  const { ctx, headers } = await session.freshHeaders()
  const response = await fetch(`${API_BASE}${path}`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* 非 JSON 响应留给调用方判断 */
  }
  return { response, json, text, ctx }
}

/**
 * 验证登录态是否还有效（登录时用）。
 *
 * 选 /api/agent/model/list 而不是建会话：它同样受登录态保护，但没有副作用
 * （不会在用户会话列表里留下垃圾会话）。
 *
 * @returns {Promise<{ok: boolean, status: number, code?: string|number, message?: string}>}
 */
export async function probeSession(cdp) {
  const r = await authedPost(cdp, "/api/agent/model/list", { agentId: DEFAULT_AGENT_ID, projectId: "" }, 20_000)
  if (r.response.ok) return { ok: true, status: r.response.status }
  const code = r.json?.error?.code ?? r.json?.code
  const message = r.json?.error?.message ?? r.json?.message ?? r.text.slice(0, 160)
  return { ok: false, status: r.response.status, code, message }
}

/**
 * 发一条消息。
 *
 * @returns {Promise<{status: number, response: Response, ctx: any}>}
 */
export async function postChat({ cdp, session, cid, model, subModelId = "", prompt, signal }) {
  const s = sessionOf(session || cdp)
  const { ctx, headers } = await s.freshHeaders()
  const body = buildChatBody(model, prompt, subModelId)
  const response = await fetch(`${API_BASE}/api/chat/${encodeURIComponent(cid)}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: signal || AbortSignal.timeout(10 * 60_000),
  })

  if (!response.ok) {
    const text = await response.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      /* ignore */
    }
    throw httpError(response.status, json, text, "发送消息")
  }
  return { status: response.status, response, ctx }
}

/**
 * 非 200 的统一错误：登录失效 vs 其他。
 * 23000「登录已过期」= 账号 token 被服务端吊销（客户端退出登录/风控），只能重新登录。
 */
function httpError(status, json, text, action) {
  const code = json?.error?.code ?? json?.code
  const message = json?.error?.message ?? json?.message ?? text.slice(0, 200)
  if (status === 401 || code === 23000 || /登录已过期|未登录/.test(String(message))) {
    return new AuthMissing(
      `${action}失败：元宝登录态已失效（HTTP ${status}${code ? ` / ${code}` : ""}：${message}）。` +
        `请在元宝客户端或网页版里重新登录，再重新导入一次登录态。`,
    )
  }
  return new UpstreamError(`${action}失败：HTTP ${status} ${message}`, { code, raw: text })
}

/** 元宝 /api/chat 的请求体（字段集来自真实抓包，缺字段可能导致风控） */
export function buildChatBody(model, prompt, subModelId = "") {
  const sub = String(subModelId || "")
  const atom = sub || model
  return {
    prompt,
    displayPrompt: prompt,
    displayPromptType: 1,
    agentId: DEFAULT_AGENT_ID,
    isTemporary: false,
    projectId: "",
    entry: 0,
    customIntent: "",
    chatModelId: model,
    chatSubModelId: sub,
    supportFunctions: ["openAutoSearchSwitch", "autoInternetSearch"],
    docOpenid: "",
    options: {
      imageIntention: { needIntentionModel: true, backendUpdateFlag: 2, intentionStatus: true },
    },
    multimedia: [],
    supportHint: 1,
    chatModelExtInfo: JSON.stringify({
      modelId: model,
      subModelId: sub,
      supportFunctions: { internetSearch: "" },
      internetSearch: "autoInternetSearch",
      agentModeModelSetting: { modelId: atom },
    }),
    applicationIdList: [],
    micAuthStatus: 1,
    micOccupancyStatus: 0,
    micOccupancyScene: "",
    stopLastChat: false,
    hideLastConv: false,
    groupChatId: "",
    offsetOfHour: 8,
    offsetOfMinute: 0,
    version: "v2",
    netSwitch: 3,
  }
}

/** 从 OpenAI messages 里取纯文本 */
export function textOf(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part) return ""
        if (typeof part === "string") return part
        if (part.type === "text" && typeof part.text === "string") return part.text
        return ""
      })
      .join("")
  }
  return ""
}

/**
 * 把 OpenAI messages 拍平成一段带角色的文本（客户端历史无法原样复用时的兜底）。
 *
 * 元宝的 /api/chat 只接受「这一轮的用户输入」，历史在服务端按 cid 保存。
 * 当插件拿不到与 cid 匹配的历史（重启、分支、客户端改写了历史），
 * 就把整段对话渲染成提示词，开一个新会话 —— 语义仍然连续。
 */
export function renderTranscript(messages) {
  const parts = []
  for (const m of messages) {
    const role = String(m?.role || "user")
    const text = textOf(m?.content).trim()
    if (!text) continue
    if (role === "system" || role === "developer") parts.push(`[系统设定]\n${text}`)
    else if (role === "assistant") parts.push(`[助手]\n${text}`)
    else if (role === "tool") parts.push(`[工具结果]\n${text}`)
    else parts.push(`[用户]\n${text}`)
  }
  if (parts.length <= 1) return parts.join("\n\n")
  return `${parts.join("\n\n")}\n\n[要求]\n以上是此前的对话记录，请直接继续回答最后一条用户消息，不要复述记录。`
}
