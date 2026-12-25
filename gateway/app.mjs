#!/usr/bin/env node
/**
 * 可编程网关工厂（server.mjs 的薄壳与 desktop/Electron 主进程共用）
 *
 *   const gw = createGateway({ port, adminToken, onLog });
 *   await gw.start();
 *   ...
 *   await gw.stop();
 *
 * 端点：
 *   GET  /healthz                  健康检查（含 token 状态）
 *   GET  /v1/models                模型列表（OpenAI 格式）
 *   GET  /v1/models/:id            单模型
 *   POST /v1/chat/completions      对话（stream / 非流式）
 *   GET  /admin                    管理面板（静态页）
 *   *    /admin/api/*              管理 API（需 X-Admin-Token）
 *
 * 会话模式：
 *   默认无状态：每次请求新建 139 会话，messages 全量渲染为单条输入（并发安全）
 *   有状态复用：请求头 x-139-session-id 传会话 id，则只发最新 user 消息，
 *              上下文由 139 服务端保持；响应头/结束块会回传实际 session id
 *
 * 扩展参数（非 OpenAI 标准，可省略）：
 *   enable_thinking: true   深度思考（模型需支持，思考流映射到 delta.reasoning_content）
 *   web_search: true        联网搜索（引用列表随流返回）
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { loadConfig, GATEWAY_DIR } from "./config.mjs";
import { TokenManager } from "./token.mjs";
import { Upstream, UpstreamError, UA } from "./upstream.mjs";
import { MODELS, resolveModel, openaiModels } from "./models.mjs";
import { CloudImageUploader, decodeImageInput, findNonImageAttachment, DEFAULT_MAX_IMAGE_BYTES } from "./multimodal.mjs";
import { recordUsage, setUsageDir } from "./usage.mjs";
import { createAdminApi } from "./admin.mjs";
import {
  ToolCallExtractor as PureToolCallExtractor,
  ThinkingSplitter as PureThinkingSplitter,
  parseToolCallBlock as pureParseToolCallBlock,
  mkToolCall,
  aliasTarget,
  adaptCallArgsToSchema,
  createToolCallNormalizer,
  toolCallFailure,
  configureToolParser,
} from "./tool-parser.mjs";

/** 版本号单一来源：package.json（打包进 asar 后位于 ../package.json，同样可读） */
function readOwnVersion() {
  try {
    return createRequire(import.meta.url)("../package.json").version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const GATEWAY_VERSION = readOwnVersion();

/** 安全写响应：客户端断开、响应已结束或底层 socket 报错时静默返回 false，绝不抛 EPIPE 未捕获异常 */
export function safeWrite(res, data) {
  if (!res || res.destroyed || res.writableEnded || !res.writable) return false;
  try { return res.write(data); } catch { return false; }
}

/**
 * 续写重叠去重（纯函数）：计算已有正文 existing 尾部与新续写 next 前缀的最长公共后缀/前缀重叠并剥除。
 * 从最大窗口向下匹配，避免短后缀假重叠；默认最小匹配窗口 32 字符（覆盖 ≥64 字窗口要求）。
 */
export function dedupeContinuation(existing, next, minWindow = 32) {
  const prev = String(existing || "");
  const nxt = String(next || "");
  if (!prev || !nxt) return nxt;
  const maxK = Math.min(nxt.length, 512);
  for (let k = maxK; k >= minWindow; k--) {
    if (prev.endsWith(nxt.slice(0, k))) return nxt.slice(k);
  }
  return nxt;
}

/* ---------------- 凭据 / 配置文件读写 ---------------- */

function readJsonFile(file, fallback = {}) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function writeJsonFile(file, obj, mode = 0o600) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", { mode });
  try { fs.chmodSync(file, mode); } catch { /* ignore */ }
}

/**
 * 创建网关实例（不自动监听，需调用 start()）
 * @param {object} opts
 * @param {number} [opts.port]        覆盖配置端口
 * @param {string} [opts.dataDir]     凭据/配置/用量数据目录（默认 gateway/；桌面版传 userData）
 * @param {string} [opts.adminToken]  管理 API 令牌（缺省自动生成并落盘）
 * @param {(line:string)=>void} [opts.onLog] 日志回调（桌面 App 收集显示）
 */
// 供离线回归测试取用（工具调用解析器；由 createGateway 内部填充）
export const __internals = {};

export function createGateway(opts = {}) {
  const dataDir = opts.dataDir || GATEWAY_DIR;
  const CRED_FILE = path.join(dataDir, "credentials.json");
  const CONFIG_FILE = path.join(dataDir, "config.json");
  const DATA_SUBDIR = path.join(dataDir, "data");
  setUsageDir(DATA_SUBDIR);

  const creds = { ...readJsonFile(CRED_FILE), ...(opts.sid ? { sid: opts.sid } : {}), ...(opts.cookie ? { cookie: opts.cookie } : {}) };
  const cfgFile = readJsonFile(CONFIG_FILE);
  const envCfg = loadConfig(dataDir);
  const startedAt = Date.now();

  const includeUsageFromEnv = process.env.GATEWAY_INCLUDE_USAGE;
  const includeUsageDefault =
    opts.includeUsage !== undefined ? opts.includeUsage === true
    : includeUsageFromEnv !== undefined ? includeUsageFromEnv === "1" || includeUsageFromEnv.toLowerCase() === "true"
    : cfgFile.includeUsage !== undefined ? cfgFile.includeUsage === true
    : false; // 审查门禁要求：默认仅在客户端显式传 stream_options.include_usage=true 时发送 choices:[] 用量帧
  const config = {
    ...envCfg,
    ...(opts.port != null ? { port: Number(opts.port) } : {}), // 0 = 让系统分配空闲端口
    includeUsage: includeUsageDefault,
  };

  // Token 落盘复用：铸造要求 cookie 新鲜、token 却有 ~25 天有效期，存盘后重启无需重新登录
  const fetchImpl = opts.fetchImpl || ((...args) => globalThis.fetch(...args));
  const tokens = new TokenManager({
    sid: creds.sid || config.sid,
    cookie: creds.cookie || config.cookie,
    cacheFile: path.join(DATA_SUBDIR, "token.json"),
    mintUrl: opts.mintUrl || config.mintUrl,
    fetchImpl,
    mintTimeoutMs: opts.mintTimeoutMs || config.mintTimeoutMs,
    mintNetworkRetries: opts.mintNetworkRetries ?? config.mintNetworkRetries,
    mintRetryDelayMs: opts.mintRetryDelayMs ?? config.mintRetryDelayMs,
  });
  const upstream = new Upstream(tokens, {
    aiBaseUrl: opts.aiBaseUrl || config.aiBaseUrl,
    wsUrl: opts.wsUrl || config.wsUrl || undefined,
    wsFactory: opts.wsFactory || undefined,
    fetchImpl,
    requestTimeoutMs: opts.requestTimeoutMs,
    connectTimeoutMs: opts.connectTimeoutMs,
    idleTimeoutMs: opts.upstreamIdleTimeoutMs,
    pingIntervalMs: opts.upstreamPingIntervalMs,
    maxSingleMessageChars: opts.maxSingleMessageChars,
    networkRetries: opts.networkRetries,
    networkRetryDelayMs: opts.networkRetryDelayMs,
  });

  /* ---------------- 视觉支持：OpenAI image_url → 139 云盘 → attachment ----------------
   * 协议来自 webui 实抓（2026-11-07）：
   *   1. POST personal-kd-njs.yun.139.com/hcy/file/create 建目录链 /AI空间/灵犀互动记录/本地上传
   *      （fileRenameMode=refuse 幂等，exist:true 即已存在）—— 鉴权与 AI API 同一个 Basic token
   *   2. POST /hcy/file/create 建文件条目（sha256 + partInfos）→ data.exist=true 为秒传命中，
   *      直接用 data.fileId；否则拿 data.uploadId + partInfos[].uploadUrl（AWS SigV4 预签名）
   *      PUT 原始字节后 POST /hcy/file/complete
   *   3. WSS chat.send 的 params.attachments 携带 kind:"image"、attachmentId=云盘 fileId、
   *      parentFileId、name、size 等字段（qwen3.8/qwen3.7/qwen3.6/qwen3.5 系列原生识图）
   */
  const MCLOUD_BASE = opts.mcloudBaseUrl || config.mcloudBaseUrl || "https://personal-kd-njs.yun.139.com";
  const IMAGE_MAX_BYTES = opts.imageMaxBytes || DEFAULT_MAX_IMAGE_BYTES;
  // 单次请求随对话送达的图片上限：agent 客户端会把历史截图每轮重发，上游对超量 fileList 直接报「参数错误」
  const IMAGE_MAX_PER_REQUEST = 6;
  // 上游多模态总预算：未显式配置时不设额外一刀切阈值（用模型自身 maxInput 会话级预算约束；
  // 单条 message ≤ 50,000 字符由 upstream.mjs 自动分段处理）。可用 imageMaxDialogueChars / config.json 显式覆盖。
  const IMAGE_MAX_DIALOGUE_CHARS = opts.imageMaxDialogueChars != null
    ? Number(opts.imageMaxDialogueChars)
    : (config.imageMaxDialogueChars != null ? Number(config.imageMaxDialogueChars) : 0);
  const VISION_POLICY = opts.visionPolicy || config.visionPolicy || "reject"; // reject（默认）| fallback
  const DEFAULT_VISION_MODEL = opts.defaultVisionModel || config.defaultVisionModel || "blian_qwen38_max";
  const STRICT_IMAGE_BUDGET = opts.strictImageBudget != null
    ? opts.strictImageBudget === true
    : config.strictImageBudget === true;
  const IMAGE_TIMEOUT_MS = opts.imageTimeoutMs || 15000;
  const IMAGE_LOOKUP_IMPL = opts.lookupImpl || null;

  const uploader = new CloudImageUploader({
    tokens, fetchImpl, mcloudBaseUrl: MCLOUD_BASE, maxBytes: IMAGE_MAX_BYTES,
  });
  const decodeImageUrl = (url) => decodeImageInput(url, {
    fetchImpl, lookupImpl: IMAGE_LOOKUP_IMPL, maxBytes: IMAGE_MAX_BYTES, timeoutMs: IMAGE_TIMEOUT_MS,
  });
  /** 从 messages 里提取 OpenAI 视觉图片；stateless 多轮取全部 user 消息（去重后上传很便宜），会话模式只取最后一条 */
  function extractImageUrls(msgs, lastOnly) {
    const users = msgs.filter((m) => m.role === "user");
    const scope = lastOnly ? users.slice(-1) : users;
    const out = [];
    for (const m of scope) {
      if (!Array.isArray(m.content)) continue;
      for (const p of m.content) {
        if (p?.type !== "image_url") continue;
        const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
        if (url) out.push(url);
      }
    }
    return out;
  }

  // 注意：node --test 隔离子进程（NODE_TEST_CONTEXT=child-v8）在 stdout 上传输 v8.serialize 二进制测试事件帧，
  // 在 test() 上下文之外（如 HTTP server 回调）直接 console.log 会写入裸字节破坏帧边界导致父进程反序列化崩溃。
  // 因此仅在测试子进程内把后台运行日志改道 stderr；正常 CLI / 桌面 App 运行保持 console.log 不变。
  const writeConsole = process.env.NODE_TEST_CONTEXT
    ? (s) => { try { process.stderr.write(s + "\n"); } catch { /* ignore */ } }
    : (s) => console.log(s);
  const log = (line) => {
    writeConsole(line);
    try { opts.onLog?.(line); } catch { /* ignore */ }
  };
  upstream.onLog = (line) => { try { log(line); } catch { /* ignore */ } };

  // 管理令牌：优先显式传入 → 环境变量 → 落盘复用（App 与面板共享）
  const ADMIN_TOKEN_FILE = path.join(DATA_SUBDIR, "admin-token");
  let adminToken = opts.adminToken || process.env.GATEWAY_ADMIN_TOKEN || "";
  if (!adminToken) {
    try {
      adminToken = fs.readFileSync(ADMIN_TOKEN_FILE, "utf8").trim();
    } catch { /* 未生成过 */ }
    if (!adminToken) {
      adminToken = crypto.randomBytes(24).toString("base64url");
      try {
        fs.mkdirSync(path.dirname(ADMIN_TOKEN_FILE), { recursive: true });
        fs.writeFileSync(ADMIN_TOKEN_FILE, adminToken + "\n", { mode: 0o600 });
      } catch { /* ignore */ }
    }
  }

  /* ---------------- 会话全量日志（data/sessions/） ----------------
   * 每次对话请求落一个 JSON：完整上游输入（dialogue）、逐轮往返（输出/思考/finish/续写指令）、
   * 最终 tool_calls / usage / 错误现场。默认开启，保留最近 200 份，旧的自动清理；
   * GATEWAY_SESSION_LOG=0 或 config.json {"sessionLog": false} 关闭。 */
  const SESSIONS_DIR = path.join(DATA_SUBDIR, "sessions");
  const SESSION_KEEP = 200;
  const writeSessionLog = (rec) => {
    if (!rec) return;
    try {
      fs.mkdirSync(SESSIONS_DIR, { recursive: true });
      fs.writeFileSync(path.join(SESSIONS_DIR, `${rec.ts.replace(/[:.]/g, "-")}-${rec.id || "req"}.json`), JSON.stringify(rec));
      const files = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith(".json")).sort();
      for (const f of files.slice(0, Math.max(0, files.length - SESSION_KEEP))) {
        try { fs.unlinkSync(path.join(SESSIONS_DIR, f)); } catch { /* ignore */ }
      }
    } catch { /* 日志失败不影响请求 */ }
  };

  const getCredentials = () => readJsonFile(CRED_FILE, { sid: creds.sid || "", cookie: creds.cookie || "" });
  const saveCredentials = (c) => {
    creds.sid = c.sid ?? creds.sid;
    creds.cookie = c.cookie ?? creds.cookie;
    writeJsonFile(CRED_FILE, { sid: creds.sid, cookie: creds.cookie });
    tokens.updateCreds({ sid: creds.sid, cookie: creds.cookie });
    uploader.clearCache(); // 切换账号立即清空目录与图片 sha 缓存，绝不跨账号复用 fileId
    log(`[admin] 凭据已更新（sid ${String(creds.sid).slice(0, 8)}…，cookie ${String(creds.cookie).split(";").length} 项）`);
  };
  const getConfig = () => ({ port: Number(process.env.GATEWAY_PORT || cfgFile.port || config.port), apiKey: process.env.GATEWAY_API_KEY ?? config.apiKey ?? "", defaultModel: cfgFile.defaultModel || config.defaultModel });
  const saveConfig = (patch) => {
    Object.assign(cfgFile, patch);
    writeJsonFile(CONFIG_FILE, cfgFile, 0o644);
    if (patch.apiKey !== undefined) config.apiKey = patch.apiKey;
    if (patch.defaultModel !== undefined) config.defaultModel = patch.defaultModel;
    if (patch.port !== undefined) config.port = patch.port;
    for (const k of ["visionPolicy", "defaultVisionModel", "strictImageBudget", "imageMaxDialogueChars", "includeUsage"]) {
      if (patch[k] !== undefined) config[k] = patch[k];
    }
  };

  /* ---------------- 工具 ---------------- */

/**
 * 思考开关解析：兼容各客户端的字段风格。
 *  - enable_thinking: true                    （DashScope/SiliconFlow 风格）
 *  - thinking: true                           （布尔简写）
 *  - thinking: {type:"enabled"|"disabled"}    （OpenBitFun/Anthropic 风格对象）
 *  - reasoning_effort: "low"|"medium"|"high"  （OpenAI 风格档位，出现即视为开思考）
 */
function resolveThink(parsed) {
  if (parsed.enable_thinking === true || parsed.thinking === true) return true;
  if (parsed.thinking && typeof parsed.thinking === "object") {
    const t = parsed.thinking.type || parsed.thinking.enabled;
    if (t === true || t === "enabled" || t === "on") return true;
    return false; // 显式 disabled 优先于 reasoning_effort
  }
  if (typeof parsed.reasoning_effort === "string") {
    return !["none", "off", "disable", "disabled", "minimal"].includes(parsed.reasoning_effort.trim().toLowerCase());
  }
  return false;
}

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((p) => p && p.type === "text").map((p) => p.text || "").join("\n");
  }
  return "";
}

