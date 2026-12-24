/**
 * 严格 OpenAI Chat Completions SSE 客户端解析与协议校验器
 * 模拟最苛刻的下游 SDK：逐字节可切分、检查 choices 非空约定、tool_calls index/id/arguments、
 * finish_reason 合法性、[DONE] 收尾、禁止 [DONE] 后再发任何帧、禁止半截标签泄漏。
 */
import assert from "node:assert/strict";

/** 增量 SSE 解码器（兼容 \n\n / \r\n\r\n，处理任意字节边界与 UTF-8 多字节跨块） */
export function createSseLineDecoder() {
  const dec = new TextDecoder("utf-8", { fatal: true });
  let buf = "";
  const frames = [];
  const feedText = (text, final = false) => {
    buf += text;
    // 统一规范化 CRLF（在 buf 尾部保留可能的半个 \r）
    let scan = buf;
    let tail = "";
    if (!final && scan.endsWith("\r")) { tail = "\r"; scan = scan.slice(0, -1); }
    scan = scan.replace(/\r\n/g, "\n");
    const parts = scan.split("\n\n");
    buf = (parts.pop() || "") + tail;
    for (const part of parts) {
      if (!part.trim()) continue;
      const dataLines = [];
      let id = null, event = null;
      for (const line of part.split("\n")) {
        if (!line || line.startsWith(":")) continue; // 注释行（如 : PING）
        if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
        else if (line.startsWith("id:")) id = line.slice(3).trim();
        else if (line.startsWith("event:")) event = line.slice(6).trim();
      }
      if (dataLines.length) frames.push({ data: dataLines.join("\n"), id, event });
    }
  };
  return {
    pushBytes(u8) { feedText(dec.decode(u8, { stream: true }), false); return frames.splice(0); },
    finish() { feedText(dec.decode(), true); const out = frames.splice(0); if (buf.trim()) throw new Error("SSE EOF 残留未闭合帧: " + JSON.stringify(buf)); return out; },
  };
}

/**
 * 校验 OpenAI 流式响应并汇总
 * @param {AsyncIterable<Buffer>|Buffer[]|Response} source 字节流、字节数组或 fetch Response
 * @param {object} opts
 *  - includeUsage: 是否允许/要求 choices:[] usage 帧（默认 false：严格要求所有帧 choices 非空，或 allowUsageWithoutFlag）
 *  - allowErrorFrame: 是否允许中途出现流式 error 帧（出现则停止后续正常 chunk 校验）
 *  - forbidSubstrings: 正文不允许包含的子串（如标签残片）
 */
