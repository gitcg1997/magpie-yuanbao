// 共享上下文：provider 身份、上游基址、模型表
//
// 元宝的模型是「主模型 + 子模型」两层：
//   请求里 chatModelId = 主模型（Hy4 / Hy3 / DeepSeek）
//           chatSubModelId = 子模型（深度思考变体）
// 选择「深度思考」时主模型不变、子模型填 hunyuan_deep_hy4 / hunyuan_t1 / deep_seek。
//
// 本插件把每个「可选项」注册成 magpie 的一个模型：
//   apiId = 子模型 id（没有子模型时就是主模型 id），显示名照客户端里的叫法。

/** 厂商 id（agent 里写 yuanbao/<模型>） */
export const PROVIDER = "yuanbao"

/** 卡片显示名：<中文> <English> */
export const PROVIDER_NAME = "腾讯元宝 TENCENT YUANBAO"

/** API 形状：OpenAI 兼容（loader 自己翻译元宝的 SSE） */
export const SDK = "@ai-sdk/openai-compatible"

/** 上游主机（桌面客户端用的就是它；web 站不加设备签名会被软拒） */
export const API_BASE = "https://api.yuanbao.tencent.com"

/** SDK 会拼成 <baseURL>/chat/completions */
export const BASE_V1 = `${API_BASE}/v1`

/** 默认智能体（抓包里的 agentId；元宝桌面端主对话） */
export const DEFAULT_AGENT_ID = "naQivTmsDa"

/** 默认模型（config.models 为空会导致「0 models」） */
export const DEFAULT_MODEL = "hunyuan_quick_hy4"

/**
 * 静态模型目录 —— 未登录时显示的就是这张表。
 *
 * 条目：{key, name, model, sub, context, reasoning}
 *   key   magpie 里的 apiId（唯一）
 *   model 上游 chatModelId
 *   sub   上游 chatSubModelId（空串 = 无子模型）
 *
 * 名字/层级来自 /api/agent/model/list 实测（2026-12-01，2.95.1）。
 */
const TABLE = [
  { key: "hunyuan_quick_hy4", name: "Hy4", model: "hunyuan_quick_hy4", sub: "", context: 32_000, reasoning: false },
  { key: "hunyuan_gpt_175B_0404", name: "Hy3", model: "hunyuan_gpt_175B_0404", sub: "", context: 128_000, reasoning: false },
  { key: "deep_seek_v3", name: "DeepSeek", model: "deep_seek_v3", sub: "", context: 128_000, reasoning: false },
  { key: "hunyuan_deep_hy4", name: "Hy4 · 深度思考", model: "hunyuan_quick_hy4", sub: "hunyuan_deep_hy4", context: 128_000, reasoning: true },
  { key: "hunyuan_t1", name: "Hy3 · 深度思考", model: "hunyuan_gpt_175B_0404", sub: "hunyuan_t1", context: 128_000, reasoning: true },
  { key: "deep_seek", name: "DeepSeek · 深度思考", model: "deep_seek_v3", sub: "deep_seek", context: 128_000, reasoning: true },
]

const DEFAULT_OUTPUT = 8_192

/** 运行期登记表：显示名 / apiId → {model, sub} */
const IDENTITY = new Map()
for (const e of TABLE) {
  IDENTITY.set(e.key, { model: e.model, sub: e.sub })
  IDENTITY.set(e.name, { model: e.model, sub: e.sub })
}

/** 给 config 钩子用的静态表（modalities 是数组、tool_call 带下划线） */
export function staticModels() {
  const out = {}
  for (const e of TABLE) {
    out[e.name] = {
      id: e.name,
      apiId: e.key,
      name: e.name,
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
      tool_call: false,
      reasoning: e.reasoning,
      limit: { context: e.context, output: DEFAULT_OUTPUT },
    }
  }
  return out
}

/**
 * 给 provider.models 用的 OpenCode Model 形状。
 *
 * @param {Array<{key: string, name: string, model: string, sub: string, context?: number, reasoning?: boolean}>} [list]
 *        登录后从 /api/agent/model/list 拿到的条目；省略则用静态表
 */
export function providerModels(list) {
  const rows = Array.isArray(list) && list.length ? list : TABLE
  const out = {}
  for (const e of rows) {
    const key = String(e.key || e.sub || e.model || e.name)
    const name = String(e.name || key)
    IDENTITY.set(key, { model: String(e.model), sub: String(e.sub || "") })
    IDENTITY.set(name, { model: String(e.model), sub: String(e.sub || "") })
    out[name] = {
      id: name,
      name,
      api: { id: key, url: BASE_V1, npm: SDK },
      status: "active",
      capabilities: {
        reasoning: Boolean(e.reasoning),
        attachment: false,
        toolcall: false,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: true },
      },
      limit: { context: Number(e.context) > 0 ? Number(e.context) : 128_000, output: DEFAULT_OUTPUT },
    }
  }
  return out
}

/**
 * 显示名 / apiId → 上游身份 {model, sub}。
 *
 * @param {unknown} model
 * @returns {{model: string, sub: string}}
 */
export function upstreamIdentity(model) {
  const raw = String(model ?? "").trim()
  if (!raw) return { model: DEFAULT_MODEL, sub: "" }
  const hit = IDENTITY.get(raw)
  if (hit) return hit
  // 兼容旧显示名（元宝·xxx）与直接传 chatModelId 的情况
  if (raw.startsWith("元宝")) {
    for (const e of TABLE) if (e.name === raw || `元宝·${e.name}` === raw) return { model: e.model, sub: e.sub }
  }
  return { model: raw, sub: "" }
}

/** 兼容旧名字：只取 chatModelId */
export function upstreamModelId(model) {
  return upstreamIdentity(model).model
}

/** 供动态模型表登记身份 */
export function rememberIdentity(key, identity) {
  IDENTITY.set(String(key), identity)
}
