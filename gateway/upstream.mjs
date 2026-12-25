/**
 * 139 AI 上游客户端（WebSocket `chat.send` 协议版，2026-12-24 迁移）：
 *
 * 背景：上游已废弃 `POST /api/outer/assistant/chat/v2/add`（调用仅创建空会话并返回 `01000001 参数错误`），
 * 官方网页与客户端现统一通过 WebSocket 网关收发对话：
 *   - 建连：`wss://ai.yun.139.com/ws/agent/chat?sourceChannel=10175&token=<encodeURIComponent(basic)>&deviceId=<uuid>`
 *     服务端先推 `{"type":"hello-ok"}` 与纯文本 `"连接成功"`；心跳为客户端发纯文本 `"PING"`、服务端回 `"PONG"`。
 *   - 发消息：`method: "chat.send"`，`params.modelCode` **按请求独立指定模型**，不依赖账号级全局 `/chat/config`，
 *     因此不同模型并发天然隔离、无需 State Barrier。`params.sessionId` 用于在同一会话内继续多轮上下文。
 *   - 下行帧：`type:"res", event:"agent"`，`payload.stream` 取值为 `lifecycle` / `assistant` / `tool` / `compaction`，
 *     `payload.blocks[]` 中 `blockType:"reasoning_content"` 为思考、`blockType:"content"` 为正文，
 *     `blockType:"tool"` / `"lead_copy"` / `"leadCopy"` / `"ending"` / `"event"` 为非正文块（忽略或仅提取引用）。
 *     增量取 `b.phase === "update"` 的 `b.deltaContent.content`（按 `blockId` + `b.index` 去重）；
 *     `b.phase === "final"` 的 `fullContent` 为全文快照，仅做差值补缺，绝不整体重复追加。
 *     一轮正常结束标志：`payload.stream === "lifecycle" && payload.phase === "final"` 且无 errorCode。
 *
 * 关键限制（2026-12-24 线上实测）：
 *   - 单条 `params.message` 硬上限为 50,000 字符，超出返回 `01000001 消息内容超过最大长度限制`。
 *   - 会话级上下文预算（`config/get` 的 `maxInputLength`，如 800000）在同 `sessionId` 多轮间累积生效。
 *   - 因此网关收到超过单条上限（默认分段阈值 45,000 字符，留足安全余量）的单轮 `dialogue` 时，自动在同一条 WS、
 *     同一个 `sessionId` 下分片顺序投喂：前 N-1 片仅要求模型确认记住（其确认文本**不输出给调用方**），
 *     最后一片附带完整作答指令，只把最后一片的正文流式产出给上层 `app.mjs`。
 *
 * 输出契约（供 `gateway/app.mjs` 消费）：
 *   - 正文增量：`{ data: { sessionId, flowResult: { modelType, outContent } }, _gw: { sawStop: false, incomplete: false } }`
 *   - 思考增量：`{ data: { sessionId, flowResult: { modelType, reasoningContent } }, _gw: { sawStop: false, incomplete: false } }`
 *   - 正常结束：`{ data: { sessionId, flowResult: { modelType, finishReason: "stop" } }, _gw: { sawStop: true, incomplete: false } }`
 *   - 异常断流（未收到 lifecycle final 即断开）：yield `{ data: { sessionId, flowResult: {} }, _gw: { sawStop: false, incomplete: true, error } }` 后 return，绝不伪造 stop。
 */
import crypto from "node:crypto";

export const DEFAULT_AI_BASE = "https://ai.yun.139.com/api/outer/assistant";
export const DEFAULT_WS_URL = "wss://ai.yun.139.com/ws/agent/chat";
export const DEFAULT_MAX_SINGLE_MESSAGE_CHARS = 45000; // 上游硬上限 50,000 的安全分段阈值
export const UPSTREAM_SINGLE_MESSAGE_HARD_LIMIT = 50000;
export const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

// 精准鉴权失效判定：不匹配单独的 "session"/"token" 单词，只匹配明确鉴权短语或结构化错误码
const AUTH_CODE_SET = new Set([
  "FA_INVALID_SESSION", "01000002", "AUTH_FAILED", "TOKEN_EXPIRED", "UNAUTHORIZED",
]);
const AUTH_PHRASE_RE = /(FA_INVALID_SESSION|token\s*(?:已)?(?:过期|失效|无效|错误)|invalid\s+token|token\s+invalid|session\s+(?:expired|invalid)|(?:邮箱)?会话(?:已)?(?:过期|失效|无效)|登录(?:已)?(?:失效|过期)|未登录|重新登录|鉴权失败|认证失败|未授权|access\s+token\s+(?:expired|invalid))/i;

const QUOTA_RE = /(配额|额度|quota|rate\s*limit|too\s*many\s*requests|请求过于频繁|limit\s+exceeded)/i;
const RISK_RE = /(风控|风险拦截|安全审核|内容违规|敏感词|触发安全|security\s+audit|risk\s+control)/i;
const INPUT_LIMIT_RE = /(消息内容超过最大长度限制|超过最大长度|上下文.*(?:超限|过长|超出|长度限制|长度上限|token)|context.*(?:overflow|length|too\s+long)|maximum\s+context|参数错误)/i;

export const DEFAULT_NETWORK_RETRIES = 2;
export const DEFAULT_NETWORK_RETRY_DELAY_MS = 300;

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 是否为「可安全退避重试的未投递/建连阶段瞬态故障」。
 * 硬性边界：只有 isConnectError / isNetworkError（明确发生在 chat.send 投递前或重铸 Token 阶段）才允许外层重连；
 * 已经发出 chat.send 后收到的上游 5xx/429 业务帧、或投递后流内提前断开，绝不自动重发（防止同一会话重复插入用户消息或重复触发工具）。
 */
