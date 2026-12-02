// 网页版 qimei SDK 的 Node 运行器
//
// 桌面客户端用原生 DTMP 现签 X-Uskey；网页版（yuanbao.tencent.com）没有原生层，
// 它是把腾讯 qimei 的 Web SDK 加载进浏览器，由 JS 本地算出 uskey：
//
//   h38 = qimei.getLocalQimei36().h38
//   bus = `h38=${h38}&timestamp=${ts}&platform=web`
//   uskey = qimei.getUSKeySync("7800385", h38, bus)
//   X-Bus-Params-Md5 = md5(bus)
//
// 这个模块把同一个 SDK 放进 node:vm 里跑（自带最小 DOM shim），
// 于是不启动客户端、不启动浏览器也能签。SDK 从官网静态资源现取并缓存。

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { createHash } from "node:crypto"
import vm from "node:vm"

const HOME_PAGE = "https://yuanbao.tencent.com/"
const CACHE_TTL_MS = 7 * 24 * 3600_000
/** 网页版调用 getUSKeySync 时写死的业务 appId（见 _app bundle） */
export const WEB_USKEY_APP_ID = "7800385"
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"

export class WebSignerError extends Error {
  constructor(message, options) {
    super(message)
    this.name = "WebSignerError"
    this.cause = options?.cause
  }
}

function cacheRoot() {
  const base = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
  return join(base, "magpie-yuanbao", "cache")
}

const CACHE_JS = () => join(cacheRoot(), "qimei-web.js")
const CACHE_META = () => join(cacheRoot(), "qimei-web.json")

function readCache() {
  try {
    const js = readFileSync(CACHE_JS(), "utf8")
    if (!js.includes("QimeiWeb")) return null
    let meta = {}
    try {
      meta = JSON.parse(readFileSync(CACHE_META(), "utf8"))
    } catch {
      /* 旧缓存没有 meta 也能用 */
    }
    return { js, meta, age: Date.now() - Number(meta.fetchedAt || statSync(CACHE_JS()).mtimeMs) }
  } catch {
    return null
  }
}

function writeCache(js, url) {
  const dir = cacheRoot()
  mkdirSync(dir, { recursive: true })
  const tmp = `${CACHE_JS()}.tmp`
  writeFileSync(tmp, js, "utf8")
  renameSync(tmp, CACHE_JS())
  writeFileSync(CACHE_META(), JSON.stringify({ url, fetchedAt: Date.now() }, null, 2), "utf8")
}

async function fetchText(url, timeoutMs = 30_000) {
  const res = await fetch(url, {
    headers: { "user-agent": UA, accept: "*/*" },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
  return res.text()
}

/** 从首页 HTML 里找出当前版本的 qimei vendor chunk 地址并下载 */
async function downloadLatest() {
  const html = await fetchText(HOME_PAGE)
  const m = html.match(
    /src="(https:\/\/static\.yuanbao\.tencent\.com\/[^"]*vendor_qimei[^"]*\.js[^"]*)"/i,
  )
  if (!m) throw new Error("首页里没有找到 qimei SDK 的地址（页面结构可能变了）")
  const url = m[1].replace(/&amp;/g, "&")
  const js = await fetchText(url, 60_000)
  if (!js.includes("QimeiWeb")) throw new Error("下载到的 qimei 资源里没有 QimeiWeb")
  writeCache(js, url)
  return { js, url }
}

/** 缓存优先；过期后尝试更新，更新失败仍用旧缓存 */
export async function loadQimeiSource() {
  const cached = readCache()
  if (cached && cached.age < CACHE_TTL_MS) return cached.js
  try {
    const fresh = await downloadLatest()
    return fresh.js
  } catch (err) {
    if (cached) return cached.js
    throw new WebSignerError(
      `网页版签名组件加载失败：${err?.message || err}。首次使用需要能访问 yuanbao.tencent.com。`,
      { cause: err },
    )
  }
}

/* ────────────────────────── 最小 DOM shim ────────────────────────── */

function makeContext2d() {
  const noop = () => {}
  return new Proxy(
    {
      fillRect: noop, fillText: noop, strokeRect: noop, clearRect: noop, save: noop, restore: noop,
      translate: noop, rotate: noop, scale: noop, drawImage: noop, beginPath: noop, closePath: noop,
      moveTo: noop, lineTo: noop, arc: noop, fill: noop, stroke: noop, clip: noop, setTransform: noop,
      measureText: () => ({ width: 10 }),
      getImageData: (_x, _y, w = 1, h = 1) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      putImageData: noop,
      createLinearGradient: () => ({ addColorStop: noop }),
      createRadialGradient: () => ({ addColorStop: noop }),
      createPattern: () => ({}),
      getParameter: () => "shim",
      getExtension: () => ({ UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246 }),
      getSupportedExtensions: () => [],
      getShaderPrecisionFormat: () => ({ precision: 23, rangeMin: 127, rangeMax: 127 }),
    },
    {
      get(t, p) {
        return p in t ? t[p] : () => null
      },
    },
  )
}

