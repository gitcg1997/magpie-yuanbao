// 元宝 SSE → OpenAI chat.completion.chunk
//
// 元宝的事件形状（2026-12-01 抓包）：
//   data: {"type":"text"}                                   ← 开始标记
//   event: speech_type / data: status                        ← 阶段标记
//   event: speech_type / data: deep_search_agent
//   data: {"type":"agentCapabilities", ...}
//   data: {"type":"deepSearchAgent","contents":[{"type":"text","text":"上海"}]}   ← 增量
//   data: [plugin: ...]  data: [MSGINDEX:2]
//   data: {"type":"meta","messageId":..., "tokenUsageInfo":{...}}
//   data: [TRACEID:...]
//   data: [DONE]
//
// 中间还会出现 {"type":"error","msg":"...","code":"21007"} —— 必须抛出去，
// 否则客户端会拿到一个空的正常回复。

/** 上游返回的业务错误（风控/会话/模型） */
export class UpstreamError extends Error {
  constructor(message, { code, raw } = {}) {
    super(message)
    this.name = "UpstreamError"
    this.code = code
    this.raw = raw
  }
}

/** 元宝的事件形状不统一：正文有的在 contents[].text，有的在顶层 msg */
function contentText(c) {
  if (!c || typeof c !== "object") return ""
  if (typeof c.text === "string") return c.text
  if (typeof c.msg === "string") return c.msg
  return ""
}

/** 从一帧 JSON 里捞正文增量 */
function textDeltaOf(obj) {
  if (!obj || typeof obj !== "object") return ""
  const type = String(obj.type || "")
  // deepSearch = 思考过程（单独走 reasoning_content），不是正文
  if (type === "error" || type === "deepSearch") return ""
  let out = ""
  if (typeof obj.msg === "string") out += obj.msg
  const contents = Array.isArray(obj.contents) ? obj.contents : []
  for (const c of contents) out += contentText(c)
  return out
}

/** 思考增量：thinking 模型先吐 deepSearch（思考中），再吐正文 */
function reasoningDeltaOf(obj) {
  if (!obj || typeof obj !== "object") return ""
  if (String(obj.type || "") !== "deepSearch") return ""
  let out = ""
  const contents = Array.isArray(obj.contents) ? obj.contents : []
  for (const c of contents) out += contentText(c)
  return out
}

/**
 * 增量解析器：喂文本，吐 OpenAI chunk 对象（或控制标记）。
 *
 * @param {{id: string, model: string, created?: number, includeUsage?: boolean}} meta
 */
export function createTranslator(meta) {
  const id = meta.id
  const model = meta.model
  const created = meta.created ?? Math.floor(Date.now() / 1000)
  let buffer = ""
  let usage = null
  let finished = false

  const chunk = (delta, finish = null, extra = {}) => ({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  })

  function handlePayload(payload) {
    if (payload === "[DONE]") {
      finished = true
      return { done: true }
    }
    // [TRACEID:...] / [plugin: ...] / [MSGINDEX:2] 是客户端 UI 用的标记，忽略
    if (!payload.startsWith("{")) return null

    let obj
    try {
      obj = JSON.parse(payload)
    } catch {
      return null
    }
    if (!obj || typeof obj !== "object") return null

    if (obj.type === "error") {
      throw new UpstreamError(String(obj.msg || "元宝返回错误"), { code: obj.code, raw: payload })
    }

    if (obj.type === "meta") {
      const u = obj.tokenUsageInfo
      if (u && typeof u === "object") {
        usage = {
          prompt_tokens: Number(u.promptTokens ?? u.prompt_tokens ?? 0) || 0,
          completion_tokens: Number(u.completionTokens ?? u.completion_tokens ?? 0) || 0,
          total_tokens: Number(u.totalTokens ?? u.total_tokens ?? 0) || 0,
        }
      }
      return null
    }

    const think = reasoningDeltaOf(obj)
    const text = textDeltaOf(obj)
    if (!think && !text) return null

    const delta = {}
    if (think) delta.reasoning_content = think
    if (text) delta.content = text
    return chunk(delta)
  }

  return {
    /**
     * @param {string} text 网络分片
     * @returns {Array<Record<string, unknown> | {done: true}>}
     */
    push(text) {
      buffer += text
      const out = []
      // SSE 帧以空行分隔；兼容 \r\n
      let idx
      while ((idx = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const frame = buffer.slice(0, idx)
        buffer = buffer.slice(idx + (buffer[idx] === "\r" ? 4 : 2))
        const dataLines = []
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
        }
        if (!dataLines.length) continue
        const payload = dataLines.join("\n")
        const r = handlePayload(payload)
        if (r) out.push(r)
      }
      return out
    },
    /** 流结束：补一个带 finish_reason 的 chunk（含 usage，若上游给了） */
    finish() {
      const extra = usage ? { usage } : {}
      return [chunk({}, "stop", extra)]
    },
    get usage() {
      return usage
    },
    get done() {
      return finished
    },
  }
}

/** 收集完整文本（非流式请求用） */
export function collectText(chunks) {
  let text = ""
  for (const c of chunks) {
    if (c && c.choices && c.choices[0] && c.choices[0].delta && typeof c.choices[0].delta.content === "string") {
      text += c.choices[0].delta.content
    }
  }
  return text
}