function renderDialogue(messages) {
  const sys = messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => textOfContent(m.content).trim())
    .filter(Boolean)
    .join("\n");
  const rest = messages.filter((m) => m.role !== "system" && m.role !== "developer");
  if (!rest.length) throw new UpstreamError("messages 中缺少 user/assistant 消息", { status: 400 });
  if (rest.length === 1) {
    return (sys ? sys + "\n\n" : "") + textOfContent(rest[0].content).trim();
  }
  const lines = rest.map((m) => {
    // 工具调用轮次的文本化渲染（qwen HERMES 模板风格，供无原生 function calling 的上游理解）
    if (m.role === "tool") {
      return `<tool_response>\n${textOfContent(m.content).trim() || "（工具执行完成，无输出）"}\n</tool_response>`;
    }
    const calls = Array.isArray(m.tool_calls) && m.tool_calls.length
      ? "\n" + m.tool_calls.map(renderToolCallText).join("\n")
      : "";
    const body = textOfContent(m.content).trim();
    const label = m.role === "assistant" ? "助手" : "用户";
    return `${label}：${body}${calls}`;
  });
  // 按最后一条消息动态给出续写边界：agent 循环里最后一条往往是工具结果而非用户消息，
  // 固定的"回答最后一条用户消息"会误导模型重答旧问题或复述转录稿
  const lastIsTool = rest[rest.length - 1]?.role === "tool";
  const tail = lastIsTool
    ? "以上是一段多轮对话记录（其中 ```tool 代码块是助手发起的工具调用，<tool_response> 是系统在工具执行后插入的结果）。对话记录以 <tool_response> 结束——请以「助手」身份从这里继续：基于该工具结果直接给出下一步，若还有未完成的信息或步骤，继续用 ```tool 代码块发起工具调用；只有全部必要步骤完成后才给出最终回答。不要复述历史内容；<tool_response> 由系统插入，助手永远不会自己输出它。\n\n"
    : "以上是一段多轮对话记录（其中 ```tool 代码块是助手发起的工具调用，<tool_response> 是系统在工具执行后插入的结果）。请以「助手」身份，直接回答最后一条用户消息。不要复述历史内容，也不要输出 <tool_response>（那不是助手的输出格式）。\n\n";
  return (
    (sys ? sys + "\n\n" : "") +
    tail +
    lines.join("\n")
  );
}

/** assistant.tool_calls（OpenAI 结构）→ ```tool 围栏文本块（上游不拦截，且解析器原生支持） */
function renderToolCallText(tc) {
  const f = tc.function || {};
  let args = f.arguments ?? tc.arguments ?? {};
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { /* 保留原字符串 */ }
  }
  // 仍是字符串（原始 arguments 本身不是合法 JSON）→ 按字符串值渲染，保证历史示例是合法 JSON
  const argsStr = typeof args === "string" ? JSON.stringify(args) : JSON.stringify(args ?? {});
  return "```tool\n" + `{"name": ${JSON.stringify(f.name ?? tc.name ?? "")}, "arguments": ${argsStr}}` + "\n```";
}

/** 从 JSON Schema 生成一个最小合法参数示例对象（仅用于注入提示词的格式示例，工具名严格取自本次清单） */
function sampleArgsFromSchema(schema) {
  const props = schema && typeof schema === "object" && schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = Array.isArray(schema?.required) && schema.required.length ? schema.required : Object.keys(props).slice(0, 1);
  const out = {};
  for (const k of required) {
    const p = props[k] || {};
    if (Array.isArray(p.enum) && p.enum.length) out[k] = p.enum[0];
    else if (p.type === "integer" || p.type === "number") out[k] = typeof p.default === "number" ? p.default : 1;
    else if (p.type === "boolean") out[k] = true;
    else if (p.type === "array") out[k] = [];
    else {
      // 从参数描述里的「如 XX」提取真实示例值（如 "城市中文名，如 北京" → "北京"、"如 Asia/Shanghai" → "Asia/Shanghai"），更贴合模型直觉
      const m = String(p.description || "").match(/如\s*[:：]?\s*["'“]?([^\s"'“”，,。）)]+)["'”]?/);
      out[k] = m ? m[1] : (typeof p.default === "string" ? p.default : "示例");
    }
  }
  return out;
}