export function isTransientUpstreamFailure(err) {
  if (!err || err.isAuthError || err.status === 401) return false;
  return err.isConnectError === true || err.isNetworkError === true;
}

export function isAuthFailure(status, objOrMessage) {
  if (status === 401) return true;
  const msg = typeof objOrMessage === "string" ? objOrMessage : (objOrMessage?.message || objOrMessage?.summary || objOrMessage?.errorMessage || "");
  const code = typeof objOrMessage === "object" && objOrMessage ? String(objOrMessage.code ?? objOrMessage.errorCode ?? "") : "";
  if (code && AUTH_CODE_SET.has(code)) return true;
  if (status === 403 && AUTH_PHRASE_RE.test(msg)) return true;
  return AUTH_PHRASE_RE.test(String(msg || ""));
}

export function classifyUpstreamError(status, jsonOrText, rawText = "") {
  const msg = typeof jsonOrText === "object" && jsonOrText
    ? (jsonOrText.message || jsonOrText.errorMessage || jsonOrText.summary || JSON.stringify(jsonOrText).slice(0, 200))
    : String(jsonOrText || rawText || "");
  const code = typeof jsonOrText === "object" && jsonOrText
    ? String(jsonOrText.code ?? jsonOrText.errorCode ?? "") : "";
  if (isAuthFailure(status, jsonOrText)) {
    return new UpstreamError(`上游鉴权失败：${msg || "Token 失效或会话未授权"}`, { status: 401, upstream: jsonOrText });
  }
  if (status === 429 || code === "429" || code === "01000429" || QUOTA_RE.test(msg)) {
    return new UpstreamError(`上游配额/限流：${msg || "请求过于频繁或配额已耗尽"}`, { status: 429, upstream: jsonOrText });
  }
  if (status === 403 || RISK_RE.test(msg)) {
    return new UpstreamError(`上游风控/权限拦截：${msg || "请求被安全策略拦截"}`, { status: 403, upstream: jsonOrText });
  }
  // 上游明确输入参数/长度超限（如 01000001 消息内容超过最大长度限制）映射 HTTP 400
  if (INPUT_LIMIT_RE.test(msg) || code === "CONTEXT_OVERFLOW" || code === "context_length_exceeded" || code === "01000400") {
    return new UpstreamError(`上游请求参数/长度错误：${msg}`, { status: 400, upstream: jsonOrText });
  }
  const httpStatus = status >= 400 && status < 500 ? status : 502;
  return new UpstreamError(`上游对话失败：${msg || `HTTP ${status}`}`, { status: httpStatus, upstream: jsonOrText });
}

export class UpstreamError extends Error {
  constructor(message, { status = 502, upstream = null } = {}) {
    super(message);
    this.status = status;
    this.upstream = upstream;
  }
}

export function deriveWsBaseUrl(aiBaseUrl) {
  if (!aiBaseUrl) return DEFAULT_WS_URL;
  try {
    const u = new URL(aiBaseUrl);
    if (u.protocol === "ws:" || u.protocol === "wss:") return u.origin + (u.pathname && u.pathname !== "/" ? u.pathname : "/ws/agent/chat");
    const wsProto = u.protocol === "https:" ? "wss:" : "ws:";
    return `${wsProto}//${u.host}/ws/agent/chat`;
  } catch {
    return DEFAULT_WS_URL;
  }
}

function isReasonBlockType(bt) {
  const s = String(bt || "").toLowerCase();
  return s.includes("think") || s.includes("reason");
}

/** 与官方前端 ko(blockType) 对齐：判断该 blockType 是否属于正文文本块 */
function isContentBlockType(bt) {
  const t = String(bt || "").toLowerCase();
  if (!t || t.includes("think") || t.includes("reason")) return false;
  if (t === "ending" || t === "tool" || t === "event" || t === "lead_copy" || t === "leadcopy" || t === "compaction") return false;
  return t.includes("text") || t.includes("answer") || t.includes("message") || t.includes("content") || t.includes("html");
}

function buildImageAttachment(meta) {
  const now = Date.now();
  return {
    kind: "image",
    attachmentId: String(meta.fileId),
    name: meta.name || "image.png",
    fileType: "image",
    url: "",
    src: "",
    previewUrl: "",
    fileSize: Number(meta.size || 0),
    size: Number(meta.size || 0),
    updatedAt: now,
    createdAt: now,
    parentFileId: meta.parentFileId || "",
    thumbnailUrl: "",
    thumbnailUrls: [],
  };
}

/** 把超长单轮文本切分成 <= maxChars 的片段（尽量在换行边界切分） */
export function splitLongDialogue(text, maxChars = DEFAULT_MAX_SINGLE_MESSAGE_CHARS) {
  if (!text || text.length <= maxChars) return [text || ""];
  const parts = [];
  let pos = 0;
  while (pos < text.length) {
    const end = Math.min(text.length, pos + maxChars);
    if (end >= text.length) {
      parts.push(text.slice(pos));
      break;
    }
    // 尽量在换行符处断开，避免切断工具 JSON/代码块语句中间（但优先保证长度严格 <= maxChars）
    const winStart = Math.max(pos + Math.floor(maxChars * 0.7), pos);
    const nl = text.lastIndexOf("\n", end);
    const cut = nl >= winStart ? nl + 1 : end;
    parts.push(text.slice(pos, cut));
    pos = cut;
  }
  return parts;
}

