// auth 对象装配

import { PROVIDER, API_BASE } from "./context.mjs"
import { methods } from "./hooks/methods.mjs"
import { refreshHook } from "./hooks/refresh.mjs"
import { loaderHook } from "./hooks/loader.mjs"
import { usageHook } from "./hooks/usage.mjs"

export function authHooks(input, options = {}) {
  return {
    provider: PROVIDER,
    // 卡片图标（与 package.json 的 magpie.icon 一致）
    icon:
      "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMwMDVGRkYiLz48Y2lyY2xlIGN4PSIzMiIgY3k9IjMyIiByPSIxOCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZmZmIiBzdHJva2Utd2lkdGg9IjUiLz48cGF0aCBkPSJNMjQgMzJsOCA4IDE2LTE2IiBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iNSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+PC9zdmc+",
    // 元宝风控按请求计，并发高了只会互相挤
    maxConcurrency: 1,
    refreshLead: 10 * 60_000,
    methods: methods(input, options),
    refresh: refreshHook(options),
    loader: loaderHook(input, options),
    usage: usageHook(input, options),
  }
}

export { API_BASE }