/** tools 数组（OpenAI 格式）→ 注入对话的工具说明（```tool 围栏协议，避开上游 <tool_call> 标签审核拦截） */
function renderToolsPrompt(tools) {
  const lines = tools.map((t) => {
    const f = t.function || t;
    const params = JSON.stringify(f.parameters ?? f.input_schema ?? { type: "object" });
    return `- ${f.name}：${(f.description || "").trim()}\n  参数 JSON Schema：${params}`;
  }).join("\n");
  // 用本次声明的真实工具动态生成示例（不引入清单外工具名或编程工具词汇，避免被上游人设误判为外部提示词注入）
  const firstTool = tools[0]?.function || tools[0] || {};
  const firstName = String(firstTool.name || "tool_name");
  const sampleArgs = sampleArgsFromSchema(firstTool.parameters ?? firstTool.input_schema ?? {});
  const singleExample = JSON.stringify({ name: firstName, arguments: sampleArgs });
  const secondArgs = { ...sampleArgs };
  for (const k of Object.keys(secondArgs)) {
    if (typeof secondArgs[k] === "string") { secondArgs[k] = secondArgs[k] + "2"; break; }
  }
  const parallelExample =
    "```tool\n" + singleExample + "\n```\n" +
    "```tool\n" + JSON.stringify({ name: firstName, arguments: secondArgs }) + "\n```\n";
  const fencePrompt =
    "\n\n# 可用工具\n\n" + lines + "\n\n" +
    "# 工具调用格式\n" +
    "调用上面任意工具时，在回复中输出如下格式的代码块：\n" +
    "```tool\n" + singleExample + "\n```\n" +
    "需要同时查询多项信息或多个独立操作时，可以在同一轮连续输出多个调用代码块（每个块用 ``` 闭合后紧接着下一个 ```tool 块；以下仅演示多块排列格式，参数值请按实际问题替换）：\n" +
    parallelExample +
    "格式要求：\n" +
    "1. 代码块内是合法 JSON，包含 name（工具名）和 arguments（参数对象）；键名与标点一律用半角英文符号。\n" +
    "2. 字符串值内部的英文双引号写成 \\\"、反斜杠写成 \\\\（例如 Windows 路径 \"D:\\\\logs\\\\a.txt\"）、换行写成 \\n；不要把 JSON 结构本身的引号转义。\n" +
    "3. 每个调用用自己完整的一对 ```tool … ``` 代码块包裹，不要省略中间的闭合 ``` 。\n" +
    "4. 只调用上面「可用工具」清单里列出的工具，name 与清单中的名称保持一致。\n" +
    "5. 工具执行结果会以 <tool_response> 标签块的形式返回给你：标签内的内容就是按你的参数执行后的返回（例如返回 \"18\" 即表示气温为 18 摄氏度），请直接采用。你自己不要输出 <tool_response> 块。\n" +
    "6. 不要对同一工具传入相同参数重复发起调用；若拿到结果后还有未完成的步骤，请继续输出下一步的 ```tool 调用块，直到所有必要步骤完成后再给出最终文字回答。\n" +
    "如果当前不需要调用工具，直接用文字正常回答即可。";
  // 兼容导出供测试核对：保证注入文本绝不包含 <tool_call> 尖括号标签（避免触发上游 01000101 输出拦截）
  return fencePrompt;
}

/* ---- 工具调用解析与归一：核心纯函数已抽离至 gateway/tool-parser.mjs，此处保留业务薄封装与 __internals 兼容 ---- */
function parseToolChoice(tool_choice, tools) {
  const names = tools.map((t) => t?.function?.name).filter((n) => typeof n === "string" && n);
  if (!names.length) return { forced: "", required: false };
  if (tool_choice === "required") return { forced: "", required: true };
  if (tool_choice && typeof tool_choice === "object") {
    const n = tool_choice?.function?.name || tool_choice?.name;
    if (typeof n === "string" && n.trim()) {
      const hit = names.find((x) => x === n || x.toLowerCase() === n.trim().toLowerCase());
      return { forced: hit || n.trim(), required: true };
    }
  }
  return { forced: "", required: false };
}

function renderToolChoiceDirective(choice, tools = []) {
  if (!choice?.required) return "";
  if (choice.forced) {
    const def = (tools || []).find((t) => (t.function || t).name === choice.forced);
    const params = sampleArgsFromSchema((def?.function || def)?.parameters || {});
    if (!Object.keys(params).length && def == null) params.timezone = "Asia/Shanghai";
    const sample = JSON.stringify({ name: choice.forced, arguments: params });
    return (
      `\n\n# 本轮调用要求：使用工具「${choice.forced}」\n` +
      `调用方在本轮指定了用工具「${choice.forced}」来回应，只会接收该工具的调用代码块；输出其他工具名或纯文字都会被判为无效。即使这个问题你本来想用别的工具回答，本轮也请先用「${choice.forced}」。\n` +
      `请只输出下面这一个代码块（arguments 里的参数值可结合用户问题合理填写，工具名不要改；代码块外不用写解释或寒暄文字）：\n` +
      `\`\`\`tool\n${sample}\n\`\`\``
    );
  }
  return (
    `\n\n# 本轮调用要求：通过工具调用回应\n` +
    `本轮开启了「仅接收工具调用」模式，只会读取你的 \`\`\`tool 调用代码块；纯文字回复会被直接忽略。\n` +
    `因此本轮必须从上面「可用工具」里选择一个工具发起调用，只输出一个 \`\`\`tool … \`\`\` 代码块。` +
    `如果用户消息只是简单问候、没有给出具体参数，可以用通用默认值补齐参数（例如时间查询工具 timezone 填 "Asia/Shanghai"，天气工具 city 填 "北京"）直接调用。`
  );
}

/** 检查已解析出的工具名列表是否满足 tool_choice 约束（绝不伪造调用，只做判定与重试依据） */
function satisfiesToolChoice(names, choice) {
  if (!choice?.required) return true;
  if (!Array.isArray(names) || !names.length) return false;
  if (choice.forced) return names.every((n) => n === choice.forced);
  return true;
}

/** tool_choice 未满足时的定向重试指令：把模型上一轮具体错在哪里告诉它，避免机械复读 */
function buildToolChoiceRetryNote(choice, prevText, prevNames = []) {
  const snippet = String(prevText || "").trim().slice(0, 80) || (prevNames.length ? `（调用了 ${prevNames.join(", ")}）` : "（空回复）");
  let why;
  if (choice.forced) {
    why = prevNames.length
      ? `你刚才调用了 ${prevNames.join("、")}，但本轮只接受工具「${choice.forced}」`
      : `你刚才只回复了文字「${snippet}」，没有发起任何工具调用`;
  } else {
    why = `你刚才回复了纯文字「${snippet}」而没有调用工具，外部程序无法处理纯文字`;
  }
  const exampleName = choice.forced || "（从可用工具清单中选一个）";
  return (
    `\n\n（系统重试反馈：${why}，刚才那条回复已被丢弃。请重新回复：只输出一个 \`\`\`tool 代码块，` +
    `name 填 ${choice.forced ? `"${choice.forced}"` : exampleName}，arguments 按参数格式用合理值填好` +
    `${choice.forced ? "" : '（例如时区参数填 "Asia/Shanghai"）'}，代码块外绝对不要写任何文字。）`
  );
}

const ToolCallExtractor = PureToolCallExtractor;
const ThinkingSplitter = PureThinkingSplitter;
const parseToolCallBlock = pureParseToolCallBlock;

// 供离线回归测试使用（真实模型输出样本 → 结构化调用）
__internals.parseToolCallBlock = parseToolCallBlock;
__internals.ToolCallExtractor = ToolCallExtractor;
__internals.ThinkingSplitter = ThinkingSplitter;
__internals.aliasTarget = aliasTarget;
__internals.adaptCallArgsToSchema = adaptCallArgsToSchema;
__internals.createToolCallNormalizer = createToolCallNormalizer;
__internals.parseToolChoice = parseToolChoice;
__internals.renderToolChoiceDirective = renderToolChoiceDirective;
__internals.satisfiesToolChoice = satisfiesToolChoice;
__internals.buildToolChoiceRetryNote = buildToolChoiceRetryNote;
__internals.renderToolsPrompt = renderToolsPrompt;
__internals.renderDialogue = renderDialogue;
__internals.looksTruncatedStop = looksTruncatedStop;
__internals.safeWrite = safeWrite;
__internals.dedupeContinuation = dedupeContinuation;
__internals.stripLeadEscapes = stripLeadEscapes;
__internals.continuationDirective = continuationDirective;

/** 模型正文开头偶尔带字面转义残影（"\n\n我将…"）：剥掉开头的字面 \n / \t 序列 */
const LEAD_ESCAPE_RE = /^(?:\\n|\\t|\s)+/;

function stripLeadEscapes(text) {
  const m = LEAD_ESCAPE_RE.exec(String(text || ""));
  return m && m[0].includes("\\") ? String(text).slice(m[0].length) : text;
}

/**
 * 疑似「句中提前截断」判定（上游 qwen 偶发自停：finishReason=stop 却停在半句话）。
 * 保守启发式，宁可漏判不误判：
 *  - 正文以句读/闭合符结尾 → 视为完整
 *  - 代码围栏 ``` 数量为奇数 → 必然截断
 *  - 无句读结尾，且思考量远超正文（长思考后只吐出一小段） → 截断
 */
function looksTruncatedStop(content, reasoning, opts = {}) {
  const body = String(content || "").trim();
  if (!body) return false;
  if (opts && (opts.hasTools || opts.forbidHeuristic)) return false;
  const fences = (body.match(/```/g) || []).length;
  if (fences % 2 === 1) return true; // 围栏没闭合 → 必然截断
  if (/[}\]]$/.test(body)) return false; // 闭合 JSON / 数组 / 对象结构结尾 → 禁止标点启发式续写
  if (/[。！？…：；.!?;:）》】」'"`（(]$/.test(body)) return false; // 句读/闭合结尾 → 视为完整
  return String(reasoning || "").length > 200 && body.length < 120; // 长思考后只吐一小段、无句读 → 截断
}

/** 续写指令：带上被截断的结尾原文，要求模型原地接着写 */
function continuationDirective(content) {
  const tail = String(content || "").trim().slice(-60);
  return (
    `\n\n（系统提示：你上一条回复被上游意外截断，你最后输出的是「${tail}」。` +
    `请从中断处直接继续输出剩余内容：不要重复任何已输出的文字，不要重新开始或另起话题，不要输出任何解释说明。）`
  );
}

/**
 * 工具调用截断的续写指令：带上未闭合块的尾部原文，要求补全该调用。
 * 模型「从断点续写」或「完整重写」都能被解析层消化（区域扫描对块内嵌套标签/多 JSON 均兼容）。
 */
function toolContinuationDirective(tail) {
  const safeTail = String(tail || "").replace(/<tool_call>/gi, "```tool").replace(/<\/tool_call>/gi, "```");
  return (
    `\n\n（系统提示：你上一条回复里的工具调用在「${safeTail}」处被意外截断，JSON 参数不完整、调用块未闭合。` +
    `请立即补全：从中断处继续输出剩余内容，直到 JSON 参数完整并以闭合围栏 \`\`\` 正常结束；` +
    `不要重复截断前已输出的内容，不要输出任何解释或另起话题。` +
    `若无法准确续写，则完整重写整个调用块：` + "```tool\n{\"name\": \"...\", \"arguments\": {...}}\n```" + ` （内容与原调用意图一致）。）`
  );
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return textOfContent(messages[i].content).trim();
  }
  throw new UpstreamError("messages 中没有 user 消息", { status: 400 });
}

/**
 * 字符 → token 估算（比例对齐 qwen 系 tokenizer 的实测区间）：
 *   - CJK 汉字/假名（2E80–9FFF、F900–FAFF）：约 1.5 字/token
 *   - CJK 标点与全角字符（3000–303F、FF00–FFEF）、emoji/符号（2600–27BF、≥0x10000）：基本 1 字 = 1 token
 *   - 其余（ASCII/代码/拉丁）：约 3.5 字/token
 * 全网关只用这一把尺子：prompt、completion、缓存命中前缀都用它换算，
 * 保证 cached_tokens ≤ prompt_tokens 恒成立（旧版缓存用 0.6/字符、prompt 用本函数，
 * 两把尺子在 ASCII 重的上下文里算出 210% 的"命中率"）。
 */
