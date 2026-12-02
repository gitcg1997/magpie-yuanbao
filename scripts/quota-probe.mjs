#!/usr/bin/env node
// 额度探针：GET /api/query/chat/quotainfo（与客户端 UI 同款接口）
//
// 用法：node scripts/quota-probe.mjs

import { resolveConfig, ensureSession, readClientContext, signUsKey } from "../src/yuanbao/bridge.mjs"
import { buildHeaders, newTraceparent } from "../src/yuanbao/headers.mjs"
import { API_BASE } from "../src/context.mjs"

const cfg = resolveConfig({})
const cdp = await ensureSession(cfg)
const ctx = await readClientContext(cdp)
const trio = await signUsKey(cdp)
const res = await fetch(`${API_BASE}/api/query/chat/quotainfo`, {
  method: "GET",
  headers: buildHeaders(ctx, trio, newTraceparent()),
  signal: AbortSignal.timeout(15_000),
})
const text = await res.text()
let json = null
try {
  json = JSON.parse(text)
} catch {}
console.log(`HTTP ${res.status}`)
console.log(json ? JSON.stringify(json) : text.slice(0, 800))
process.exit(0)