export class Upstream {
  constructor(tokens, {
    aiBaseUrl = DEFAULT_AI_BASE,
    wsUrl = null,
    fetchImpl = null,
    wsFactory = null,
    requestTimeoutMs = 30000,
    connectTimeoutMs = 15000,
    idleTimeoutMs = 120000,
    pingIntervalMs = 25000,
    maxSingleMessageChars = DEFAULT_MAX_SINGLE_MESSAGE_CHARS,
    networkRetries = DEFAULT_NETWORK_RETRIES,
    networkRetryDelayMs = DEFAULT_NETWORK_RETRY_DELAY_MS,
    onLog = null,
  } = {}) {
    this.tokens = tokens;
    this.aiBaseUrl = (aiBaseUrl || DEFAULT_AI_BASE).replace(/\/+$/, "");
    this.wsUrl = wsUrl || deriveWsBaseUrl(this.aiBaseUrl);
    this.fetchImpl = fetchImpl || ((...args) => globalThis.fetch(...args));
    this.wsFactory = wsFactory || ((url) => new WebSocket(url));
    this.requestTimeoutMs = requestTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.idleTimeoutMs = idleTimeoutMs;
    this.pingIntervalMs = pingIntervalMs;
    this.maxSingleMessageChars = maxSingleMessageChars > 0 ? maxSingleMessageChars : DEFAULT_MAX_SINGLE_MESSAGE_CHARS;
    this.networkRetries = Number.isFinite(networkRetries) && networkRetries >= 0 ? Math.floor(networkRetries) : DEFAULT_NETWORK_RETRIES;
    this.networkRetryDelayMs = Number.isFinite(networkRetryDelayMs) && networkRetryDelayMs >= 0 ? networkRetryDelayMs : DEFAULT_NETWORK_RETRY_DELAY_MS;
    this.onLog = onLog;
    this._modelState = null; // 最近一次请求使用的 "model|think"（兼容 /healthz 与 admin 读取）
  }

  /** 组装一条 chat.send 请求帧 */
  _buildSendFrame({ model, think, message, sessionId, webSearch, images, deviceId }) {
    const tid = "web-" + crypto.randomUUID().replace(/-/g, "").slice(0, 16) + "-" + Date.now().toString(36).slice(-4);
    const params = {
      agentType: "lingxi",
      agentId: "lingxi",
      sourceChannel: "10175",
      modelCode: model,
      requestTime: Date.now(),
      versionInfo: { pcVersion: "8.6.0", h5Version: "3.3.1" },
      message,
      attachments: (images && images.length) ? images.map(buildImageAttachment) : [],
      extra: {
        enableForceNetworkSearch: !!webSearch,
        enableModelThinking: !!think,
        enableKey: "",
        userContext: {},
      },
    };
    if (sessionId) params.sessionId = String(sessionId);
    return {
      frame: JSON.stringify({
        type: "req",
        header: {
          xYunVersion: "v1",
          xYunAppChannel: "10175",
          xYunClientInfo: `4||30|8.6.0|||${deviceId}|||1440/900|zh-CN||||`,
          xYunTid: tid,
        },
        method: "chat.send",
        params,
      }),
      tid,
    };
  }

  _wsUrlWithToken(basic, deviceId) {
    const sep = this.wsUrl.includes("?") ? "&" : "?";
    return `${this.wsUrl}${sep}sourceChannel=10175&token=${encodeURIComponent(basic)}&deviceId=${encodeURIComponent(deviceId)}`;
  }

