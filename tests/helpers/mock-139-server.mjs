/**
 * 可编程 139 上游 Mock Server（零外部依赖，基于 node:http + 原生 RFC6455 WebSocket）
 *
 * 覆盖接口：
 *   1. Token 铸造：POST /file/disk?func=disk:queryUserToken...（成功 / 挂起 / 会话失效）
 *   2. WSS 对话：GET /ws/agent/chat（upgrade 握手 → hello-ok + "连接成功" → 支持 "PING" 心跳、chat.send、chat.stop）
 *      - `params.modelCode` 按请求独立指定模型（对齐 2026-12 上游真实 WSS 协议，不依赖全局 /chat/config）；
 *      - 下行帧格式与真实线上一致：{ type:"res", event:"agent", header:{ xYunTid }, payload:{ roundId, sessionId, modelName, stream, phase, blocks } }；
 *      - 块阶段严格按 started → lifecycle:start → assistant/reasoning(start/update/final) → assistant/content(start/update/final) → lifecycle:final。
 *      - 脚本 `preError` 在 WSS 下表现为 `chat.send` 发出后立即下发 `payload.errorCode/errorMessage + stream:"lifecycle", phase:"final"` 错误帧（不发 delta）；
 *        若 `preError.httpStatus === 401 || code === "01000002"`，模拟握手/流前鉴权拒绝（按脚本设定发错误帧或关闭连接）。
 *      - 脚本 `destroyAfterChunks` / `omitLifecycleFinal` / `closeCode`：模拟未收到 lifecycle:final 即断开连接（测异常断流不谎报 stop）。
 *      - 为兼容已有脚本里 `sseText` 写法（少量测试直接构造旧 SSE 字符串），Mock 会解析其中 `data:` 帧的 flowResult.outContent/reasoningContent/finishReason 转成 WSS 事件下发；
 *        新测试请优先用 `{ text, reasoning, finishReason, parts, rawWssFrames, ... }` 原生 WSS 脚本字段。
 *   3. 云盘：POST {mcloudBase}/hcy/file/create、PUT 预签名、POST /hcy/file/complete
 *   4. 兼容保留：POST /api/outer/assistant/chat/config、POST /api/outer/assistant/chat/v2/add（仅 mock-infra 自检等少量用例直接使用）
 */
import http from "node:http";
import crypto from "node:crypto";

const ACCOUNT_B64 = "hy0IKoxN1yEPxtbISORRpw=="; // DES("139_mail") 加密的 11 位测试手机号

export const MODEL_DISPLAY_NAMES = {
  blian_qwen38_max: "Qwen3.8-Max",
  blian_qwen38_flash: "Qwen3.8-Flash",
  blian_qwen37_plus: "Qwen3.7-Plus",
  blian_qwen36_plus: "Qwen3.6-Plus",
  blian_qwen35_plus: "Qwen3.5-Plus",
  blian_deepseek_v4_pro: "DeepSeek-V4-Pro",
  blian_deepseek_v4_flash: "DeepSeek-V4-Flash",
  huoshan_glm_5_3: "GLM-5.3",
  moma_glm_5_2: "GLM-5.2",
  jiutian: "九天大模型",
};

export const aiSseFrame = (obj, { id = null, crlf = false } = {}) => {
  const eol = crlf ? "\r\n" : "\n";
  return (id != null ? `id: ${id}${eol}` : "") + `data: ${JSON.stringify(obj)}${eol}${eol}`;
};

export function makeFlowEvent(outContent = "", reasoningContent = "", finishReason = undefined, extra = {}) {
  const flowResult = {};
  if (outContent) flowResult.outContent = outContent;
  if (reasoningContent) flowResult.reasoningContent = reasoningContent;
  if (finishReason !== undefined) flowResult.finishReason = finishReason;
  Object.assign(flowResult, extra.flowResult || {});
  return {
    success: true,
    data: {
      sessionId: extra.sessionId || "mock-session-1",
      flowResult,
      ...(extra.data || {}),
    },
    ...(extra.top || {}),
  };
}

