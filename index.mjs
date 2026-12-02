// 腾讯元宝的 magpie 供应商插件 —— 装配层
//
// 这个文件只把钩子拼起来，实现全在 src/ 里：
//
//   ① config          src/hooks/config.mjs     声明 provider + 静态模型表
//   ② auth.methods    src/hooks/methods.mjs    三种登录：扫码 / 网页版 token（无客户端）/ 从本机客户端导入
//   ③ auth.refresh    src/hooks/refresh.mjs    （仅客户端模式）重新读客户端的 X-Token
//   ④ auth.loader     src/hooks/loader.mjs     接管 /chat/completions，转发到元宝
//   ⑤ auth.usage      src/hooks/usage.mjs      读 /api/query/chat/quotainfo 的每日额度
//   ⑥ provider.models src/hooks/models.mjs     登录后按 /api/agent/model/list 生成
//
// 上游（已抓包验证）：
//   会话  POST https://api.yuanbao.tencent.com/api/user/agent/conversation/create  {"agentId"}
//   聊天  POST https://api.yuanbao.tencent.com/api/chat/<cid>                        SSE
//   鉴权  x-ID / x-Token + X-Uskey / X-Bus-Params-Md5 / X-Timestamp
//         · 扫码登录：src/yuanbao/qr-login.mjs 在临时 Chromium 里让站点自己完成
//           微信/QQ 授权，再经 CDP 读 localStorage（yb_token / yb_user_id）
//         · 客户端模式：由客户端原生 DTMP kQimei 每次现签
//         · 网页版模式：src/yuanbao/web-qimei.mjs 在 node:vm 里跑元宝网页的 qimei
//           Web SDK，getUSKeySync 本地现签；token 来自浏览器 localStorage
//           hun_yuan_qyn_token / hun_yuan_qyn_user_id（见 web-session.mjs）
//
// 三条铁律（同 magpie 官方契约）：
//   1. config.models 必须有内容 —— 未登录也要有
//   2. authorize() 立刻返回 —— 等用户在 callback() 里
//   3. refresh 返回合并语义 —— 只给新字段会覆盖旧的

import { configHook } from "./src/hooks/config.mjs"
import { authHooks } from "./src/auth.mjs"
import { modelsHook } from "./src/hooks/models.mjs"
import { PROVIDER, PROVIDER_NAME, API_BASE, staticModels, providerModels, DEFAULT_MODEL } from "./src/context.mjs"

export const YuanbaoAuthPlugin = async (input, options) => {
  return {
    config: configHook(),
    auth: authHooks(input, options),
    provider: {
      id: PROVIDER,
      models: modelsHook(input, options),
    },
  }
}

// 只导出这一个函数；其余常量放在 _internal 里给测试用
export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  API_BASE,
  staticModels,
  providerModels,
  DEFAULT_MODEL,
}