  /**
   * 单次对话（内部可能为超长输入自动分段多次 chat.send）。
   * 必须：错误在尚未 yield 任何业务帧时 throw（让 app.mjs 拿到真实 HTTP 401/429/400）；
   *       已 yield 正文后遇到业务错误帧同样 throw（app.mjs 写流内 error 帧）；
   *       WS 未收到 lifecycle final 异常关闭 → yield incomplete 控制帧并 return，绝不伪造 stop。
   */
  async *chat(params) {
    const { model, think, dialogue = "", sessionId: explicitSid = "", webSearch = false, signal } = params;
    const images = Array.isArray(params.images) ? params.images : [];
    const singleLimit = params.maxSingleMessageChars || this.maxSingleMessageChars;
    this._modelState = `${model}|${think ? 1 : 0}`;

    if (signal?.aborted) throw (signal.reason || new Error("请求已取消"));

    const parts = splitLongDialogue(dialogue, singleLimit);
    if (parts.length > 1) {
      this.onLog?.(`[upstream] 单轮输入 ${dialogue.length} 字符超过单条 message 上限，自动拆为 ${parts.length} 段在同一 sessionId 内顺序投喂`);
    }

    // 显式 sessionId（客户端通过 x-139-session-id 传入）：沿用会话多轮；
    // 否则本轮新开会话：超长分段共享同一个内部新建 sid，分段之间不串外部其它请求。
    let workingSid = explicitSid ? String(explicitSid) : "";
    let retriedAuth = false;
    let emittedToCaller = false; // 是否已经向调用方 yield 过业务帧（一旦 true，绝不再重发本轮，避免客户端正文翻倍）

    for (let partIdx = 0; partIdx < parts.length; partIdx++) {
      if (signal?.aborted) throw (signal.reason || new Error("请求已取消"));
      const isLastPart = partIdx === parts.length - 1;
      let partMessage;
      if (parts.length === 1) {
        partMessage = parts[0];
      } else if (isLastPart) {
        // 最后一段保持原文（其中末尾包含用户的真实问题与工具/续写指令），仅前缀一句衔接提示确保单条 <= 上限
        const hint = `（接上文第 ${partIdx} 部分背景资料，以下为最后一部分原文，请结合上文完整背景直接回应末尾指令）\n`;
        const budgetForRaw = Math.max(1000, singleLimit - hint.length - 16);
        const rawLast = parts[partIdx];
        partMessage = hint + (rawLast.length > budgetForRaw ? rawLast.slice(-budgetForRaw) : rawLast);
      } else {
        const prefix = `（系统分段投喂说明：用户提交的超长背景资料共 ${parts.length} 部分，当前为第 ${partIdx + 1}/${parts.length} 部分。请完整记住本部分信息供后续作答，本轮只回复「已接收第 ${partIdx + 1} 部分」，不要作答或总结。）\n\n`;
        partMessage = (prefix + parts[partIdx]).slice(0, singleLimit);
      }
      const partAttach = (images.length && isLastPart) ? images : [];
      let attemptRetriedAuth = false;
      let networkRetryCount = 0;
      let result;
      // 支持单次分段内部的重试：
      //  1) 未投递安全重连（网络瞬断 / 建连失败 / 5xx / 429）：仅重试「尚未向服务端发出 chat.send 或未产生任何输出」的轮次，
      //     避免同一 sessionId 里重复插入用户消息或重复执行工具；
      //  2) 鉴权失效兜底重铸（最多 1 次）：只有明确鉴权失败才 invalidate 重铸；重铸时若遇网络瞬断按网络错误处理，绝不报假 401。
      while (true) {
        try {
          // 手动驱动内层迭代器，精确跟踪是否已向外 yield 业务正文/思考帧（_gw.progress 心跳不算业务帧）
          const inner = this._runOneWsTurn({
            model, think, message: partMessage, sessionId: workingSid, webSearch, images: partAttach, signal,
            emitBody: isLastPart, // 仅最后一段的正文/思考向 app.mjs 输出
          })[Symbol.asyncIterator]();
          let doneVal;
          try {
            while (true) {
              const step = await inner.next();
              if (step.done) { doneVal = step.value || {}; break; }
              if (step.value?._gw?.progress) {
                yield step.value; // 内部进度心跳：刷新 app.mjs armIdle 计时器，不写正文
                continue;
              }
              emittedToCaller = true;
              yield step.value;
            }
          } finally {
            try { await inner.return?.(); } catch { /* ignore */ }
          }
          result = doneVal || {};
          break;
        } catch (e) {
          if (signal?.aborted || e?.name === "AbortError" || (signal && e === signal.reason)) throw (signal.reason || e);
          const transientUndelivered = !emittedToCaller && isTransientUpstreamFailure(e);

          // A. 网络/连接瞬态故障（仅 chat.send 未投递或重铸 Token 阶段）：尚未向调用方输出任何内容时安全退避重连，
          //    先沿用原 Token（不清缓存、不重铸），避免网络一抖就误伤好 Token。
          if (transientUndelivered && networkRetryCount < this.networkRetries) {
            networkRetryCount++;
            const delayMs = this.networkRetryDelayMs * networkRetryCount;
            this.onLog?.(`[upstream] 上游网络/连接瞬态异常（${e?.message || e}），${delayMs}ms 后进行第 ${networkRetryCount}/${this.networkRetries} 次安全重连（不触发 Token 重铸）`);
            await sleepMs(delayMs);
            if (signal?.aborted) throw (signal.reason || new Error("请求已取消"));
            continue;
          }

          // B. 明确鉴权失效（isAuthError）：兜底重铸 Token 一次后重连
          if (!emittedToCaller && !attemptRetriedAuth && e?.isAuthError) {
            attemptRetriedAuth = true;
            retriedAuth = true;
            this.onLog?.("[upstream] 上游鉴权失效，重铸 Token 后重连重试一次");
            try {
              this.tokens.invalidate();
              await this.tokens.get(true);
            } catch (mintErr) {
              throw normalizeMintFailure(mintErr, e);
            }
            continue;
          }

          // C. 网络重试与兜底重铸都已用尽仍失败：若是重铸阶段抛出的网络错误，按非 401 网络错误抛出；
          //    若建连始终失败且本次会话里从未成功重铸过，做最后一次重铸兜底（重铸失败由 normalizeMintFailure 保证绝不误报 401）。
          if (!emittedToCaller && !attemptRetriedAuth && transientUndelivered) {
            attemptRetriedAuth = true;
            retriedAuth = true;
            this.onLog?.("[upstream] 上游建连网络重试仍失败，做最后一次 Token 重铸兜底重连");
            try {
              this.tokens.invalidate();
              await this.tokens.get(true);
            } catch (mintErr) {
              throw normalizeMintFailure(mintErr, e);
            }
            continue;
          }
          throw e;
        }
      }

      if (result.sessionId) workingSid = result.sessionId;
      if (result.incomplete) {
        // 中间分段（尚未向客户端输出任何正文）若断流/超时，直接抛 502 明确告知分段投喂失败；
        // 绝不可伪装成 finish_reason:"length" 把缺失背景导致的半截回复当作正常生成截断交付。
        if (!isLastPart) {
          throw new UpstreamError(`超长输入分段投喂第 ${partIdx + 1}/${parts.length} 段未完成：${result.error || "上游提前断开"}`, { status: 502 });
        }
        yield {
          data: { sessionId: workingSid || undefined, flowResult: {} },
          _gw: { sawStop: false, incomplete: true, lastEventId: null, error: result.error || "上游流提前结束（未收到 lifecycle final）" },
        };
        return { sawStop: false, error: result.error || "incomplete" };
      }
      if (!isLastPart) {
        // 每个非末尾分段完成时产出一个内部进度控制帧（刷新 app.mjs 的 armIdle，不向 SSE 输出正文）
        yield { data: { sessionId: workingSid || undefined, flowResult: {} }, _gw: { progress: true, part: partIdx + 1, totalParts: parts.length } };
      }
    }
    void retriedAuth;

    // 所有分段（实际只有最后一段 emitBody=true）正常结束 → 产出唯一 finishReason: "stop"
    yield {
      data: {
        sessionId: workingSid || undefined,
        flowResult: { modelType: model, finishReason: "stop" },
      },
      _gw: { sawStop: true, incomplete: false, lastEventId: null },
    };
    return { sawStop: true, error: null };
  }

