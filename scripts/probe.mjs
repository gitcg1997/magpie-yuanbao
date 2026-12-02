#!/usr/bin/env node
// 端到端探针：读客户端登录态 → 建会话 → 发一句话 → 打印 SSE 翻译结果
//
// 用法：
//   node scripts/probe.mjs
//   node scripts/probe.mjs --exe "C:\...\runtime\yuanbao.exe" --model deep_seek_v3 --prompt "你好"
//
// 这一步成功 = 插件的上游链路（签名/头/会话/SSE）全部通了。

import { resolveConfig, ensureSession, readClientContext, signUsKey } from "../src/yuanbao/bridge.mjs"
import { buildHeaders, newTraceparent } from "../src/yuanbao/headers.mjs"
import { API_BASE, DEFAULT_AGENT_ID, upstreamIdentity } from "../src/context.mjs"
import { buildChatBody, createConversation } from "../src/yuanbao/chat.mjs"
import { createTranslator } from "../src/yuanbao/sse.mjs"

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const cfg = resolveConfig({
  "客户端路径": arg("exe", process.env.MAGPIE_YUANBAO_EXE || ""),
  "CDP 端口": arg("port", process.env.MAGPIE_YUANBAO_CDP_PORT || 9222),
})
const model = arg("model", "hunyuan_quick_hy4")
const prompt = arg("prompt", "用一句话说明你是谁")

console.log("连接客户端…")
const cdp = await ensureSession(cfg)
const ctx = await readClientContext(cdp)
console.log(
  `已连接：userId=${ctx.userId} qimei36=${ctx.qimei36 || "(空)"} app=${ctx.appVersion} ` +
    `h38=${(ctx.h38 || "").slice(0, 10)}…`,
)

console.log("建会话…")
const { cid } = await createConversation({ cdp, agentId: DEFAULT_AGENT_ID })
console.log(`cid=${cid}`)

console.log(`发送（model=${model}）：${prompt}`)
const identity = upstreamIdentity(model)
const trio = await signUsKey(cdp)
const res = await fetch(`${API_BASE}/api/chat/${encodeURIComponent(cid)}`, {
  method: "POST",
  headers: buildHeaders(ctx, trio, newTraceparent()),
  body: JSON.stringify(buildChatBody(identity.model, prompt, identity.sub)),
  signal: AbortSignal.timeout(120_000),
})
console.log(`HTTP ${res.status}`)
if (!res.ok) {
  console.log((await res.text()).slice(0, 500))
  process.exit(1)
}

const translator = createTranslator({ id: "probe", model })
const reader = res.body.getReader()
const dec = new TextDecoder()
let text = ""
let chunks = 0
while (true) {
  const { done, value } = await reader.read()
  if (done) break
  for (const item of translator.push(dec.decode(value, { stream: true }))) {
    if (item && item.done) {
      console.log("\n[DONE]")
      console.log(`正文（${text.length} 字）：\n${text}`)
      if (translator.usage) console.log("usage:", JSON.stringify(translator.usage))
      process.exit(0)
    }
    const d = item?.choices?.[0]?.delta
    if (d?.content) {
      text += d.content
      chunks++
      process.stdout.write(d.content)
    }
  }
}
console.log(`\n[流结束] ${chunks} 段，共 ${text.length} 字`)