class ShimCanvas {
  constructor() {
    this.width = 300
    this.height = 150
    this.style = {}
    this._ctx = makeContext2d()
    this._ctx.canvas = this
  }
  getContext() {
    return this._ctx
  }
  toDataURL() {
    return "data:image/png;base64,iVBORw0KGgo="
  }
  addEventListener() {}
  removeEventListener() {}
  remove() {}
  getBoundingClientRect() {
    return { x: 0, y: 0, width: 300, height: 150, top: 0, left: 0, right: 300, bottom: 150 }
  }
}

function makeElement(tag) {
  if (tag === "canvas") return new ShimCanvas()
  return {
    tagName: String(tag).toUpperCase(),
    style: {},
    children: [],
    dataset: {},
    appendChild(c) {
      this.children.push(c)
      return c
    },
    removeChild(c) {
      return c
    },
    remove() {},
    insertBefore(c) {
      return c
    },
    replaceChild(c) {
      return c
    },
    setAttribute() {},
    getAttribute() {
      return null
    },
    removeAttribute() {},
    hasAttribute() {
      return false
    },
    contains() {
      return false
    },
    addEventListener() {},
    removeEventListener() {},
    getContext() {
      return null
    },
    getBoundingClientRect() {
      return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }
    },
  }
}

function makeStorage() {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
    key: (i) => Array.from(m.keys())[i] ?? null,
    get length() {
      return m.size
    },
  }
}

class ShimXHR {
  constructor() {
    this.status = 0
    this.responseText = ""
    this.readyState = 0
  }
  open() {
    this.readyState = 1
  }
  setRequestHeader() {}
  send() {
    // 没有网络访问，异步失败；SDK 的 http() 会走 onerror
    setTimeout(() => {
      this.readyState = 4
      try {
        this.onerror && this.onerror(new Error("offline"))
        this.onloadend && this.onloadend()
      } catch {
        /* ignore */
      }
    }, 0)
  }
  abort() {}
}

function buildSandbox() {
  const document = {
    cookie: "",
    title: "元宝",
    referrer: "",
    URL: HOME_PAGE,
    characterSet: "UTF-8",
    readyState: "complete",
    visibilityState: "visible",
    hidden: false,
    documentElement: makeElement("html"),
    head: makeElement("head"),
    body: makeElement("body"),
    createElement: (t) => makeElement(t),
    createTextNode: () => ({}),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementsByTagName: () => [],
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    hasFocus: () => true,
  }
  document.documentElement.appendChild = (c) => c

  const navigator = {
    userAgent: UA,
    appVersion: UA.replace(/^Mozilla\//, ""),
    appName: "Netscape",
    appCodeName: "Mozilla",
    product: "Gecko",
    vendor: "Google Inc.",
    language: "zh-CN",
    languages: ["zh-CN", "zh", "en"],
    platform: "Win32",
    hardwareConcurrency: 8,
    deviceMemory: 8,
    maxTouchPoints: 0,
    webdriver: false,
    cookieEnabled: true,
    onLine: true,
    doNotTrack: null,
    plugins: [],
    mimeTypes: [],
    connection: { effectiveType: "4g", rtt: 50, downlink: 10, saveData: false },
    userAgentData: { brands: [{ brand: "Microsoft Edge", version: "158" }], mobile: false, platform: "Windows" },
    sendBeacon: () => true,
    javaEnabled: () => false,
  }

  const sandbox = {
    console,
    document,
    navigator,
    screen: {
      width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, availLeft: 0, availTop: 0,
      colorDepth: 24, pixelDepth: 24,
      orientation: { type: "landscape-primary", angle: 0, addEventListener() {} },
    },
    location: {
      href: HOME_PAGE, origin: "https://yuanbao.tencent.com", protocol: "https:", host: "yuanbao.tencent.com",
      hostname: "yuanbao.tencent.com", port: "", pathname: "/", search: "", hash: "",
      assign() {}, replace() {}, reload() {}, toString() { return this.href },
    },
    history: { length: 1, state: null, pushState() {}, replaceState() {}, back() {}, forward() {}, go() {} },
    localStorage: makeStorage(),
    sessionStorage: makeStorage(),
    performance: {
      now: () => Date.now(),
      timeOrigin: Date.now() - 5000,
      timing: { navigationStart: Date.now() - 5000, domLoading: Date.now() - 4000 },
      memory: { jsHeapSizeLimit: 2 ** 31, totalJSHeapSize: 1e8, usedJSHeapSize: 5e7 },
      getEntriesByType: () => [],
      mark() {},
      measure() {},
    },
    crypto: {
      getRandomValues: (a) => {
        for (let i = 0; i < a.length; i++) a[i] = (Math.random() * 4294967296) >>> 0
        return a
      },
      randomUUID: () => "00000000-0000-4000-8000-000000000000",
      subtle: {},
    },
    CSS: { supports: () => false, escape: (s) => s },
    matchMedia: () => ({
      matches: false, media: "", onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
      dispatchEvent: () => false,
    }),
    visualViewport: {
      width: 1920, height: 1080, scale: 1, offsetLeft: 0, offsetTop: 0,
      addEventListener() {}, removeEventListener() {},
    },
    innerWidth: 1920, innerHeight: 1080, outerWidth: 1920, outerHeight: 1080,
    devicePixelRatio: 1, screenX: 0, screenY: 0, scrollX: 0, scrollY: 0,
    pageXOffset: 0, pageYOffset: 0,
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 16),
    cancelAnimationFrame: (id) => clearTimeout(id),
    requestIdleCallback: (cb) => setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 1),
    cancelIdleCallback: (id) => clearTimeout(id),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    open: () => null,
    close() {},
    focus() {},
    blur() {},
    postMessage() {},
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    TextEncoder, TextDecoder, URL, URLSearchParams, Blob,
    Element: class Element {},
    HTMLCanvasElement: ShimCanvas,
    Notification: undefined,
    Worker: undefined,
    OffscreenCanvas: undefined,
    XMLHttpRequest: ShimXHR,
    Image: class {
      constructor() {
        this.width = 0
        this.height = 0
      }
      addEventListener() {}
      set src(v) {
        this._src = v
      }
      get src() {
        return this._src
      }
    },
    Audio: class {
      addEventListener() {}
      canPlayType() {
        return "probably"
      }
    },
    RTCPeerConnection: class {
      createDataChannel() {
        return {}
      }
      createOffer() {
        return Promise.resolve({})
      }
      setLocalDescription() {
        return Promise.resolve()
      }
      close() {}
      addEventListener() {}
    },
    WebGLRenderingContext: class {},
    ErrorEvent: class {},
    Event: class {
      constructor(t) {
        this.type = t
      }
    },
  }
  sandbox.window = sandbox
  sandbox.self = sandbox
  sandbox.globalThis = sandbox
  sandbox.top = sandbox
  sandbox.parent = sandbox
  sandbox.frames = sandbox
  return sandbox
}