  /** 在一条独立 WebSocket 上执行一次 chat.send 并消费到 lifecycle final（或断流） */
  async *_runOneWsTurn({ model, think, message, sessionId, webSearch, images, signal, emitBody = true }) {
    const { basic } = await this.tokens.get();
    if (signal?.aborted) throw (signal.reason || new Error("请求已取消"));
    const deviceId = crypto.randomUUID();
    const url = this._wsUrlWithToken(basic, deviceId);

    const ws = this.wsFactory(url);
    let sid = sessionId || "";
    let roundId = "";
    let tid = "";
    let emittedAny = false;
    let sentChatSend = false; // 是否已向服务端发出 chat.send
    let sawLifecycleFinal = false;
    let finished = false;

    // 事件队列 + 唤醒器（桥接 WS 事件回调 → async generator 的 yield）
    const queue = [];
    let wake = null;
    const pushEvent = (item) => {
      queue.push(item);
      if (wake) {
        const fn = wake;
        wake = null;
        fn();
      }
    };

    // 正文块聚合状态（对齐官方 qr(Eo()) 合并语义）
    const contentBlocks = new Map(); // blockId -> { text, seenIndexes:Set, order }
    const reasoningBlocks = new Map();
    let prevEmittedContentTotal = ""; // 按官方 vs() 语义合并后的已产出正文（用于 final fullContent 纠偏）
    let lastStreamContentKey = null;  // 最近一个正在产出的正文 block 标识
    const citations = [];
    const seenCitationUrls = new Set();
    let citationsEmitted = false;


    let connectTimer = null;
    let idleTimer = null;
    let pingTimer = null;

    const cleanup = () => {
      if (finished) return;
      finished = true;
      if (connectTimer) clearTimeout(connectTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (pingTimer) clearInterval(pingTimer);
      signal?.removeEventListener?.("abort", onAbort);
      try { if (ws.readyState === WebSocket.OPEN || ws.readyState === 1 || ws.readyState === WebSocket.CONNECTING || ws.readyState === 0) ws.close(); } catch { /* ignore */ }
    };

    const onAbort = () => {
      // 尽力通知上游停止生成（非必须，失败静默）
      try {
        if (sid && roundId && (ws.readyState === 1 || ws.readyState === WebSocket.OPEN)) {
          ws.send(JSON.stringify({
            type: "req",
            header: { xYunVersion: "v1", xYunAppChannel: "10175", xYunTid: "stop-" + Date.now() },
            method: "chat.stop",
            params: { sessionId: sid, agentType: "lingxi", agentId: "lingxi", stopInfo: { roundId } },
          }));
        }
      } catch { /* ignore */ }
      cleanup();
      pushEvent({ type: "abort" });
    };

    const armIdle = () => {
      if (!this.idleTimeoutMs || this.idleTimeoutMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        pushEvent({ type: "idle-timeout" });
      }, this.idleTimeoutMs);
    };

    const handleUpstreamError = (errObj, rawFrame) => {
      const code = String(errObj.code ?? errObj.errorCode ?? "");
      const msg = errObj.message || errObj.errorMessage || errObj.summary || "上游返回错误";
      // 鉴权失效：抛出带 isAuthError 标记的错误，由外层决定是否 invalidate + 重铸重试
      if (isAuthFailure(errObj.httpStatus || 200, { code, errorCode: code, message: msg })) {
        const e = classifyUpstreamError(401, { code, message: msg });
        e.isAuthError = true;
        throw e;
      }
      throw classifyUpstreamError(errObj.httpStatus || 200, { code, errorCode: code, message: msg }, rawFrame);
    };

    try {
      if (signal?.aborted) throw (signal.reason || new Error("请求已取消"));
      signal?.addEventListener?.("abort", onAbort, { once: true });

      // 1. 等待 WS 建连
      await new Promise((resolve, reject) => {
        let settled = false;
        const ok = () => { if (!settled) { settled = true; cleanupConnectTimer(); resolve(); } };
        const fail = (e) => { if (!settled) { settled = true; cleanupConnectTimer(); reject(e); } };
        const cleanupConnectTimer = () => { if (connectTimer) clearTimeout(connectTimer); };
        connectTimer = setTimeout(() => {
          fail(Object.assign(new UpstreamError("上游 WebSocket 建连超时", { status: 504 }), { isConnectError: true }));
        }, this.connectTimeoutMs);

        ws.addEventListener("open", ok);
        // WSS 握手阶段失败分两类（此时 chat.send 尚未发出，重连绝不会造成重复投递）：
        //   - 网络层连接失败（error / 无状态码 1006 异常断开）→ isConnectError（瞬态网络故障），外层先退避重连，不直接清 Token；
        //   - 服务端明确策略拒绝关闭（如鉴权拒绝 code 1008 或 reason 含鉴权关键字）→ isAuthError，触发鉴权重铸逻辑。
        ws.addEventListener("error", (ev) => {
          if (!settled) {
            fail(Object.assign(
              new UpstreamError("上游 WebSocket 建连/握手失败：" + (ev.message || "网络连接异常"), { status: 502 }),
              { isConnectError: true, isNetworkError: true },
            ));
          }
        });
        ws.addEventListener("close", (ev) => {
          if (!settled) {
            const code = ev.code || 1006;
            const reason = String(ev.reason || "");
            const explicitAuthClose = code === 1008 || isAuthFailure(200, { message: reason }) || (code !== 1006 && /auth|token|unauthorized|鉴权|登录|未授权/i.test(reason));
            fail(Object.assign(
              new UpstreamError(`上游 WebSocket 握手被关闭 (code=${code}${reason ? " " + reason : ""})`, { status: explicitAuthClose ? 401 : 502 }),
              explicitAuthClose ? { isAuthError: true } : { isConnectError: true, isNetworkError: true },
            ));
          }
        });
      });

      if (signal?.aborted) throw (signal.reason || new Error("请求已取消"));
      armIdle();
      if (this.pingIntervalMs > 0) {
        pingTimer = setInterval(() => {
          try {
            if (ws.readyState === 1 || ws.readyState === WebSocket.OPEN) ws.send("PING");
          } catch { /* ignore */ }
        }, this.pingIntervalMs);
        pingTimer.unref?.();
      }

      // 2. 注册消息/关闭监听并发送 chat.send
      const onMessage = (ev) => {
        const s = typeof ev.data === "string" ? ev.data : (Buffer.isBuffer(ev.data) ? ev.data.toString("utf8") : "");
        // 心跳 PING/PONG 不算业务进展，绝不能重置 idle 计时器（否则模型真卡死时因每 25s 一次 PONG 而永不超时）
        if (!s || s === "PONG" || s === "PING") return;
        armIdle();
        if (!s.startsWith("{")) return;
        let j;
        try { j = JSON.parse(s); } catch { return; }
        if (!j || typeof j !== "object") return;
        if (j.type === "hello-ok") return;
        if (j.type === "pong") return;

        const h = j.header || {};
        const rTid = h.xYunTid || h.xyunTid || "";
        const p = j.payload || j.data || {};

        // 非业务 res（如响应 chat.send 的 ack 帧）：若明确 success:false 或 code 非成功，按错误处理
        if (j.type === "res" && j.event !== "agent" && j.event !== "error" && !j.payload?.stream) {
          if (j.success === false || (j.code && j.code !== "0" && j.code !== "0000" && j.code !== "200")) {
            try { handleUpstreamError({ httpStatus: 200, code: j.code || "", message: j.message || j.summary || "上游请求被拒绝" }, s); }
            catch (e) { pushEvent({ type: "error", error: e }); }
          }
          return;
        }

        // 关联到本轮：优先 roundId，其次请求前未绑定 roundId 时的 xYunTid
        if (roundId) {
          if (p.roundId && p.roundId !== roundId) return;
        } else {
          if (rTid && tid && rTid !== tid) return;
        }
        if (p.roundId) roundId = String(p.roundId);
        if (p.sessionId) sid = String(p.sessionId);

        // 错误帧检测：官方 `isError || (errorMessage && errorCode 非 0/0000)` 或 event=error / 顶层 success:false / 非 0 errorCode
        const hasErrCode = p.errorCode != null && String(p.errorCode) !== "" && String(p.errorCode) !== "0" && String(p.errorCode) !== "0000";
        const isErrPayload = p.isError === true
          || (!!p.errorMessage && hasErrCode)
          || (!!p.errorMessage && p.errorCode == null)
          || j.event === "error"
          || j.type === "error"
          || j.success === false
          || (j.code && j.code !== "0" && j.code !== "0000" && j.success === false);

        if (isErrPayload || (hasErrCode && p.stream === "lifecycle")) {
          const errMsg = p.errorMessage || p.message || j.message || j.summary || p.error?.message || "上游模型服务异常中断";
          try {
            handleUpstreamError({ httpStatus: 200, code: p.errorCode || j.code || j.errorCode || "", message: errMsg }, s);
          } catch (e) {
            pushEvent({ type: "error", error: e });
          }
          return;
        }

        // 收集引用来源（networkSearchInfoList）
        const blocks = Array.isArray(p.blocks) ? p.blocks : [];
        for (const b of blocks) {
          const ref = b?.reference || null;
          const list = ref?.networkSearchInfoList || p.reference?.networkSearchInfoList;
          if (Array.isArray(list)) {
            for (const item of list) {
              if (!item || typeof item !== "object") continue;
              const url = item.url || item.link || "";
              if (url && seenCitationUrls.has(url)) continue;
              if (url) seenCitationUrls.add(url);
              citations.push({
                index: item.index ?? (citations.length + 1),
                title: item.title || item.name || "",
                url,
                siteName: item.siteName || item.site || item.source || "",
              });
            }
          }
        }

        // 非正文流（tool / compaction / lifecycle）不产出文本，但 lifecycle final 代表整轮正常结束
        const stream = p.stream || "";
        if (stream === "lifecycle" && p.phase === "final") {
          sawLifecycleFinal = true;
          pushEvent({ type: "done" });
          return;
        }

        // 遍历 blocks 产出 reasoning / content 增量（保持数组顺序）
        for (let i = 0; i < blocks.length; i++) {
          const b = blocks[i] || {};
          const bt = String(b.blockType || "");
          if (isReasonBlockType(bt)) {
            const key = b.blockId || b.executionCode || `${bt}_${i}`;
            let rec = reasoningBlocks.get(key);
            if (!rec) { rec = { text: "", seenIndexes: new Set() }; reasoningBlocks.set(key, rec); }
            if (b.phase === "update") {
              const delta = typeof b.deltaContent?.content === "string" ? b.deltaContent.content : (typeof b.deltaContent === "string" ? b.deltaContent : "");
              const idxKey = typeof b.index === "number" ? b.index : null;
              if (delta && !rec.finalized && !(idxKey !== null && rec.seenIndexes.has(idxKey))) {
                if (idxKey !== null) rec.seenIndexes.add(idxKey);
                rec.text += delta;
                pushEvent({ type: "reasoning", text: delta, sessionId: sid });
              }
            } else if (b.phase === "final") {
              rec.finalized = true;
              const full = typeof b.fullContent === "string" ? b.fullContent : "";
              if (full && full.startsWith(rec.text) && full.length > rec.text.length) {
                const extra = full.slice(rec.text.length);
                rec.text = full;
                pushEvent({ type: "reasoning", text: extra, sessionId: sid });
              }
            }
            continue;
          }
          if (isContentBlockType(bt) && (!stream || stream === "assistant")) {
            const key = b.blockId || b.executionCode || `${bt}_${p.messageId || i}`;
            let rec = contentBlocks.get(key);
            if (!rec) {
              rec = { text: "", seenIndexes: new Set(), stream: stream || "assistant", finalized: false };
              contentBlocks.set(key, rec);
            }
            if (b.phase === "update") {
              const delta = typeof b.deltaContent?.content === "string" ? b.deltaContent.content : (typeof b.deltaContent === "string" ? b.deltaContent : "");
              const idxKey = typeof b.index === "number" ? b.index : null;
              if (delta && !rec.finalized && !(idxKey !== null && rec.seenIndexes.has(idxKey))) {
                if (idxKey !== null) rec.seenIndexes.add(idxKey);
                rec.text += delta;
                pushEvent({ type: "content", blockKey: key, text: delta, sessionId: sid });
              }
            } else if (b.phase === "final") {
              rec.finalized = true;
              const full = typeof b.fullContent === "string" ? b.fullContent : "";
              if (full && full.startsWith(rec.text) && full.length > rec.text.length) {
                const extra = full.slice(rec.text.length);
                rec.text = full;
                pushEvent({ type: "content", blockKey: key, text: extra, sessionId: sid });
              }
            }
          }
        }

        // 若 payload 直接在顶层带 text（兼容特殊帧），无 blocks 时兜底
        if (!blocks.length && stream === "assistant" && p.phase === "update" && typeof p.text === "string" && p.text) {
          pushEvent({ type: "content", blockKey: "__top_text__", text: p.text, sessionId: sid });
        }
      };

      const onClose = (ev) => {
        if (finished) return;
        pushEvent({ type: "close", code: ev.code, reason: ev.reason || "" });
      };
      const onError = (ev) => {
        if (finished) return;
        pushEvent({ type: "close", code: 1006, reason: ev.message || "WebSocket error" });
      };
      ws.addEventListener("message", onMessage);
      ws.addEventListener("close", onClose);
      ws.addEventListener("error", onError);

      const built = this._buildSendFrame({ model, think, message, sessionId: sid, webSearch, images, deviceId });
      tid = built.tid;
      sentChatSend = true; // chat.send 一旦发出，后续网络重连不得盲目重发（防止会话重复插入用户消息/重复触发工具）
      ws.send(built.frame);

      // 3. 消费事件队列
      let pendingSegmentPrefix = false; // 新正文段开始前需补 \n\n 分隔（官方 qr 语义）
      let lastBlockKey = null;
      // 当 emitBody=false（中间分段投喂）或单轮 prefill 较慢时，每 20s 推一个内部心跳唤醒队列，防止上层 3 分钟 idle 误杀长 prefill
      const keepAliveTimer = setInterval(() => {
        pushEvent({ type: "keepalive" });
      }, 20000);
      keepAliveTimer?.unref?.();
      try {
      while (true) {
        if (signal?.aborted) throw (signal.reason || new Error("请求已取消"));
        if (!queue.length) {
          await new Promise((r) => { wake = r; });
        }
        const item = queue.shift();
        if (!item) continue;

        if (item.type === "keepalive") {
          yield { data: { sessionId: sid || undefined, flowResult: {} }, _gw: { progress: true } };
          continue;
        }
        if (item.type === "abort") {
          throw (signal?.reason || new Error("请求已取消"));
        }
        if (item.type === "idle-timeout") {
          if (emittedAny) {
            return { incomplete: true, sessionId: sid, emittedAny, error: `上游流空闲超时（${this.idleTimeoutMs}ms 无响应，未收到 lifecycle final）` };
          }
          throw new UpstreamError(`上游响应超时（${this.idleTimeoutMs}ms 未收到完整响应）`, { status: 504, code: "UPSTREAM_IDLE_TIMEOUT" });
        }
        if (item.type === "error") {
          throw item.error;
        }
        if (item.type === "close") {
          if (emittedAny) {
            return { incomplete: true, sessionId: sid, emittedAny, error: `上游 WebSocket 提前断开（code=${item.code} ${item.reason}，未收到 lifecycle final）` };
          }
          // 未投递 chat.send（如 WS open 后握手/hello 阶段即断）：属于可安全重连的网络异常；
          // 已投递 chat.send 后才断开：不盲目重发同一会话消息，直接抛 502（交给外层/客户端决定是否重试）。
          if (!sentChatSend) {
            throw Object.assign(
              new UpstreamError(`上游 WebSocket 建连后未投递即断开（code=${item.code} ${item.reason}）`, { status: 502 }),
              { isConnectError: true, isNetworkError: true },
            );
          }
          throw new UpstreamError(`上游 WebSocket 提前断开（code=${item.code} ${item.reason}）`, { status: 502 });
        }
        if (item.type === "reasoning") {
          if (!emitBody) {
            yield { data: { sessionId: sid || undefined, flowResult: {} }, _gw: { progress: true } };
            continue;
          }
          if (emitBody) {
            emittedAny = true;
            yield {
              data: {
                sessionId: item.sessionId || sid || undefined,
                flowResult: { modelType: model, reasoningContent: item.text },
              },
              _gw: { sawStop: false, incomplete: false, lastEventId: null },
            };
          }
          continue;
        }
        if (item.type === "content") {
          if (!emitBody) {
            yield { data: { sessionId: sid || undefined, flowResult: {} }, _gw: { progress: true } }; // 进度心跳，不含正文
            continue;
          }
          let out = item.text;
          if (lastBlockKey !== item.blockKey) {
            // 新的正文段开始：对齐官方 qr()，前段非空且两段之间无换行时插入 \n\n
            if (prevEmittedContentTotal && !prevEmittedContentTotal.endsWith("\n") && !out.startsWith("\n")) {
              out = "\n\n" + out;
              prevEmittedContentTotal += "\n\n";
            }
            lastBlockKey = item.blockKey;
          }
          void pendingSegmentPrefix;
          prevEmittedContentTotal += item.text;
          emittedAny = true;
          yield {
            data: {
              sessionId: item.sessionId || sid || undefined,
              flowResult: {
                modelType: model,
                outContent: out,
                ...(citations.length && !citationsEmitted ? { networkSearchInfoList: (citationsEmitted = true, citations) } : {}),
              },
            },
            _gw: { sawStop: false, incomplete: false, lastEventId: null },
          };
          continue;
        }
        if (item.type === "done") {
          // 若整轮没有任何正文/思考增量但正常 lifecycle final（例如模型返回空文本）：也产出 stop 帧让上层正常结束
          break;
        }
      }

      } finally {
        if (keepAliveTimer) clearInterval(keepAliveTimer);
      }
      if (sawLifecycleFinal) {
        return { sessionId: sid, emittedAny, incomplete: false, error: null };
      }
      return { sessionId: sid, emittedAny, incomplete: true, error: "上游流提前结束（未收到 lifecycle final）" };
    } finally {
      cleanup();
    }
  }
}

