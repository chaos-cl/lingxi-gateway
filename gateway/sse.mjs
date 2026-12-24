/**
 * RFC 6202 / WHATWG Event Stream 级 SSE 流式解析器（纯模块，零依赖）
 *
 *  - 事件分隔符兼容 \r\n\r\n、\n\n、\r\r（统一先规范化 CRLF/CR）
 *  - 同一事件块内多行 `data:` 以 "\n" 拼接；提取 `id:` 与 `event:`；忽略 `:` 注释行
 *  - EOF（done:true）强制 `dec.decode()` flush 残留多字节 UTF-8，并对缓冲中残留的非空尾块做最终解析
 *  - JSON.parse 失败不静默吞掉：调用 onWarning 并给帧附加 `jsonError`（由调用方决定告警/透传）
 *  - 单事件字节缓冲硬上限（默认 4MB）超限立即抛出，防止恶意/异常响应撑爆内存
 */

export const DEFAULT_MAX_EVENT_BYTES = 4 * 1024 * 1024;

export class SseDecoder {
  constructor({ maxEventBytes = DEFAULT_MAX_EVENT_BYTES, onWarning = null, decodeJson = true } = {}) {
    this.maxEventBytes = maxEventBytes;
    this.onWarning = onWarning;
    this.decodeJson = decodeJson;
    this.decoder = new TextDecoder("utf-8");
    this.buf = "";
    this._sawCR = false;
  }

  push(chunk) {
    if (chunk == null) return [];
    let text;
    if (typeof chunk === "string") text = chunk;
    else text = this.decoder.decode(chunk, { stream: true });
    return this._pushText(text, false);
  }

  /** 流结束：强制 flush TextDecoder 内部残留多字节序列并处理未以空行结尾的最后一个事件块 */
  end() {
    const tailText = this.decoder.decode();
    return this._pushText(tailText, true);
  }

  _normalizeNewlines(text, final) {
    // 边界处遇到 \r 时先留一个字符，等下一 chunk 判断是否是 \r\n，避免把 \r\n 拆成两个换行
    let s = this._sawCR ? "\r" + text : text;
    this._sawCR = false;
    if (!final && s.endsWith("\r")) {
      this._sawCR = true;
      s = s.slice(0, -1);
    }
    return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  }

  _pushText(text, final) {
    const out = [];
    const norm = this._normalizeNewlines(text, final);
    this.buf += norm;
    // 按空行切分事件块（\n\n 是事件边界）
    let sepIdx;
    while ((sepIdx = this.buf.indexOf("\n\n")) >= 0) {
      const block = this.buf.slice(0, sepIdx);
      this.buf = this.buf.slice(sepIdx + 2);
      this._parseBlock(block, out);
      if (this.buf.length > this.maxEventBytes) {
        throw new Error(`SSE 单事件缓冲超过硬上限 ${this.maxEventBytes} 字节，已中止以防内存溢出`);
      }
    }
    if (Buffer.byteLength(this.buf, "utf8") > this.maxEventBytes) {
      throw new Error(`SSE 单事件缓冲超过硬上限 ${this.maxEventBytes} 字节，已中止以防内存溢出`);
    }
    if (final && this.buf.trim()) {
      const block = this.buf;
      this.buf = "";
      this._parseBlock(block, out);
    }
    return out;
  }

  _parseBlock(block, out) {
    const dataLines = [];
    let id = null, event = null;
    for (const rawLine of block.split("\n")) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line || line.startsWith(":")) continue; // 空行或注释心跳
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") dataLines.push(value);
      else if (field === "id") id = value;
      else if (field === "event") event = value;
    }
    if (!dataLines.length) return;
    const data = dataLines.join("\n");
    const frame = { id, event, data, json: null, jsonError: null };
    if (this.decodeJson) {
      if (data.trim() === "[DONE]") {
        frame.done = true;
      } else {
        try {
          frame.json = JSON.parse(data);
        } catch (err) {
          // 兼容把一段 JSON 按固定长度折成多行 data: 发送的实现（折行点落在字符串字面量内部时 join("\n") 会引入非法控制字符）
          if (dataLines.length > 1) {
            try {
              frame.json = JSON.parse(dataLines.join(""));
            } catch { /* 回退仍失败，按畸形帧处理 */ }
          }
          if (frame.json === null) {
            frame.jsonError = err;
            try { this.onWarning?.({ message: `SSE data JSON 解析失败: ${err.message}`, dataPreview: data.slice(0, 160), error: err }); }
            catch { /* onWarning 自身异常不影响主流程 */ }
          }
        }
      }
    }
    out.push(frame);
  }
}

/**
 * 异步 SSE 流解析生成器：接受 Web ReadableStream、Node Readable、异步/同步字节迭代器、字符串或字节数组。
 * yield: { id, event, data, json, jsonError, done? }
 */
export async function* parseSseStream(source, opts = {}) {
  const parser = new SseDecoder(opts);
  const iter = toAsyncIterable(source);
  try {
    for await (const chunk of iter) {
      const frames = parser.push(chunk);
      for (const f of frames) yield f;
    }
  } catch (err) {
    // 即使上游 socket 中途异常断开，也先把已解码出的缓冲尾块交给解析器冲刷（由调用方决定是否续传）
    let flushed = [];
    try { flushed = parser.end(); } catch (e2) { err.sseFlushError = e2; }
    for (const f of flushed) yield f;
    err.sseAborted = true;
    throw err;
  }
  for (const f of parser.end()) yield f;
}

async function* toAsyncIterable(source) {
  if (source == null) return;
  if (typeof source === "string" || Buffer.isBuffer(source) || source instanceof Uint8Array) {
    yield typeof source === "string" ? Buffer.from(source, "utf8") : source;
    return;
  }
  if (typeof source.getReader === "function") {
    const reader = source.getReader();
    let completed = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) { completed = true; break; }
        if (value != null) yield value;
      }
    } finally {
      if (!completed) {
        try { await reader.cancel(); } catch { /* 上游已断开或已取消 */ }
      }
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
    return;
  }
  if (typeof source[Symbol.asyncIterator] === "function" || typeof source[Symbol.iterator] === "function") {
    for await (const chunk of source) yield chunk;
    return;
  }
  throw new Error("parseSseStream: 不支持的输入流类型");
}