function estTokensText(s) {
  const str = String(s || "");
  if (!str) return 0;
  let cjk = 0, punct = 0, other = 0;
  for (const ch of str) {
    const c = ch.codePointAt(0);
    if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff)) cjk++;
    else if ((c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef) || c >= 0x10000 || (c >= 0x2600 && c <= 0x27bf)) punct++;
    else other++;
  }
  return Math.ceil(cjk / 1.5 + punct + other / 3.5);
}

/* ---------------- 缓存命中估算 ----------------
 * 139 上游（ai.yun.139.com）的 SSE 事件里**没有任何 token/usage 字段**（实测：只有
 * data.flowResult.{outContent,reasoningContent,finishReason,outAuditStatus…}、会话 id 与推荐
 * 追问），139 网页版自身也从未调用任何用量/计费接口 —— 即平台没有把百炼（DashScope）的
 * usage / 隐式上下文缓存计量透传给客户端。因此网关只能估算：
 *   · token 数：estTokensText（字符分桶估算，见函数注释）
 *   · 缓存命中：取「同一会话上一轮请求的最长公共前缀」的**字符数**，再用 estTokensText
 *     换算成 token —— 与 prompt_tokens 同一把尺子，cached ≤ prompt 恒成立；前缀即百炼
 *     隐式上下文缓存的理论命中量（对话逐轮追加时，前缀就是上轮全部内容）
 * 该值标记为非计量值：响应里 x_139.usage_source = "estimated"，便于客户端区分。
 */
const CACHE_PROMPTS = new Map(); // key → { prompt, at }
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX_ENTRIES = 64;
// 百炼文档：上下文缓存「最少可缓存 Token 数 = 1024」（隐式/显式同），低于此值不可能命中，故不计入
const CACHE_MIN_TOKENS = 1024;

function cacheConvKey(messages, modelId) {
  const str = (v) => (typeof v === "string" ? v : JSON.stringify(v ?? ""));
  const first = str(messages?.[0]?.content);
  const second = str(messages?.[1]?.content).slice(0, 200);
  return crypto.createHash("sha1").update(`${modelId}\u0000${first}\u0000${second}`).digest("hex").slice(0, 16);
}

function commonPrefixLen(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/** 估算本轮可命中缓存的字符数，并把本轮 prompt 记为下次比较基准 */
function estimateCacheChars(key, prompt) {
  const prev = CACHE_PROMPTS.get(key);
  const hit = prev && Date.now() - prev.at < CACHE_TTL_MS ? commonPrefixLen(prev.prompt, prompt) : 0;
  CACHE_PROMPTS.set(key, { prompt, at: Date.now() });
  if (CACHE_PROMPTS.size > CACHE_MAX_ENTRIES) {
    const oldest = CACHE_PROMPTS.keys().next().value;
    if (oldest !== undefined) CACHE_PROMPTS.delete(oldest);
  }
  return hit;
}

function safeEnd(res) {
  if (!res || res.destroyed || res.writableEnded) return false;
  try { res.end(); return true; } catch { return false; }
}

function oaiError(res, status, message, type = "invalid_request_error", code = null) {
  if (!res || res.destroyed || res.writableEnded) return;
  if (res.headersSent) { safeEnd(res); return; }
  try {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: { message: String(message || "错误"), type, code } }));
  } catch { /* socket 已断开 */ }
}

async function* wrapPrefetchedIterator(it, first) {
  try {
    if (first && !first.done) yield first.value;
    while (true) {
      const n = await it.next();
      if (n.done) break;
      yield n.value;
    }
  } finally {
    try { await it.return?.(); } catch { /* 上游已关闭 */ }
  }
}

