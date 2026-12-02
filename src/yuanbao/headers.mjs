// 元宝请求头构造
//
// 头集合来自桌面客户端的真实抓包（2026-12-01，2.95.1）。其中：
//   · x-Token / x-ID           客户端 localStorage
//   · X-A3/X-A153/X-Device-Id  原生 get_data_report_params → qimei36
//   · X-HY92 / X-HY93          原生 qimei 指纹（h38 / uuid，localStorage 缓存）
//   · X-A9 / X-A10 / X-os_version / X-Device-Name  同上
//   · X-Uskey / X-Bus-Params-Md5 / X-Timestamp     每次现签（bridge.signUsKey）
//   · X-Traceparent            每个请求唯一（32 hex）；**重复使用会被服务端拒**（21007）
//
// 不要精简这些头：少一个设备头不一定立刻报错，但会提高被风控的概率。

import { randomBytes } from "node:crypto"

/** 新的 traceparent（32 hex）。缺失/重复都会被上游当成异常请求 */
export function newTraceparent() {
  return randomBytes(16).toString("hex")
}

/**
 * @param {Awaited<ReturnType<import("./bridge.mjs").readClientContext>>} ctx
 * @param {{uskey: string, busParamsMd5: string, timestamp: number}} trio
 * @param {string} traceparent
 */
export function buildHeaders(ctx, trio, traceparent) {
  const qimei36 = ctx.qimei36 || ""
  return {
    "Content-Type": "application/json",
    "X-Input-Type": "text",
    "X-Requested-With": "XMLHttpRequest",
    chat_version: "v1",
    "X-AppVersion": ctx.appVersion || "",
    "X-A3": qimei36,
    "X-A153": qimei36,
    "X-Channel": ctx.channel || "",
    "x-ID": ctx.userId,
    "x-Token": ctx.token,
    "X-Instance-Id": ctx.instanceId || "1",
    "X-OperationSystem": "win",
    "X-Device-Name": encodeURIComponent(ctx.deviceName || ""),
    "X-Exp-Params": "enableNewPcStyle=2,addLoginGuidancePolicy=1",
    "X-Device-Id": qimei36,
    "x-Source": "web",
    "x-Product": "bot",
    "X-Language": "zh-CN",
    "X-device-id": qimei36,
    "X-Trid-Channel": ctx.tridChannel || "",
    "X-HY92": ctx.h38 || "",
    "X-HY93": ctx.uuid || "",
    "X-os_version": ctx.osVersion || "",
    "X-A9": ctx.manufacture || "",
    "X-A10": ctx.deviceModel || "",
    "X-A19": ctx.netType || "ethernet",
    "X-Uskey": trio.uskey,
    "X-Bus-Params-Md5": trio.busParamsMd5,
    "X-Timestamp": trio.timestamp,
    "X-Event-Input-Type": "11",
    "X-Traceparent": traceparent,
    "x-event-input-type": "11",
  }
}
