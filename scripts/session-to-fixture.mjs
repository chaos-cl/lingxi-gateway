#!/usr/bin/env node
/**
 * 真实会话日志 → 脱敏回归 Fixture 工具（零外部依赖）
 *
 * 用法：
 *   node scripts/session-to-fixture.mjs [--input <dir>] [--output <dir>] [--limit N]
 *
 * 默认输入目录查找顺序：
 *   1. --input 指定目录
 *   2. ./data/sessions
 *   3. ./gateway/data/sessions
 *   4. ~/Library/Application Support/灵犀网关/data/sessions（桌面版默认数据目录）
 *
 * 安全与体积原则：
 *   - 只保留回放必需的模型输出 rounds[].out / reasoning / finish 与工具名清单；
 *     绝不复制大体量用户输入 dialogue / prompt / 凭据文件。
 *   - 深度脱敏手机号、Cookie、sid、Token、Authorization、密钥、userId/userDomainId、
 *     fileId（映射为 fixture 内一致伪 ID）、邮箱、内网 IP 与本地用户目录。
 *   - 写出前做二次泄漏扫描，命中残留敏感模式立即报错退出，绝不落盘。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function parseArgs(argv) {
  const out = { input: "", output: path.join(REPO_ROOT, "tests", "fixtures"), limit: 6, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--input") out.input = argv[++i] || "";
    else if (a === "--output") out.output = argv[++i] || out.output;
    else if (a === "--limit") out.limit = Math.max(1, Number(argv[++i]) || 6);
    else throw new Error(`未知参数: ${a}`);
  }
  return out;
}

function resolveInputDir(explicit) {
  const candidates = explicit
    ? [path.resolve(explicit)]
    : [
        path.join(REPO_ROOT, "data", "sessions"),
        path.join(REPO_ROOT, "gateway", "data", "sessions"),
        path.join(os.homedir(), "Library", "Application Support", "灵犀网关", "data", "sessions"),
      ];
  for (const dir of candidates) {
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch { /* next */ }
  }
  throw new Error(`未找到会话目录（尝试过：${candidates.join("，")}），请用 --input 指定 data/sessions 目录`);
}

/** 单个 fixture 内的确定性伪 ID 映射（保证同一 fileId 在多处引用一致） */
function createIdMapper(prefix) {
  const map = new Map();
  return (raw) => {
    const k = String(raw);
    if (!map.has(k)) map.set(k, `${prefix}-${map.size + 1}`);
    return map.get(k);
  };
}

export function createSanitizer() {
  const fileIds = createIdMapper("file-fixture");
  const folderIds = createIdMapper("folder-fixture");
  const userIds = createIdMapper("user-fixture");

  return function sanitize(input) {
    if (typeof input !== "string" || !input) return input || "";
    let s = input;

    // 1. 认证头与常见 Token 串
    s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***");
    s = s.replace(/\bBasic\s+[A-Za-z0-9+/=]{6,}/gi, "Basic ***");
    s = s.replace(/\b(Cookie|Set-Cookie)(\s*:\s*)[^\r\n"']+/gi, "$1$2***");

    // 2. URL / 表单 / 文本键值中的敏感参数（如 sid=xxx、RMKEY=xxx、Os_SSo_Sid=xxx）
    s = s.replace(
      /\b(sid|cookie|token|access_token|refresh_token|authorization|password|passwd|secret|apikey|api_key|rmkey|os_sso_sid)\s*=\s*([^&;\s"'\])}]+)/gi,
      (_m, k) => `${k}=***`
    );

    // 3. JSON / JS 对象字面量中的敏感键值（兼容转义引号 \"key\":\"val\" 与普通 "key": "val"）
    const keyPat = "sid|cookie|token|authorization|password|passwd|secret|apiKey|api_key|accessToken|refreshToken";
    s = s.replace(
      new RegExp(`((?:\\\\)?"(?:${keyPat})"(?:\\\\)?\\s*:\\s*(?:\\\\)?")([^"\\\\]*?)(?:\\\\)?"`, "gi"),
      "$1***\""
    );
    s = s.replace(
      /('(?:sid|cookie|token|authorization|password|secret|apiKey|api_key)'\s*:\s*')[^']*(')/gi,
      "$1***$2"
    );

    // 4. 用户标识与文件 ID（伪 ID 映射，保留结构一致性）
    s = s.replace(
      /("userDomainId"\s*:\s*")([^"\\]+)"/g,
      (_m, pre, val) => `${pre}${userIds(val)}"`
    );
    s = s.replace(
      /\\"userDomainId\\"\s*:\s*\\"([^"\\]+?)\\"/g,
      (_m, val) => `\\"userDomainId\\":\\"${userIds(val)}\\"`
    );
    s = s.replace(
      /"((?:parent)?[fF]ileId)"\s*:\s*"([^"\\]{4,})"/g,
      (_m, k, val) => `"${k}":"${k === "parentFileId" ? folderIds(val) : fileIds(val)}"`
    );
    s = s.replace(
      /\\"((?:parent)?[fF]ileId)\\"\s*:\s*\\"([^"\\]+?)\\"/g,
      (_m, k, val) => `\\"${k}\\":\\"${k === "parentFileId" ? folderIds(val) : fileIds(val)}\\"`
    );
    s = s.replace(/\b(file-[a-zA-Z0-9_-]{6,}|F[a-zA-Z0-9]{15,})\b/g, (m) => fileIds(m));

    // 5. 手机号、邮箱、内网 IP
    s = s.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, "13800000000");
    s = s.replace(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, "user***@$1");
    s = s.replace(/\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, "10.0.0.1");
    s = s.replace(/\b192\.168\.\d{1,3}\.\d{1,3}\b/g, "192.168.0.1");
    s = s.replace(/\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/g, "172.16.0.1");

    // 6. 本机用户目录（macOS / Linux / Windows）
    s = s.replace(/\/Users\/[^/"\\\s]+/g, "/Users/fixture");
    s = s.replace(/\/home\/[^/"\\\s]+/g, "/home/fixture");
    s = s.replace(/([A-Za-z]:\\+Users\\+)[^\\"\s]+/g, "$1fixture");

    return s;
  };
}

/** 二次泄漏扫描：任何非占位敏感串残留都拒绝落盘 */
export function assertNoLeaks(text, label) {
  const checks = [
    { re: /(?<!\d)(?!13800000000)1[3-9]\d{9}(?!\d)/, name: "未脱敏手机号" },
    { re: /\b(?:RMKEY|Os_SSo_Sid)=[^*\s&;]{4,}/i, name: "Cookie 会话密钥" },
    { re: /\bBasic\s+(?!\*\*\*)[A-Za-z0-9+/=]{8,}/i, name: "Basic 凭据" },
    { re: /\bBearer\s+(?!\*\*\*)[A-Za-z0-9._~+/=-]{8,}/i, name: "Bearer Token" },
    { re: /"userDomainId"\s*:\s*"(?!user-fixture-|\*\*\*)[^"]+"/, name: "userDomainId" },
  ];
  for (const c of checks) {
    const m = c.re.exec(text);
    if (m) throw new Error(`脱敏泄漏检查未通过（${label}，命中${c.name}）：${m[0].slice(0, 24)}…`);
  }
}

/** 按场景特征给真实会话分类（用于多样化抽样） */
export function classifySession(j) {
  const rounds = Array.isArray(j.rounds) ? j.rounds : [];
  const allOut = rounds.map((r) => r.out || "").join("\n");
  const open = (allOut.match(/<tool_call>/g) || []).length;
  const close = (allOut.match(/<\/tool_call>/g) || []).length;
  const kinds = rounds.map((r) => String(r.kind || ""));
  if (rounds.length > 1 && kinds.some((k) => /repair|continuation|nudge/.test(k))) return "tool-repair-continuation";
  if (close > open && open > 0) return "extra-closing-tag";
  if (open >= 2) return "parallel-tool-calls";
  if (open === 1 && allOut.includes("\\")) return "escaped-args-tool-call";
  if (open === 1) return "single-tool-call";
  if (!allOut.includes("<tool_call>") && allOut.trim().length >= 20) return "plain-text-prose";
  if (rounds.length === 0) return "aborted-empty";
  return "short-prose";
}

export function sessionToFixture(j, sourceName, index) {
  const sanitize = createSanitizer();
  const roundsRaw = Array.isArray(j.rounds) ? j.rounds : [];
  const rounds = roundsRaw.map((r) => ({
    kind: sanitize(r.kind || "initial"),
    out: sanitize(r.out || ""),
    reasoning: sanitize(r.reasoning || ""),
    finishReason: sanitize(r.finish || "stop"),
    pieceSize: 13,
  }));
  const allOut = rounds.map((r) => r.out).join("\n");
  const seen = new Set();
  for (const n of j.toolNames || []) seen.add(String(n));
  for (const m of allOut.matchAll(/"name"\s*:\s*"([A-Za-z0-9_.-]+)"/g)) seen.add(m[1]);
  const toolNames = [...seen].slice(0, 32);

  const category = classifySession(j);
  const hasTools = toolNames.length > 0 && category !== "plain-text-prose" && category !== "short-prose" && category !== "aborted-empty";
  const fixture = {
    name: `真实会话-${category}-${String(index + 1).padStart(2, "0")}`,
    source: `desensitized-session:${sourceName}`,
    category,
    model: sanitize(j.model || "blian_qwen38_max"),
    think: false,
    tools: hasTools
      ? toolNames.map((name) => ({
          type: "function",
          function: {
            name,
            description: "脱敏回放工具定义（参数按对象透传校验）",
            parameters: { type: "object", properties: {}, additionalProperties: true },
          },
        }))
      : [],
    rounds: rounds.length ? rounds : [{ kind: "initial", out: "会话未产生输出（请求被取消）。", reasoning: "", finishReason: "stop", pieceSize: 13 }],
    expect: {
      forbidContentSubstrings: ["</thinking>"],
      maxToolCalls: 16,
      category,
    },
  };
  assertNoLeaks(JSON.stringify(fixture), fixture.name);
  return fixture;
}

export function generateFixtures({ input, output, limit = 6 } = {}) {
  const inDir = resolveInputDir(input);
  fs.mkdirSync(output, { recursive: true });
  const files = fs.readdirSync(inDir).filter((f) => f.endsWith(".json")).sort();
  const buckets = new Map();
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(inDir, f), "utf8")); } catch { continue; }
    const cat = classifySession(j);
    if (!buckets.has(cat)) buckets.set(cat, []);
    buckets.get(cat).push({ f, j });
  }
  // 优先每类取一个代表（排除 aborted-empty 无输出样本），再补足 limit
  const picked = [];
  const used = new Set();
  for (const [cat, list] of buckets) {
    if (cat === "aborted-empty") continue;
    if (picked.length >= limit) break;
    const item = list[0];
    picked.push(item);
    used.add(item.f);
  }
  for (const f of files) {
    if (picked.length >= limit) break;
    if (used.has(f)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(inDir, f), "utf8"));
      if (!Array.isArray(j.rounds) || !j.rounds.length) continue;
      picked.push({ f, j });
      used.add(f);
    } catch { /* skip */ }
  }

  const written = [];
  picked.forEach(({ f, j }, idx) => {
    const fixture = sessionToFixture(j, f, idx);
    // 文件名仅使用安全的 ASCII 分类名与序号，防止不同类别重名覆盖
    const outName = `session-${String(idx + 1).padStart(2, "0")}-${fixture.category}.json`;
    fs.writeFileSync(path.join(output, outName), JSON.stringify(fixture, null, 2) + "\n", { mode: 0o644 });
    written.push(path.join(output, outName));
  });
  return { inDir, written };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log("用法: node scripts/session-to-fixture.mjs [--input <dir>] [--output <dir>] [--limit N]\n默认读取 data/sessions 或桌面端会话目录，脱敏后输出到 tests/fixtures/session-*.json");
      process.exit(0);
    }
    const { inDir, written } = generateFixtures(opts);
    console.log(`输入目录: ${inDir}`);
    console.log(`已生成 ${written.length} 份脱敏回放 Fixture：`);
    for (const w of written) console.log(`  - ${path.relative(process.cwd(), w)}`);
  } catch (e) {
    console.error(`生成失败: ${e.message}`);
    process.exit(1);
  }
}