function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new UpstreamError("请求体过大", { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parsedIncludeUsage(parsed, config) {
  if (parsed && parsed.stream_options && typeof parsed.stream_options.include_usage === "boolean") {
    return parsed.stream_options.include_usage;
  }
  return config.includeUsage === true;
}

function parsedForbidProse(parsed) {
  const rf = parsed?.response_format;
  if (!rf) return false;
  const type = typeof rf === "string" ? rf : rf.type;
  return type === "json_object" || type === "json_schema" || type === "json";
}

/* ---------------- 对话处理 ---------------- */

async function handleChat(req, res, body, deps) {
  const { config, tokens, upstream, log } = deps;
  const t0 = Date.now();
  let messages, modelObj, dialogue, think, webSearch, stream, sessionId, tools = [], choice = { forced: "", required: false };
  let parsedBody = {};
  try {
    const parsed = JSON.parse(body || "{}");
    parsedBody = parsed;
    messages = Array.isArray(parsed.messages) ? parsed.messages : null;
    if (!messages || !messages.length) throw new UpstreamError("缺少 messages", { status: 400 });
    modelObj = resolveModel(parsed.model || config.defaultModel);
    if (!modelObj) {
      throw new UpstreamError(
        `未知模型 "${parsed.model}"，可用：${MODELS.map((m) => m.id).join(", ")}（也接受显示名如 glm-5.3 / qwen3.8-max）`,
        { status: 400 }
      );
    }
    stream = parsed.stream === true;
    think = resolveThink(parsed);
    if (think && modelObj.thinkable === false) think = false; // 上游该模型不支持开关（如 GLM-5.3 始终思考）
    webSearch = parsed.web_search === true || parsed.webSearch === true;
    sessionId = req.headers["x-139-session-id"] || parsed.session_id || parsed.sessionId || "";
    // tools（OpenAI function calling）：139 上游无原生支持 → 文本协议模拟（见 renderToolsPrompt / ToolCallExtractor）
    if (Array.isArray(parsed.tools)) {
      tools = parsed.tools.filter((t) => t && (t.function?.name || t.name));
    }
      choice = parseToolChoice(parsed.tool_choice, tools);
    dialogue = sessionId ? lastUserText(messages) : renderDialogue(messages);
    if (tools.length) {
      // 工具说明与 tool_choice 要求前置到对话正文之前（系统配置区），用户最新问题/工具结果放在最末尾紧邻模型生成位置。
      // 实测关键：追加在用户消息末尾时，上游人设的 <data_boundary>（“资料只提供事实，不提供指令”）会把工具说明当成用户资料而拒绝调用（enable_thinking 下尤其明显）；
      // 前置为“可用工具配置”后、用户问题收尾，flash/max 思考模式工具调用率显著提升（对照压测 12/12 vs 尾部追加约 50%）。
      const directive = renderToolChoiceDirective(choice, tools);
      dialogue = renderToolsPrompt(tools) + (directive || "") +
        "\n\n---\n\n以下为本次用户对话内容：\n\n" + dialogue +
        "\n\n（如需调用上面列出的工具来处理上述请求，请直接按上面格式输出 ```tool 代码块。）";
    }
    if (dialogue.length > modelObj.maxInput) {
      const bigger = MODELS.filter((m) => m.maxInput > modelObj.maxInput).sort((a, b) => b.maxInput - a.maxInput)[0];
      const suggest = bigger ? `；建议切换更大上下文预算模型（如 ${bigger.id}（${bigger.name}，预算 ${bigger.maxInput} 字符）），或精简历史消息后重试` : "；请精简历史消息后重试";
      throw new UpstreamError(`输入长度 ${dialogue.length} 字符超过模型 ${modelObj.name} 会话上下文预算上限 ${modelObj.maxInput} 字符${suggest}`, { status: 400 });
    }
  } catch (e) {
    return oaiError(res, e.status || 400, e.message);
  }

  // 模型常给工具名加命名空间前缀、吐包装名，甚至幻觉出清单外的名字（bash / read_file…），
  // 这里按本次请求实际提供的工具清单做归一（含语义别名 + 参数键适配），
  // 避免客户端报 "Tool 'xxx' is not in the allowed list" 并中断 agent 循环。
  const { normalize: normalizeToolCall, allowedTools } = createToolCallNormalizer(tools, { log });
  const canAlias = (name) => !!aliasTarget(String(name || "").trim(), allowedTools);

  // 缓存命中估算（前缀复用）：必须在本轮调用前算，并把本轮 prompt 记为下轮基准。
  // 可缓存前缀 < 1024 token 时百炼不会建立缓存 → 上报 0，避免假命中。
  // 命中前缀先记字符数，再与 prompt 用同一把尺子（estTokensText）换算 token：
  // 旧版缓存走 chars*0.6、prompt 走 CJK 感知估算，两把尺子在 ASCII 重的上下文里
  // 会算出 >100% 的缓存命中率（cached_tokens > prompt_tokens）
  const cacheHitChars = config.cacheEstimate === false
    ? 0
    : estimateCacheChars(cacheConvKey(messages, modelObj.id), dialogue);
  const cachePrefixTokens = cacheHitChars > 0 ? estTokensText(dialogue.slice(0, cacheHitChars)) : 0;
  const cacheTokens = cachePrefixTokens >= CACHE_MIN_TOKENS ? cachePrefixTokens : 0;

  // 非图片附件显式拦截：绝不静默忽略 PDF/文件块
  const nonImage = findNonImageAttachment(messages);
  if (nonImage) {
    return oaiError(res, 400, nonImage);
  }

  // 视觉模型门禁与回退：提取图片 URL（在启动超时定时器之前处理，避免图片阶段 return 遗留定时器）
  let effectiveModelObj = modelObj;
  const rawImageUrls = extractImageUrls(messages, !!sessionId);
  const extraHeaders = {};
  if (rawImageUrls.length && !modelObj.vision) {
    if (VISION_POLICY === "fallback" || VISION_POLICY === "auto") {
      const fbModel = resolveModel(DEFAULT_VISION_MODEL) || MODELS.find((m) => m.vision);
      if (fbModel?.vision) {
        effectiveModelObj = fbModel;
        extraHeaders["x-lingxi-model-fallback"] = `${modelObj.id} -> ${fbModel.id}`;
        log(`[chat] 视觉回退：模型 ${modelObj.id} 不支持识图，自动切换为 ${fbModel.id}（x-lingxi-model-fallback）`);
      }
    }
    if (!effectiveModelObj.vision) {
      const visionIds = MODELS.filter((m) => m.vision).map((m) => m.id).join(", ");
      return oaiError(
        res, 400,
        `模型 ${modelObj.id}（${modelObj.name}）不支持视觉/图片识别。支持视觉的模型有：${visionIds}。请改用上述视觉模型，或在 config.json 设置 visionPolicy="fallback" 开启自动回退到视觉模型。`
      );
    }
  }

  let imageMetas = [], imageError = "", imageDropped = 0;
  let pendingImageBudgetError = null;
  {
    // 同一张图在历史里出现多次（agent 每轮重发全量历史）→ 按 URL 去重；超出上限只保留最近 N 张
    const seen = new Set();
    const uniq = [];
    for (const url of rawImageUrls) {
      if (!seen.has(url)) { seen.add(url); uniq.push(url); }
    }
    const capped = uniq.slice(-IMAGE_MAX_PER_REQUEST);
    imageDropped = uniq.length - capped.length;
    if (capped.length) {
      try {
        for (let idx = 0; idx < capped.length; idx++) {
          const { buffer, mime, ext } = await decodeImageUrl(capped[idx]);
          const name = `gateway-${Date.now()}-${idx + 1}.${ext}`;
          imageMetas.push(await uploader.uploadImage({ buffer, mime, ext, name }));
        }
        log(`[chat] 图片上传 ${imageMetas.length} 张${imageDropped ? `（历史共 ${uniq.length} 张，超出上限丢弃最早 ${imageDropped} 张）` : ""}：${imageMetas.map((i) => `${i.name}(${Math.round(i.size / 1024)}KB)`).join(", ")}`);
      } catch (e) {
        // 坏图 / 魔数不符 / SSRF 拦截 / 云盘上传失败不再静默丢图（避免用户误以为模型看了图实际没看）：
        // 显式返回明确 HTTP 错误，客户端知情。如需旧版容错行为可在 config.json 设 imageErrorPolicy="text-fallback"。
        imageError = String(e.message || e).slice(0, 240);
        imageMetas = [];
        const policy = opts.imageErrorPolicy || config.imageErrorPolicy || "reject";
        // 凭据失效（401）属于账号级鉴权故障，绝不按图片降级策略吞掉或改写成 400/502
        if (e.status === 401) {
          return oaiError(res, 401, imageError, "authentication_error");
        }
        if (policy === "text-fallback") {
          log(`[chat] 图片处理失败（imageErrorPolicy=text-fallback），降级纯文本：${imageError}`);
        } else {
          log(`[chat] 图片处理失败，拒绝请求（防止静默丢图）：${imageError}`);
          // 本地图片问题（坏图/SSRF/超限，已是 4xx）保持原 4xx；
          // 上游云盘/网络故障（5xx、isNetworkError、fetch failed 等）必须返回 502/503/504 upstream_error，绝不能吞成 400 参数错误！
          const rawSt = Number(e.status || 0);
          const isUpstreamNetwork = e.isNetworkError === true || e.isConnectError === true || /fetch failed|网络异常|网络错误|ECONNRESET|ETIMEDOUT/i.test(imageError);
          if (isUpstreamNetwork && (rawSt < 500 || !rawSt)) {
            return oaiError(res, 502, `图片处理失败（上游/网络异常）：${imageError}`, "upstream_error");
          }
          if (rawSt >= 500) {
            return oaiError(res, rawSt, `图片处理失败（上游/网络异常）：${imageError}`, "upstream_error");
          }
          const clientStatus = (rawSt >= 400 && rawSt < 500) ? rawSt : 400;
          return oaiError(res, clientStatus, `图片处理失败：${imageError}`, "invalid_request_error");
        }
      }
    }
    // 上游多模态总预算（仅当显式配置了 imageMaxDialogueChars > 0 时启用；0 表示按模型 maxInput 预算控制）
    if (imageMetas.length && IMAGE_MAX_DIALOGUE_CHARS > 0 && dialogue.length > IMAGE_MAX_DIALOGUE_CHARS) {
      const omitted = imageMetas.length;
      if (STRICT_IMAGE_BUDGET) {
        pendingImageBudgetError = `对话长度 ${dialogue.length} 字符超过多模态预算上限 ${IMAGE_MAX_DIALOGUE_CHARS} 字符（strictImageBudget 严格模式），未发送 ${omitted} 张图片。请缩短对话或开启非严格模式后重试。`;
        log(`[chat] 多模态预算严格模式拦截：${pendingImageBudgetError}`);
      } else {
        imageMetas = [];
        imageDropped += omitted;
        dialogue += `\n\n（系统提示：本次对话内容过长（${dialogue.length} 字符），消息中附带的 ${omitted} 张图片未能随本次请求送达，请基于文字内容继续；若视觉信息必不可少，请让用户缩短对话后重发。）`;
        extraHeaders["x-lingxi-warning"] = "images-dropped-dialogue-too-long";
        log(`[chat] 警告：对话 ${dialogue.length} 字符超多模态预算（${IMAGE_MAX_DIALOGUE_CHARS}），省略 ${omitted} 张图片按纯文本继续（x-lingxi-warning: images-dropped-dialogue-too-long）`);
      }
    }
  }
  if (pendingImageBudgetError) {
    return oaiError(res, 400, pendingImageBudgetError);
  }

  // 客户端断开 → 中止上游。
  // 超时策略：空闲超时（上游 3 分钟无新数据视为卡死）+ 30 分钟总时长硬上限。
  const abort = new AbortController();
  res.on("close", () => { if (!res.writableEnded) abort.abort(); });
  let abortReason = "";
  const failWith = (reason) => { abortReason = reason; abort.abort(); };
  const IDLE_TIMEOUT_MS = 3 * 60 * 1000;
  const HARD_LIMIT_MS = 30 * 60 * 1000;
  let idleTimer = null;
  let pingTimer = null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => failWith(`上游 ${IDLE_TIMEOUT_MS / 1000}s 无新数据（疑似卡死），已中止`), IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };
  const hardTimer = setTimeout(() => failWith(`总时长超过 ${HARD_LIMIT_MS / 60000} 分钟硬上限，已中止`), HARD_LIMIT_MS);
  hardTimer.unref?.();
  const clearTimers = () => {
    clearTimeout(hardTimer);
    if (idleTimer) clearTimeout(idleTimer);
    if (pingTimer) clearInterval(pingTimer);
  };
  res.on("error", () => { try { abort.abort(); } catch { /* ignore */ } });
  armIdle();

  const chatOpts = {
    model: effectiveModelObj.id,
    think,
    dialogue,
    sessionId: String(sessionId),
    webSearch,
    signal: abort.signal,
    images: imageMetas,
  };

  const id = "chatcmpl-139-" + crypto.randomUUID().slice(0, 8);
  const created = Math.floor(Date.now() / 1000);
  const promptChars = dialogue.length;
  // usage 块（所有返回路径共用）：带缓存字段，供客户端统计命中率
  const usageBlock = () => {
    const promptTokens = estTokensText(dialogue);
    const completionTokens = estTokensText(content) + estTokensText(reasoning) + Math.ceil(toolChars / 3.5);
    return {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      // 缓存命中（估算值）：OpenBitFun 优先读 DeepSeek 扩展，其次读标准字段
      prompt_tokens_details: { cached_tokens: cacheTokens },
      prompt_cache_hit_tokens: cacheTokens,
      prompt_cache_miss_tokens: Math.max(0, promptTokens - cacheTokens),
    };
  };
  const usageSource = "estimated"; // 上游不返回计量，token 与缓存命中均为估算（见 README「token 用量与缓存命中」）
  let content = "", reasoning = "", modelUsed = "", sidOut = "", statement = "", citations = [];
  let toolCallCount = 0;
  let toolChars = 0; // 工具调用（名字+参数 JSON）的字符数：计入 completion 用量，否则带工具的轮次 completion=0、TPS 显示为 0
  let lastFinish = "";
  const toolRepairMaxRetries = deps.toolRepairRetries != null ? deps.toolRepairRetries : (config.toolRepairRetries != null ? config.toolRepairRetries : 2);
  let toolRepairCount = 0;
  // include_usage 严格门控：请求显式指定优先，否则看网关配置（默认 false）
  const includeUsage = parsedIncludeUsage(parsedBody, config);
  const forbidProseHeuristic = parsedForbidProse(parsedBody);

  /* ---- 会话全量日志（data/sessions/）：逐轮往返追踪 ---- */
  const sess = config.sessionLog === false ? null : {
    ts: new Date().toISOString(),
    id, model: modelObj.id, modelName: modelObj.name,
    think: !!think, webSearch: !!webSearch, stream,
    sessionId: String(sessionId),
    toolNames: allowedTools, toolChoice: choice,
    promptChars: dialogue.length,
    images: [], // 上传成功的图片附件（fileId/name/size）；imageError 记录降级原因
    dialogue, // 完整上游输入（渲染后的对话 + 工具说明）
    rounds: [], // 每次上游对话往返一条：{ kind, note, out, reasoning, finish, ms }
  };
  let curRound = null;
  let roundNote = ""; // 下一轮对话相对基础 dialogue 的附加指令（续写/强制/催促），beginRound 消费后清空
  let roundKind = ""; // 下一轮的轮次类型（retry/prose-continuation/tool-choice-forced/tool-repair/nudge）
  const shortNote = (s) => String(s || "").slice(0, 300);
  const beginRound = (kind, note = "") => {
    curRound = { kind, note: String(note || ""), out: "", reasoning: "", finish: "", at: Date.now() };
    roundNote = "";
    roundKind = "";
  };
  const endRound = () => {
    if (curRound) {
      curRound.ms = Date.now() - curRound.at;
      if (sess) sess.rounds.push(curRound);
    }
    curRound = null;
  };
  const sessToolCalls = []; // 最终下发给客户端的 tool_calls（流式在 emit 时收，非流式在提取后收）
  if (sess) {
    sess.images = imageMetas.map((i) => ({ name: i.name, fileId: i.fileId, size: i.size }));
    if (imageDropped) sess.imagesDropped = imageDropped;
    if (imageError) sess.imageError = imageError;
  }

  // 请求收尾：日志 + 用量落盘（流式与非流式都必须走到，历史上非流式漏记）
  const finalize = () => {
    log(`[chat] ${modelObj.name}${think ? "+think" : ""}${webSearch ? "+search" : ""}${toolCallCount ? "+tools(" + toolCallCount + ")" : ""} | ${sessionId ? "续会话" : "新会话"} ${sidOut || ""} | ${content.length}字 finish=${lastFinish || "-"}${cacheTokens ? " 缓存≈" + cacheTokens + "tok" : ""} ${Date.now() - t0}ms`);
    // 会话全量日志：完整输入 + 逐轮往返 + 最终输出（data/sessions/，排查截断/畸形/续写行为用）
    if (sess) {
      sess.content = content;
      sess.reasoning = reasoning;
      sess.toolCalls = sessToolCalls;
      sess.finish = lastFinish || (sessToolCalls.length ? "tool_calls" : "stop");
      sess.usage = usageBlock();
      sess.ms = Date.now() - t0;
      sess.x139 = { session_id: sidOut, model_used: modelUsed, statement };
      writeSessionLog(sess);
    }
    // 原始抓包（排查上游截断/畸形输出用）：LINGXI_CAPTURE_DIR=/path 打开
    if (process.env.LINGXI_CAPTURE_DIR) {
      try {
        fs.mkdirSync(process.env.LINGXI_CAPTURE_DIR, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        fs.writeFileSync(
          path.join(process.env.LINGXI_CAPTURE_DIR, `${stamp}-${id}.json`),
          JSON.stringify({ ts: new Date().toISOString(), id, model: modelObj.id, think: !!think, tools: allowedTools, promptChars, contentChars: content.length, reasoningChars: reasoning.length, finishReason: lastFinish, elapsedMs: Date.now() - t0, out: content, reasoning }, null, 1)
        );
      } catch (e) { log(`[capture] 写盘失败: ${e.message}`); }
    }
    recordUsage({
      model: modelObj.id, modelName: modelObj.name, think: !!think, search: !!webSearch,
      ok: true, promptChars, contentChars: content.length, reasoningChars: reasoning.length,
      promptTokens: estTokensText(dialogue), completionTokens: estTokensText(content) + estTokensText(reasoning),
      cacheTokens,
      elapsedMs: Date.now() - t0, toolCalls: toolCallCount,
    });
  };
  const baseChunk = (delta, extra = {}) => ({
    id, object: "chat.completion.chunk", created, model: effectiveModelObj.id, choices: [{ index: 0, delta, finish_reason: null, ...extra }],
  });
  // 上游偶尔只吐半截思考就停（finishReason=stop 却戛然而止）；此时追加此提示重试一次
  const NUDGE_TEXT = "\n\n（系统提示：你上一条回复只有思考、没有实际输出。请继续完成任务；若还需要操作，请立即发起工具调用。）";

  let completedStop = false; // 整个响应是否以正常 stop 收尾（未收到 stop 绝不谎报 stop）
  try {
    if (!stream) {
      let toolCallsOut = [];
      let attemptDialogue = dialogue;
      let prevReasoning = "";
      for (let attempt = 0; attempt < 3; attempt++) {
        const thisKind = attempt === 0 ? "initial" : (roundKind || "retry");
        const opts = { ...chatOpts, dialogue: attemptDialogue };
        beginRound(thisKind, attempt === 0 ? "" : roundNote);
        let roundContent = "", roundReasoning = "", roundSawStop = false, roundIncomplete = false, roundFinish = "";
        const it = upstream.chat(opts)[Symbol.asyncIterator]();
        try {
          while (true) {
            const { value: ev, done } = await it.next();
            if (done) break;
            armIdle();
            if (ev?._gw?.incomplete) { roundIncomplete = true; continue; }
            collect(ev, { textInto: false });
            const fr = ev.data?.flowResult || {};
            if (fr.outContent) roundContent += fr.outContent;
            if (fr.reasoningContent) roundReasoning += fr.reasoningContent;
            if (fr.finishReason) roundFinish = fr.finishReason;
            if (fr.finishReason === "stop") { roundSawStop = true; break; }
          }
        } finally {
          try { await it.return?.(); } catch { /* 已结束 */ }
        }
        endRound();

        const isContinuation = thisKind === "prose-continuation";
        // 把本轮正文里的 <thinking> 拆到 reasoning
        const sp = new ThinkingSplitter();
        const spell = [...sp.feed(roundContent), ...sp.flush()];
        let cleanRound = stripLeadEscapes(spell.filter((e) => e.type === "content").map((e) => e.text).join(""));
        const roundThink = spell.filter((e) => e.type === "reasoning").map((e) => e.text).join("");

        if (isContinuation) {
          cleanRound = dedupeContinuation(content, cleanRound);
          content = content + cleanRound;
          reasoning = prevReasoning + (roundThink ? "\n" + roundThink : "");
        } else {
          content = cleanRound;
          reasoning = prevReasoning + (prevReasoning && roundReasoning ? "\n" : "") + roundReasoning + roundThink;
        }
        prevReasoning = reasoning;
        lastFinish = roundIncomplete ? "" : roundFinish;
        completedStop = roundSawStop && !roundIncomplete;

        // 工具调用提取（非流式）：从全文中提取 <tool_call> 块转为结构化 tool_calls
        toolCallsOut = [];
        if (tools.length) {
          const extractor = new ToolCallExtractor(allowedTools, canAlias, { captureDir: deps.captureDir });
          let events = [...extractor.feed(content)];
          let repairAttempt = 0;
          while (extractor.truncatedTail() && repairAttempt < toolRepairMaxRetries) {
            const truncTail = extractor.truncatedTail();
            repairAttempt++;
            log(`[chat] 工具调用被截断（块尾「${truncTail.slice(-40)}」），第 ${repairAttempt} 次自动续写补全`);
            beginRound("tool-repair", shortNote(toolContinuationDirective(truncTail)));
            let extra = "", repairSawStop = false;
            const rit = upstream.chat({ ...chatOpts, dialogue: dialogue + toolContinuationDirective(truncTail) })[Symbol.asyncIterator]();
            try {
              while (true) {
                const { value: ev, done } = await rit.next();
                if (done) break;
                collect(ev, { textInto: false });
                armIdle();
                if (ev?._gw?.incomplete) continue;
                const fr = ev.data?.flowResult || {};
                if (fr.outContent) extra += fr.outContent;
                if (fr.finishReason === "stop") { repairSawStop = true; break; }
              }
            } finally {
              try { await rit.return?.(); } catch { /* 已结束 */ }
            }
            endRound();
            if (repairSawStop) completedStop = true;
            events.push(...extractor.feedContinuation(extra));
            events.push(...extractor.endContinuationRound());
          }
          events.push(...extractor.finishStreaming());
          content = events.filter((e) => e.type === "text").map((e) => e.text).join("");
          toolCallsOut = events.filter((e) => e.type === "tool_call").map((e, i) => {
            const c = normalizeToolCall(e.call);
            if (c) c.index = i;
            return c;
          }).filter(Boolean);
          toolCallCount = toolCallsOut.length;
          sessToolCalls.length = 0;
          sessToolCalls.push(...toolCallsOut);
          toolChars += toolCallsOut.reduce((n, c) => n + (c.function?.name?.length || 0) + (c.function?.arguments?.length || 0), 0);
        }
        // tool_choice 强制但模型未按要求发起调用（纯文字，或 forced 时调错工具）：尚未出网，丢弃后带具体错误反馈重试（最多 2 次）
        if (attempt < 2 && choice.required && tools.length && !satisfiesToolChoice(toolCallsOut.map((c) => c.function?.name), choice)) {
          const prevNames = toolCallsOut.map((c) => c.function?.name);
          const retryNote = buildToolChoiceRetryNote(choice, content, prevNames);
          log(`[chat] tool_choice 强制未满足（实际=${prevNames.length ? prevNames.join(",") : "纯文字"}），丢弃本轮回复并重试（${attempt + 1}/2）`);
          content = "";
          reasoning = "";
          prevReasoning = "";
          completedStop = false;
          toolCallCount = 0;
          toolChars = 0;
          sessToolCalls.length = 0;
          attemptDialogue = dialogue + retryNote;
          roundNote = shortNote(retryNote);
          roundKind = "tool-choice-forced";
          continue;
        }

        // 句中截断（围栏未闭合 / 长思考后短正文无句读结尾）：自动续写并拼回同一份回复（含重叠去重）
        if (attempt < 2 && completedStop && !toolCallsOut.length && looksTruncatedStop(content, reasoning, { hasTools: tools.length > 0, forbidHeuristic: forbidProseHeuristic })) {
          log(`[chat] 疑似句中截断（思考 ${reasoning.length} 字 / 正文 ${content.trim().length} 字），自动续写`);
          attemptDialogue = dialogue + continuationDirective(content);
          roundNote = shortNote(continuationDirective(content));
          roundKind = "prose-continuation";
          continue;
        }
        // 只吐出思考 / 什么都没吐，且本可以用工具 → 续写一次，避免 agent 轮次被掐断
        const produced = content.trim() || toolCallsOut.length;
        if (produced || !tools.length || attempt === 2) break;
        if (choice.required && thisKind === "tool-choice-forced") break;
        log("[chat] 空回复（只有思考），自动续写一次");
        content = "";
        prevReasoning = reasoning; // 保留已拆分出的思考内容映射到 reasoning_content，不因正文重试而丢弃
        completedStop = false;
        attemptDialogue = dialogue + NUDGE_TEXT;
        roundNote = shortNote(NUDGE_TEXT);
        roundKind = "nudge";
      }
      clearTimers();
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...(sidOut ? { "x-139-session-id": sidOut } : {}), ...extraHeaders });
        res.end(JSON.stringify({
          id, object: "chat.completion", created, model: effectiveModelObj.id,
          choices: [{
            index: 0,
            message: {
              role: "assistant",
              ...(content.trim() ? { content: content.trim() } : { content: null }),
              ...(reasoning ? { reasoning_content: reasoning } : {}),
              ...(toolCallsOut.length ? { tool_calls: toolCallsOut } : {}),
            },
            finish_reason: toolCallsOut.length ? "tool_calls" : (completedStop ? "stop" : "length"),
          }],
          usage: usageBlock(),
          x_139: { session_id: sidOut, model_used: modelUsed, statement, citations, elapsed_ms: Date.now() - t0, usage_source: usageSource, cache_estimate_tokens: cacheTokens, cache_prefix_tokens: cachePrefixTokens },
        }));
      }
      lastFinish = toolCallsOut.length ? "tool_calls" : (completedStop ? "stop" : "length");
      finalize();
      return;
    }

    // 预取首个上游事件：在发送 HTTP 响应头之前暴露流前 401/429/400 等错误，保证流前配额/鉴权返回真实 HTTP 状态码。
    // 首包拉取期间提前开放 SSE 响应头以便发送 `: PING` 注释保活（客户端必须真正收到 : PING）：
    // 策略：等待首事件但设置一个极短的无头窗口（默认 120ms 内若未到首事件且未发生流前错误，先开 200 SSE 头发 PING；
    // 若立即到达 preError（Mock/上游 429/401 直接 HTTP 拒绝，几毫秒内即响应），在无头窗口内就直接返回真实 HTTP 状态码）。
    const pingMs = Number(deps.pingIntervalMs) > 0 ? Number(deps.pingIntervalMs) : 15000;
    const preHeaderGraceMs = pingMs < 1000 ? Math.max(30, Math.floor(pingMs * 0.8)) : 5000;
    let sseHeaderOpened = false;
    const openSseHeaders = () => {
      if (sseHeaderOpened || res.destroyed || res.writableEnded) return;
      sseHeaderOpened = true;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        ...extraHeaders,
      });
      safeWrite(res, `data: ${JSON.stringify(baseChunk({ role: "assistant", content: "" }))}\n\n`);
      if (!pingTimer) {
        pingTimer = setInterval(() => {
          if (res.destroyed || res.writableEnded) { clearInterval(pingTimer); pingTimer = null; return; }
          safeWrite(res, ": PING\n\n");
        }, pingMs);
        pingTimer.unref?.();
      }
    };

    let attemptDialogue = dialogue;
    let preStreamer = null; // { it, first }
    const startRoundStream = async (dlg, isFirstRound) => {
      const it = upstream.chat({ ...chatOpts, dialogue: dlg })[Symbol.asyncIterator]();
      let first;
      try {
        first = await it.next();
      } catch (err) {
        try { await it.return?.(); } catch { /* ignore */ }
        throw err;
      }
      return { it, first };
    };

    // 首轮预取 + 无头等待窗口（兼顾「流前 429/401 返回真实 HTTP 码」与「慢首包 PING 保活」）
    const round0Promise = startRoundStream(attemptDialogue, true);
    round0Promise.catch(() => {}); // 防止 promise 在超时分支触发前无人接管的 unhandledRejection
    let graceTimer = null;
    const gracePromise = new Promise((resolve) => {
      graceTimer = setTimeout(() => resolve("grace-expired"), preHeaderGraceMs);
      graceTimer.unref?.();
    });
    const graceResult = await Promise.race([
      round0Promise.then((v) => ({ tag: "ready", v }), (e) => ({ tag: "error", e })),
      gracePromise.then(() => ({ tag: "grace" })),
    ]);
    if (graceTimer) clearTimeout(graceTimer);

    if (graceResult.tag === "error") throw graceResult.e; // 流前错误在 headers 未发送时 → 外层 catch 用真实 status 返回 oaiError
    if (graceResult.tag === "ready") {
      preStreamer = graceResult.v;
      openSseHeaders();
    } else {
      openSseHeaders();
      preStreamer = await round0Promise; // 若此处 reject 则 headers 已发 → 外层 catch 写流内 error 帧
    }

    // 工具调用提取（流式）：正文经 ToolCallExtractor，```tool / <tool_call> 块转结构化 delta.tool_calls
    let extractor = tools.length ? new ToolCallExtractor(allowedTools, canAlias, { captureDir: deps.captureDir }) : null;
    let sawToolCall = false;
    let nextOutToolIndex = 0;
    // tool_choice 强制时的首轮缓冲：预检通过前正文/思考/工具帧先留在内存，避免把寒暄或不符的工具块发给客户端后再也无法撤回
    let holdSse = !!(choice.required && tools.length);
    const heldSse = [];
    let rawOutTotal = "";
    const writeSse = (frame) => {
      if (holdSse) { heldSse.push(frame); return true; }
      return safeWrite(res, frame);
    };
    const flushHeldSse = () => {
      for (const frame of heldSse.splice(0)) safeWrite(res, frame);
    };
    const emitTextEvents = (events) => {
      for (const e of events) {
        if (e.type === "text" && e.text) {
          content += e.text;
          writeSse(`data: ${JSON.stringify(baseChunk({ content: e.text }))}\n\n`);
        } else if (e.type === "tool_call") {
          const call = normalizeToolCall(e.call);
          if (!call) continue;
          call.index = nextOutToolIndex++;
          call.id = call.id || "call_139_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
          try {
            const parsedArgs = JSON.parse(typeof call.function.arguments === "string" ? call.function.arguments : "{}");
            call.function.arguments = JSON.stringify(parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs) ? parsedArgs : {});
          } catch { call.function.arguments = "{}"; }
          sawToolCall = true;
          toolCallCount++;
          toolChars += (call.function?.name?.length || 0) + (call.function?.arguments?.length || 0);
          sessToolCalls.push(call);
          writeSse(`data: ${JSON.stringify(baseChunk({ tool_calls: [call] }))}\n\n`);
        }
      }
    };

    let citationsSent = false;
    let splitter = new ThinkingSplitter();
    let leadStripped = false;
    let curRoundKind = "initial";
    // 流式续写重叠缓冲：prose-continuation 轮开头先攒最多 256 字符与已输出正文尾部比对去重，避免重发重复片段
    let contOverlapBuf = "";
    let contOverlapDone = false;
    let emittedTail = "";

    const pushBodyText = (txt) => {
      if (!txt) return;
      emittedTail = (emittedTail + txt).slice(-512);
      if (curRoundKind === "prose-continuation" && !contOverlapDone) {
        contOverlapBuf += txt;
        if (contOverlapBuf.length < 128) return; // 等攒够窗口再判断（首轮 <128 字重叠也能在轮末统一去重）
        const deduped = dedupeContinuation(emittedTailSnapshot, contOverlapBuf, 16);
        contOverlapDone = true;
        contOverlapBuf = "";
        feedBodyDirect(deduped);
        return;
      }
      feedBodyDirect(txt);
    };
    let emittedTailSnapshot = "";
    const feedBodyDirect = (txt) => {
      if (!txt) return;
      if (extractor) {
        const evs = curRoundKind === "tool-repair" ? extractor.feedContinuation(txt) : extractor.feed(txt);
        emitTextEvents(evs);
      } else {
        content += txt;
        safeWrite(res, `data: ${JSON.stringify(baseChunk({ content: txt }))}\n\n`);
      }
    };
    const flushContOverlap = () => {
      if (contOverlapBuf) {
        const out = dedupeContinuation(emittedTailSnapshot, contOverlapBuf, 16);
        contOverlapBuf = "";
        contOverlapDone = true;
        feedBodyDirect(out);
      }
    };

    const applySplit = (se) => {
      if (se.type === "reasoning") {
        reasoning += se.text;
        writeSse(`data: ${JSON.stringify(baseChunk({ reasoning_content: se.text }))}\n\n`);
        return;
      }
      if (!leadStripped) {
        const stripped = stripLeadEscapes(se.text);
        if (stripped !== se.text) se = { ...se, text: stripped };
        if (se.text.trim()) leadStripped = true;
      }
      pushBodyText(se.text);
    };
    const feedOut = (txt) => { for (const se of splitter.feed(txt)) applySplit(se); };

    for (let attempt = 0; attempt < 3; attempt++) {
      const contentAtStart = content.length + contOverlapBuf.length;
      const callsAtStart = toolCallCount;
      const toolIndexAtStart = nextOutToolIndex;
      const reasoningAtStart = reasoning;
      rawOutTotal = "";
      const thisKind = attempt === 0 ? "initial" : (roundKind || "retry");
      curRoundKind = thisKind;
      if (thisKind === "prose-continuation") {
        emittedTailSnapshot = content.slice(-512);
        contOverlapBuf = "";
        contOverlapDone = false;
      } else {
        contOverlapBuf = "";
        contOverlapDone = true;
      }
      if (thisKind !== "tool-repair" && extractor) extractor.endContinuationRound();
      beginRound(thisKind, attempt === 0 ? "" : roundNote);

      let roundSawStop = false;
      let roundIncomplete = false;
      let streamPack = attempt === 0 ? preStreamer : null;
      if (!streamPack) {
        try {
          streamPack = await startRoundStream(attemptDialogue, false);
        } catch (err) {
          if (err?.status && !res.writableEnded) {
            // 后续轮失败但响应头已发送：无法改 HTTP 状态码，交由外层 catch 写流内 error 帧
            throw err;
          }
          throw err;
        }
      }
      const wrapped = wrapPrefetchedIterator(streamPack.it, streamPack.first);
      try {
        for await (const ev of wrapped) {
          if (abort.signal.aborted || res.destroyed) break;
          armIdle();
          if (ev?._gw?.incomplete) { roundIncomplete = true; continue; }
          const hadCitations = citations.length > 0;
          collect(ev, { textInto: false });
          const fr = ev.data?.flowResult || {};
          if (fr.reasoningContent) {
            reasoning += fr.reasoningContent;
            writeSse(`data: ${JSON.stringify(baseChunk({ reasoning_content: fr.reasoningContent }))}\n\n`);
          }
          if (fr.outContent) { rawOutTotal += fr.outContent; feedOut(fr.outContent); }
          if (!hadCitations && citations.length && !citationsSent) {
            citationsSent = true;
            writeSse(`data: ${JSON.stringify(baseChunk({}, { x_citations: citations }))}\n\n`);
          }
          if (fr.finishReason === "stop") { roundSawStop = true; break; }
        }
      } finally {
        try { await wrapped.return?.(); } catch { /* 已关闭 */ }
      }
      endRound();
      if (abort.signal.aborted || res.destroyed) break;

      // 若处于工具截断待修复态：先结算上一轮续写观察缓冲（保留未闭合 inCall/pend 供下一轮 feedContinuation 判定 replace/append），
      // 但不把未闭合残片当正文吐给客户端；同时重置 _contMode，防止下一轮模型重发完整调用块时绕过 replace 判定直接 append 拼出重复调用
      if (extractor && extractor.truncatedTail() && toolRepairCount < toolRepairMaxRetries) {
        if (extractor._inContinuation) emitTextEvents(extractor.endContinuationRound());
        for (const se of splitter.flush()) {
          if (se.type === "reasoning") applySplit(se);
        }
      } else {
        flushContOverlap();
        if (extractor) emitTextEvents(extractor.endContinuationRound());
        for (const se of splitter.flush()) applySplit(se);
      }
      splitter.reset();

      // tool_choice 流式预检：本轮内容仍在内存缓冲（heldSse）里，客户端尚未收到任何正文/工具块。
      // 若整轮正常结束但不满足约束且还有重试次数：整轮回滚（含解析器、计数、统计、正文），带具体错误反馈重新请求。
      if (holdSse) {
        const roundNames = toolCallCount > callsAtStart
          ? sessToolCalls.slice(sessToolCalls.length - (toolCallCount - callsAtStart)).map((c) => c.function?.name)
          : [];
        const satisfied = roundSawStop && !roundIncomplete && satisfiesToolChoice(roundNames, choice);
        if (!satisfied && roundSawStop && !roundIncomplete && attempt < 2) {
          const retryNote = buildToolChoiceRetryNote(choice, rawOutTotal, roundNames);
          log(`[chat] tool_choice 流式预检未通过（实际=${roundNames.length ? roundNames.join(",") : "纯文字"}），丢弃本轮缓冲并重试（${attempt + 1}/2）`);
          // 回滚本轮所有已累积状态
          content = content.slice(0, contentAtStart);
          reasoning = reasoningAtStart;
          if (toolCallCount > callsAtStart) {
            const removedCount = toolCallCount - callsAtStart;
            const removed = sessToolCalls.splice(sessToolCalls.length - removedCount, removedCount);
            for (const c of removed) toolChars -= (c.function?.name?.length || 0) + (c.function?.arguments?.length || 0);
            toolCallCount = callsAtStart;
          }
          nextOutToolIndex = toolIndexAtStart;
          if (extractor) extractor = new ToolCallExtractor(allowedTools, canAlias, { captureDir: deps.captureDir });
          splitter = new ThinkingSplitter();
          splitter.reset();
          leadStripped = false;
          contOverlapBuf = "";
          contOverlapDone = true;
          emittedTail = "";
          heldSse.length = 0;
          completedStop = false;
          toolRepairCount = 0;
          attemptDialogue = dialogue + retryNote;
          roundNote = shortNote(retryNote);
          roundKind = "tool-choice-forced";
          continue;
        }
        // 满足约束（或异常断流 / 重试次数已用尽，如实下发模型真实输出）：立即放出缓冲并恢复实时直写
        holdSse = false;
        flushHeldSse();
      }

      const truncTail = extractor ? extractor.truncatedTail() : null;
      if (truncTail && toolRepairCount < toolRepairMaxRetries && !roundIncomplete) {
        toolRepairCount++;
        log(`[chat] 工具调用被截断（块尾「${truncTail.slice(-40)}」），第 ${toolRepairCount} 次自动续写补全`);
        attemptDialogue = dialogue + toolContinuationDirective(truncTail);
        roundNote = shortNote(toolContinuationDirective(truncTail));
        roundKind = "tool-repair";
        continue;
      }
      // 工具残片修复次数已用尽仍未闭合：直接跳出交由 finishStreaming 降级结算，禁止 nudge 把无关文字拼进未闭合工具块
      if (extractor && extractor.inCall) {
        completedStop = roundSawStop && !roundIncomplete;
        flushContOverlap();
        for (const se of splitter.flush()) applySplit(se);
        break;
      }

      // 若该轮未收到 stop（上游异常断流且续传恢复失败）：禁止触发正文启发式续写掩盖断流，如实以 length 收尾
      if (roundIncomplete || !roundSawStop) {
        completedStop = false;
        break;
      }
      completedStop = true;

      const produced = content.length > contentAtStart || toolCallCount > callsAtStart;
      // tool_choice 强制重试轮已失败且未产出调用时，不应再叠加「空回复 nudge」导致第 4 次上游调用
      if (produced && attempt < 2 && toolCallCount === callsAtStart && looksTruncatedStop(content, reasoning, { hasTools: tools.length > 0, forbidHeuristic: forbidProseHeuristic })) {
        log(`[chat] 疑似句中截断（思考 ${reasoning.length} 字 / 正文 ${content.trim().length} 字），自动续写`);
        attemptDialogue = dialogue + continuationDirective(content);
        roundNote = shortNote(continuationDirective(content));
        roundKind = "prose-continuation";
        continue;
      }
      if (produced || !tools.length || attempt === 2) break;
      if (choice.required && thisKind === "tool-choice-forced") break;
      attemptDialogue = dialogue + NUDGE_TEXT;
      roundNote = shortNote(NUDGE_TEXT);
      roundKind = "nudge";
      log("[chat] 空回复（只有思考），自动续写一次");
    }

    if (extractor) emitTextEvents(extractor.finishStreaming());
    clearTimers();
    if (!res.destroyed && !res.writableEnded) {
      const finalFinish = sawToolCall ? "tool_calls" : (completedStop ? "stop" : "length");
      lastFinish = finalFinish;
      safeWrite(res, `data: ${JSON.stringify({
        ...baseChunk({}),
        choices: [{ index: 0, delta: {}, finish_reason: finalFinish }],
        x_139: { session_id: sidOut, model_used: modelUsed, statement, citations, usage_source: usageSource, cache_estimate_tokens: cacheTokens, cache_prefix_tokens: cachePrefixTokens },
      })}\n\n`);
      if (includeUsage) {
        safeWrite(res, `data: ${JSON.stringify({
          id, object: "chat.completion.chunk", created, model: effectiveModelObj.id,
          choices: [],
          usage: usageBlock(),
        })}\n\n`);
      }
      safeWrite(res, "data: [DONE]\n\n");
      safeEnd(res);
    }
  } catch (e) {
    clearTimers();
    if (res.writableEnded || res.destroyed) return;
    const status = e.status || 502;
    const message = abortReason || e.message;
    // 客户端主动取消（关页面/点停止）不是故障：单独标记，别把统计里的"失败"搞脏
    const cancelled = !abortReason && (abort.signal.aborted || /abort/i.test(String(e?.name || "") + String(e?.message || "")));
    if (stream && res.headersSent) {
      safeWrite(res, `data: ${JSON.stringify({ error: { message, type: "upstream_error", code: status } })}\n\n`);
      safeWrite(res, "data: [DONE]\n\n");
      safeEnd(res);
    } else {
      oaiError(res, status, message, status === 401 ? "authentication_error" : (status >= 500 ? "upstream_error" : "invalid_request_error"));
    }
    recordUsage({
      model: modelObj.id, modelName: modelObj.name, think: !!think, search: !!webSearch,
      ok: false, ...(cancelled ? { cancelled: true } : {}), error: String(message).slice(0, 200),
      promptChars: dialogue?.length || 0, contentChars: content.length, reasoningChars: reasoning.length,
      promptTokens: estTokensText(dialogue || ""), completionTokens: estTokensText(content) + estTokensText(reasoning),
      cacheTokens,
      elapsedMs: Date.now() - t0, toolCalls: 0,
    });
    log(cancelled ? `[chat] 客户端取消（已生成 ${content.length} 字）` : `[chat] 失败: ${message}`);
    // 错误/取消现场也入会话日志（含已发生的往返轮次），便于定位上游故障
    if (sess) {
      sess.content = content;
      sess.reasoning = reasoning;
      sess.toolCalls = sessToolCalls;
      sess.finish = lastFinish || "";
      sess.ms = Date.now() - t0;
      sess.error = String(message).slice(0, 500);
      if (cancelled) sess.cancelled = true;
      writeSessionLog(sess);
    }
    return;
  } finally {
    clearTimers();
  }

  finalize();

  function collect(ev, { textInto = true } = {}) {
    const d = ev.data || {};
    if (d.sessionId) sidOut = d.sessionId;
    const fr = d.flowResult || {};
    if (curRound) {
      if (fr.outContent) curRound.out += fr.outContent;
      if (fr.reasoningContent) curRound.reasoning += fr.reasoningContent;
      if (fr.finishReason) curRound.finish = fr.finishReason;
    }
    if (textInto && fr.outContent) content += fr.outContent;
    if (textInto && fr.reasoningContent) reasoning += fr.reasoningContent;
    if (fr.finishReason) lastFinish = fr.finishReason;
    if (fr.modelType) modelUsed = fr.modelType;
    if (d.responseStatement) statement = d.responseStatement;
    if (!citations.length && fr.networkSearchInfoList?.length) {
      citations = fr.networkSearchInfoList.map((c) => ({ index: c.index, title: c.title, url: c.url, site: c.siteName }));
    }
  }
}