export function toSseText(entry, { crlf = false, withIds = true } = {}) {
  if (typeof entry === "string") return makeSseFromParts([{ outContent: entry }], { crlf, withIds });
  if (entry.sseText != null) return entry.sseText;
  const chunks = [];
  if (entry.reasoning) chunks.push({ reasoningContent: entry.reasoning });
  if (entry.text) {
    const size = entry.pieceSize || 32;
    for (let i = 0; i < entry.text.length; i += size) chunks.push({ outContent: entry.text.slice(i, i + size) });
  }
  chunks.push({ outContent: "", finishReason: entry.finishReason === undefined ? "stop" : entry.finishReason });
  return makeSseFromParts(chunks, { crlf, withIds, modelType: entry.modelType });
}

function makeSseFromParts(parts, { crlf = false, withIds = true, modelType } = {}) {
  let out = "";
  parts.forEach((p, idx) => {
    const ev = makeFlowEvent(p.outContent || "", p.reasoningContent || "", p.finishReason, modelType ? { flowResult: { modelType } } : {});
    out += aiSseFrame(ev, { id: withIds ? 1000 + idx : null, crlf });
  });
  return out;
}

/* ===================== 极简 RFC6455 服务端帧编解码（零依赖） ===================== */

function wsEncodeFrame(data, opcode = 0x1) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

class SimpleWsConnection {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.closed = false;
    this.onText = null;
    this.onClose = null;
    this.fragments = [];
    this.fragOpcode = 0;
    socket.on("data", (chunk) => this._feed(chunk));
    const onDone = () => {
      if (!this.closed) {
        this.closed = true;
        this.onClose?.();
      }
    };
    socket.on("close", onDone);
    socket.on("end", onDone);
    socket.on("error", onDone);
  }

  _feed(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (true) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < offset + maskLen + len) return;
      let payload = Buffer.from(this.buf.subarray(offset + maskLen, offset + maskLen + len));
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buf = this.buf.subarray(offset + maskLen + len);

      if (opcode === 0x8) { // close
        try { this.socket.write(wsEncodeFrame(payload, 0x8)); } catch { /* ignore */ }
        try { this.socket.end(); } catch { /* ignore */ }
        if (!this.closed) { this.closed = true; this.onClose?.(); }
        return;
      }
      if (opcode === 0x9) { // ping → pong
        this._writeRaw(wsEncodeFrame(payload, 0xa));
        continue;
      }
      if (opcode === 0xa) continue; // pong

      if (opcode !== 0 || !fin) {
        if (!fin) {
          if (opcode !== 0) this.fragOpcode = opcode;
          this.fragments.push(payload);
          continue;
        }
        if (opcode === 0 && this.fragments.length) {
          this.fragments.push(payload);
          payload = Buffer.concat(this.fragments);
          this.fragments = [];
          if (this.fragOpcode === 0x1) this.onText?.(payload.toString("utf8"));
          continue;
        }
      }
      if (opcode === 0x1) this.onText?.(payload.toString("utf8"));
    }
  }

  _writeRaw(buf) {
    if (this.closed || this.socket.destroyed) return false;
    try { return this.socket.write(buf); } catch { return false; }
  }

  sendText(str) { return this._writeRaw(wsEncodeFrame(str, 0x1)); }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    const r = Buffer.from(reason, "utf8");
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    this._writeRaw(wsEncodeFrame(p, 0x8));
    const s = this.socket;
    setTimeout(() => { try { s.destroy(); } catch { /* ignore */ } }, 20);
  }
  destroy() {
    this.closed = true;
    try { this.socket.destroy(); } catch { /* ignore */ }
    this.onClose?.();
  }
}

function parseSseTextToFlow(sseText) {
  const out = [];
  for (const block of String(sseText).split(/\r?\n\r?\n/)) {
    const dataLines = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
    if (!dataLines.length) continue;
    const joined = dataLines.join("\n").trim();
    if (!joined || joined === "[DONE]") continue;
    try {
      const j = JSON.parse(joined);
      if (j.success === false || (j.code && j.code !== "0000" && j.code !== "0" && !j.data?.flowResult)) {
        out.push({ error: { code: j.code || "UPSTREAM_ERR", message: j.message || "上游错误" } });
        continue;
      }
      const fr = j.data?.flowResult || {};
      out.push({ outContent: fr.outContent || "", reasoningContent: fr.reasoningContent || "", finishReason: fr.finishReason || null });
    } catch { /* ignore */ }
  }
  return out;
}

