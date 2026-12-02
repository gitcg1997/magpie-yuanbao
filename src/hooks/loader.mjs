// ④ auth.loader —— 接管 /chat/completions，把元宝的 SSE 翻译成 OpenAI 形状
//
// 做的事：
//   1. 每次请求现取登录态 + 现签 uskey（客户端桥，见 src/yuanbao/bridge.mjs）
//   2. 会话复用：同一段对话开一条元宝会话（cid），后续轮次只发最后一条用户消息；
//      历史对不上时退回「把整段对话渲染成提示词」开新会话
//   3. 流式/非流式都支持，错误按 magpie 契约分流：
//        登录失效 → 401 + X-Magpie-Sign-In: expired
//        客户端没开 → 503（提示怎么启动）
//        模型不可用 → 404（不打死账号）
//
// ⚠ 不要把 Response 的流读掉再包一层：直接把上游的事件翻成新的 SSE 流交回去。

import { createHash, randomUUID } from "node:crypto"
import { API_BASE, BASE_V1, DEFAULT_MODEL, upstreamIdentity } from "../context.mjs"
import {
  AuthMissing,
  ensureSession,
  dropSession,
  resolveConfig,
} from "../yuanbao/bridge.mjs"
import { CdpUnavailable } from "../yuanbao/cdp.mjs"
import { cdpSession, createConversation, postChat, renderTranscript, textOf } from "../yuanbao/chat.mjs"
import { collectText, createTranslator, UpstreamError } from "../yuanbao/sse.mjs"
import { WebSignerError, getWebSigner } from "../yuanbao/web-qimei.mjs"
import { createWebSession } from "../yuanbao/web-session.mjs"

/** 会话复用表：anchor → {cid, sent: string[], at}（LRU，最多 32 条） */
const conversations = new Map()
const MAX_CONVERSATIONS = 32