/* ────────────────────────── 签名器 ────────────────────────── */

function instantiate(source) {
  const sandbox = buildSandbox()
  const modules = {}
  const chunk = []
  chunk.push = (data) => {
    Object.assign(modules, data?.[1] || {})
  }
  sandbox.webpackChunk_N_E = chunk
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: "qimei-web.js" })
  const id = Object.keys(modules)[0]
  if (!id) throw new Error("qimei SDK 没有注册模块")
  const mod = { exports: {} }
  modules[id](mod, mod.exports, () => {
    throw new Error("no require")
  })
  const Cls = mod.exports?.QimeiWeb || mod.exports
  if (typeof Cls !== "function") throw new Error("qimei SDK 没有导出 QimeiWeb")
  const inst = new Cls({ appKey: WEB_USKEY_APP_ID, disableDebugger: true, disableConsoleDetection: true })
  if (typeof inst.getUSKeySync !== "function" || typeof inst.getLocalQimei36 !== "function") {
    throw new Error("qimei SDK 缺少 getUSKeySync/getLocalQimei36")
  }
  return inst
}

function md5(text) {
  return createHash("md5").update(text).digest("hex")
}

/** 进程内单例：SDK 初始化有点重，且 h38 保持一致更像同一台设备 */
let singleton = null

export async function getWebSigner() {
  if (!singleton) {
    let inst
    try {
      const source = await loadQimeiSource()
      inst = instantiate(source)
      // 触发一次，确认本地指纹已经生成（有的版本首次是异步补的）
      const local = inst.getLocalQimei36()
      if (!local?.h38) throw new Error("qimei 没有生成本地 h38")
    } catch (err) {
      if (err instanceof WebSignerError) throw err
      throw new WebSignerError(`网页版签名组件初始化失败：${err?.message || err}`, { cause: err })
    }

    singleton = {
      device() {
        const local = inst.getLocalQimei36() || {}
        return {
          h38: String(local.h38 || ""),
          uuid: String((typeof inst.getUuid === "function" && inst.getUuid()) || local.h38 || ""),
        }
      },
      mint() {
        const { h38 } = singleton.device()
        const timestamp = Date.now()
        const bus = `h38=${h38}&timestamp=${timestamp}&platform=web`
        const raw = inst.getUSKeySync(WEB_USKEY_APP_ID, h38, bus)
        if (!raw) throw new WebSignerError("网页版签名组件返回了空 uskey")
        return {
          uskey: encodeURIComponent(raw),
          busParamsMd5: md5(bus),
          timestamp,
          h38,
        }
      },
    }
  }
  return singleton
}