function normalizeToTurnSteps(script, { defaultModel, modelName }) {
  // 把兼容脚本统一转成按顺序执行的 WS 事件描述数组
  const steps = [];
  const pieceSize = script.pieceSize || 32;

  if (script.sseText != null) {
    const flowItems = parseSseTextToFlow(script.sseText);
    for (const it of flowItems) {
      if (it.error) {
        steps.push({ kind: "error", code: it.error.code, message: it.error.message });
        return steps;
      }
      if (it.reasoningContent) steps.push({ kind: "reasoning", text: it.reasoningContent });
      if (it.outContent) steps.push({ kind: "content", text: it.outContent });
      if (it.finishReason === "stop") steps.push({ kind: "lifecycle-final" });
      else if (it.finishReason) steps.push({ kind: "finish-other", finishReason: it.finishReason });
    }
    if (!steps.some((s) => s.kind === "lifecycle-final") && script.finishReason !== null && script.omitLifecycleFinal !== true) {
      if (script.finishReason !== "length") steps.push({ kind: "lifecycle-final" });
    }
    return steps;
  }

  if (Array.isArray(script.rawWssEvents)) {
    return script.rawWssEvents.map((ev) => ({ kind: "raw", frame: typeof ev === "string" ? ev : JSON.stringify(ev) }));
  }

  const base = { modelType: defaultModel, modelName: modelName || MODEL_DISPLAY_NAMES[defaultModel] || defaultModel };

  if (script.preError) {
    const pe = script.preError;
    if (pe.handshakeReject) {
      return [{ kind: "ws-close", code: pe.closeCode || 1006, reason: pe.message || "unauthorized", noCloseFrame: true }];
    }
    steps.push({
      kind: "error",
      code: pe.code || (pe.status === 401 ? "01000002" : pe.status === 429 ? "QUOTA_EXCEEDED" : "UPSTREAM_ERR"),
      message: pe.message || "上游返回错误",
      isPreError: true,
      status: pe.status || 200,
    });
    return steps;
  }

  if (script.reasoning) {
    for (let i = 0; i < script.reasoning.length; i += pieceSize) {
      steps.push({ kind: "reasoning", text: script.reasoning.slice(i, i + pieceSize) });
    }
  }
  if (script.text) {
    for (let i = 0; i < script.text.length; i += pieceSize) {
      steps.push({ kind: "content", text: script.text.slice(i, i + pieceSize) });
    }
  }
  if (Array.isArray(script.segments)) {
    // 模拟多段不同 blockId 正文（例如带图工具先出中间段、再出最终答案段）
    for (const seg of script.segments) {
      if (seg.toolTitle) steps.push({ kind: "tool-block", title: seg.toolTitle });
      if (seg.text) steps.push({ kind: "content-new-block", text: seg.text });
    }
  }
  if (script.midError) {
    steps.push({ kind: "error", code: script.midError.code || "UPSTREAM_FAIL", message: script.midError.message || "模型服务内部错误", isMidError: true });
    return steps;
  }
  if (script.midErrorFrame) {
    steps.push({ kind: "error", code: script.midErrorFrame.code || "UPSTREAM_FAIL", message: script.midErrorFrame.message || "模型服务内部错误", isMidError: true });
    return steps;
  }
  const fr = script.finishReason === undefined ? "stop" : script.finishReason;
  if (fr === "stop") {
    if (!script.omitLifecycleFinal) steps.push({ kind: "lifecycle-final" });
  } else if (fr === null) {
    // 不发正常结束
  } else {
    steps.push({ kind: "finish-other", finishReason: fr });
  }
  void base;
  return steps;
}

export class Mock139Server {
  constructor(opts = {}) {
    this.opts = opts;
    this.bindAt = opts.bindAt || "first-byte";
    this.server = null;
    this.port = 0;
    this.aiBaseUrl = "";
    this.wsBaseUrl = "";
    this.mcloudBaseUrl = "";

    this.mintMode = "normal";
    this.mintStatus = 200;
    this.mintBody = null;
    this.mintTokenSeq = 0;
    this.mintFaults = []; // 按顺序注入的铸造故障："reset"（TCP 直接断开→fetch failed）或 { status: 503 }
    this.wsHandshakeFaults = []; // 按顺序注入的 WS 握手故障："reset" 或 { status: 503 }（chat.send 尚未投递）

    this.mcloudAuthFailCount = 0;
    this.mcloudNetworkFaults = []; // "reset" 或 { status: 503 }，按顺序作用于 /hcy/file/create
    this.mcloudMissingFolderCount = 0;
    this.rapidUploadDefault = false;
    this.deletedFolders = new Set();

    this._wsConns = new Set();
    this.reset();
  }

