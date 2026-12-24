/**
 * 纯工具解析模块（零网络 I/O）：
 *  - <tool_call> 流式状态机（JSON 字符串字面量感知、最长标签前缀尾缓冲、孤立散文标签回退正文）
 *  - 三种上游方言解析（JSON / HERMES <function=...> / Anthropic <invoke name=...>）与渐进式 JSON 修复
 *  - 幻觉工具名归一（语义别名、前缀剥离、唯一后缀消歧）与 JSON Schema 键名+值类型适配
 *
 * 兼容导出：供 gateway/app.mjs 的 __internals 透传，以及 tests 直接导入。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const TC_OPEN = "<tool_call>";
export const TC_CLOSE = "</tool_call>";
export const TR_OPEN = "<tool_response>";
export const TR_CLOSE = "</tool_response>";

/** 模块级默认留档目录（由 createGateway 绑到实例 dataDir/data/failed-toolcalls；纯单测默认不落盘） */
let DEFAULT_CAPTURE_DIR = null;
export function configureToolParser({ captureDir = null } = {}) {
  DEFAULT_CAPTURE_DIR = captureDir || null;
}

/** 尾部与标签前缀的最大重叠长度（防止标签被 chunk 切断泄漏） */
export function tagOverlap(s, tag) {
  const max = Math.min(s.length, tag.length - 1);
  for (let k = max; k > 0; k--) if (s.endsWith(tag.slice(0, k))) return k;
  return 0;
}

const STRAY_CLOSE_RE = /(?:\s*<\/tool_call>|\s*<\/tool_response>)+/g;
const BARE_JSON_RE = /\{\s*["“”'](?:name|tool_name|tool_calls|function)["“”']\s*:/;
const BARE_KEY_NAMES = ["name", "tool_name", "tool_calls", "function"];

/** 判断从 '{' 开始的短片段是否可能是裸 JSON 工具调用的键名前缀（流式暂存判定，避免误吞普通花括号散文） */
function couldBeBareKeyPrefix(afterBrace) {
  const s = String(afterBrace || "").replace(/^\s+/, "");
  if (!s) return true;
  let rest = s;
  if (rest[0] === '"' || rest[0] === "'") {
    rest = rest.slice(1);
    for (const k of BARE_KEY_NAMES) {
      if (rest === k) return true;
      if (rest.startsWith(k)) {
        const tail = rest.slice(k.length).replace(/^\s+/, "");
        if (tail === "") return true;
        if (tail[0] === ":") return true;
        return false;
      }
      if (k.startsWith(rest)) return true;
    }
    return false;
  }
  for (const k of BARE_KEY_NAMES) if (k.startsWith(rest) || rest.startsWith(k)) return true;
  return false;
}

/**
 * 从 start 处的 '{' 开始找配对的 '}'（跳过双引号字符串内容与转义）。返回结束下标（不含 '}' 的后一位，即 slice(start, end) 含 '}'），未闭合返回 -1。
 */
export function scanBalancedJson(s, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (esc) { esc = false; continue; }
    if (c === "\\" && inStr) { esc = true; continue; }
    if (inStr) { if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return i + 1; else if (depth < 0) return -1; }
  }
  return -1;
}

/** 在 JSON 字符串字面量之外查找子串（用于 inCall 块内找 </tool_call>，忽略字符串值里内嵌的字面标签） */
export function indexOfOutsideStrings(haystack, needle, fromIndex = 0) {
  let inStr = false, esc = false;
  for (let i = 0; i < haystack.length; i++) {
    const c = haystack[i];
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (c === "\\") { esc = true; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (i >= fromIndex && haystack.startsWith(needle, i)) return i;
  }
  return -1;
}

/**
 * 修复 JSON 字符串值内的裸引号/换行：
 * 字符串内的引号若后面（跳过空白）不是 , } ] : 或结尾，则视为内容引号 → 转义。
 */
export function repairUnescapedQuotes(s) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (!inStr) {
      if (ch === '"') inStr = true;
      out += ch;
      continue;
    }
    if (ch === "\\") { out += ch + (s[i + 1] ?? ""); i++; continue; }
    if (ch === '"') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      const next = s[j];
      if (next === undefined || next === "," || next === "}" || next === "]" || next === ":") {
        inStr = false;
        out += ch;
      } else {
        out += '\\"';
      }
      continue;
    }
    if (ch === "\n") { out += "\\n"; continue; }
    if (ch === "\r") continue;
    if (ch === "\t") { out += "\\t"; continue; }
    out += ch;
  }
  return out;
}

/** 把模型输出的单引号字符串（JSON 键名或值）安全转换为双引号字符串；双引号字符串内的撇号原样保留 */
export function repairSingleQuotes(s) {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '"') {
      // 双引号字符串整体原样复制（含转义与内部单引号）
      const start = i++;
      while (i < s.length) {
        if (s[i] === "\\") { i += 2; continue; }
        if (s[i] === '"') { i++; break; }
        i++;
      }
      out += s.slice(start, i);
      continue;
    }
    if (c === "'") {
      // 排除英文撇号紧贴字母的情形（如 It's），单引号字符串定界前通常是 : [ , { ( 空白 或行首
      let p = i - 1;
      while (p >= 0 && /\s/.test(s[p])) p--;
      const prev = p >= 0 ? s[p] : "";
      const next = s[i + 1] || "";
      const looksApostrophe = /[A-Za-z]/.test(prev) && /[A-Za-z]/.test(next);
      if (looksApostrophe) { out += c; i++; continue; }

      i++; // 跳过开单引号
      let body = "";
      let closed = false;
      while (i < s.length) {
        const ch = s[i];
        if (ch === "\\") {
          const n = s[i + 1] || "";
          if (n === "'") { body += "'"; i += 2; continue; }
          body += ch + n; i += 2; continue;
        }
        if (ch === "'") { i++; closed = true; break; }
        if (ch === '"') { body += '\\"'; i++; continue; }
        if (ch === "\n") { body += "\\n"; i++; continue; }
        if (ch === "\r") { i++; continue; }
        if (ch === "\t") { body += "\\t"; i++; continue; }
        body += ch; i++;
      }
      out += '"' + body + (closed ? '"' : "");
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** 修掉字符串里的裸换行/Tab 与尾随逗号 */
export function repairJsonLoose(s) {
  let out = "", inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (esc) { out += c; esc = false; continue; }
    if (c === "\\") { out += c; esc = true; continue; }
    if (c === '"') { inStr = !inStr; out += c; continue; }
    if (inStr) {
      if (c === "\n") { out += "\\n"; continue; }
      if (c === "\r") continue;
      if (c === "\t") { out += "\\t"; continue; }
    }
    out += c;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

export function repairSmartQuotes(s) {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\u201c" || c === "\u201d" || c === "\u201e" || c === "\u2033") {
      let p = i - 1;
      while (p >= 0 && /\s/.test(s[p])) p--;
      const prev = p >= 0 ? s[p] : "";
      let n = i + 1;
      while (n < s.length && /\s/.test(s[n])) n++;
      const next = n < s.length ? s[n] : "";
      const openCtx = prev === ":" || prev === "," || prev === "{" || prev === "[" || prev === "";
      const closeCtx = next === "," || next === "}" || next === "]" || next === ":" || next === "";
      if (openCtx || closeCtx) { out += '"'; continue; }
    }
    out += c;
  }
  return out;
}

