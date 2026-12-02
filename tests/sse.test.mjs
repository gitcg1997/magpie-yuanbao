import test from "node:test"
import assert from "node:assert/strict"
import { createTranslator, collectText, UpstreamError } from "../src/yuanbao/sse.mjs"

const frames = (...lines) => lines.join("\n\n") + "\n\n"

test("增量文本按 contents[].text 拼接", () => {
  const tr = createTranslator({ id: "x", model: "m" })
  const out = tr.push(
    frames(
      'data: {"type":"text"}',
      "event: speech_type\ndata: status",
      'data: {"type":"agentCapabilities","capabilities":{}}',
      'data: {"type":"deepSearchAgent","contents":[{"cmpid":"2","type":"text","text":"上海"}]}',
      'data: {"type":"deepSearchAgent","contents":[{"cmpid":"2","type":"text","text":"在"}]}',
    ),
  )
  const text = collectText(out)
  assert.equal(text, "上海在")
})

test("meta 里的 usage 会被记录", () => {
  const tr = createTranslator({ id: "x", model: "m" })
  tr.push(
    frames(
      'data: {"type":"deepSearchAgent","contents":[{"type":"text","text":"hi"}]}',
      'data: {"type":"meta","tokenUsageInfo":{"promptTokens":10,"completionTokens":2,"totalTokens":12}}',
      "data: [DONE]",
    ),
  )
  assert.deepEqual(tr.usage, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 })
  assert.equal(tr.done, true)
  const [finish] = tr.finish()
  assert.equal(finish.choices[0].finish_reason, "stop")
  assert.equal(finish.usage.total_tokens, 12)
})

test("跨分片的帧能正确拼起来", () => {
  const tr = createTranslator({ id: "x", model: "m" })
  const whole = 'data: {"type":"deepSearchAgent","contents":[{"type":"text","text":"完整"}]}\n\n'
  const a = tr.push(whole.slice(0, 20))
  const b = tr.push(whole.slice(20))
  assert.equal(collectText(a), "")
  assert.equal(collectText(b), "完整")
})

test("error 事件抛出 UpstreamError（21007）", () => {
  const tr = createTranslator({ id: "x", model: "m" })
  assert.throws(
    () => tr.push(frames('event: error\ndata: {"type":"error","msg":"回答拉取失败，正在重试","code":"21007","error":{}}')),
    (err) => err instanceof UpstreamError && String(err.code) === "21007",
  )
})

test("非 JSON 事件（TRACEID/plugin/MSGINDEX）被忽略", () => {
  const tr = createTranslator({ id: "x", model: "m" })
  const out = tr.push(frames("data: [plugin: ]", "data: [MSGINDEX:2]", "data: [TRACEID:abc]"))
  assert.equal(out.length, 0)
})

test("思考过程（deepSearch）走 reasoning_content，正文（text.msg）走 content", () => {
  const tr = createTranslator({ id: "x", model: "m" })
  const out = tr.push(
    frames(
      'data: {"type":"deepSearch","title":"思考中","contents":[{"type":"text","msg":"先算9.9"}]}',
      'data: {"type":"text","msg":"9.9更大"}',
    ),
  )
  assert.equal(out[0].choices[0].delta.reasoning_content, "先算9.9")
  assert.equal(out[1].choices[0].delta.content, "9.9更大")
})