export async function validateOpenAiSse(source, opts = {}) {
  const includeUsage = opts.includeUsage === true;
  const allowUsageWithoutFlag = opts.allowUsageWithoutFlag === true; // 仅用于对比验证旧行为，严格校验默认 false
  const allowErrorFrame = opts.allowErrorFrame === true;

  let byteIterable;
  if (source && typeof source.getReader === "function") {
    const reader = source.getReader();
    byteIterable = (async function* () { try { while (true) { const { done, value } = await reader.read(); if (done) break; yield value; } } finally { reader.releaseLock?.(); } })();
  } else if (source && source.body && typeof source.body.getReader === "function") {
    byteIterable = (async function* () { const reader = source.body.getReader(); while (true) { const { done, value } = await reader.read(); if (done) break; yield value; } })();
  } else {
    byteIterable = source;
  }

  // 支持模拟网络字节切碎喂入解码器
  const decoder = createSseLineDecoder();
  const frames = [];
  for await (const chunk of byteIterable) {
    frames.push(...decoder.pushBytes(chunk));
  }
  frames.push(...decoder.finish());

  let content = "", reasoning = "", finishReason = null, usage = null;
  let sawDone = false, sawError = null, roleSeen = false, usageFrames = 0;
  const toolMap = new Map();
  const toolOrder = [];
  let sawNonEmptyAfterFinish = false;
  const pings = [];

  // 同时记录注释行（PING 保活检测）
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (sawDone) throw new Error(`[DONE] 之后仍收到 data 帧: ${f.data.slice(0, 120)}`);
    if (f.data.trim() === "[DONE]") {
      sawDone = true;
      continue;
    }
    let obj;
    try { obj = JSON.parse(f.data); }
    catch (e) { throw new Error(`SSE data 不是合法 JSON: ${e.message} :: ${f.data.slice(0, 200)}`); }

    if (obj.error) {
      assert.ok(allowErrorFrame, `收到非预期的流式 error 帧: ${JSON.stringify(obj.error)}`);
      sawError = obj.error;
      continue;
    }
    if (sawError) throw new Error("流式 error 帧之后仍收到普通 chunk");

    assert.ok(obj && typeof obj === "object", "SSE chunk 必须是对象");
    assert.equal(obj.object, "chat.completion.chunk", `object 字段异常: ${obj.object}`);
    assert.ok(typeof obj.id === "string" && obj.id.length > 0, "chunk.id 必须为非空字符串");
    assert.ok(Array.isArray(obj.choices), "chunk.choices 必须是数组");

    if (obj.choices.length === 0) {
      // OpenAI 规范：仅 include_usage=true 时允许 choices:[] 末尾 usage 帧
      if (!includeUsage && !allowUsageWithoutFlag) {
        throw new Error(`未请求 stream_options.include_usage=true 却收到 choices:[] 空数组帧: ${JSON.stringify(obj).slice(0, 160)}`);
      }
      assert.ok(obj.usage && typeof obj.usage === "object", "choices:[] 帧必须携带 usage 对象");
      usage = obj.usage;
      usageFrames++;
      continue;
    }

    assert.equal(obj.choices.length, 1, "choices 长度应为 1");
    const ch = obj.choices[0];
    assert.ok(ch && typeof ch === "object", "choices[0] 必须存在（严格 SDK 直接读 ch.delta）");
    assert.equal(ch.index, 0, "choice.index 应为 0");
    if (ch.finish_reason != null) {
      assert.ok(["stop", "length", "tool_calls", "content_filter"].includes(ch.finish_reason), `非法 finish_reason: ${ch.finish_reason}`);
      finishReason = ch.finish_reason;
    }
    const d = ch.delta;
    assert.ok(d && typeof d === "object", "delta 必须是对象");
    if (d.role) {
      assert.equal(d.role, "assistant");
      roleSeen = true;
    }
    if (typeof d.content === "string") content += d.content;
    if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content;

    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        assert.ok(tc && typeof tc === "object", "tool_calls 元素必须是对象");
        assert.ok(Number.isInteger(tc.index) && tc.index >= 0, `tool_calls.index 必须是非负整数: ${tc.index}`);
        assert.ok(!toolMap.has(tc.index) || tc.id === undefined, `重复出现的完整 tool_calls.index=${tc.index}（非首包却重复带 id）`);
        if (!toolMap.has(tc.index)) {
          toolMap.set(tc.index, { index: tc.index, id: "", type: "function", name: "", arguments: "" });
          toolOrder.push(tc.index);
        }
        const slot = toolMap.get(tc.index);
        if (tc.id) {
          assert.ok(!slot.id || slot.id === tc.id, `同一 index 出现不同 id: ${slot.id} vs ${tc.id}`);
          slot.id = tc.id;
        }
        if (tc.function) {
          if (tc.function.name) slot.name += tc.function.name;
          if (typeof tc.function.arguments === "string") slot.arguments += tc.function.arguments;
        }
      }
    }
  }

  if (!allowErrorFrame || !sawError) {
    assert.ok(sawDone, "流式响应必须以 data: [DONE] 结束");
    assert.ok(finishReason != null, "必须收到非空 finish_reason");
    assert.ok(roleSeen, "必须收到 role:'assistant' 首块");
  }

  const toolCalls = toolOrder.sort((a, b) => a - b).map((idx, orderIdx) => {
    const t = toolMap.get(idx);
    assert.equal(idx, orderIdx, `并行工具调用 index 必须从 0 连续递增（实际序列: ${toolOrder.join(",")}）`);
    assert.ok(t.id && t.id.trim().length > 0, `index=${idx} 的工具调用缺少非空 id`);
    assert.ok(t.name && t.name.trim().length > 0, `index=${idx} 的工具调用缺少 function.name`);
    let parsed;
    try { parsed = JSON.parse(t.arguments); }
    catch (e) { throw new Error(`index=${idx} (${t.name}) 拼接后的 arguments 非合法 JSON: ${e.message} :: ${t.arguments.slice(0, 160)}`); }
    assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed), `arguments 必须是 JSON 对象，实际: ${t.arguments}`);
    return { id: t.id, type: "function", index: idx, function: { name: t.name, arguments: t.arguments }, parsed };
  });

  for (const sub of opts.forbidSubstrings || []) {
    assert.ok(!content.includes(sub), `正文中泄漏了禁止子串 ${JSON.stringify(sub)}: ${content.slice(0, 200)}`);
  }
  if (includeUsage) {
    assert.ok(usage != null, "include_usage=true 时必须收到 usage 末帧");
    assert.ok(usageFrames <= 1, "usage 末帧最多 1 帧");
  } else if (!allowUsageWithoutFlag) {
    assert.equal(usageFrames, 0, "未请求 include_usage=true 时不应收到 usage 专用帧");
  }

  void pings; void sawNonEmptyAfterFinish;
  return { content, reasoning, finishReason, toolCalls, usage, sawDone, sawError, frameCount: frames.length, rawFrames: frames };
}

/** 直接从网关 HTTP 发起流式请求并用严格校验器解析（默认不传 stream_options） */
export async function postChatStream(port, payload, { headers = {}, includeUsage, allowUsageWithoutFlag = false, allowErrorFrame = false, splitBytes = 0, signal, timeoutMs = 15000, validateOpts = {} } = {}) {
  const body = { stream: true, ...payload };
  if (includeUsage !== undefined) {
    body.stream_options = { ...(body.stream_options || {}), include_usage: includeUsage };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("postChatStream 超时")), timeoutMs);
  const sig = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: sig,
    });
    if (!res.ok) {
      const text = await res.text();
      return { httpStatus: res.status, headers: res.headers, errorBody: safeJson(text) };
    }
    let source = res.body;
    if (splitBytes > 0) {
      source = (async function* () {
        const reader = res.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            for (let i = 0; i < value.length; i += splitBytes) yield value.subarray(i, i + splitBytes);
          }
        } finally { reader.releaseLock(); }
      })();
    }
    const parsed = await validateOpenAiSse(source, { includeUsage: body.stream_options?.include_usage === true || (allowUsageWithoutFlag && includeUsage === undefined), allowUsageWithoutFlag, allowErrorFrame, ...validateOpts });
    return { httpStatus: res.status, headers: res.headers, ...parsed };
  } finally {
    clearTimeout(timer);
  }
}

/** 非流式请求辅助 */
export async function postChat(port, payload, { headers = {}, timeoutMs = 15000 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("postChat 超时")), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ stream: false, ...payload }),
      signal: ac.signal,
    });
    const text = await res.text();
    return { httpStatus: res.status, headers: res.headers, json: safeJson(text), rawText: text };
  } finally {
    clearTimeout(timer);
  }
}

function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }
