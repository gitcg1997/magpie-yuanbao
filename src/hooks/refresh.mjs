// ③ auth.refresh —— 元宝没有 refresh_token，只能重新读客户端
//
// 契约：返回**合并**语义 —— 必须把 metadata 一起带回去，只给 access 会覆盖掉
// userId 等字段（magpie 会用返回值整体替换账号对象）。
//
// 客户端没开 / 没登录时返回 {}（保持现状），不要抛 signIn: expired ——
// 那会把一个好账号标成「需要重新登录」，比不刷新更糟。

import { dropSession, ensureSession, readClientContext, resolveConfig } from "../yuanbao/bridge.mjs"

export function refreshHook(options = {}) {
  const cfg = resolveConfig(options)
  return async (authOrGetter) => {
    const auth = typeof authOrGetter === "function" ? await authOrGetter() : authOrGetter
    if (!auth) return {}
    const meta = auth.metadata ?? {}

    // 网页版没有可续期的 refresh_token；token 失效由 loader 的 401 提示重新导入。
    // 这里保持现状，避免把账号误标成「需要重新登录」。
    if (meta.mode === "web") return {}

    try {
      const cdp = await ensureSession(cfg)
      const ctx = await readClientContext(cdp)
      const next = String(ctx.token || "")
      if (!next) return {}
      return {
        access: next,
        refresh: next,
        metadata: {
          ...meta,
          userId: ctx.userId || meta.userId,
          qimei36: ctx.qimei36 || meta.qimei36,
        },
      }
    } catch {
      dropSession()
      return {}
    }
  }
}