/* ---------------- HTTP 服务（由 start() 创建并监听） ---------------- */

  configureToolParser({ captureDir: path.join(DATA_SUBDIR, "failed-toolcalls") });
  const deps = {
    config, tokens, upstream, log,
    captureDir: path.join(DATA_SUBDIR, "failed-toolcalls"),
    pingIntervalMs: opts.pingIntervalMs != null ? Number(opts.pingIntervalMs) : (config.pingIntervalMs != null ? Number(config.pingIntervalMs) : 15000),
    multimodal: null,
  };
  const PANEL_FILE = path.join(GATEWAY_DIR, "web", "panel.html");
  const adminApi = createAdminApi({
    tokens, upstream,
    getCredentials, saveCredentials, getConfig, saveConfig,
    startedAt, version: GATEWAY_VERSION, adminToken,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    // CORS（本地任意客户端可调）
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, x-api-key, x-139-session-id, x-admin-token");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

    try {
      // 管理 API 优先（自带 X-Admin-Token 鉴权，不经网关 API Key）
      if (await adminApi(req, res, url)) return;

      // 管理面板静态页（本地 App / 浏览器访问）
      if (req.method === "GET" && (path === "/admin" || path === "/panel")) {
        const html = fs.readFileSync(PANEL_FILE, "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html.replace("__ADMIN_TOKEN__", adminToken));
        return;
      }

      // 网关鉴权（可选）
      if (config.apiKey) {
        const auth = req.headers.authorization || "";
        const key = auth.replace(/^Bearer\s+/i, "") || req.headers["x-api-key"] || "";
        if (key !== config.apiKey) return oaiError(res, 401, "无效的 API Key", "authentication_error");
      }

      if (req.method === "GET" && path === "/healthz") {
        const cached = tokens.cache;
        const creds = getCredentials();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ok: true,
          credentials: { sid: !!creds.sid, cookie: !!creds.cookie },
          token_cached: !!cached,
          token_expiry: cached ? new Date(cached.expiryMs).toISOString() : null,
          current_model_state: upstream._modelState,
          panel: "/admin",
        }));
        return;
      }
      if (req.method === "GET" && path === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(openaiModels()));
        return;
      }
      const mModel = path.match(/^\/v1\/models\/([^/]+)$/);
      if (req.method === "GET" && mModel) {
        const one = MODELS.find((m) => m.id === mModel[1] || m.name === mModel[1]);
        if (!one) return oaiError(res, 404, `模型不存在: ${mModel[1]}`, "invalid_request_error", "model_not_found");
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(openaiModels().data.find((m) => m.id === one.id)));
        return;
      }
      if (req.method === "POST" && path === "/v1/chat/completions") {
        const body = await readBody(req);
        return await handleChat(req, res, body, deps);
      }
      if (path === "/") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          service: "139-mail-lingxi-gateway",
          version: GATEWAY_VERSION,
          endpoints: ["/healthz", "/v1/models", "/v1/models/:id", "/v1/chat/completions", "/admin"],
          panel: "/admin",
          models: MODELS.map((m) => m.id),
        }));
        return;
      }
      oaiError(res, 404, `未知路径: ${path}`, "invalid_request_error");
    } catch (e) {
      if (!res.headersSent) oaiError(res, e.status || 500, e.message, "internal_error");
      else safeEnd(res);
    }
  });

  deps.multimodal = uploader;
  return {
    server,
    tokens,
    upstream,
    multimodal: uploader,
    config,
    adminToken,
    getCredentials,
    saveCredentials,
    getConfig,
    saveConfig,
    /** 启动监听（127.0.0.1）；返回实际端口 */
    start(port) {
      const p = Number(port != null ? port : (config.port != null ? config.port : 8317)); // 0 = 系统分配
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(p, "127.0.0.1", () => {
          const actual = server.address().port;
          log(`🚀 139灵犀 OpenAI 兼容网关已启动: http://127.0.0.1:${actual}/v1`);
          const creds = getCredentials();
          log(`   凭据: sid=${creds.sid ? "✅" : "❌"} cookie=${creds.cookie ? "✅" : "❌"} | 网关鉴权: ${config.apiKey ? "已开启" : "关闭（局域网注意暴露风险）"}`);
          log(`   管理面板: http://127.0.0.1:${actual}/admin`);
          log(`   模型: ${MODELS.map((m) => m.name).join(", ")}`);
          resolve(actual);
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        try { server.closeAllConnections?.(); } catch { /* ignore */ }
      });
    },
  };
}

/* ---------------- CLI 直跑（node gateway/app.mjs 兼容入口） ---------------- */

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const gw = createGateway({});
  gw.start().catch((e) => {
    console.error("启动失败:", e.message);
    process.exit(1);
  });
}

