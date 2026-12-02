// ⑤ auth.usage —— 卡片上的额度
//
// 客户端同款接口：GET /api/query/chat/quotainfo
//   {"date":"20261201","totalQuota":3000,"alarmQuota":10,"remainQuota":2987,"consumeQuota":13}
//
// 实测：每成功跑完一轮对话（快速/深度思考、任意模型）消耗 1 点，所有模型共用一个池子；
// 失败/被风控拒绝的请求不扣。date 是服务端当天日期，次日零点重置（按 UTC+8 推算）。
//
// 注意 magpie 用 windows[].used（百分比）做路由排序，必须给，不能只给 display。

import { resolveConfig, ensureSession } from "../yuanbao/bridge.mjs"
import { authedGet, cdpSession } from "../yuanbao/chat.mjs"
import { getWebSigner } from "../yuanbao/web-qimei.mjs"
import { createWebSession } from "../yuanbao/web-session.mjs"

/** 服务端 date（YYYYMMDD，按 UTC+8）→ 下一次重置时间 */
function nextResetAt(date) {
  if (!/^\d{8}$/.test(String(date || ""))) return undefined
  const y = Number(date.slice(0, 4))
  const m = Number(date.slice(4, 6))
  const d = Number(date.slice(6, 8))
  return new Date(Date.UTC(y, m - 1, d) - 8 * 3600_000 + 24 * 3600_000).toISOString()
}

export function usageHook(_input, options = {}) {
  const cfg = resolveConfig(options)

  return async (getAuth) => {
    const auth = await getAuth()
    if (!auth) return { windows: [] }

    try {
      const meta = auth.metadata ?? {}
      const session =
        meta.mode === "web"
          ? createWebSession(auth, await getWebSigner())
          : cdpSession(await ensureSession(cfg))
      const { response, json, text } = await authedGet(session, "/api/query/chat/quotainfo", 15_000)
      if (!response.ok) {
        return { windows: [], error: `额度接口 HTTP ${response.status}：${text.slice(0, 120)}` }
      }
      const total = Number(json?.totalQuota ?? 0)
      const remain = Number(json?.remainQuota ?? 0)
      const consumed = Number(json?.consumeQuota ?? Math.max(0, total - remain))
      if (!Number.isFinite(total) || total <= 0) {
        return { windows: [], error: `额度接口返回无法识别：${text.slice(0, 120)}` }
      }
      const used = Math.min(100, Math.max(0, (consumed / total) * 100))
      return {
        plan: "元宝额度",
        ...(auth.accountId ? { user: auth.accountId } : {}),
        windows: [
          {
            name: "今日对话额度",
            used,
            amount: consumed,
            limit: total,
            unit: "次",
            display: `${remain} 剩余 / ${total} 次（今日已用 ${consumed}）`,
            resetsAt: nextResetAt(json?.date),
          },
        ],
      }
    } catch (err) {
      return { windows: [], error: `读取元宝额度失败：${err?.message || err}` }
    }
  }
}