export function repairOverEscapedQuotes(s) {
  let out = "", inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!inStr) {
      if (c === "\\" && s[i + 1] === '"') { out += '"'; i++; continue; }
      if (c === '"') inStr = true;
      out += c;
      continue;
    }
    if (c === "\\" && s[i + 1] === '"') {
      let j = i + 2;
      while (j < s.length && /\s/.test(s[j])) j++;
      const n = s[j];
      if (n === "," || n === "}" || n === "]") { out += '"'; inStr = false; i++; continue; }
      out += '\\"'; i++; continue;
    }
    if (c === '"') { inStr = false; out += c; continue; }
    out += c;
  }
  return out;
}

export function repairUnquotedValue(s) {
  return s.replace(/(:\s*)([A-Za-z][^"{}\[\]\n]*?)"(?=\s*[,}\]])/g, (_m, p1, p2) => `${p1}"${p2}"`);
}

export function repairFullWidth(s) {
  let out = "", inStr = false, esc = false;
  for (const c of s) {
    if (esc) { out += c; esc = false; continue; }
    if (c === "\\") { out += c; esc = true; continue; }
    if (c === '"') { inStr = !inStr; out += c; continue; }
    if (!inStr) {
      if (c === "\uff1a") { out += ":"; continue; }
      if (c === "\uff0c") { out += ","; continue; }
      if (c === "\uff5b") { out += "{"; continue; }
      if (c === "\uff5d") { out += "}"; continue; }
      if (c === "\uff1d") { out += "="; continue; }
    }
    out += c;
  }
  return out;
}

/**
 * 结构性补全：字符串都已闭合、只差少量 } / ]（≤4 层嵌套补全；字符串未闭合=真截断则拒绝）。
 */
export function autoCloseJson(s) {
  let inStr = false, esc = false;
  const depth = [];
  for (const c of s) {
    if (esc) { esc = false; continue; }
    if (c === "\\") { esc = true; continue; }
    if (inStr) { if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === "{" || c === "[") depth.push(c);
    else if (c === "}" || c === "]") {
      if (!depth.length) return null;
      depth.pop();
    }
  }
  if (inStr || esc || !depth.length || depth.length > 4) return null;
  let out = s.replace(/[,\s]+$/, "");
  for (let i = depth.length - 1; i >= 0; i--) out += depth[i] === "{" ? "}" : "]";
  return out;
}

export function repairInvalidEscapes(s) {
  let out = "";
  for (let i = 0; i < s.length; ) {
    if (s[i] !== '"') { out += s[i++]; continue; }
    let j = i + 1;
    while (j < s.length) {
      if (s[j] === "\\") { j += 2; continue; }
      if (s[j] === '"') break;
      j++;
    }
    const seg = s.slice(i, j + 1);
    const isDrive = /[A-Za-z]:\\/.test(seg);
    let body = "";
    for (let k = 1; k < seg.length - 1; k++) {
      const c = seg[k];
      if (c !== "\\") { body += c; continue; }
      const n = seg[k + 1] ?? "";
      if (n === "") { body += c; continue; }
      if (!'"\\/:bfnrtu'.includes(n)) { body += "\\\\" + n; k++; continue; }
      if (isDrive && "bfrtn".includes(n)) { body += "\\\\" + n; k++; continue; }
      if (n === "u" && !/^[0-9a-fA-F]{4}/.test(seg.slice(k + 2, k + 6))) { body += "\\\\u"; k++; continue; }
      body += c + n; k++;
    }
    out += '"' + body + (j < s.length ? '"' : "");
    i = j + 1;
  }
  return out;
}

/** 确定性非空工具调用 id：同轮 index 与内容哈希决定，保证非流式/流式/重试语义稳定 */
export function deterministicCallId(index, name, argsJson) {
  const h = crypto.createHash("sha1").update(`${index}|${name}|${argsJson}`).digest("hex").slice(0, 20);
  return "call_139_" + h;
}

export function mkToolCall(name, args, index = 0) {
  const argsStr = typeof args === "string"
    ? args
    : JSON.stringify(args === undefined ? {} : args);
  let safeArgs = argsStr;
  try {
    const p = JSON.parse(argsStr);
    if (!p || typeof p !== "object" || Array.isArray(p)) safeArgs = JSON.stringify({ value: p });
  } catch {
    safeArgs = JSON.stringify({ value: argsStr });
  }
  return {
    id: deterministicCallId(index, String(name || ""), safeArgs),
    index,
    type: "function",
    function: { name: String(name || ""), arguments: safeArgs },
  };
}

function parseXmlParams(body) {
  const args = {};
  const re = /<parameter\s*(?:=\s*([^>\s]+)|name\s*=\s*["']([^"']+)["'])\s*>/g;
  const marks = [];
  let m;
  while ((m = re.exec(body))) marks.push({ key: (m[1] || m[2] || "").trim(), start: re.lastIndex, tagStart: m.index });
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].tagStart : body.length;
    let val = body.slice(marks[i].start, end);
    let prev;
    do {
      prev = val;
      val = val.replace(/(?:<\/parameter>|<\/function>|<\/invoke>|<\/tool_call>)\s*$/i, "");
    } while (val !== prev);
    val = val.replace(/^\r?\n/, "").replace(/\s+$/, "");
    if (marks[i].key) args[marks[i].key] = val;
  }
  return args;
}

function parseHermesCalls(raw) {
  const out = [];
  const re = /<function\s*(?:=\s*([^>\s]+)|name\s*=\s*["']([^"']+)["'])\s*>\s*([\s\S]*?)(?=<\/function>|(?=<function\s*(?:=|name\s*=))|$)/g;
  let m;
  while ((m = re.exec(raw))) out.push({ name: (m[1] || m[2] || "").trim(), args: parseXmlParams(m[3] || "") });
  return out.filter((c) => c.name);
}

function parseInvokeCalls(raw) {
  const out = [];
  const re = /<invoke\s+name\s*=\s*["']([^"']+)["']\s*>\s*([\s\S]*?)(?=<\/invoke>|(?=<invoke\s)|$)/g;
  let m;
  while ((m = re.exec(raw))) out.push({ name: m[1].trim(), args: parseXmlParams(m[2] || "") });
  return out.filter((c) => c.name);
}

function unwrapNested(c, depth = 0) {
  const WRAPPER = /^(tool_calls?|tools?|functions?|invoke|call|arguments|parameters)$/i;
  if (depth > 3 || !WRAPPER.test(c.name)) return c;
  const a = c.args;
  if (!a || typeof a !== "object" || Array.isArray(a)) return c;
  const nextName = a.name ?? a.tool_name ?? a.toolName ?? a.function ?? a.tool;
  if (typeof nextName !== "string" || !nextName.trim()) return c;
  let nextArgs = a.arguments ?? a.parameters ?? a.params ?? a.args ?? a.input ?? {};
  if (typeof nextArgs === "string") {
    try { nextArgs = JSON.parse(nextArgs); } catch { try { nextArgs = JSON.parse(repairJsonLoose(repairSingleQuotes(nextArgs))); } catch { /* 保持原样 */ } }
  }
  return unwrapNested({ name: nextName.trim(), args: nextArgs }, depth + 1);
}

export function parseJsonCalls(raw) {
  const tryParse = (s) => {
    if (!s) return null;
    const variants = [];
    const add = (x) => { if (x != null && x !== "" && !variants.includes(x)) variants.push(x); };
    const esc0 = repairInvalidEscapes(s);
    add(esc0);
    add(s);
    const sq = repairSmartQuotes(s);
    add(sq);
    const fw = repairFullWidth(sq);
    add(fw);
    const esc = repairInvalidEscapes(fw);
    add(esc);
    const loose = repairJsonLoose(esc);
    add(loose);
    add(repairUnescapedQuotes(loose));
    add(repairUnescapedQuotes(repairJsonLoose(s)));
    add(autoCloseJson(loose));
    add(repairInvalidEscapes(loose));
    add(repairOverEscapedQuotes(loose));
    add(repairUnquotedValue(loose));
    // 单引号字符串修复链（放在双引号变体之后，避免干扰标准双引号 JSON 内撇号）
    const single = repairJsonLoose(repairSingleQuotes(fw));
    add(single);
    add(repairSingleQuotes(loose));
    add(autoCloseJson(single));
    add(repairUnescapedQuotes(single));
    for (const v of variants) {
      try { return JSON.parse(v); } catch { /* 继续尝试 */ }
    }
    return null;
  };
  const toCalls = (obj) => {
    if (!obj || typeof obj !== "object") return [];
    const list = Array.isArray(obj) ? obj : Array.isArray(obj.tool_calls) ? obj.tool_calls : [obj];
    const out = [];
    for (const it of list) {
      if (!it || typeof it !== "object") continue;
      const name = it?.name ?? it?.function?.name ?? it?.tool_name;
      if (!name || typeof name !== "string") continue;
      let args = it.arguments ?? it.function?.arguments ?? it.parameters ?? it.args ?? {};
      if (typeof args === "string") { const p = tryParse(args); if (p) args = p; }
      out.push(unwrapNested({ name: name.trim(), args }));
    }
    return out;
  };
  const obj = tryParse(raw);
  if (obj) return toCalls(obj);
  // 区域扫描：找块内每个顶层平衡 JSON 片段（覆盖多调用挤一块、块内嵌套 <tool_call> 等真实形态）
  const calls = [];
  let i = raw.indexOf("{");
  while (i >= 0) {
    const end = scanBalancedJson(raw, i);
    if (end < 0) {
      const tail = raw.slice(i);
      const closed = autoCloseJson(repairInvalidEscapes(repairSingleQuotes(repairSmartQuotes(tail))));
      const objs = closed ? tryParse(closed) : null;
      if (objs) calls.push(...toCalls(objs));
      // 注意：不再为未闭合尾部伪造空参数 {}，交由上层生成明确截断降级说明
      break;
    }
    const regionObj = tryParse(raw.slice(i, end));
    if (regionObj) calls.push(...toCalls(regionObj));
    i = raw.indexOf("{", end);
  }
  return calls;
}

function parseParameterWrapperCalls(raw) {
  const pairs = [];
  const re = /<parameter\s*(?:=\s*([^>\s]+)|name\s*=\s*["']([^"']+)["'])\s*>([\s\S]*?)<\/parameter>/g;
  let m;
  while ((m = re.exec(raw))) pairs.push({ key: (m[1] || m[2] || "").trim(), val: m[3] ?? "" });
  const out = [];
  for (let i = 0; i + 1 < pairs.length; i++) {
    const a = pairs[i], b = pairs[i + 1];
    if (a.val.trim() || b.key.toLowerCase() !== "arguments") continue;
    let args = null;
    try { args = JSON.parse(b.val); }
    catch { try { args = JSON.parse(repairJsonLoose(repairInvalidEscapes(repairSingleQuotes(b.val)))); } catch { continue; } }
    if (args && typeof args === "object" && !Array.isArray(args) && Object.keys(args).length) {
      out.push({ name: a.key, args });
    }
  }
  return out;
}

/** 块内容 → tool_call 数组（index 从传入起始值连续递增） */
export function parseToolCallBlock(inner, index = 0) {
  const raw = String(inner || "").trim().replace(/^```[a-z]*\s*/i, "").replace(/\s*```$/, "").trim();
  if (!raw) return [];
  for (const group of [parseHermesCalls(raw), parseInvokeCalls(raw), parseParameterWrapperCalls(raw), parseJsonCalls(raw)]) {
    if (group.length) {
      const out = [];
      for (const c of group) {
        // 确保 arguments 是合法 JSON 对象字符串
        let args = c.args;
        if (typeof args === "string") {
          try { args = JSON.parse(args); } catch { args = { value: args }; }
        }
        if (!args || typeof args !== "object" || Array.isArray(args)) args = args === undefined ? {} : { value: args };
        out.push(mkToolCall(c.name, args, index + out.length));
      }
      return out;
    }
  }
  return [];
}

export function looksLikeProtocol(s) {
  return /<function\s*=|<\/function>|<parameter\s*=|<\/parameter>|<invoke\s|"arguments"\s*:|'arguments'\s*:/.test(String(s || ""));
}

