// ② auth.methods —— 三条路
//
//   A. 微信 / QQ 扫码（推荐）
//      在独立临时 profile 的 Chrome/Edge 里打开元宝网页，用户自己扫码；站点完成
//      OAuth 后把登录态写进 localStorage，插件经 CDP 读出来并保存。不用手抠 token，
//      也不用启动桌面客户端。见 src/yuanbao/qr-login.mjs。
//
//   B. 网页版 Token 导入（不需要客户端）
//      网页版的 uskey 由腾讯 qimei 的 Web SDK 在浏览器里本地算出来；本插件把同一个
//      SDK 放进 node:vm 里跑（见 src/yuanbao/web-qimei.mjs），所以只要 token + userId
//      就能发请求，客户端和浏览器都不用一直开着。
//
//   C. 从本机元宝客户端导入（需要客户端运行）
//      走 CDP 让客户端原生 DTMP 现签。老路保留，适合 token 不好取的环境。
//
// ⚠ authorize() 必须立刻返回；真正的读取/校验发生在 callback()。

import { AuthMissing, ensureSession, readAccountLabel, readClientContext, resolveConfig } from "../yuanbao/bridge.mjs"
import { probeSession } from "../yuanbao/chat.mjs"
import { qrSignIn } from "../yuanbao/qr-login.mjs"
import { webSignIn, webSignInCredentials } from "../yuanbao/web-session.mjs"

export function methods(_input, options = {}) {
  const cfg = resolveConfig(options)
  return [
    {
      // oauth + method:"auto"：CLI / 图形界面打开登录流程后会自动调用 callback()，
      // 并一直等到 callback resolve —— 扫码窗口正好在这个等待期里运行。
      type: "oauth",
      label: "微信 / QQ 扫码登录（自动获取凭证）",
      async authorize() {
        return {
          url: "",
          opened: true,
          method: "auto",
          instructions:
            "正在打开登录窗口…\n" +
            "· 在弹出来的浏览器窗口里点「微信」或「QQ」，用手机扫码并确认登录\n" +
            "· 登录成功后凭证会自动保存，窗口自动关闭\n" +
            "· 窗口用的是独立临时配置，不影响你日常浏览器的登录状态\n" +
            `· 最长等 ${Math.round(cfg.qrTimeoutMs / 1000)} 秒；超时就重新运行一次登录命令`,
          async callback() {
            const { token, userId } = await qrSignIn({
              timeoutMs: cfg.qrTimeoutMs,
              browserPath: cfg.browserPath,
            })
            return await webSignInCredentials(token, userId)
          },
        }
      },
    },
    {
      // 必须是 oauth 而不是 api：magpie 对 type:"api" 只调用 authorize() 拿最终结果，
      // 不会走 callback() 的粘贴流程（apiKey() 里直接 failed "gave no key"）。
      // type:"oauth" + method:"code" 才会让 CLI/UI 弹一个粘贴框，把内容交给 callback。
      type: "oauth",
      label: "网页版 Token 导入（无需客户端）",
      async authorize() {
        return {
          url: "",
          opened: true,
          method: "code",
          instructions:
            "在浏览器打开 https://yuanbao.tencent.com 并登录，按 F12 → Application → Local Storage → https://yuanbao.tencent.com，\n" +
            "找到 hun_yuan_qyn_token 和 hun_yuan_qyn_user_id，把两个值粘在同一行（先 token，空格或 | 隔开，再 userId）。\n" +
            "例如：<token 的值> <userId 的值>（中间一个空格）；也接受 token|userId、token,userId 或单行 JSON {token,userId}。\n" +
            "· 不需要启动桌面客户端；uskey 由本地运行的网页版 qimei SDK 现签\n" +
            "· 网页版退出登录或 token 被服务端作废时，重新登录网页版再导入一次",
          async callback(input) {
            try {
              return await webSignIn(input)
            } catch (err) {
              return { type: "failed", error: err?.message || String(err) }
            }
          },
        }
      },
    },
    {
      type: "oauth",
      label: "从本机元宝导入（需要客户端运行）",
      async authorize() {
        return {
          url: "",
          opened: true,
          method: "auto",
          instructions:
            "正在读取元宝客户端的登录态…\n" +
            "· 需要客户端已登录，并且是带调试端口的补丁副本（npm run setup-runtime 生成）\n" +
            "· 没有在运行的话，插件会按「客户端路径」自动启动\n" +
            "· 登录态与客户端共用：客户端退出登录时，这里也会失效，重新导入即可",
          async callback() {
            const cdp = await ensureSession(cfg)
            const ctx = await readClientContext(cdp)

            // 客户端里可能留着已失效的 X-Token（比如服务端把会话踢了），
            // 光看「localStorage 里有值」不够 —— 用模型列表接口验一下登录态。
            const probe = await probeSession(cdp)
            if (!probe.ok) {
              if (probe.status === 401 || Number(probe.code) === 23000 || /登录已过期|未登录/.test(String(probe.message))) {
                throw new AuthMissing(
                  `元宝客户端里的登录态已经失效（HTTP ${probe.status}${probe.code ? ` / ${probe.code}` : ""}：${probe.message ?? ""}）。` +
                    `请在元宝客户端里重新扫码登录，然后再点一次「从本机元宝导入」。`,
                )
              }
              throw new Error(
                `无法验证元宝登录态（HTTP ${probe.status}：${probe.message ?? "未知错误"}）。` +
                  `请确认客户端能正常聊天后再试。`,
              )
            }

            const nick = await readAccountLabel(cdp)
            const tail = ctx.userId.slice(-6) || "unknown"
            return {
              type: "success",
              access: ctx.token,
              refresh: ctx.token,
              // 元宝 token 没有公开的过期时间；失效时由 loader 的 401 触发重新导入
              expires: 0,
              accountId: nick ? `元宝·${nick}` : `元宝·${tail}`,
              uid: ctx.userId,
              metadata: {
                userId: ctx.userId,
                qimei36: ctx.qimei36,
                exePath: cfg.exePath,
                cdpPort: cfg.port,
              },
            }
          },
        }
      },
    },
  ]
}