function errorResponse(status, code, message, headers = {}) {
  return new Response(JSON.stringify({ error: { type: "upstream_error", code, message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

/** 每条消息压成 `role\u0000text`，用于前缀比对 */
function flatten(messages) {
  return messages.map((m) => `${m?.role ?? "user"}\u0000${textOf(m?.content).trim()}`)
}

function anchorOf(messages) {
  const system = messages
    .filter((m) => m?.role === "system" || m?.role === "developer")
    .map((m) => textOf(m.content))
    .join("\n")
  const firstUser = messages.find((m) => m?.role === "user")
  return createHash("sha256")
    .update(system + "\u0000" + textOf(firstUser?.content || ""))
    .digest("hex")
    .slice(0, 24)
}

/** 新请求的前缀是否与记录的已发送历史一致（允许后面追加 assistant/tool/user） */
function isPrefix(stored, incoming) {
  if (stored.length > incoming.length) return false
  for (let i = 0; i < stored.length; i++) {
    if (stored[i] !== incoming[i]) return false
  }
  return true
}

function rememberConversation(anchor, cid, sent) {
  conversations.set(anchor, { cid, sent, at: Date.now() })
  if (conversations.size > MAX_CONVERSATIONS) {
    let oldestKey = null
    let oldestAt = Infinity
    for (const [k, v] of conversations) {
      if (v.at < oldestAt) {
        oldestAt = v.at
        oldestKey = k
      }
    }
    if (oldestKey) conversations.delete(oldestKey)
  }
}

/** 最后一条用户消息 */
function lastUserMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return messages[i]
  }
  return null
}

const MODEL_ISSUE = /模型.*(不存在|未开通|不可用|无效)|model.*not (found|exist|allowed|available)|invalid model/i

/** 上游业务错误 → HTTP Response（流还没开始吐的时候用） */
function mapUpstreamError(err, displayModel) {
  if (err instanceof AuthMissing || err?.signIn === "expired") {
    return errorResponse(401, "sign_in_expired", String(err.message || err), {
      "X-Magpie-Sign-In": "expired",
    })
  }
  if (err instanceof CdpUnavailable) {
    dropSession()
    return errorResponse(503, "client_unavailable", String(err.message || err))
  }
  if (err instanceof WebSignerError) {
    return errorResponse(503, "web_signer_unavailable", String(err.message || err))
  }
  if (err instanceof UpstreamError) {
    if (String(err.code) === "21007" || /21007/.test(String(err.code))) {
      return errorResponse(
        429,
        "risk_control",
        `元宝风控拒绝了这次请求（21007）。插件每次请求都会现签，出现这个通常意味着短时间内请求过密；` +
          `稍等几秒重试，或在客户端里随便发一条消息再试。${err.message ? `（${err.message}）` : ""}`,
      )
    }
    if (MODEL_ISSUE.test(String(err.message))) {
      return errorResponse(404, "model_unavailable", `模型 ${displayModel} 在上游不可用：${err.message}`)
    }
    return errorResponse(502, "upstream_error", String(err.message))
  }
  return errorResponse(502, "upstream_error", String(err?.message || err))
}

export function loaderHook(input, options = {}) {
  const cfg = resolveConfig(options)

  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth) return {}
    if (!auth.access && !auth.key) return {}

    return {
      baseURL: BASE_V1,
      apiKey: "placeholder",
      fetch: async (target, init = {}) => {
        const url = typeof target === "string" ? target : target instanceof URL ? target.href : target.url
        if (!/\/chat\/completions\b/.test(url)) return fetch(target, init)

        /** @type {{model?: string, messages?: any[], stream?: boolean}} */
        let body = {}
        try {
          body = init.body
            ? typeof init.body === "string"
              ? JSON.parse(init.body)
              : JSON.parse(String(init.body))
            : {}
        } catch {
          return errorResponse(400, "bad_request", "请求体不是合法 JSON")
        }

        const messages = Array.isArray(body.messages) ? body.messages : []
        if (!messages.length) return errorResponse(400, "bad_request", "messages 为空")

        const displayModel = String(body.model || DEFAULT_MODEL)
        const identity = upstreamIdentity(displayModel)
        const stream = body.stream !== false

        // ── 1. 选通道：网页版（本地签名）或桌面客户端（CDP） ─────────
        const meta = auth?.metadata ?? {}
        const isWeb = meta.mode === "web"
        let session
        try {
          if (isWeb) {
            session = createWebSession(auth, await getWebSigner())
          } else {
            session = cdpSession(await ensureSession(cfg))
          }
        } catch (err) {
          if (err instanceof CdpUnavailable) {
            return errorResponse(503, "client_unavailable", String(err.message || err))
          }
          if (err instanceof WebSignerError) {
            return errorResponse(503, "web_signer_unavailable", String(err.message || err))
          }
          throw err
        }

        // ── 2. 选会话 ────────────────────────────────────────────────
        const anchor = anchorOf(messages)
        const incoming = flatten(messages)
        const entry = conversations.get(anchor)
        const canReuse = Boolean(entry && isPrefix(entry.sent, incoming))
        const lastUser = lastUserMessage(messages)
        const lastText = textOf(lastUser?.content).trim()

        let cid = canReuse ? entry.cid : ""
        const prompt = canReuse ? lastText : renderTranscript(messages)
        if (!prompt) return errorResponse(400, "bad_request", "最后一条用户消息为空")

        const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`
        const translator = createTranslator({ id, model: displayModel })

        try {
          if (!cid) {
            const created = await createConversation({ session })
            cid = created.cid
          }
          const { response } = await postChat({
            session,
            cid,
            model: identity.model,
            subModelId: identity.sub,
            prompt,
            signal: init.signal,
          })
          rememberConversation(anchor, cid, incoming)

          // 先预读一帧：很多拒绝是 200 + 第一帧 error（21007），要能映射成 HTTP 错误
          const reader = response.body.getReader()
          const dec = new TextDecoder()
          const first = await reader.read()
          let pending = []
          if (!first.done) {
            try {
              pending = translator.push(dec.decode(first.value, { stream: true }))
            } catch (err) {
              try {
                await reader.cancel()
              } catch {
                /* ignore */
              }
              throw err
            }
          }

          if (!stream) {
            let text = ""
            if (first.done) {
              /* 空流 */
            }
            text += collectText(pending.filter((c) => c && c.choices))
            let upstreamDone = pending.some((c) => c && c.done)
            while (!upstreamDone) {
              const { done, value } = await reader.read()
              if (done) break
              const chunks = translator.push(dec.decode(value, { stream: true }))
              text += collectText(chunks.filter((c) => c && c.choices))
              upstreamDone = chunks.some((c) => c && c.done)
            }
            try {
              await reader.cancel()
            } catch {
              /* ignore */
            }
            return new Response(
              JSON.stringify({
                id,
                object: "chat.completion",
                created: Math.floor(Date.now() / 1000),
                model: displayModel,
                choices: [
                  { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
                ],
                ...(translator.usage ? { usage: translator.usage } : {}),
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }

          const encoder = new TextEncoder()
          const out = new ReadableStream({
            async start(controller) {
              let closed = false
              const send = (obj) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`))
              const closeStream = () => {
                for (const c of translator.finish()) send(c)
                controller.enqueue(encoder.encode("data: [DONE]\n\n"))
                closed = true
              }
              try {
                for (const item of pending) {
                  if (item && item.done) {
                    closeStream()
                    break
                  }
                  send(item)
                }
                while (!closed) {
                  const { done, value } = await reader.read()
                  if (done) break
                  for (const item of translator.push(dec.decode(value, { stream: true }))) {
                    if (item && item.done) {
                      closeStream()
                      break
                    }
                    send(item)
                  }
                }
                if (!closed) closeStream()
                controller.close()
              } catch (err) {
                controller.error(err)
              } finally {
                try {
                  await reader.cancel()
                } catch {
                  /* ignore */
                }
              }
            },
            cancel(reason) {
              try {
                response.body.cancel(reason)
              } catch {
                /* ignore */
              }
            },
          })

          return new Response(out, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
          })
        } catch (err) {
          return mapUpstreamError(err, displayModel)
        }
      },
    }
  }
}

export { API_BASE }