/** 截断/格式错误提示文案（绝不伪造空参数 {} 工具调用；返回 text 供正文降级展示） */
export function toolCallFailure(inner, { closed = false, captureDir = undefined } = {}) {
  const s = String(inner || "");
  const dirs = captureDir === null
    ? [process.env.LINGXI_CAPTURE_DIR].filter(Boolean)
    : [captureDir || process.env.LINGXI_CAPTURE_DIR || DEFAULT_CAPTURE_DIR].filter(Boolean);
  for (const dir of dirs) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `failed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`), s);
      const old = fs.readdirSync(dir).filter((f) => /^failed-\d+.*\.txt$/.test(f)).sort().slice(0, -20);
      for (const f of old) { try { fs.unlinkSync(path.join(dir, f)); } catch { /* ignore */ } }
      break;
    } catch { /* 忽略留档失败 */ }
  }
  const name =
    (s.match(/<function\s*(?:=\s*|name\s*=\s*["'])([^"'>\s]+)/) || [])[1] ||
    (s.match(/<invoke\s+name\s*=\s*["']([^"']+)["']/) || [])[1] ||
    (s.match(/["“”']name["“”']\s*:\s*["“”']([^"“”'\s]+)["“”']/) || [])[1] || "";
  const who = name ? `（${name}）` : "";
  const text = closed
    ? `\n[网关] 工具调用格式不完整${who}：该块 ${s.length} 字符但参数无法解析为合法 JSON（常见原因：JSON 与 XML 标签混用、引号未转义）。参数未通过校验，本次未发起空参数调用，请修正格式后重新调用。\n`
    : `\n[网关] 工具调用被截断${who}：输出在 ${s.length} 字符处中断（未出现闭合标签），参数无法完整恢复。为避免携带残缺参数执行错误操作，本次未发起空参数调用，请缩小单次调用的参数体积（如分段写入大文件）后重新调用。\n`;
  return { name, text };
}

/* ---------------- 幻觉工具名映射与 Schema 参数适配 ---------------- */

export const TOKEN_SYNONYMS = {
  bash: "exec command cmd shell terminal",
  shell: "exec command cmd bash",
  terminal: "exec command cmd shell console",
  console: "exec command cmd terminal",
  run: "exec execute command",
  execute: "exec run command",
  command: "cmd exec",
  cmd: "command exec",
  script: "exec command",
  cat: "read",
  view: "read show open",
  open: "read show view",
  show: "read view",
  load: "read",
  create: "write save",
  save: "write create",
  store: "write save",
  patch: "edit replace modify",
  modify: "edit replace update",
  update: "edit replace modify",
  replace: "edit modify patch",
  find: "grep glob search",
  search: "grep glob find",
  list: "glob ls",
  ls: "glob list",
  glob: "find list ls",
  fetch: "fetch url http",
  url: "fetch http",
  http: "fetch url",
  internet: "web search",
  websearch: "web search internet",
  agent: "task subagent spawn",
  task: "agent subagent",
  subagent: "agent task spawn",
  spawn: "agent task",
  todo: "todo task plan",
  notebook: "notebookedit notebook",
};

const nameTokens = (s) =>
  String(s)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

export function aliasTarget(name, allowedTools = []) {
  const A = nameTokens(name);
  if (!A.length) return null;
  const scored = allowedTools.map((allowed) => {
    const B = new Set(nameTokens(allowed));
    let score = 0;
    for (const t of A) {
      if (B.has(t)) { score += 2; continue; }
      const syn = String(TOKEN_SYNONYMS[t] || "").split(" ").filter(Boolean);
      if (syn.some((s) => B.has(s))) score += 2;
    }
    return { allowed, score };
  });
  const max = Math.max(0, ...scored.map((s) => s.score));
  if (max < 2) return null;
  const winners = scored.filter((s) => s.score === max);
  if (winners.length !== 1) return null;
  return winners[0];
}

const ARG_KEY_FAMILIES = [
  ["command", "cmd", "commandline", "shellcommand", "shell_command", "terminalcommand", "terminal_command", "bashcommand", "bash_command", "script", "instruction", "cli"],
  ["path", "filepath", "file_path", "file", "filename", "location", "uri", "target", "dir", "directory"],
  ["content", "text", "data", "body", "source", "value", "input", "code", "payload", "newstring", "new_string", "replacement"],
  ["oldstring", "old_string", "oldtext", "old_text", "pattern", "query", "regex"],
  ["url", "link", "href", "address"],
  ["outputmode", "output_mode", "mode", "format"],
  ["limit", "count", "max", "topk", "top_k"],
  ["description", "desc", "message", "reason", "summary"],
  ["offset", "start", "begin", "from"],
  ["name", "toolname", "tool_name", "id", "key", "domain"],
];

const canonKey = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, "");

/** 按 JSON Schema 对单个值做安全类型强制转换（不做激进猜测、不破坏前导零 ID 与 enum） */
function coerceValueToSchema(val, schema) {
  if (!schema || typeof schema !== "object" || val === undefined || val === null) return val;
  if (Array.isArray(schema.enum) && schema.enum.length) {
    if (schema.enum.includes(val)) return val;
  }
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.includes("string")) {
    if (typeof val === "string") return val;
    if (typeof val === "number" || typeof val === "boolean") return String(val);
    return val;
  }
  if (typeof val === "string") {
    const t = val.trim();
    const primary = types[0];
    if ((primary === "boolean" || types.includes("boolean")) && /^(true|false)$/i.test(t)) {
      return t.toLowerCase() === "true";
    }
    if ((primary === "integer" || types.includes("integer")) && /^[+-]?(?:0|[1-9]\d*)$/.test(t)) {
      return parseInt(t, 10);
    }
    if ((primary === "number" || types.includes("number")) && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) {
      return Number(t);
    }
    if ((primary === "array" || types.includes("array")) && t.startsWith("[")) {
      try {
        const arr = JSON.parse(t);
        if (Array.isArray(arr)) return coerceArrayItems(arr, schema);
      } catch {
        try {
          const arr = JSON.parse(repairJsonLoose(repairSingleQuotes(t)));
          if (Array.isArray(arr)) return coerceArrayItems(arr, schema);
        } catch { /* 保持原值 */ }
      }
    }
    if ((primary === "object" || types.includes("object")) && t.startsWith("{")) {
      let obj = null;
      try {
        obj = JSON.parse(t);
      } catch {
        try { obj = JSON.parse(repairJsonLoose(repairSingleQuotes(t))); } catch { /* 保持原值 */ }
      }
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        return coerceValueToSchema(obj, { ...schema, type: "object" });
      }
    }
  }
  if (Array.isArray(val) && (types.includes("array") || schema.items)) {
    return coerceArrayItems(val, schema);
  }
  if (val && typeof val === "object" && !Array.isArray(val) && schema.properties && typeof schema.properties === "object") {
    const out = { ...val };
    let changed = false;
    for (const [k, subSchema] of Object.entries(schema.properties)) {
      if (k in out) {
        const cv = coerceValueToSchema(out[k], subSchema);
        if (cv !== out[k]) { out[k] = cv; changed = true; }
      }
    }
    return changed ? out : val;
  }
  return val;
}

function coerceArrayItems(arr, schema) {
  if (!schema.items || typeof schema.items !== "object") return arr;
  return arr.map((item) => coerceValueToSchema(item, schema.items));
}

/**
 * 参数适配：
 *  1. 键名映射（幻觉键 → schema 键，required 补位）
 *  2. 值类型按目标 schema 强制转换（"true"→true、"42"→42、字符串化数组/对象还原）
 */
export function adaptCallArgsToSchema(argsValue, fnDef) {
  const params = fnDef?.parameters || fnDef?.input_schema || {};
  const props = params?.properties;
  const required = Array.isArray(params?.required) ? params.required : [];
  const result = { changed: false, arguments: null };
  if (!props || !Object.keys(props).length) return result;
  let args = argsValue;
  if (typeof args === "string") {
    try { args = JSON.parse(args); }
    catch { try { args = JSON.parse(repairJsonLoose(repairSingleQuotes(args))); } catch { return result; } }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return result;
  const canonProps = new Map(Object.keys(props).map((k) => [canonKey(k), k]));
  const out = {};
  const leftovers = [];
  for (const [k, v] of Object.entries(args)) {
    const targetKey = (k in props) ? k : null;
    if (targetKey) {
      const cv = coerceValueToSchema(v, props[targetKey]);
      out[targetKey] = cv;
      if (cv !== v) result.changed = true;
      continue;
    }
    const direct = canonProps.get(canonKey(k));
    if (direct) { out[direct] = coerceValueToSchema(v, props[direct]); result.changed = true; continue; }
    const fam = ARG_KEY_FAMILIES.find((f) => f.some((x) => canonKey(x) === canonKey(k)));
    const hit = fam && Object.keys(props).find((p) => fam.some((x) => canonKey(x) === canonKey(p)));
    if (hit) { out[hit] = coerceValueToSchema(v, props[hit]); result.changed = true; continue; }
    leftovers.push([k, v]);
  }
  for (const req of required) {
    if (req in out) continue;
    if (leftovers.length === 1) { const [k, v] = leftovers.shift(); out[req] = coerceValueToSchema(v, props[req]); result.changed = true; }
  }
  for (const [k, v] of leftovers) out[k] = v;
  const sameKeys = Object.keys(out).length === Object.keys(args).length && Object.keys(out).every((k) => k in args);
  if (!sameKeys) result.changed = true;
  if (result.changed) result.arguments = JSON.stringify(out);
  return result;
}

/** 唯一短后缀匹配（剥 tools__ 前缀与 mcp__srv__ 前缀后的短名）：仅当候选恰好 1 个时才允许命中 */
function uniqueShortSuffixMatch(inputShort, allowedTools) {
  const low = String(inputShort || "").toLowerCase();
  if (!low) return "";
  const hits = allowedTools.filter((t) => {
    const parts = t.split("__");
    const short = parts[parts.length - 1].toLowerCase();
    return t.toLowerCase().endsWith(low) || short === low;
  });
  return hits.length === 1 ? hits[0] : "";
}

/**
 * 工具名归一器：
 * 原样（仍做 Schema 类型适配）→ 前缀剥离（唯一精确/大小写命中）→ 语义别名 → 唯一短后缀。
 * 多个 MCP 工具共享短后缀时禁止模糊命中。
 */
export function createToolCallNormalizer(tools = [], { log } = {}) {
  const allowedTools = tools.map((t) => t?.function?.name || t?.name).filter((n) => typeof n === "string" && n);
  const allowedLower = new Map(allowedTools.map((n) => [n.toLowerCase(), n]));
  const schemaOf = (name) => tools.find((t) => (t?.function?.name || t?.name) === name)?.function ?? null;
  const applyArgsAdapt = (call, matched) => {
    const fn = call.function;
    const adapted = adaptCallArgsToSchema(fn.arguments, schemaOf(matched));
    if (adapted.arguments != null) fn.arguments = adapted.arguments;
    return adapted;
  };
  const normalize = (call) => {
    if (!call) return null;
    const fn = call.function || (call.function = {});
    if (call.name && !fn.name) fn.name = call.name;
    let name = String(fn.name || "").trim();
    if (!name) return null;
    if (!allowedTools.length) {
      try {
        const p = JSON.parse(typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}));
        fn.arguments = JSON.stringify(p && typeof p === "object" ? p : {});
      } catch { fn.arguments = "{}"; }
      fn.name = name;
      return call;
    }
    if (allowedTools.includes(name)) {
      applyArgsAdapt(call, name);
      return call;
    }
    let matched = "";
    const candidates = [
      name.replace(/^(?:tools?|functions?)__/i, ""),
      name.split(/[.:/]/).pop(),
      name.replace(/^(?:tools?|functions?)[._-]/i, ""),
      name.replace(/^[\w.-]+?__/, ""),
    ];
    for (const c of candidates) {
      if (!c) continue;
      if (allowedTools.includes(c)) {
        // 精确匹配（如 mcp__srv_alpha__search）直接命中；短名若需精确匹配也唯一（清单名本身不重复）
        matched = c;
        break;
      }
      const hit = allowedLower.get(c.toLowerCase());
      if (hit) { matched = hit; break; }
    }
    if (!matched) {
      const alias = aliasTarget(name, allowedTools);
      if (alias) matched = alias.allowed;
    }
    if (!matched) {
      // 短后缀兜底（如模型省略了 mcp__srv__ 前缀写出短名，或写了带点后缀名）→ 必须唯一
      matched = uniqueShortSuffixMatch(name, allowedTools) || uniqueShortSuffixMatch(name.split(/[.:/]/).pop(), allowedTools);
    }
    if (matched) {
      const beforeArgs = fn.arguments;
      const adapted = applyArgsAdapt(call, matched);
      log?.(`[tools] 工具名归一: ${name} → ${matched}${adapted.changed || fn.arguments !== beforeArgs ? "（参数已适配）" : ""}`);
      fn.name = matched;
      return call;
    }
    // 未命中也要保证 arguments 是合法 JSON 对象字符串
    try {
      const p = JSON.parse(typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}));
      fn.arguments = JSON.stringify(p && typeof p === "object" && !Array.isArray(p) ? p : {});
    } catch { fn.arguments = "{}"; }
    return call;
  };
  return { normalize, allowedTools };
}

/* ---------------- <tool_call> 流式提取器 ---------------- */

const TAG_PREFIXES = [TC_OPEN, TC_CLOSE, TR_OPEN, TR_CLOSE];

export class ToolCallExtractor {
  /**
   * @param {string[]|null} allowedNames 本次请求提供的工具名（裸 JSON 识别需要）
   * @param {(name:string)=>boolean} [canAlias] 幻觉工具名是否可被语义别名兜住
   * @param {{captureDir?: string|null, maxBlockChars?: number}} [opts]
   */
  constructor(allowedNames = null, canAlias = null, opts = {}) {
    this.pend = "";
    this.inCall = false;
    this.inResp = false;
    this.nextIndex = 0;
    this.allowed = Array.isArray(allowedNames) && allowedNames.length ? allowedNames : null;
    this.canAlias = typeof canAlias === "function" ? canAlias : null;
    this.captureDir = opts.captureDir;
    this.maxBlockChars = opts.maxBlockChars || 65536;
    this._codeFence = false; // 正文 Markdown ``` 代码围栏状态：围栏内的 <tool_call> 示例一律按正文输出
    this._inContinuation = false;
    this._contMode = null; // null(观察中) | "replace" | "append"
    this._contHead = "";
    this._finished = false;
  }

  _nameOk(name) {
    if (!this.allowed) return false;
    const n = String(name || "").trim();
    if (!n) return false;
    if (this.allowed.some((a) => a === n || a.toLowerCase() === n.toLowerCase())) return true;
    // 短名仅在唯一候选时认可（MCP 同后缀消歧）
    const short = n.replace(/^(?:tools?|functions?)__/i, "").split(/[.:/]/).pop().replace(/^[\w.-]+?__/, "");
    const shortHits = this.allowed.filter((a) => {
      const as = a.split("__").pop();
      return as === short || as.toLowerCase() === short.toLowerCase() || a.toLowerCase() === short.toLowerCase();
    });
    if (shortHits.length === 1) return true;
    return !!(this.canAlias && this.canAlias(n));
  }

  feed(chunk) {
    if (!chunk) return [];
    if (this._finished) return [{ type: "text", text: String(chunk) }];
    this.pend += chunk;
    return this._drain(false);
  }

  /** tool-repair 续写专用入口：识别模型「重头输出完整块」（替换旧残片）还是「断点续写」（追加残片） */
  feedContinuation(chunk) {
    const s = String(chunk || "");
    if (!s) return [];
    if (!this.inCall) return this.feed(s);
    this._inContinuation = true;
    if (this._contMode === "replace") return this._feedInner(s);
    if (this._contMode === "append") {
      this.pend += s;
      return this._drain(false);
    }
    this._contHead += s;
    return this._decideContinuation(false);
  }

  /** 一轮修复结束（下一轮若再触发修复时重置续写模式观察器，保留已有 pend 状态） */
  endContinuationRound() {
    if (!this._inContinuation) return [];
    const events = this._decideContinuation(true);
    this._inContinuation = false;
    this._contMode = null;
    this._contHead = "";
    return events;
  }

  _decideContinuation(final) {
    const head = this._contHead;
    const trimmed = head.replace(/^\s+/, "");
    if (!trimmed && !final) return [];
    const OPEN = TC_OPEN;
    if (!final && trimmed.length < OPEN.length && OPEN.startsWith(trimmed)) return []; // 还是 <tool_call> 前缀的一部分，继续观察

    const isBareRestart = /^\{\s*["“”']?(?:name|tool_name)/.test(trimmed);
    const isTagRestart = trimmed.startsWith(OPEN) || (trimmed.startsWith("```") && /```\s*<tool_call>/.test(trimmed.slice(0, 32)));

    this._contHead = "";
    if (isTagRestart || isBareRestart) {
      // 模型从头重发完整调用：丢弃旧半截残片，切回普通解析状态整体接收新块
      this._contMode = "replace";
      this.pend = "";
      this.inCall = false;
      return this._feedInner(head);
    }
    // 断点续写：拼回旧残片继续解析
    this._contMode = "append";
    this.pend += head;
    return this._drain(false);
  }

  _feedInner(s) {
    if (!s) return [];
    this.pend += s;
    return this._drain(false);
  }

  /** 判断紧跟在 <tool_call> 后面的内容是否像协议载荷；返回 'proto' | 'prose' | 'wait' */
  _classifyAfterOpen(after, final) {
    // 若紧跟 ``` 围栏前缀（部分前缀也算），先剥围栏再判断
    const fencePrefixes = ["`", "```", "```json", "```xml", "```\n"];
    void fencePrefixes;
    const wsStripped = after.replace(/^[ \t\r\n]+/, "");
    if (!wsStripped) return final ? "prose" : "wait";

    // 单个反引号紧跟 = Markdown 行内代码 `` `<tool_call>` `` 的收尾反引号 → 明确是正文
    if (wsStripped[0] === "`") {
      if (wsStripped.startsWith("```")) {
        // 代码围栏：若围栏是 ```json 之类，剥掉围栏再看 JSON
        const m = /^```[a-zA-Z]*\s*\n?/.exec(wsStripped);
        if (m) return this._classifyAfterOpen(wsStripped.slice(m[0].length), final);
        return final ? "prose" : "wait";
      }
      return "prose";
    }

    const c = wsStripped[0];
    if (c === "{" || c === "[") return "proto";
    if (c === "<") {
      const rest = wsStripped;
      const knownXml = ["<function", "<invoke", "<parameter", TC_CLOSE, "<!"];
      for (const k of knownXml) {
        if (rest.startsWith(k)) return "proto";
        if (k.startsWith(rest) && !final) return "wait";
      }
      // 以 < 开头但既不是已知工具 XML 标签也不是闭合标签（如 <div> 正文或散文 <xxx）→ 散文
      return "prose";
    }
    // 其它字符（如中文“是”“其实”、英文句子 The tool…）→ 散文
    return "prose";
  }

  _drain(final = false) {
    const events = [];
    let guard = 0;
    while (guard++ < 2000) {
      if (this.inResp) {
        const j = this.pend.indexOf(TR_CLOSE);
        if (j >= 0) {
          this.pend = this.pend.slice(j + TR_CLOSE.length);
          this.inResp = false;
          continue;
        }
        if (final || this.pend.length > this.maxBlockChars) {
          this.pend = ""; this.inResp = false;
          return events;
        }
        return events;
      }

      if (!this.inCall) {
        // 计算候选标签位置（跳过 Markdown ``` 代码围栏内的 <tool_call> 示例）
        let iTC = -1;
        if (this.pend.includes(TC_OPEN)) {
          let pos = 0;
          let fenceOpen = this._codeFence;
          // 逐段扫描 ``` 围栏与 <tool_call> 的先后顺序
          const segments = [];
          let cur = 0;
          while (cur < this.pend.length) {
            const fIdx = this.pend.indexOf("```", cur);
            const tIdx = this.pend.indexOf(TC_OPEN, cur);
            if (fIdx < 0 && tIdx < 0) break;
            if (fIdx >= 0 && (tIdx < 0 || fIdx < tIdx)) {
              fenceOpen = !fenceOpen;
              cur = fIdx + 3;
            } else {
              if (!fenceOpen) { iTC = tIdx; break; }
              cur = tIdx + TC_OPEN.length;
            }
          }
          void pos; void segments;
          if (iTC < 0 && !this._codeFence) {
            // 如果没有未闭合围栏干扰（普通情况快速路径）
            const firstT = this.pend.indexOf(TC_OPEN);
            if (firstT >= 0) {
              const beforeT = this.pend.slice(0, firstT);
              const fencesBefore = (beforeT.match(/```/g) || []).length;
              if (fencesBefore % 2 === 0) iTC = firstT;
            }
          }
        }
        const iTR = this.pend.indexOf(TR_OPEN);

        // 裸 JSON 出现在开标签之前（模型多调用漏包裹或嵌套开标签）
        if (iTC > 0 && this.allowed) {
          const before = this.pend.slice(0, iTC);
          if (BARE_JSON_RE.test(before)) {
            const bare = this._tryBareJson(final, { boundary: iTC });
            if (bare && bare.wait) {
              const bm = this._bareStartMatch(before);
              const textBefore = (bm ? before.slice(0, bm.index) : before).replace(STRAY_CLOSE_RE, "");
              if (textBefore) events.push({ type: "text", text: textBefore });
              this.pend = (bm ? before.slice(bm.index) : before) + this.pend.slice(iTC);
              return events;
            }
            if (bare) {
              for (const e of bare.events) events.push(e);
              this.pend = this.pend.slice(bare.consumed);
              continue;
            }
          }
        }

        if (iTR >= 0 && (iTC < 0 || iTR < iTC)) {
          const before = this.pend.slice(0, iTR).replace(STRAY_CLOSE_RE, "");
          if (before) { this._trackFence(before); events.push({ type: "text", text: before }); }
          this.pend = this.pend.slice(iTR + TR_OPEN.length);
          this.inResp = true;
          continue;
        }

        if (iTC >= 0) {
          const after = this.pend.slice(iTC + TC_OPEN.length);
          const cls = this._classifyAfterOpen(after, final);
          if (cls === "wait") {
            // 标签内容还不足以判断是工具块还是散文：暂存标签（最多等到 64 字符或闭合标签），前面正文先出
            if (!final && after.length < 64 && !after.includes(TC_CLOSE) && !after.includes("\n")) {
              const before = this.pend.slice(0, iTC).replace(STRAY_CLOSE_RE, "");
              if (before) { this._trackFence(before); events.push({ type: "text", text: before }); }
              this.pend = this.pend.slice(iTC);
              return events;
            }
            // 已有换行但仍无内容（final=false）：同样先暂存，避免 step 差异
            if (!final && after.length < 64 && !after.includes(TC_CLOSE)) {
              const before = this.pend.slice(0, iTC).replace(STRAY_CLOSE_RE, "");
              if (before) { this._trackFence(before); events.push({ type: "text", text: before }); }
              this.pend = this.pend.slice(iTC);
              return events;
            }
          }
          if (cls === "prose") {
            // 孤立/散文中的 <tool_call>：标签本身作为普通正文输出，不回丢任何字符，继续往后扫
            const upto = iTC + TC_OPEN.length;
            const textPart = this.pend.slice(0, upto).replace(STRAY_CLOSE_RE, "");
            if (textPart) { this._trackFence(textPart); events.push({ type: "text", text: textPart }); }
            this.pend = this.pend.slice(upto);
            continue;
          }
          // 真正的工具调用块
          const before = this.pend.slice(0, iTC).replace(STRAY_CLOSE_RE, "");
          if (before) { this._trackFence(before); events.push({ type: "text", text: before }); }
          this.pend = after;
          this.inCall = true;
          continue;
        }

        // 裸 JSON 检测
        if (this.allowed) {
          const bare = this._tryBareJson(final);
          if (bare && bare.wait) {
            const bm = this._bareStartMatch(this.pend);
            const start = bm ? bm.index : 0;
            const before = this.pend.slice(0, start).replace(STRAY_CLOSE_RE, "");
            if (before) { this._trackFence(before); events.push({ type: "text", text: before }); }
            this.pend = this.pend.slice(start);
            return events;
          }
          if (bare) {
            for (const e of bare.events) events.push(e);
            this.pend = this.pend.slice(bare.consumed);
            continue;
          }
        }

        // 无完整开标签：保留所有潜在标签前缀尾缓冲 + 潜在裸 JSON 起始花括号
        let keep = final ? 0 : Math.max(0, ...TAG_PREFIXES.map((tag) => tagOverlap(this.pend, tag)));
        if (!final && this.allowed) {
          const lb = this.pend.lastIndexOf("{");
          if (lb >= 0 && this.pend.length - lb <= 32) {
            const afterBrace = this.pend.slice(lb + 1);
            if (couldBeBareKeyPrefix(afterBrace)) keep = Math.max(keep, this.pend.length - lb);
          }
        }
        // 若尾部保留区里含 ``` 且未包含在保留区外，同步围栏计数
        let body = this.pend.slice(0, this.pend.length - keep);
        // 去掉被 STRAY_CLOSE_RE 吞掉的孤立闭合标签时，注意不要破坏后续扫描
        const cleaned = body.replace(STRAY_CLOSE_RE, "");
        if (cleaned) { this._trackFence(cleaned); events.push({ type: "text", text: cleaned }); }
        this.pend = this.pend.slice(this.pend.length - keep);
        return events;
      }

      // inCall === true：在 JSON 字符串字面量之外寻找 </tool_call>
      const j = indexOfOutsideStrings(this.pend, TC_CLOSE, 0);
      if (j >= 0) {
        const inner = this.pend.slice(0, j);
        this.pend = this.pend.slice(j + TC_CLOSE.length);
        this.inCall = false;
        this._resetCont();
        events.push(...this._emitInner(inner, { closed: true }));
        continue;
      }

      // 防失控保护：超长未闭合协议块按截断降级（只给提示文本，绝不伪造 {}）
      if (this.pend.length > this.maxBlockChars) {
        events.push(...this._emitInner(this.pend, { closed: false, overflow: true }));
        this.pend = "";
        this.inCall = false;
        this._resetCont();
        continue;
      }
      if (final) return events; // 留给 finishStreaming/flush 统一收尾
      return events;
    }
    return events;
  }

  _resetCont() {
    this._contMode = null;
    this._contHead = "";
    this._inContinuation = false;
  }

  _trackFence(text) {
    const cnt = (text.match(/```/g) || []).length;
    if (cnt % 2 === 1) this._codeFence = !this._codeFence;
  }

  _bareStartMatch(s) {
    const m = BARE_JSON_RE.exec(s);
    if (m) return { index: m.index };
    // 宽松起始（如 {" 后面键名未完整）：找最早的候选 {
    const idx = s.indexOf("{");
    return idx >= 0 && couldBeBareKeyPrefix(s.slice(idx + 1)) ? { index: idx } : null;
  }

  _emitInner(inner, { closed, overflow = false }) {
    const events = [];
    if (!inner.trim()) return events;
    const calls = parseToolCallBlock(inner, this.nextIndex);
    if (calls.length) {
      for (const c of calls) {
        c.index = this.nextIndex++;
        c.id = deterministicCallId(c.index, c.function.name, c.function.arguments);
        events.push({ type: "tool_call", call: c });
      }
      return events;
    }
    const proto = looksLikeProtocol(inner) || /["“”']?(?:name|arguments)["“”']?\s*:/.test(inner);
    if (proto) {
      const fail = toolCallFailure(inner, { closed: closed && !overflow, captureDir: this.captureDir });
      events.push({ type: "text", text: fail.text });
    } else {
      // 非协议正文：完整回退原文（含外层标签，保持信息无损）
      events.push({ type: "text", text: closed ? TC_OPEN + inner + TC_CLOSE : TC_OPEN + inner });
    }
    return events;
  }

  _tryBareJson(final, { boundary = -1 } = {}) {
    if (!this.allowed) return null;
    const scope = boundary >= 0 ? this.pend.slice(0, boundary) : this.pend;
    const m = BARE_JSON_RE.exec(scope);
    if (!m) return null;
    const start = m.index;
    const end = scanBalancedJson(scope, start);
    const events = [];
    const before = scope.slice(0, start).replace(/```(?:json)?\s*$/i, "");
    if (end < 0) {
      if (!final && scope.length - start <= this.maxBlockChars) {
        return { events: (before ? [{ type: "text", text: before }] : []), consumed: start, wait: true };
      }
      // final 或超长仍未闭合：尝试补全；失败则不伪造 {}，给明确截断说明
      const tailRaw = this.pend.slice(start, boundary >= 0 ? boundary : undefined);
      const fixed = parseToolCallBlock(tailRaw, this.nextIndex);
      if (before) events.push({ type: "text", text: before });
      const candidateCalls = fixed.filter((c) => this._nameOk(c.function.name));
      if (candidateCalls.length && candidateCalls.length === fixed.length) {
        for (const c of candidateCalls) { c.index = this.nextIndex++; events.push({ type: "tool_call", call: c }); }
      } else {
        const fail = toolCallFailure(tailRaw, { closed: false, captureDir: this.captureDir });
        events.push({ type: "text", text: fail.text });
      }
      return { events, consumed: boundary >= 0 ? boundary : this.pend.length, wait: false };
    }
    const candidate = scope.slice(start, end);
    const calls = parseToolCallBlock(candidate, this.nextIndex);
    if (calls.length && calls.every((c) => this._nameOk(c.function.name))) {
      if (before) events.push({ type: "text", text: before });
      for (const c of calls) { c.index = this.nextIndex++; events.push({ type: "tool_call", call: c }); }
      let consumed = end;
      const rest = scope.slice(end);
      const mFence = /^\s*```/.exec(rest);
      if (mFence) consumed += mFence[0].length;
      return { events, consumed, wait: false };
    }
    if (!calls.length) {
      // 裸 JSON 起始命中但解析失败：仅当名字在清单内才视为协议失败提示（不泄漏原始坏 JSON、不伪造 {}）
      const nm = (candidate.match(/["“”']name["“”']\s*:\s*["“”']([^"“”'\s}]+)["“”']/) || [])[1];
      if (nm && this._nameOk(nm)) {
        if (before) events.push({ type: "text", text: before });
        const fail = toolCallFailure(candidate, { closed: true, captureDir: this.captureDir });
        events.push({ type: "text", text: fail.text });
        return { events, consumed: end, wait: false };
      }
    }
    // 不像工具调用（如正文里的示例 JSON）→ 原样当正文吐出
    if (before) events.push({ type: "text", text: before });
    events.push({ type: "text", text: candidate });
    return { events, consumed: end, wait: false };
  }

  /** 终态冲刷（标准 OpenAI 语义命名 finishStreaming；保留 flush 别名兼容旧调用） */
  finishStreaming() {
    if (this._finished) return [];
    this._finished = true;
    const events = [];
    if (this._inContinuation) {
      events.push(...this.endContinuationRound());
    }
    events.push(...this._drain(true));
    if (this.inCall) {
      events.push(...this._emitInner(this.pend, { closed: false }));
      this.pend = "";
      this.inCall = false;
    } else if (this.inResp) {
      this.pend = "";
      this.inResp = false;
    } else if (this.pend) {
      const cleaned = this.pend.replace(STRAY_CLOSE_RE, "");
      if (cleaned) events.push({ type: "text", text: cleaned });
      this.pend = "";
    }
    return events;
  }

  flush() { return this.finishStreaming(); }

  /**
   * 流结束时是否仍挂着未闭合且无法恢复的工具块（需要触发 tool-repair）。
   * 返回尾部片段供续写指令引用；null = 无需续写。
   */
  truncatedTail(max = 80) {
    const s = String(this.inCall ? this.pend : (this._inContinuation ? this._contHead : "")).trim();
    if (s.length < 8) return null;
    if (this.inCall) {
      // 普通散文已在 _classifyAfterOpen 阶段排除；此处只可能是协议残片
      if (parseToolCallBlock(this.pend, 0).length) return null; // 已能抢救出完整参数
      return s.slice(-max);
    }
    return null;
  }
}

/* ---------------- <thinking> 正文内思考拆分器（修复跨 chunk 闭合标签泄漏） ---------------- */

const THINK_TAGS = ["thinking", "thought", "reasoning"];
export class ThinkingSplitter {
  constructor() { this.buf = ""; this.inThink = false; this.tag = ""; this.unfinishedThinking = false; }
  feed(chunk) { this.buf += chunk; return this._drain(false); }
  flush() { const ev = this._drain(true); this.unfinishedThinking = this.inThink; this.buf = ""; this.inThink = false; this.tag = ""; return ev; }
  reset() { this.buf = ""; this.inThink = false; this.tag = ""; }
  _drain(final) {
    const events = [];
    let guard = 0;
    while (this.buf && guard++ < 2000) {
      if (!this.inThink) {
        let best = null;
        const low = this.buf.toLowerCase();
        for (const t of THINK_TAGS) {
          const i = low.indexOf(`<${t}>`);
          if (i >= 0 && (!best || i < best.i)) best = { i, t };
        }
        if (best) {
          const before = this.buf.slice(0, best.i);
          if (before) events.push({ type: "content", text: before });
          this.buf = this.buf.slice(best.i + best.t.length + 2);
          this.inThink = true; this.tag = best.t;
          continue;
        }
        const keep = final ? 0 : Math.max(0, ...THINK_TAGS.map((t) => tagOverlap(this.buf.toLowerCase(), `<${t}>`)));
        const body = this.buf.slice(0, this.buf.length - keep);
        if (body) events.push({ type: "content", text: body });
        this.buf = this.buf.slice(this.buf.length - keep);
        return events;
      }
      const close = `</${this.tag}>`;
      const i = this.buf.toLowerCase().indexOf(close);
      if (i >= 0) {
        const inner = this.buf.slice(0, i);
        if (inner) events.push({ type: "reasoning", text: inner });
        this.buf = this.buf.slice(i + close.length);
        this.inThink = false; this.tag = "";
        continue;
      }
      // 关键修复：非终态必须保留闭合标签的最长潜在前缀尾缓冲，不能把半截 </th 吐进 reasoning
      const keep = final ? 0 : tagOverlap(this.buf.toLowerCase(), close);
      const out = this.buf.slice(0, this.buf.length - keep);
      if (out) events.push({ type: "reasoning", text: out });
      this.buf = this.buf.slice(this.buf.length - keep);
      return events;
    }
    return events;
  }
}
