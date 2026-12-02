import test from "node:test"
import assert from "node:assert/strict"
import { buildHeaders, newTraceparent } from "../src/yuanbao/headers.mjs"
import { buildChatBody, renderTranscript } from "../src/yuanbao/chat.mjs"
import { normalizeModelList } from "../src/hooks/models.mjs"

const ctx = {
  userId: "u123",
  token: "tok",
  appVersion: "2.95.1",
  channel: "10065",
  instanceId: "1",
  qimei36: "Q36",
  osVersion: "Windows_11_Desktop",
  manufacture: "COLORFUL",
  deviceModel: "COLORFUL-Not Applicable",
  deviceName: "Y",
  appKey: "K",
  tridChannel: "",
  h38: "H38",
  uuid: "UUID",
  netType: "",
}

test("请求头包含全部关键字段", () => {
  const h = buildHeaders(ctx, { uskey: "U", busParamsMd5: "M", timestamp: 123 }, "T".repeat(32))
  for (const k of [
    "x-ID",
    "x-Token",
    "X-Uskey",
    "X-Bus-Params-Md5",
    "X-Timestamp",
    "X-Traceparent",
    "X-A3",
    "X-A153",
    "X-Device-Id",
    "X-HY92",
    "X-HY93",
    "X-A9",
    "X-A10",
    "X-os_version",
  ]) {
    assert.ok(h[k], `缺少 ${k}`)
  }
  assert.equal(h["X-A3"], "Q36")
  assert.equal(h["X-HY92"], "H38")
  assert.equal(h["X-A19"], "ethernet")
  assert.equal(h["X-Timestamp"], 123)
})

test("traceparent 是 32 位 hex 且每次不同", () => {
  const a = newTraceparent()
  const b = newTraceparent()
  assert.match(a, /^[0-9a-f]{32}$/)
  assert.notEqual(a, b)
})

test("聊天请求体保留抓包关键字段", () => {
  const body = buildChatBody("deep_seek_v3", "你好")
  assert.equal(body.prompt, "你好")
  assert.equal(body.chatModelId, "deep_seek_v3")
  assert.equal(body.chatSubModelId, "")
  assert.equal(body.agentId, "naQivTmsDa")
  assert.equal(body.version, "v2")
  assert.equal(body.netSwitch, 3)
  const ext = JSON.parse(body.chatModelExtInfo)
  assert.equal(ext.modelId, "deep_seek_v3")
  assert.equal(ext.agentModeModelSetting.modelId, "deep_seek_v3")
})

test("深度思考：主模型 + 子模型分列", () => {
  const body = buildChatBody("deep_seek_v3", "你好", "deep_seek")
  assert.equal(body.chatModelId, "deep_seek_v3")
  assert.equal(body.chatSubModelId, "deep_seek")
  const ext = JSON.parse(body.chatModelExtInfo)
  assert.equal(ext.subModelId, "deep_seek")
  assert.equal(ext.agentModeModelSetting.modelId, "deep_seek")
})

test("renderTranscript 带角色，并在多轮时加要求", () => {
  const one = renderTranscript([{ role: "user", content: "你好" }])
  assert.equal(one, "[用户]\n你好")
  const many = renderTranscript([
    { role: "system", content: "你是助手" },
    { role: "user", content: "问" },
    { role: "assistant", content: "答" },
    { role: "user", content: "再问" },
  ])
  assert.match(many, /\[系统设定\]/)
  assert.match(many, /\[助手\]\n答/)
  assert.match(many, /\[用户\]\n再问/)
  assert.match(many, /请直接继续回答最后一条用户消息/)
})

test("normalizeModelList 展开深度思考子模型", () => {
  const list = normalizeModelList({
    modelList: [
      { chatModelId: "hunyuan_quick_hy4", modelName: "Hy4", subModelList: [{ chatModelId: "hunyuan_deep_hy4", modelName: "深度思考" }] },
      { chatModelId: "deep_seek_v3", modelName: "DeepSeek", subModelList: [{ chatModelId: "deep_seek", modelName: "深度思考" }] },
      { modelId: "no-name-model" },
    ],
  })
  assert.deepEqual(
    list.map((m) => m.key),
    ["hunyuan_quick_hy4", "hunyuan_deep_hy4", "deep_seek_v3", "deep_seek", "no-name-model"],
  )
  const deep = list.find((m) => m.key === "hunyuan_deep_hy4")
  assert.equal(deep.model, "hunyuan_quick_hy4")
  assert.equal(deep.sub, "hunyuan_deep_hy4")
  assert.equal(deep.name, "Hy4 · 深度思考")
  assert.equal(deep.reasoning, true)
  assert.equal(list[0].sub, "")
  assert.equal(list[0].reasoning, false)
})

