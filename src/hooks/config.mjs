// ① config —— 声明 provider 与静态模型表
//
// ⚠ config.models 必须有内容：没人登录时 magpie 显示的就是它。
// ⚠ 用户在设置里改过的值优先：这里只补缺，不覆盖。

import { PROVIDER, PROVIDER_NAME, SDK, BASE_V1, staticModels } from "../context.mjs"

/** 逐模型合并：用户字段优先，缺的用默认补；新模型追加 */
function mergeModels(defaults, user) {
  const out = {}
  const seen = new Set()

  const takeUser = (model, key) => {
    const id = String(model?.id || key || "").trim()
    if (!id) return
    const defaultKey = defaults[id] ? id : undefined
    if (defaultKey) {
      const merged = { ...defaults[defaultKey], ...model }
      merged.id = defaultKey
      merged.apiId = model?.apiId || defaults[defaultKey].apiId || defaultKey
      merged.limit = { ...defaults[defaultKey].limit, ...(model?.limit ?? {}) }
      merged.name = merged.name || defaultKey
      out[defaultKey] = merged
      seen.add(defaultKey)
    } else {
      out[id] = { ...model, id, name: model?.name || id, apiId: model?.apiId || id }
      seen.add(id)
    }
  }

  if (Array.isArray(user)) {
    user.forEach((m, i) => {
      if (m && typeof m === "object") takeUser(m, Object.keys(defaults)[i])
    })
  } else if (user && typeof user === "object") {
    for (const [key, m] of Object.entries(user)) {
      if (m && typeof m === "object" && !Array.isArray(m)) takeUser(m, key)
    }
  }

  for (const id of Object.keys(defaults)) {
    if (!seen.has(id)) out[id] = { ...defaults[id] }
  }
  return out
}

export function configHook() {
  return async (cfg) => {
    cfg.provider ??= {}
    const defaults = staticModels()
    const existing = cfg.provider[PROVIDER]

    if (!existing) {
      cfg.provider[PROVIDER] = {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE_V1,
        models: defaults,
      }
      return
    }

    existing.name ??= PROVIDER_NAME
    existing.npm ??= SDK
    existing.api ??= BASE_V1
    existing.models = mergeModels(defaults, existing.models)
  }
}

export { mergeModels }