/**
 * 归一化「重铸 Token 阶段抛出的异常」，核心原则：只有上游明确说会话失效（401 / FA_INVALID_SESSION）才判鉴权失效。
 * 网络瞬断（fetch failed）、铸造超时、5xx/429 等一律映射为非 401 的瞬态错误，不伪造 authentication_error。
 */
export function normalizeMintFailure(mintErr, originalErr) {
  const msg = String(mintErr?.message || mintErr || "未知错误");
  const mintStatus = Number(mintErr?.status || 0);
  // 注意：不能对 mintErr.message 跑宽泛的 AUTH_PHRASE_RE（里面有“请重新登录导出凭据”这类提示语），
  // 只有 status===401 / 显式 isAuthError / 内嵌硬鉴权错误码（FA_INVALID_SESSION、01000002）才算真鉴权失效。
  const hardCodeMatch = /FA_INVALID_SESSION|01000002|User Session Expired/.test(msg);
  const isExplicitAuth = mintStatus === 401 || mintErr?.isAuthError === true || hardCodeMatch;
  if (isExplicitAuth) {
    const e = classifyUpstreamError(401, { message: msg });
    e.isAuthError = true;
    return e;
  }
  // 网络瞬断 / 超时 / 上游 5xx / 限流：映射 502（或保留 504/429），明确告知是重铸通道网络/服务故障而非 Token 失效
  if (mintStatus === 504 || /超时/.test(msg)) {
    return new UpstreamError(`上游重铸 Token 超时（非凭据失效）：${msg}`, { status: 504, upstream: mintErr });
  }
  if (mintStatus === 429) {
    return new UpstreamError(`上游重铸 Token 触发限流（非凭据失效）：${msg}`, { status: 429, upstream: mintErr });
  }
  const e = new UpstreamError(`上游重铸 Token 失败（网络/服务异常，非凭据失效）：${msg}`, { status: 502, upstream: mintErr });
  e.isNetworkError = mintErr?.isNetworkError !== false;
  // 保留原始异常引用便于诊断（注意不能让外层又把 originalErr 当成鉴权失败）
  void originalErr;
  return e;
}

/** 与官方前端 qr(e) 完全一致的多段正文合并算法 */
export function mergeSegmentsLikeOfficial(segments) {
  let t = "";
  for (const n of segments) {
    if (!t) { t = n; continue; }
    const s = t.trimEnd();
    if (s.length >= 20 && typeof n === "string" && n.trimEnd().startsWith(s)) {
      t = n;
      continue;
    }
    const needNl = /\n\s*\n\s*$/.test(t) || /^\s*\n/.test(n);
    t += (needNl ? n : "\n\n" + n);
  }
  return t;
}
