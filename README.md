# magpie-yuanbao

把**腾讯元宝**接到 [Magpie](https://github.com/magpie-provider/magpie) 的 provider 插件。
不需要 API Key，三种登录方式：

- **微信 / QQ 扫码（推荐）**：登录命令会在一个独立临时配置的 Chrome/Edge 里打开元宝网页，
  用户自己扫码；站点完成授权后把登录态写进 localStorage，插件经 CDP 读出来自动保存。
  不用手抠 token，也不用启动桌面客户端。
- **网页版 Token 导入（无客户端）**：从浏览器 `yuanbao.tencent.com` 的 localStorage
  取 `hun_yuan_qyn_token` / `hun_yuan_qyn_user_id` 粘进插件。网页版每次请求要的
  `X-Uskey` 由元宝网页自己的 qimei Web SDK 现签——插件把这份 SDK 放进 `node:vm` 里跑，
  签名完全在本地完成。
- **桌面客户端模式**：复用本机已登录的元宝客户端，登录态、设备指纹、`X-Uskey` 都由客户端
  原生 DTMP 模块经 CDP 现取/现签。适合 token 不好从浏览器取的场景。

已验证模型（账号实际返回）：混元 Hy4 / Hy3、DeepSeek，各自带「深度思考」变体，共 6 个。

---

## 原理

### 扫码登录（自动取凭证）

`src/yuanbao/qr-login.mjs` 用本机 Chrome/Edge 起一个**独立临时 profile**，打开
`https://yuanbao.tencent.com/` 并自动点「登录」，把微信/QQ/手机的扫码面板叫出来。
用户扫码后由站点自己完成 OAuth 兑换，插件只做一件事：通过 CDP 每秒读一次

```js
localStorage.getItem("yb_token")          // X-Token（新版网页；旧版是 hun_yuan_qyn_token）
localStorage.getItem("yb_user_id")        // X-ID   （旧版是 hun_yuan_qyn_user_id）
```

`LOCAL_AUTH_INFO_KEY_yuanbao.tencent.com` 里的 `userId` 作为兜底。

拿到后关窗口、删临时 profile，再用 `/api/getuserinfo` 验一次，存成 `metadata.mode:"web"`
账号。之后发请求走的就是下面的网页版 qimei 本地签名，浏览器和客户端都不用常开。

不自己拼 `open.weixin.qq.com/connect/qrconnect` + `/api/open/cauth/login` 的原因：
cauth 只认站点运行时才知道的 appId（`wx12b759…` 是开放平台 appid，不是 cauth 的 appId），
猜错就是「参数错误(无效appid)」；微信和 QQ 还是两套授权流程。让站点自己登录，
腾讯改协议也不用重写插件。

### 网页版模式（无客户端）

网页版的 qimei SDK（`vendor_qimei*.js`，从 `yuanbao.tencent.com` 首页加载）在浏览器里这样做：

```js
const h38 = qimei.getLocalQimei36().h38
const bus = `h38=${h38}&timestamp=${ts}&platform=web`
const uskey = qimei.getUSKeySync("7800385", h38, bus)
X-Uskey          = encodeURIComponent(uskey)
X-Bus-Params-Md5 = md5(bus)
```

插件（`src/yuanbao/web-qimei.mjs`）从首页抓取这个 SDK chunk，塞进 `node:vm` 的最小 DOM
shim 里实例化 `QimeiWeb`，调用同样的 `getUSKeySync`。SDK 缓存 7 天（`%LOCALAPPDATA%\magpie-yuanbao\cache`），
离线时用旧缓存。登录态只用 `X-Token` / `X-ID`：

| localStorage key | 请求头 |
|---|---|
| `yb_token`（旧版 `hun_yuan_qyn_token`） | `X-Token` |
| `yb_user_id`（旧版 `hun_yuan_qyn_user_id`） | `X-ID` |

扫码登录读的就是 `yb_*` 这一组；手动导入时旧键 `hun_yuan_qyn_*` 同样可用。

请求头沿用客户端那套（`src/yuanbao/headers.mjs`），只是设备字段 `h38` / `uuid` 换成网页 qimei
本地生成的值。实测纯网页头（`x-source: web` 等）会被服务端以「当前版本过低」软拒，所以复用
桌面头组合是对的。

### 桌面客户端模式

元宝客户端是 Tauri + WebView2。网页层 (`https://tencent.yuanbao`) 里的请求带着三类东西：

| 类别 | 来源 | 插件怎么拿 |
|---|---|---|
| 登录态 `X-Token` / `X-ID` | WebView localStorage | CDP 读 `localStorage` |
| 设备头 `X-A3` / `X-Device-Id` / `X-HY92` / `X-HY93` … | 原生 `get_data_report_params` + `yb_qimei_fingerprint_cache` | CDP 调 Tauri command + 读 localStorage |
| 风控签名 `X-Uskey`(352) / `X-Bus-Params-Md5` / `X-Timestamp` | 原生 DTMP `biz_model_async_call` 模型 `kQimei` 方法 1，**一次一签** | CDP 在页面上下文里调原生桥，让客户端自己签 |

签名算法在原生 `dtmp.dll`（约 52MB，混淆）里，JS 侧无法复刻，所以**桌面模式**的硬依赖是
**一个开着 CDP 调试端口的元宝客户端**。`scripts/setup-runtime.mjs` 负责生成这样一份副本。
网页版模式不需要它。

请求链（两种模式只在「取 ctx + 现签」这一步不同，后面完全共用）：

```
Magpie / 任意 OpenAI 客户端
        │  POST /v1/chat/completions
        ▼
auth.loader（src/hooks/loader.mjs）
        │  ① 取登录态 + 设备参数
        │       meta.mode === "web" → web-session + web-qimei 本地签
        │       否则               → CDP 连客户端，原生 DTMP 现签
        │  ② 现签 uskey（每次请求）
        │  ③ POST /api/user/agent/conversation/create → cid
        │  ④ POST /api/chat/{cid}  (SSE)
        ▼
   SSE 翻译（src/yuanbao/sse.mjs）→ OpenAI chunk
```

关键点：

- **`X-Traceparent` 每次请求必须新生成**（32 位 hex）。复用同一个值会被上游以 SSE
  `{"type":"error","code":"21007","msg":"回答拉取失败"}` 拒绝——这是调试期踩到的坑。
- 元宝的正文是**增量**（`contents[].text` / 顶层 `msg`），不是累积全文；直接拼接即可。
- 深度思考模型先发 `type:"deepSearch"`（思考过程），再发 `type:"text"`（正文）。
  插件把前者映射到 `delta.reasoning_content`，后者映射到 `delta.content`。
- 会话复用：按 `sha256(system + 首条 user)` 记住 cid，前缀匹配则只发最后一条用户消息；
  历史对不上就把整段对话渲染成带角色标记的提示词，新开会话。

## 安装

网页版模式只需要第 2、3 步；第 1 步是桌面客户端模式才要做的。

### 1.（可选，桌面模式）生成可调试的客户端副本

先退出元宝客户端（文件占用会导致复制失败），然后：

```bash
node scripts/setup-runtime.mjs
# 默认：源 E:\Program Files\Tencent\Yuanbao
#       目标 %LOCALAPPDATA%\magpie-yuanbao\runtime
# 自定义：
node scripts/setup-runtime.mjs --src "E:\Program Files\Tencent\Yuanbao" --dest "D:\yb-cdp"
```

脚本做两件事：

1. 复制整棵客户端目录（约 200MB，跳过 `*.lock`），**原始安装目录不动**；
2. 把 `yuanbao.exe` 里传给 WebView2 的参数串
   `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`
   **等长替换**为 `--remote-debugging-port=9222` + 空格填充（首次会把原 exe 备份成
   `yuanbao.exe.orig`，重复执行幂等）。

> 为什么必须改 exe：元宝自己给 WebView2 传了 `additional_browser_args`，
> 这种情况下环境变量 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 会被忽略。

### 2. 安装插件

```bash
magpie plugin add "<本仓库目录>"
```

插件选项：

| 选项 | 默认 | 说明 |
|---|---|---|
| `客户端路径` | 空 | 打过补丁的 `yuanbao.exe`。填了且 CDP 不可达时插件会自动启动它；留空则只连端口（适合自己手动启动） |
| `CDP 端口` | `9222` | 与补丁里的端口一致（补丁固定写 9222） |
| `登录浏览器` | 空 | 扫码登录用的 Chrome/Edge 路径。留空自动在常见安装位置找；也可用环境变量 `MAGPIE_YUANBAO_BROWSER` |
| `扫码超时秒` | `300` | 扫码窗口最多等多久；超时后重跑登录命令 |

### 3. 登录

**扫码（推荐，不用客户端）：**

```bash
magpie plugin login yuanbao
# 选 1「微信 / QQ 扫码登录」
```

会弹出一个独立的浏览器窗口，并自动打开元宝的登录面板：

- 默认「微信」页签，用微信扫码；也可以切到「QQ」用 QQ 扫码，或切「手机」用手机号登录；
- 登录成功后插件自动读取凭证、关窗口，CLI 打印 `✓ signed in`；
- 窗口是临时 profile，不动你日常浏览器的 cookie / 登录状态；结束后临时目录会删掉；
- 最长等 `扫码超时秒`（默认 300 秒），超时重跑一次即可。

**网页版 Token 导入（手动，同样不用客户端）：**

1. 浏览器打开 <https://yuanbao.tencent.com> 并登录；
2. F12 → Application → Local Storage → `https://yuanbao.tencent.com`，复制
   `hun_yuan_qyn_token` 和 `hun_yuan_qyn_user_id` 两个值；
3. Magpie 里对「腾讯元宝 TENCENT YUANBAO」点登录 → 选「网页版 Token 导入（无需客户端）」，
   把两个值**粘在同一行**（先 token，空格或 `|` 隔开，再 userId）：

```bash
magpie plugin login yuanbao
# 选 2，然后粘贴：
# <token 的值> <userId 的值>
# 也接受 token|userId、token,userId、token=…;userId=…、单行 JSON {"token":"…","userId":"…"}
```

CLI 的 `Code:` 输入框只读一行，所以必须单行；Magpie 图形界面里多行也可以。
登录时插件会先请求 `/api/getuserinfo` 验证 token 与该 userId 是否匹配、是否还能用。

**桌面客户端模式：**

启动那份**打过补丁的**客户端并完成登录，然后在 Magpie 里对
「腾讯元宝 TENCENT YUANBAO」点登录，选择「从本机元宝导入（需要客户端运行）」。

插件会先打一次 `/api/agent/model/list` 校验 token 是否真的有效——仅存在 token 但已被服务端
吊销的情况会明确报登录失效，不会出现「显示已登录、实际全失败」。

> 扫码 / Token 导入 / 客户端导入会各存成一个账号（`yuanbao` / `yuanbao#xxxxxx`）。想彻底不用
> 客户端：先 `magpie plugin logout yuanbao`（会清掉该 provider 的全部账号），再用扫码或
> Token 导入登录一次。所有账号共用同一份每日额度。

## 验证

```bash
npm test                 # 17 个单元测试：头、请求体、SSE 翻译、模型列表、token 解析、扫码轮询
node scripts/probe.mjs   # 端到端：连客户端 → 建会话 → 发一句 → 打印翻译后的流
node scripts/probe.mjs --model deep_seek_v3 --prompt "你好"
npm run quota            # 读取当天对话额度（与客户端 UI 同一接口）
```

`probe.mjs` 成功即可证明签名/设备头/会话/SSE 全链路通。实测输出示例（Hy4 快速模式）：

```
已连接：userId=u… qimei36=… app=2.95.1 …
cid=…
HTTP 200
…（增量正文）
[DONE]
正文（166 字）：…
usage: {"prompt_tokens":8474,"completion_tokens":94,"total_tokens":8568}
```

走 Magpie 网关同样已验证（流式 + 非流式、快速 + 深度思考）：

```bash
curl -s http://127.0.0.1:3425/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"yuanbao/DeepSeek · 深度思考","messages":[{"role":"user","content":"hi"}],"stream":false}'
```

返回标准 `chat.completion`，`reasoning_content` 里是元宝的思考过程，`usage` 来自上游 `meta` 帧。

网页版模式在同一网关上验证过，**测试时元宝客户端进程已全部结束**（`Get-Process` 无
`yuanbao.exe`），流式与非流式都返回正常正文，`usage.prompt_tokens` 由上游给出；
`magpie accounts` 里的「今日对话额度」也能在无客户端时读出。

扫码登录链路已用真实手机扫码（QQ）验证：登录后站点实际写入的是 `yb_token` / `yb_user_id`
（旧版 `hun_yuan_qyn_*` 已不再写），插件经 CDP 捕获后 `/api/getuserinfo` 校验通过，账号存成
`metadata.mode:"web"`，网关请求正常、额度按该账号扣减。另用注入凭证的方式覆盖了微信页签与
超时、清理路径（窗口关闭后无残留进程/临时目录）。

## 模型

模型列表在登录后从 `/api/agent/model/list` 动态展开（5 分钟缓存），接口不可用时退回内置静态表，
不会返回空列表。条目命名：

| 显示名 | 上游 `chatModelId` | `chatSubModelId` |
|---|---|---|
| Hy4 | 主模型 | 空 |
| Hy4 · 深度思考 | 主模型 | 思考子模型 |
| Hy3 / Hy3 · 深度思考 | 同上 | 同上 |
| DeepSeek / DeepSeek · 深度思考 | `deep_seek_v3` | `deep_seek` |

## 额度（每天 3000 次，所有模型共用一个池）

客户端同款接口：`GET /api/query/chat/quotainfo`

```json
{"date":"20261201","totalQuota":3000,"alarmQuota":10,"remainQuota":2984,"consumeQuota":16}
```

实测（2026-12-01，同一账号）：

| 操作 | consumeQuota 变化 |
|---|---|
| 发一条 Hy4 快速回答 | +1 |
| 发一条 DeepSeek 深度思考 | +1 |
| 发一条 Hy3 快速回答 | +1 |

即：**每成功跑完一轮对话消耗 1 次，和模型、token 数无关；所有模型共用 3000 次/天的池子**
（`date` 是服务端当天，按 UTC+8 次日零点重置；`alarmQuota: 10` 是剩余量告警阈值）。
被风控拒绝（21007）或失败的请求不扣。额度耗尽后的具体报错未测到（需要烧完 3000 次），
从接口语义看是服务端直接拒绝新对话。

插件的 `auth.usage` 已接这个接口，Magpie 卡片上显示「今日对话额度」进度条；
`npm run quota` 可单独查。

## 错误映射

| 情况 | HTTP | 说明 |
|---|---|---|
| token 失效 / 未登录 | 401 + `X-Magpie-Sign-In: expired` | 网页版：重新登录浏览器再导入；客户端：客户端里重新登录再导入 |
| 客户端没开 / CDP 连不上（仅桌面模式） | 503 `client_unavailable` | 启动打过补丁的客户端 |
| 网页 qimei SDK 取不到且无缓存 | 503 `web_signer_unavailable` | 首次登录需要联网拉一次 SDK；联网重试即可 |
| 上游 21007 风控 | 429 `risk_control` | 请求过密；等几秒再试 |
| 模型不存在/未开通 | 404 `model_unavailable` | 不打死账号 |
| 其他上游错误 | 502 `upstream_error` | 带原始 msg |

## 限制

- 扫码登录需要一个本机 Chromium 浏览器（Chrome 或 Edge，Windows 11 自带 Edge）；
  找不到时可用 `登录浏览器` 指路径，或退回 Token 导入。
- 扫码窗口会真正弹出并显示二维码，需要人用手机扫——这不是后台静默登录。
- 网页版模式：浏览器里退出登录、服务端作废 token 后需要重新扫码 / 导入；qimei SDK 首次要从
  `yuanbao.tencent.com` 首页下载（之后缓存 7 天，离线可用旧缓存）。
- 网页版版本号写死为 `WEB_APP_VERSION`（当前 `2.95.1`）。服务端抬最低版本时，改
  `src/yuanbao/web-session.mjs` 里的常量并重新导入即可，签名算法不用动。
- 桌面模式：客户端必须保持运行，插件通过 CDP 借它的签名能力。
- `maxConcurrency: 1`：并发请求容易触发 21007。
- 每日对话额度 3000 次，所有模型共用一个池；额度与限流是两回事（限流看短时频率）。
- 不支持 function calling / 工具调用；system 提示会被渲染进文本提示词（元宝会话没有对应字段）。
- 客户端自动更新可能覆盖补丁，更新后重跑 `scripts/setup-runtime.mjs` 即可。
- 高强度重放测试期间观察到过登录态被服务端作废（23000）的情况，正常使用不受影响，
  但别拿同一账号做压力测试。

## 文件结构

```
index.mjs                 插件入口（导出 provider 函数 + _internal）
src/context.mjs           provider 常量、模型表、显示名 ↔ 上游 id 映射
src/auth.mjs              magpie auth 契约（methods/refresh/loader/usage）
src/hooks/config.mjs      models 合并
src/hooks/methods.mjs     登录方式（扫码 / 网页版 token / 从本机客户端导入）
src/hooks/refresh.mjs     刷新时重读客户端 token（网页版不刷新）
src/hooks/loader.mjs      /chat/completions 代理与错误映射（按 metadata.mode 选通道）
src/hooks/models.mjs      动态模型列表
src/hooks/usage.mjs       每日对话额度（/api/query/chat/quotainfo）
src/yuanbao/cdp.mjs       极简 CDP 客户端
src/yuanbao/qr-login.mjs  扫码登录：临时 Chromium + CDP 读 localStorage
src/yuanbao/bridge.mjs    客户端启动/连接、登录态、设备参数、uskey（桌面模式）
src/yuanbao/web-qimei.mjs 网页 qimei SDK 下载/缓存 + node:vm 运行 + 本地 uskey 签名
src/yuanbao/web-session.mjs 网页版会话：token 解析、请求上下文、登录校验
src/yuanbao/headers.mjs   请求头组装、traceparent
src/yuanbao/chat.mjs      conversation/create、/api/chat、请求体、会话渲染
src/yuanbao/sse.mjs       元宝 SSE → OpenAI chunk
scripts/setup-runtime.mjs 生成开 CDP 的客户端副本
scripts/probe.mjs         端到端探针
scripts/quota-probe.mjs   额度查询
tests/                    node:test 单元测试
```

## 回滚

- 插件：`magpie plugin remove magpie-yuanbao`
- 客户端副本：直接删除副本目录；原始安装目录从未被修改。
  副本里的 `yuanbao.exe.orig` 是打补丁前的原始文件，需要时可覆盖回去。