  reset() {
    this.scriptResolver = null;
    this._lastIssuedScript = null;
    this.resumeScripts = [];
    this.activeModel = null;
    this.activeThink = false;
    this.configSetCount = 0;
    this.chatScripts = [];
    this.defaultScript = { text: "默认回答。", finishReason: "stop" };
    this.lastRequestScripts = new Map();
    this.stats = {
      mintPosts: 0, mintAborts: 0, configPosts: 0, chatPosts: 0,
      folderCreates: 0, fileCreates: 0, puts: 0, completes: 0,
      sseRequests: 0, wsConnections: 0, resumeRequests: 0, midStreamErrors: 0, preStreamErrors: 0,
      stopRequests: 0, pingFrames: 0,
    };
    this.chatRequests = [];
    this.mismatches = [];
    this.uploadedBlobs = new Map();
    this.files = new Map();
    this.folders = new Map();
    this.folderSeq = 0;
    this.fileSeq = 0;
    this.configHistory = [];
  }

  pushChat(script) { this.chatScripts.push(script); return this; }
  pushChats(scripts) { for (const s of scripts) this.chatScripts.push(s); return this; }

  async start() {
    if (this.server) return this;
    this.server = http.createServer((req, res) => {
      this._handle(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ success: false, message: String(err?.message || err) }));
        } else {
          try { res.destroy(); } catch { /* ignore */ }
        }
      });
    });
    this.server.on("upgrade", (req, socket) => {
      try {
        const u = new URL(req.url, `http://127.0.0.1:${this.port}`);
        if (u.pathname !== "/ws/agent/chat") {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }
        if (this.wsHandshakeFaults.length) {
          const fault = this.wsHandshakeFaults.shift();
          this.stats.wsHandshakeRejected = (this.stats.wsHandshakeRejected || 0) + 1;
          if (fault === "reset" || fault?.type === "reset") {
            socket.destroy(); // TCP RST/FIN，客户端 WS 在 open 前收到 error+close(1006)
            return;
          }
          const status = Number(fault?.status || 503);
          socket.write(`HTTP/1.1 ${status} Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => {
            try { socket.destroy(); } catch { /* ignore */ }
          });
          return;
        }
        const key = req.headers["sec-websocket-key"];
        if (!key) { socket.destroy(); return; }
        const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n"
          + "Upgrade: websocket\r\n"
          + "Connection: Upgrade\r\n"
          + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
        );
        this.stats.wsConnections++;
        const conn = new SimpleWsConnection(socket);
        this._wsConns.add(conn);
        conn.onClose = () => this._wsConns.delete(conn);
        this._setupWsSession(conn, u);
      } catch {
        try { socket.destroy(); } catch { /* ignore */ }
      }
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", resolve);
    });
    this.port = this.server.address().port;
    this.aiBaseUrl = `http://127.0.0.1:${this.port}/api/outer/assistant`;
    this.wsBaseUrl = `ws://127.0.0.1:${this.port}/ws/agent/chat`;
    this.mcloudBaseUrl = `http://127.0.0.1:${this.port}`;
    this.mintUrl = `http://127.0.0.1:${this.port}/file/disk`;
    return this;
  }

  async stop() {
    if (!this.server) return;
    for (const c of this._wsConns) c.destroy();
    this._wsConns.clear();
    const s = this.server;
    this.server = null;
    if (typeof s.closeAllConnections === "function") s.closeAllConnections();
    await new Promise((resolve) => s.close(() => resolve()));
  }

  /* ===================== WSS 会话处理 ===================== */

  _setupWsSession(conn, u) {
    const sendRes = (tid, payload, event = "agent") => {
      conn.sendText(JSON.stringify({
        type: "res",
        ...(event ? { event } : {}),
        header: { xYunTid: tid },
        payload,
      }));
    };

    let sessionCounter = 0;
    let activeRound = null; // { cancelled: bool }

    // 官方握手后立刻推 {"type":"hello-ok"} 和 "连接成功"
    setTimeout(() => {
      if (conn.closed) return;
      conn.sendText(JSON.stringify({ type: "hello-ok", connectionId: "mock-conn-" + crypto.randomUUID().slice(0, 8) }));
      conn.sendText("连接成功");
    }, 0);

    conn.onText = (raw) => {
      if (raw === "PING") {
        this.stats.pingFrames++;
        conn.sendText("PONG");
        return;
      }
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || msg.type !== "req") return;
      const tid = msg.header?.xYunTid || msg.header?.xyunTid || "";
      if (msg.method === "chat.stop") {
        this.stats.stopRequests++;
        if (activeRound && activeRound.sessionId === msg.params?.sessionId) activeRound.cancelled = true;
        sendRes(tid, { roundId: msg.params?.stopInfo?.roundId, sessionId: msg.params?.sessionId }, "agent");
        return;
      }
      if (msg.method !== "chat.send") return;

      const params = msg.params || {};
      this.stats.chatPosts++; // 兼容统计字段：一次 chat.send 计一次对话请求
      const modelCode = params.modelCode || this.activeModel || "blian_qwen38_max";
      const think = !!params.extra?.enableModelThinking;
      const reqSid = params.sessionId || "";
      if (!reqSid) sessionCounter++;
      const sessionId = reqSid || `mock-ws-session-${sessionCounter}-${crypto.randomUUID().slice(0, 6)}`;
      const roundId = "mock-round-" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);

      const rec = {
        transport: "ws",
        params, modelCode, think,
        body: { sessionId, modelCode, dialogueInput: { dialogue: params.message || "", enableModelThinking: think } },
        dialogue: params.message || "",
        sessionId: reqSid,
        attachments: params.attachments || [],
        lastEventId: null,
        arrivalActiveModel: this.activeModel,
        arrivalActiveThink: this.activeThink,
        boundModel: modelCode, // WSS 下模型按请求 modelCode 绑定
        boundThink: think,
        modelName: MODEL_DISPLAY_NAMES[modelCode] || modelCode,
        startedAt: Date.now(), firstByteAt: null,
        headerAuth: u.searchParams.get("token") || "",
      };
      this.chatRequests.push(rec);

      const expectedTag = /\[\[EXPECT:([a-zA-Z0-9_]+)\]\]/.exec(rec.dialogue);
      const expectedModel = expectedTag?.[1] || null;

      const roundState = { cancelled: false, sessionId, roundId };
      activeRound = roundState;

      (async () => {
        let script = this.scriptResolver ? await this.scriptResolver(rec, this) : this._takeScript({ dialogueInput: { dialogue: params.message || "" }, modelCode }, null);
        if (typeof script === "function") script = await script(rec, this);
        script = script || this.defaultScript;
        rec.script = script;

        if (expectedModel && modelCode !== expectedModel) {
          this.mismatches.push({ expectedModel, boundModel: modelCode, arrivalActiveModel: this.activeModel, at: Date.now(), dialogue: rec.dialogue.slice(0, 80) });
        }

        // 流前延迟（模拟慢首包，首包前不发出任何 assistant 业务帧）
        const firstDelay = script.beforeFirstByteDelayMs ?? script.firstTokenDelayMs ?? 0;
        if (firstDelay > 0) await sleep(firstDelay);
        if (conn.closed || roundState.cancelled) return;

        // 握手 hello 之后、正式 lifecycle:start 之前的 started 帧
        sendRes(tid, { roundId, sessionId, timestamp: Date.now(), phase: "started", requestTime: params.requestTime || Date.now() });
        rec.firstByteAt = Date.now();

        const steps = normalizeToTurnSteps(script, { defaultModel: modelCode, modelName: rec.modelName });
        let idx = 0;
        let curBlockId = null;
        let fullReasoning = "";
        let fullContent = "";
        let reasonBlockId = null;
        let inReason = false;
        let inContent = false;
        let gotLifecycleFinal = false;
        const stepDelay = script.chunkDelayMs ?? script.delayMs ?? 0;
        const destroyAfter = script.destroyAfterChunks ?? -1;
        let assistantBlockIndex = 0;

        const emitPayload = (payload) => {
          if (conn.closed || roundState.cancelled) return;
          sendRes(tid, { modelName: rec.modelName, agentType: "lingxi", sessionId, roundId, ...payload });
          idx++;
        };

        emitPayload({ stream: "lifecycle", phase: "start", index: idx });
        idx++;

        // 脚本 finishReason === "length"（或显式不传 stop 且 finishReason=null）→ 模拟上游未发正常结束即断开
        const forceNoLifecycleFinal = script.omitLifecycleFinal === true || script.finishReason === "length" || (script.finishReason === null && !script.sseText);

        for (const step of steps) {
          if (conn.closed || roundState.cancelled) return;
          if (destroyAfter >= 0 && idx >= destroyAfter + 2) {
            setTimeout(() => conn.destroy(), script.destroyDelayMs ?? 5);
            return;
          }
          if (stepDelay > 0) await sleep(stepDelay);

          if (step.kind === "error") {
            this.stats.midStreamErrors++;
            if (step.isPreError) this.stats.preStreamErrors++;
            sendRes(tid, {
              roundId, sessionId, timestamp: Date.now(),
              errorCode: step.code, errorMessage: step.message,
              stream: "lifecycle", phase: "final", index: idx++,
            });
            gotLifecycleFinal = true;
            return;
          }
          if (step.kind === "ws-close") {
            if (step.noCloseFrame) conn.destroy();
            else conn.close(step.code || 1006, step.reason || "");
            return;
          }
          if (step.kind === "raw") {
            if (/"phase"\s*:\s*"final"/.test(step.frame) && /"stream"\s*:\s*"lifecycle"/.test(step.frame)) {
              gotLifecycleFinal = true;
            }
            // raw 帧若未显式指定 xYunTid，自动对齐当前请求的 tid（模拟服务端回显本次请求 tid）
            try {
              const parsed = JSON.parse(step.frame);
              if (parsed && typeof parsed === "object" && parsed.header && !parsed.header.xYunTid) {
                parsed.header.xYunTid = tid;
              }
              conn.sendText(JSON.stringify(parsed));
            } catch {
              conn.sendText(step.frame);
            }
            continue;
          }
          if (step.kind === "tool-block") {
            emitPayload({
              stream: "tool", phase: "final",
              blocks: [{ blockId: "tool-" + idx, blockType: "tool", phase: "final", title: step.title || "执行工具" }],
            });
            continue;
          }
          if (step.kind === "reasoning") {
            if (!inReason) {
              reasonBlockId = "reason-block-" + (++assistantBlockIndex);
              emitPayload({ stream: "assistant", phase: "start", index: idx++, blocks: [{ blockId: reasonBlockId, blockType: "reasoning_content", phase: "start" }] });
              inReason = true;
            }
            fullReasoning += step.text;
            emitPayload({
              stream: "assistant", phase: "update",
              blocks: [{ blockId: reasonBlockId, blockType: "reasoning_content", phase: "update", deltaContent: { content: step.text } }],
            });
            continue;
          }
          if (step.kind === "content" || step.kind === "content-new-block") {
            if (inReason) {
              emitPayload({ stream: "assistant", phase: "final", blocks: [{ blockId: reasonBlockId, blockType: "reasoning_content", phase: "final", fullContent: fullReasoning }] });
              inReason = false;
            }
            if (!inContent || step.kind === "content-new-block" || !curBlockId) {
              curBlockId = "content-block-" + (++assistantBlockIndex);
              inContent = true;
              emitPayload({ stream: "assistant", phase: "start", index: idx++, blocks: [{ blockId: curBlockId, blockType: "content", phase: "start" }] });
            }
            fullContent += step.text;
            emitPayload({
              stream: "assistant", phase: "update",
              blocks: [{ blockId: curBlockId, blockType: "content", phase: "update", deltaContent: { content: step.text } }],
            });
            continue;
          }
          if (step.kind === "lifecycle-final" || step.kind === "finish-other") {
            if (inReason) {
              emitPayload({ stream: "assistant", phase: "final", blocks: [{ blockId: reasonBlockId, blockType: "reasoning_content", phase: "final", fullContent: fullReasoning }] });
              inReason = false;
            }
            if (inContent) {
              emitPayload({ stream: "assistant", phase: "final", blocks: [{ blockId: curBlockId, blockType: "content", phase: "final", fullContent: fullContent }] });
              inContent = false;
            }
            // 模拟推荐问题块（tool blockType + resultRecommend）验证网关忽略
            emitPayload({
              stream: "assistant", phase: "final",
              blocks: [{ blockId: "recommend-" + idx, blockType: "tool", phase: "final", title: "执行工具", reference: { type: "custom", resultRecommend: { queryList: [{ type: 1, query: "猜你想问" }] } } }],
            });
            if (step.kind === "lifecycle-final" && !forceNoLifecycleFinal) {
              emitPayload({ stream: "lifecycle", phase: "final" });
              gotLifecycleFinal = true;
            }
          }
        }

        if (!gotLifecycleFinal) {
          // 脚本要求不发 lifecycle final：关闭连接模拟断流
          if (!script.keepOpenAfterPartial) {
            setTimeout(() => conn.destroy(), script.destroyDelayMs ?? 10);
          }
        }
      })().catch(() => {});
    };
  }

  _json(res, status, obj, headers = {}) {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
    res.end(JSON.stringify(obj));
  }

  async _readBody(req, limit = 64 * 1024 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > limit) throw new Error("mock body too large");
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  }

  async _handle(req, res) {
    const u = new URL(req.url, `http://127.0.0.1:${this.port}`);
    const p = u.pathname;

    if (req.method === "POST" && p === "/file/disk" && u.searchParams.get("func") === "disk:queryUserToken") {
      this.stats.mintPosts++;
      if (this.mintFaults.length) {
        const fault = this.mintFaults.shift();
        if (fault === "reset" || fault?.type === "reset") {
          // 不发送任何 HTTP 响应头，直接销毁底层 socket，客户端 fetch 真实抛 TypeError: fetch failed
          req.socket.destroy();
          return;
        }
        const status = Number(fault?.status || 502);
        res.writeHead(status, { "content-type": "application/json", "connection": "close" });
        res.end(JSON.stringify({ code: `HTTP_${status}`, message: `模拟铸造接口 ${status} 故障` }), () => {
          try { req.socket.destroy(); } catch { /* ignore */ }
        });
        return;
      }
      if (this.mintMode === "hang") {
        res.on("close", () => { if (!res.writableEnded) this.stats.mintAborts++; });
        req.on("close", () => {});
        return;
      }
      if (this.mintMode === "expired") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end("{'code':'FA_INVALID_SESSION','summary':'User Session Expired'}");
        return;
      }
      if (this.mintBody != null) {
        res.writeHead(this.mintStatus, { "content-type": "application/json" });
        res.end(typeof this.mintBody === "string" ? this.mintBody : JSON.stringify(this.mintBody));
        return;
      }
      this.mintTokenSeq++;
      const token = `s|t|${this.mintTokenSeq}|${Date.now() + 20 * 864e5}|x`;
      this._json(res, 200, {
        code: "S_OK",
        var: { data: { data: { account: ACCOUNT_B64, token, userDomainId: "user-" + this.mintTokenSeq } } },
      });
      return;
    }

    if (req.method === "PUT" && p.startsWith("/mock-s3/")) {
      const uploadId = decodeURIComponent(p.slice("/mock-s3/".length));
      const buf = await this._readBody(req);
      this.stats.puts++;
      this.uploadedBlobs.set(uploadId, buf);
      res.writeHead(200, { etag: `"${crypto.createHash("md5").update(buf).digest("hex")}"` });
      res.end();
      return;
    }

    if (req.method === "POST" && p === "/hcy/file/create") {
      if (this.mcloudNetworkFaults.length) {
        const fault = this.mcloudNetworkFaults.shift();
        if (fault === "reset" || fault?.type === "reset") {
          req.socket.destroy();
          return;
        }
        const status = Number(fault?.status || 503);
        res.writeHead(status, { "content-type": "application/json", "connection": "close" });
        res.end(JSON.stringify({ code: `HTTP_${status}`, message: `模拟云盘 ${status} 故障` }));
        return;
      }
      const raw = (await this._readBody(req)).toString("utf8");
      const body = JSON.parse(raw || "{}");
      if (this.mcloudAuthFailCount > 0) {
        this.mcloudAuthFailCount--;
        this._json(res, 401, { code: "04000001", success: false, message: "token 无效或已过期" });
        return;
      }
      if (body.type === "folder") {
        this.stats.folderCreates++;
        const key = `${req.headers.authorization || ""}|${body.parentFileId || "/"}|${body.name}`;
        let fileId = this.folders.get(key);
        let exist = false;
        if (!fileId) {
          fileId = `folder-${++this.folderSeq}`;
          this.folders.set(key, fileId);
        } else {
          exist = true;
        }
        this._json(res, 200, { code: "0000", success: true, data: { fileId, exist, name: body.name } });
        return;
      }
      if (this.mcloudMissingFolderCount > 0 || this.deletedFolders.has(body.parentFileId)) {
        if (this.mcloudMissingFolderCount > 0) this.mcloudMissingFolderCount--;
        this._json(res, 200, { code: "04000105", success: false, message: "父目录不存在" });
        return;
      }
      this.stats.fileCreates++;
      const hash = body.contentHash || "";
      const reqAuth = req.headers.authorization || "";
      let existFile = null;
      for (const f of this.files.values()) {
        if (hash && f.contentHash === hash && f.ownerAuth === reqAuth) { existFile = f; break; }
      }
      const fileId = `file-${++this.fileSeq}`;
      const uploadId = `upl-${fileSeqSafe(this)}`;
      const rapid = this.rapidUploadDefault && !!existFile;
      const meta = {
        fileId, parentFileId: body.parentFileId, fileName: body.name, name: body.name,
        size: Number(body.size || 0), contentHash: hash, uploadId, ownerAuth: reqAuth,
      };
      this.files.set(fileId, meta);
      const exist = !!(existFile && body.fileRenameMode !== "never_exist");
      this._json(res, 200, {
        code: "0000", success: true,
        data: exist || rapid
          ? { fileId: existFile.fileId, parentFileId: existFile.parentFileId, fileName: body.name, exist, rapidUpload: rapid }
          : {
              fileId, parentFileId: body.parentFileId, fileName: body.name, uploadId,
              exist: false, rapidUpload: false,
              partInfos: [{ partNumber: 1, partSize: body.size, uploadUrl: `http://127.0.0.1:${this.port}/mock-s3/${encodeURIComponent(uploadId)}` }],
            },
      });
      return;
    }

    if (req.method === "POST" && p === "/hcy/file/complete") {
      const body = JSON.parse(((await this._readBody(req)).toString("utf8")) || "{}");
      this.stats.completes++;
      if (!this.uploadedBlobs.has(body.uploadId)) {
        this._json(res, 200, { code: "04000201", success: false, message: "分片未上传" });
        return;
      }
      this._json(res, 200, { code: "0000", success: true, data: { fileId: body.fileId, complete: true } });
      return;
    }

    if (req.method === "POST" && /\/chat\/config$/.test(p)) {
      const buf = await this._readBody(req);
      const body = JSON.parse(buf.toString("utf8") || "{}");
      this.stats.configPosts++;
      this.activeModel = body.modelType;
      this.activeThink = !!body.modelThinkingStatus;
      this.configSetCount++;
      this.configHistory.push({ model: this.activeModel, think: this.activeThink, at: Date.now() });
      this._json(res, 200, { success: true, code: "0000" });
      return;
    }

    // 兼容保留旧 HTTP SSE 路由（仅供 mock-infra 自检显式调用）
    if (req.method === "POST" && /\/chat\/v2\/add$/.test(p)) {
      const buf = await this._readBody(req);
      const body = JSON.parse(buf.toString("utf8") || "{}");
      this.activeModel = this.activeModel || "model_a";
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
      const text = toSseText({ text: "Mock legacy SSE", finishReason: "stop" });
      res.end(text.replace(/"modelType":\s*[^,}]+/g, `"modelType":"${this.activeModel}"`).replace(/("flowResult":\s*\{)/g, `$1"modelType":"${this.activeModel}",`));
      return;
    }

    this._json(res, 404, { success: false, message: `mock 未实现: ${req.method} ${p}` });
  }

  _takeScript(body, lastEventId) {
    void body;
    if (lastEventId) {
      if (this.resumeScripts && this.resumeScripts.length) return this.resumeScripts.shift();
      const cur = this._lastIssuedScript;
      if (cur && cur.resumeScript) {
        this._lastIssuedScript = null;
        return typeof cur.resumeScript === "function" ? cur.resumeScript(lastEventId, body) : cur.resumeScript;
      }
    }
    if (this.chatScripts.length) {
      const s = this.chatScripts.shift();
      this._lastIssuedScript = s;
      return s;
    }
    return this.defaultScript;
  }
}

function fileSeqSafe(mock) { return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; }
function sleep(ms, res) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (res && typeof res.once === "function") {
      res.once("close", () => { clearTimeout(t); resolve(); });
    }
  });
}