test("upstreamIdentity 把显示名映射回主/子模型", async () => {
  const { upstreamIdentity } = await import("../src/context.mjs")
  const deep = upstreamIdentity("DeepSeek · 深度思考")
  assert.equal(deep.model, "deep_seek_v3")
  assert.equal(deep.sub, "deep_seek")
  const quick = upstreamIdentity("Hy4")
  assert.equal(quick.model, "hunyuan_quick_hy4")
  assert.equal(quick.sub, "")
  // 直接传 apiId 也认
  const byKey = upstreamIdentity("hunyuan_deep_hy4")
  assert.equal(byKey.sub, "hunyuan_deep_hy4")
})

test("parseWebSecret 兼容单行 / 多行 / JSON", async () => {
  const { parseWebSecret } = await import("../src/yuanbao/web-session.mjs")
  const token = "AbC+/==tok"
  const userId = "0123456789abcdef0123456789abcdef"

  // CLI 的 Code: 输入框只读一行 —— 空格 / | / 逗号 / 分号
  assert.deepEqual(parseWebSecret(`${token} ${userId}`), { token, userId })
  assert.deepEqual(parseWebSecret(`${token}|${userId}`), { token, userId })
  assert.deepEqual(parseWebSecret(`${token},${userId}`), { token, userId })
  assert.deepEqual(parseWebSecret(`token=${token};userId=${userId}`), { token, userId })
  assert.deepEqual(parseWebSecret(`${token}&${userId}`), { token, userId })

  // 图形界面里粘贴多行
  assert.deepEqual(parseWebSecret(`${token}\n${userId}`), { token, userId })

  // 单行 JSON
  assert.deepEqual(parseWebSecret(JSON.stringify({ token, userId })), { token, userId })

  // 只给了 token：token 保留，userId 为空（由 webSignIn 报具体错误）
  assert.deepEqual(parseWebSecret(token), { token, userId: "" })

  assert.throws(() => parseWebSecret("   "), /没有收到登录信息/)
})

test("qr-login: findBrowser 认显式路径，拒绝不存在的路径", async () => {
  const { findBrowser, browserCandidates } = await import("../src/yuanbao/qr-login.mjs")
  const exe = process.execPath
  assert.equal(findBrowser(exe), exe)
  assert.ok(browserCandidates(exe).includes(exe))
  assert.notEqual(findBrowser("Z:\definitely-not-here\chrome.exe"), "Z:\definitely-not-here\chrome.exe")
})

test("qr-login: waitForWebToken 读到 token/userId 就返回", async () => {
  const { waitForWebToken } = await import("../src/yuanbao/qr-login.mjs")
  let calls = 0
  const cdp = {
    ws: { readyState: 1 },
    async evaluate() {
      calls += 1
      return { token: "tok", userId: "uid", href: "https://yuanbao.tencent.com/chat/x", ready: "complete" }
    },
  }
  const got = await waitForWebToken(cdp, { timeoutMs: 1000, intervalMs: 10 })
  assert.deepEqual(got, { token: "tok", userId: "uid", href: "https://yuanbao.tencent.com/chat/x" })
  assert.equal(calls, 1)
})

test("qr-login: 超时抛 QrLoginError", async () => {
  const { waitForWebToken, QrLoginError } = await import("../src/yuanbao/qr-login.mjs")
  const cdp = {
    ws: { readyState: 1 },
    async evaluate() {
      return { token: "", userId: "", href: "https://yuanbao.tencent.com/", ready: "complete" }
    },
  }
  await assert.rejects(() => waitForWebToken(cdp, { timeoutMs: 40, intervalMs: 10 }), QrLoginError)
})
