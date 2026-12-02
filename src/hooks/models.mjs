// ⑥ provider.models —— 登录后按账号拉真实模型列表
//
// 上游：POST /api/agent/model/list  {"agentId","projectId":""} → {modelList:[...]}
// 每条主模型带 subModelList（深度思考变体），请求时分别填 chatModelId / chatSubModelId。
// 拿不到（客户端没开 / 接口改了）→ 退回静态表，**不返回空表**。

import { DEFAULT_AGENT_ID, providerModels } from "../context.mjs"
import { ensureSession, resolveConfig } from "../yuanbao/bridge.mjs"
import { authedPost, cdpSession } from "../yuanbao/chat.mjs"
import { getWebSigner } from "../yuanbao/web-qimei.mjs"
import { createWebSession } from "../yuanbao/web-session.mjs"

const CACHE_TTL_MS = 5 * 60_000
let cache = { at: 0, list: null }

/** 单个模型条目 → 插件条目 */
function entryOf(m, parent) {
  const model = String(m.chatModelId || m.modelId || m.model_id || m.id || "").trim()
  if (!model) return null
  const baseName = String(m.modelName || m.model_name || m.name || model).trim() || model
  const isSub = Boolean(parent)
  return {
    key: model,
    name: isSub ? `${parent.name} · ${baseName}` : baseName,
    model: parent ? parent.model : model,
    sub: isSub ? model : "",
    context: Number(m.contextLength || m.context_length || m.maxContextLength || 0) || (isSub ? 128_000 : 128_000),
    reasoning: isSub || /thinking|reason|t1|深度/i.test(`${baseName} ${model}`),
  }
}

/**
 * 从接口响应里抽出「主模型 + 深度思考子模型」。
 * agentModeModelList 是输入框里的模式开关（快速回答/深度思考），不是独立模型，跳过。
 */
export function normalizeModelList(json) {
  const root = json?.data && typeof json.data === "object" ? json.data : json
  const raw = root?.modelList || root?.model_list || root?.list || []
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  const push = (e) => {
    if (!e) return
    // 主模型和子模型可能同 id（如 deep_seek_v3 的 sub 叫 deep_seek，不同 id）
    if (seen.has(e.key)) return
    seen.add(e.key)
    out.push(e)
  }
  for (const m of raw) {
    if (!m || typeof m !== "object") continue
    const main = entryOf(m, null)
    if (!main) continue
    push(main)
    const subs = m.subModelList || m.sub_model_list || []
    if (Array.isArray(subs)) {
      for (const s of subs) push(entryOf(s, main))
    }
  }
  return out
}

async function fetchModelList(session) {
  const { response, json, text } = await authedPost(
    session,
    "/api/agent/model/list",
    { agentId: DEFAULT_AGENT_ID, projectId: "" },
    20_000,
  )
  if (!response.ok) throw new Error(`模型列表 HTTP ${response.status}：${text.slice(0, 160)}`)
  if (!json) throw new Error(`模型列表返回不是 JSON：${text.slice(0, 160)}`)
  return normalizeModelList(json)
}

export function modelsHook(_input, options = {}) {
  const cfg = resolveConfig(options)
  return async (getAuth) => {
    const now = Date.now()
    if (cache.list && now - cache.at < CACHE_TTL_MS) return providerModels(cache.list)
    try {
      const auth = typeof getAuth === "function" ? await getAuth() : undefined
      const meta = auth?.metadata ?? {}
      const session =
        meta.mode === "web"
          ? createWebSession(auth, await getWebSigner())
          : cdpSession(await ensureSession(cfg))
      const list = await fetchModelList(session)
      if (list.length) {
        cache = { at: now, list }
        return providerModels(list)
      }
    } catch {
      /* 客户端没开 / 网页 SDK 不可用 / 接口异常 → 静态表 */
    }
    return providerModels()
  }
}
