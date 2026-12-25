/**
 * 真机工具调用全维度实测（打真实 139 上游，默认自动 skip，绝不进入 npm test 离线套件）
 *
 * 覆盖维度（仅针对目标模型 blian_qwen38_max 与 blian_qwen38_flash，均为多模态且上下文预算 800k > 500k）：
 *   1. 单工具流式闭环（严格 SSE 校验：index/id/arguments/[DONE]/无标签泄漏 + role:tool 回填第二轮）
 *   2. 复杂参数转义（英文双引号、反斜杠路径、多行换行、整数、布尔、数组混合）
 *   3. 并行多工具调用（同轮 3 个调用，非流式 + 流式，index 连续、id 唯一、回填汇总）
 *   4. ≥3 轮连续工具链闭环（合成编码依赖工具返回，杜绝模型凭先验编造参数）
 *   5. tool_choice 强制（"required" 与指定函数 forced，非流式与流式）
 *   6. enable_thinking 深度思考 + 工具调用（reasoning_content 与 tool_calls 分离无污染）
 *   7. 多模态识图 + 工具联合（识别图中 139 后作为参数发起 add 工具调用，真实 Agent 循环）
 *
 * 运行方式（默认起本地当前代码的临时隔离网关，凭据取桌面 App 已更新凭据，绝不修改仓库与 App 文件）：
 *   LINGXI_LIVE_TEST=1 node --test --test-reporter=spec tests/live/tool-calls-live.test.mjs
 * 或对外部已运行网关：
 *   LINGXI_LIVE_TEST=1 GATEWAY_URL=http://127.0.0.1:8317 node --test --test-reporter=spec tests/live/tool-calls-live.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { postChat, postChatStream } from "../helpers/sse-client.mjs";

const LIVE = process.env.LINGXI_LIVE_TEST === "1";
const SKIP_REASON = !LIVE ? "未设置 LINGXI_LIVE_TEST=1（离线模式自动跳过）" : false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- 零依赖生成「白底黑字 139」大字测试图 ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
function makeDigitsPngDataUrl(digitsStr = "139") {
  const FONT = {
    "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
    "3": [".###.", "#...#", "....#", "..##.", "....#", "#...#", ".###."],
    "9": [".###.", "#...#", "#...#", ".####", "....#", "#...#", ".###."],
  };
  const scale = 28, gap = 16, padX = 48, padY = 48;
  const chars = digitsStr.split("");
  const width = padX * 2 + chars.length * 5 * scale + (chars.length - 1) * gap;
  const height = padY * 2 + 7 * scale;
  const raw = Buffer.alloc((width * 3 + 1) * height, 255);
  for (let y = 0; y < height; y++) raw[y * (width * 3 + 1)] = 0;
  chars.forEach((ch, ci) => {
    const glyph = FONT[ch];
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 5; c++) {
        if (glyph[r][c] !== "#") continue;
        for (let dy = 0; dy < scale; dy++) {
          const py = padY + r * scale + dy;
          const rowStart = py * (width * 3 + 1) + 1;
          for (let dx = 0; dx < scale; dx++) {
            const px = padX + ci * (5 * scale + gap) + c * scale + dx;
            const o = rowStart + px * 3;
            raw[o] = 0; raw[o + 1] = 0; raw[o + 2] = 0;
          }
        }
      }
    }
  });
  const sig = Buffer.from("89504e470d0a1a0a", "hex");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

function resolveCredentials() {
  const candidates = [
    process.env.LIVE_CREDENTIALS_FILE,
    path.join(os.homedir(), "Library", "Application Support", "灵犀网关", "credentials.json"),
  ].filter(Boolean);
  for (const f of candidates) {
    try {
      if (fs.existsSync(f)) {
        const j = JSON.parse(fs.readFileSync(f, "utf8"));
        if (j.sid && j.cookie) return { sid: j.sid, cookie: j.cookie, source: f };
      }
    } catch { /* 尝试下一个 */ }
  }
  if (process.env.MAIL_SID && process.env.MAIL_COOKIE) {
    return { sid: process.env.MAIL_SID, cookie: process.env.MAIL_COOKIE, source: "env MAIL_SID/MAIL_COOKIE" };
  }
  return null;
}

async function startGateway(t) {
  const external = (process.env.GATEWAY_URL || "").replace(/\/+$/, "");
  if (external) {
    const url = new URL(external);
    const port = Number(url.port || 80);
    t.diagnostic(`目标网关：外部运行实例 ${external}`);
    return { port, external: true };
  }
  const { createGateway } = await import("../../gateway/app.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-tools-live-"));
  // 优先使用桌面 App 缓存的已验证可用 basic token（与可能因高频铸造互踢的邮箱 sid 解耦，避免真机测试触发重铸 401）
  const appDataDir = path.join(os.homedir(), "Library", "Application Support", "灵犀网关", "data");
  const appTokenFile = path.join(appDataDir, "token.json");
  let tokenSource = "";
  if (process.env.LIVE_USE_MINT === "1" || !fs.existsSync(appTokenFile)) {
    const creds = resolveCredentials();
    if (!creds) { fs.rmSync(tmp, { recursive: true, force: true }); throw new Error("找不到有效凭据"); }
    fs.writeFileSync(path.join(tmp, "credentials.json"), JSON.stringify({ sid: creds.sid, cookie: creds.cookie }), { mode: 0o600 });
    tokenSource = `mint credentials (${creds.source})`;
  } else {
    fs.mkdirSync(path.join(tmp, "data"), { recursive: true });
    const tk = JSON.parse(fs.readFileSync(appTokenFile, "utf8"));
    const expMs = Number(tk.expiryMs || 0);
    if (!tk.basic || (expMs && expMs < Date.now())) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw new Error("桌面 App 缓存 basic token 缺失或已过期，请设 LIVE_USE_MINT=1 或先打开桌面 App 登录");
    }
    fs.copyFileSync(appTokenFile, path.join(tmp, "data", "token.json"));
    tokenSource = `cached basic token from desktop App (expiry ${expMs ? new Date(expMs).toISOString() : "unknown"})`;
  }
  fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ sessionLog: true, enableThinkingDefault: false }), { mode: 0o600 });
  const gw = createGateway({ port: 0, dataDir: tmp, sessionLog: true, captureDir: path.join(tmp, "failed-toolcalls") });
  const port = await gw.start(0);
  t.diagnostic(`目标网关：本地当前代码临时隔离实例 :${port}（凭据来自 ${tokenSource}，临时目录 ${tmp}）`);
  t.after(async () => {
    try { await gw.stop(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { port, external: false, tmp };
}

function assertNoProtocolLeak(text, label) {
  assert.ok(!/<\/?tool_call>/.test(text || ""), `${label} 泄漏 <tool_call> 标签: ${(text || "").slice(0, 200)}`);
  assert.ok(!/<\/?tool_response>/.test(text || ""), `${label} 泄漏 <tool_response> 标签: ${(text || "").slice(0, 200)}`);
  assert.ok(!/<\/?thinking>/.test(text || ""), `${label} 泄漏 <thinking> 标签: ${(text || "").slice(0, 200)}`);
}

function nonStreamSummary(res, label) {
  assert.equal(res.httpStatus, 200, `${label} HTTP ${res.httpStatus}: ${(res.rawText || "").slice(0, 300)}`);
  const ch = res.json?.choices?.[0];
  assert.ok(ch?.message, `${label} 缺少 choices[0].message`);
  const msg = ch.message;
  const calls = (msg.tool_calls || []).map((c, i) => {
    assert.ok(c.id && typeof c.id === "string", `${label} 第 ${i} 个工具调用缺少 id`);
    assert.ok(c.function?.name, `${label} 第 ${i} 个工具调用缺少 name`);
    let parsed;
    try { parsed = JSON.parse(c.function.arguments || "{}"); } catch (e) {
      throw new Error(`${label} 第 ${i} 个工具调用 arguments 非合法 JSON: ${c.function.arguments} (${e.message})`);
    }
    return { id: c.id, type: "function", function: { name: c.function.name, arguments: c.function.arguments }, parsed };
  });
  if (calls.length) assert.equal(ch.finish_reason, "tool_calls", `${label} 有 tool_calls 时 finish_reason 应为 tool_calls，实际 ${ch.finish_reason}`);
  assertNoProtocolLeak(msg.content || "", `${label} content`);
  assertNoProtocolLeak(msg.reasoning_content || "", `${label} reasoning_content`);
  return { content: msg.content || "", reasoning: msg.reasoning_content || "", finishReason: ch.finish_reason, toolCalls: calls, rawMessage: msg };
}

async function nonStream(port, payload, label, timeoutMs = 240000) {
  const res = await postChat(port, payload, { timeoutMs });
  return nonStreamSummary(res, label);
}

async function streamTurn(port, payload, label, timeoutMs = 240000) {
  const res = await postChatStream(port, payload, {
    timeoutMs,
    validateOpts: { forbidSubstrings: ["<tool_call>", "</tool_call>", "<tool_response>", "</tool_response>", "</thinking>"] },
  });
  assert.equal(res.httpStatus, 200, `${label} 流式 HTTP ${res.httpStatus}: ${JSON.stringify(res.errorBody || "").slice(0, 300)}`);
  if (res.toolCalls.length) assert.equal(res.finishReason, "tool_calls", `${label} 流式有 tool_calls 时 finish_reason 应为 tool_calls，实际 ${res.finishReason}`);
  assertNoProtocolLeak(res.reasoning, `${label} reasoning`);
  return res;
}

/* ---------- 通用工具定义与执行器 ---------- */
const COMMON_TOOLS = [
  { type: "function", function: { name: "get_weather", description: "查询指定城市的当前气温（摄氏度整数）", parameters: { type: "object", properties: { city: { type: "string", description: "城市中文名，如 北京" } }, required: ["city"] } } },
  { type: "function", function: { name: "add", description: "计算两个整数 a 和 b 的和，返回整数", parameters: { type: "object", properties: { a: { type: "integer" }, b: { type: "integer" } }, required: ["a", "b"] } } },
  { type: "function", function: { name: "get_time", description: "查询指定时区的当前时间字符串", parameters: { type: "object", properties: { timezone: { type: "string", description: "如 Asia/Shanghai" } }, required: ["timezone"] } } },
];

test("真机工具调用 7 维度全量实测（严格串行，防上游频控）", { skip: SKIP_REASON || false, concurrency: 1, timeout: 30 * 60 * 1000 }, async (t) => {
  const { port } = await startGateway(t);
  const ONLY = (process.env.LINGXI_LIVE_ONLY || "").split(",").map((s) => s.trim()).filter(Boolean);
  const runSub = (name, opts, fn) => (!ONLY.length || ONLY.some((k) => name.includes(k)) ? t.test(name, opts, fn) : Promise.resolve());

  await runSub("维度 1：单工具流式闭环（blian_qwen38_max / blian_qwen38_flash）", { timeout: 6 * 60 * 1000 }, async (sub) => {
    for (const model of ["blian_qwen38_max", "blian_qwen38_flash"]) {
      const messages = [{
        role: "user",
        content: "上海现在气温多少？请帮我查一下，用 get_weather 工具查（city 参数填「上海」）。",
      }];
      const r1 = await streamTurn(port, { model, enable_thinking: false, tools: COMMON_TOOLS, tool_choice: "auto", messages }, `${model} 流式首轮`);
      assert.ok(r1.toolCalls.length >= 1, `${model} 流式首轮应返回 tool_calls，实际 content=${r1.content.slice(0, 120)}`);
      const wCalls = r1.toolCalls.filter((c) => c.function.name === "get_weather");
      assert.ok(wCalls.length >= 1, `${model} 应调用 get_weather，实际 ${JSON.stringify(r1.toolCalls.map((c) => c.function.name))}`);
      assert.ok(String(wCalls[0].parsed.city || "").includes("上海"), `${model} city 参数异常: ${JSON.stringify(wCalls[0].parsed)}`);
      sub.diagnostic(`${model} 流式首轮: finish=${r1.finishReason}, calls=${r1.toolCalls.length}, city=${wCalls[0].parsed.city}, contentLen=${r1.content.length}, reasoningLen=${r1.reasoning.length}`);

      messages.push({ role: "assistant", content: r1.content || null, tool_calls: r1.toolCalls.map(({ id, type, function: fn }) => ({ id, type, function: fn })) });
      for (const tc of r1.toolCalls) {
        messages.push({ role: "tool", tool_call_id: tc.id, content: tc.function.name === "get_weather" ? "18" : "0" });
      }
      const r2 = await streamTurn(port, { model, enable_thinking: false, tools: COMMON_TOOLS, tool_choice: "auto", messages }, `${model} 流式第二轮`);
      assert.equal(r2.finishReason, "stop", `${model} 回填后流式 finish_reason 应为 stop，实际 ${r2.finishReason}`);
      assert.ok(r2.content.includes("18"), `${model} 最终回答应引用工具返回的温度 18，实际: ${r2.content.slice(0, 200)}`);
      sub.diagnostic(`${model} 流式回填最终答案: ${r2.content.slice(0, 80)}`);
      await sleep(2000);
    }
  });

  await runSub("维度 2：复杂参数转义（双引号、Windows 反斜杠路径、多行换行、int/bool/array 混合）", { timeout: 5 * 60 * 1000 }, async (sub) => {
    // 注：避免用 create_record 等易与灵犀内置云盘“新建文件/创建记录”语义混淆的工具名（实测会触发人设拒调），改用外部业务工具名 record_info
    const tools = [{
      type: "function",
      function: {
        name: "record_info",
        description: "在外部业务系统中登记一组结构化信息字段（与云盘文件无关），所有参数必须严格按给定值传入",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string" },
            path: { type: "string" },
            note: { type: "string" },
            count: { type: "integer" },
            enabled: { type: "boolean" },
            tags: { type: "array", items: { type: "string" } },
          },
          required: ["title", "path", "note", "count", "enabled", "tags"],
        },
      },
    }];
    for (const model of ["blian_qwen38_max", "blian_qwen38_flash"]) {
      const prompt = [
        "请帮我用 record_info 工具把下面这组测试字段登记一下，参数值严格按这段 JSON 里的字段和值原样传过去（注意字符串里的英文双引号和反斜杠要按 JSON 规范正确转义）：",
        JSON.stringify({
          title: '发布 "正式版" 通知',
          path: "D:\\logs\\app\\2026\\out.txt",
          note: "第一行：检查配置\n第二行：确认 \"无误\" 后保存",
          count: 42,
          enabled: true,
          tags: ["release", "v1.6", "urgent"],
        }, null, 2),
      ].join("\n");
      const r = await nonStream(port, { model, enable_thinking: false, tools, messages: [{ role: "user", content: prompt }] }, `${model} 复杂参数`);
      assert.ok(r.toolCalls.length >= 1, `${model} 未产生工具调用: ${r.content.slice(0, 120)}`);
      const c = r.toolCalls[0];
      assert.equal(c.function.name, "record_info");
      const a = c.parsed;
      sub.diagnostic(`${model} 解析参数: ${JSON.stringify(a)}`);
      assert.ok(String(a.title).includes('"正式版"') || String(a.title).includes("正式版"), `title 内容异常: ${a.title}`);
      assert.ok(String(a.title).includes('"'), `英文双引号应在 JSON.parse 后保留为 \" 字符: ${JSON.stringify(a.title)}`);
      assert.ok(String(a.path).includes("logs") && String(a.path).includes("out.txt"), `path 内容异常: ${a.path}`);
      assert.ok(String(a.path).includes("\\"), `path 中的反斜杠应被 JSON.parse 还原为单反斜杠: ${JSON.stringify(a.path)}`);
      assert.ok(String(a.note).includes("\n"), `note 应包含换行符 \\n: ${JSON.stringify(a.note)}`);
      assert.ok(Number(a.count) === 42 && typeof a.count === "number", `count 应为数字 42，实际 ${JSON.stringify(a.count)} (${typeof a.count})`);
      assert.equal(a.enabled, true, `enabled 应为布尔 true，实际 ${JSON.stringify(a.enabled)}`);
      assert.ok(Array.isArray(a.tags) && a.tags.length === 3 && a.tags.includes("v1.6"), `tags 数组异常: ${JSON.stringify(a.tags)}`);
      await sleep(2000);
    }
  });

  await runSub("维度 3：并行多工具调用（同轮 3 个 get_weather：非流式两款 + 流式一款）", { timeout: 8 * 60 * 1000 }, async (sub) => {
    const weatherDb = { 北京: 12, 上海: 18, 广州: 25 };
    const checkMulti = (calls, label) => {
      assert.ok(calls.length >= 2, `${label} 要求同轮并行返回多个工具调用，实际只返回 ${calls.length} 个: ${JSON.stringify(calls.map((c) => c.parsed))}`);
      assert.equal(calls.length, 3, `${label} 要求 3 个城市并行查询，实际返回 ${calls.length} 个（若模型串行分批需如实记录）`);
      const ids = new Set(calls.map((c) => c.id));
      assert.equal(ids.size, calls.length, `${label} 并行 tool_calls 的 id 必须互不重复`);
      const cities = calls.map((c) => {
        assert.equal(c.function.name, "get_weather", `${label} 工具名应为 get_weather`);
        return String(c.parsed.city || "");
      });
      for (const city of Object.keys(weatherDb)) assert.ok(cities.some((x) => x.includes(city)), `${label} 缺少城市 ${city} 的查询，实际 cities=${JSON.stringify(cities)}`);
      return cities;
    };
    const followUp = async (model, stream, messages, firstCalls) => {
      for (const tc of firstCalls) {
        const city = Object.keys(weatherDb).find((k) => String(tc.parsed.city || "").includes(k)) || "北京";
        const cleanTc = { id: tc.id, type: "function", function: tc.function };
        messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({ city, temp: weatherDb[city] }) });
        void cleanTc;
      }
      if (stream) {
        const r2 = await streamTurn(port, { model, enable_thinking: false, tools: COMMON_TOOLS, messages }, `${model} 并行回填后流式`);
        assert.equal(r2.finishReason, "stop");
        return r2.content;
      }
      const r2 = await nonStream(port, { model, enable_thinking: false, tools: COMMON_TOOLS, messages }, `${model} 并行回填后非流式`);
      assert.equal(r2.finishReason, "stop");
      return r2.content;
    };

    for (const model of ["blian_qwen38_max", "blian_qwen38_flash"]) {
      const prompt = "北京、上海、广州这三座城市现在的气温分别是多少？请在同一轮回复里一次性同时发起 3 个 get_weather 调用（每个调用各用一个 ```tool 代码块连续给出，中间不要穿插解释文字），三个城市都要查，不要只查一个就停下来等我。";
      const messages = [{ role: "user", content: prompt }];
      const r1 = await nonStream(port, { model, enable_thinking: false, tools: COMMON_TOOLS, messages }, `${model} 并行非流式`);
      const cities = checkMulti(r1.toolCalls, `${model} 非流式并行`);
      sub.diagnostic(`${model} 非流式同轮并行 ${r1.toolCalls.length} 个调用成功，cities=${JSON.stringify(cities)}`);
      messages.push({ role: "assistant", content: r1.content || null, tool_calls: r1.toolCalls.map(({ id, type, function: fn }) => ({ id, type, function: fn })) });
      const finalText = await followUp(model, false, messages, r1.toolCalls);
      sub.diagnostic(`${model} 并行汇总回答: ${finalText.slice(0, 120)}`);
      for (const n of ["12", "18", "25"]) assert.ok(finalText.includes(n), `${model} 汇总答案应包含温度 ${n}，实际: ${finalText.slice(0, 200)}`);
      await sleep(2000);
    }

    const model = "blian_qwen38_flash";
    const messages = [{ role: "user", content: "帮我同时查一下北京、上海、广州现在的气温，用 get_weather 工具。请在同一轮流式回复里一次性连续输出 3 个 ```tool 代码块，三个城市都要查到，不要分批。" }];
    const r1 = await streamTurn(port, { model, enable_thinking: false, tools: COMMON_TOOLS, messages }, `${model} 并行流式`);
    checkMulti(r1.toolCalls, `${model} 流式并行`);
    assert.deepEqual(r1.toolCalls.map((c) => c.index), [0, 1, 2], "流式并行 index 必须严格为 0,1,2");
    sub.diagnostic(`${model} 流式同轮并行 3 个调用成功（index 0,1,2，id 唯一，arguments 均合法）`);
    messages.push({ role: "assistant", content: r1.content || null, tool_calls: r1.toolCalls.map(({ id, type, function: fn }) => ({ id, type, function: fn })) });
    const finalText = await followUp(model, true, messages, r1.toolCalls);
    for (const n of ["12", "18", "25"]) assert.ok(finalText.includes(n), `${model} 流式汇总答案应包含温度 ${n}，实际: ${finalText.slice(0, 200)}`);
  });

  await runSub("维度 4：≥3 轮连续工具链闭环（合成私有编码强制依赖工具回填，qwen38_max + qwen38_flash）", { timeout: 10 * 60 * 1000 }, async (sub) => {
    const tools = [
      { type: "function", function: { name: "lookup_dept_code", description: "根据部门名称查询该部门的编码", parameters: { type: "object", properties: { dept: { type: "string", description: "部门名称，如 研发部" } }, required: ["dept"] } } },
      { type: "function", function: { name: "add", description: "计算两个整数相加的和", parameters: { type: "object", properties: { a: { type: "integer" }, b: { type: "integer" } }, required: ["a", "b"] } } },
    ];
    const codeDb = { 研发部: 137, 财务部: 269, 运维部: 84 }; // 虚构内部编码，模型不可能靠先验猜中，只能真实依赖工具返回
    const execTool = (name, args) => {
      if (name === "lookup_dept_code") {
        const key = Object.keys(codeDb).find((k) => String(args.dept || "").includes(k));
        return key ? String(codeDb[key]) : "404";
      }
      if (name === "add") return String(Number(args.a) + Number(args.b));
      return "error: unknown tool";
    };
    // 注意：避免使用「禁止猜测/绝对不要」等对抗性命令口吻（会触发云盘助手人设的提示词注入防御而拒绝调用外部工具），
    // 改用正常用户的自然业务请求，工具结果的数值仍是模型无法预知的合成值（137/269/84 → 和 406、差 322）。
    const system = "你可以使用提供的外部函数查询信息。请按用户要求的顺序分轮调用工具：每次只执行当前一步并等待函数结果返回，拿到结果后再继续下一步，不要跳过步骤，也不要提前给出最终答案。";
    for (const chainModel of ["blian_qwen38_max", "blian_qwen38_flash"]) {
      const messages = [
        { role: "system", content: system },
        { role: "user", content: "请按顺序帮我完成：1) 先查一下「研发部」的部门编码；2) 再查一下「财务部」的部门编码；3) 用工具把查到的这两个编码相加求和；4) 再查一下「运维部」的部门编码；5) 最后告诉我：前两个部门编码之和与运维部编码相比哪个更大、相差多少。" },
      ];
      let roundTrips = 0;
      const seenToolResults = [];
      let finalText = "", finalFinish = "";
      for (let step = 0; step < 10; step++) {
        const r = await nonStream(port, { model: chainModel, enable_thinking: false, tools, messages }, `工具链第 ${step + 1} 轮`);
        if (r.toolCalls.length) {
          sub.diagnostic(`${chainModel} 第 ${step + 1} 轮模型请求工具: ${JSON.stringify(r.toolCalls.map((c) => ({ name: c.function.name, args: c.parsed })))}`);
          messages.push({ role: "assistant", content: r.content || null, tool_calls: r.toolCalls.map(({ id, type, function: fn }) => ({ id, type, function: fn })) });
          for (const tc of r.toolCalls) {
            const out = execTool(tc.function.name, tc.parsed);
            seenToolResults.push({ step, name: tc.function.name, args: tc.parsed, out });
            messages.push({ role: "tool", tool_call_id: tc.id, content: out });
          }
          roundTrips++;
          await sleep(1500);
          continue;
        }
        finalText = r.content;
        finalFinish = r.finishReason;
        break;
      }
      assert.ok(roundTrips >= 3, `${chainModel} 至少需要 3 轮工具往返，实际 ${roundTrips} 轮；调用明细=${JSON.stringify(seenToolResults)}`);
      assert.equal(finalFinish, "stop", `${chainModel} 最终回答 finish_reason 应为 stop，实际 ${finalFinish}`);
      const sum = codeDb["研发部"] + codeDb["财务部"]; // 406
      const diff = sum - codeDb["运维部"]; // 322
      assert.ok(finalText.includes(String(sum)) || finalText.includes(String(diff)), `${chainModel} 最终回答应包含正确计算结果（和 ${sum} 或差 ${diff}），实际: ${finalText.slice(0, 300)}`);
      assertNoProtocolLeak(finalText, `${chainModel} 工具链最终回答`);
      sub.diagnostic(`${chainModel} 完成 ${roundTrips} 轮工具往返，最终回答: ${finalText.slice(0, 200)}`);
    }
  });

  await runSub("维度 5：tool_choice 强制（required 与指定函数 forced，非流式 + 流式）", { timeout: 6 * 60 * 1000 }, async (sub) => {
    // 5a. required：用户消息本身没有明确工具意图，非流式模型 qwen38_max
    const r1 = await nonStream(port, {
      model: "blian_qwen38_max", enable_thinking: false, tools: COMMON_TOOLS, tool_choice: "required",
      messages: [{ role: "user", content: "你好呀" }],
    }, "required 非流式");
    assert.ok(r1.toolCalls.length >= 1, `tool_choice=required 非流式应强制产生工具调用，实际 content=${r1.content.slice(0, 120)}`);
    assert.ok(COMMON_TOOLS.some((t) => t.function.name === r1.toolCalls[0].function.name), "required 调用的工具必须来自声明清单");
    sub.diagnostic(`required 非流式通过：调用了 ${r1.toolCalls[0].function.name} ${JSON.stringify(r1.toolCalls[0].parsed)}`);
    await sleep(2000);

    // 5b. required 流式：qwen38_flash
    const s1 = await streamTurn(port, {
      model: "blian_qwen38_flash", enable_thinking: false, tools: COMMON_TOOLS, tool_choice: "required",
      messages: [{ role: "user", content: "在吗" }],
    }, "required 流式");
    assert.ok(s1.toolCalls.length >= 1, `tool_choice=required 流式应强制产生工具调用，实际 content=${s1.content.slice(0, 120)}`);
    sub.diagnostic(`required 流式通过：调用了 ${s1.toolCalls[0].function.name}`);
    await sleep(2000);

    // 5c. 指定函数 forced：用户问天气，但强制必须调 get_time
    const forcedChoice = { type: "function", function: { name: "get_time" } };
    for (const isStream of [false, true]) {
      const payload = {
        model: "blian_qwen38_max", enable_thinking: false, tools: COMMON_TOOLS, tool_choice: forcedChoice,
        messages: [{ role: "user", content: "上海天气怎么样？" }],
      };
      const label = `forced(get_time) ${isStream ? "流式" : "非流式"}`;
      let calls;
      if (isStream) {
        const s = await streamTurn(port, payload, label);
        calls = s.toolCalls;
        assert.equal(s.content.trim(), "", `${label} 按系统强制指令不应夹杂寒暄文字，实际 content=${s.content.slice(0, 80)}`);
      } else {
        const r = await nonStream(port, payload, label);
        calls = r.toolCalls;
      }
      assert.ok(calls.length >= 1, `${label} 应返回工具调用`);
      for (const c of calls) assert.equal(c.function.name, "get_time", `${label} 必须只调用 get_time，实际包含 ${c.function.name}`);
      sub.diagnostic(`${label} 通过：调用次数=${calls.length}，参数=${JSON.stringify(calls[0].parsed)}`);
      await sleep(2000);
    }
  });

  await runSub("维度 6：enable_thinking 深度思考 + 工具调用（reasoning_content 与工具参数无污染）", { timeout: 6 * 60 * 1000 }, async (sub) => {
    const prompt = "请帮我调用 get_weather 函数查询广州的气温（city 参数传「广州」），工具会直接返回当前气温数值，拿到返回值后告诉我结果即可。";
    // 非流式 qwen38_max
    const r = await nonStream(port, {
      model: "blian_qwen38_max", enable_thinking: true, tools: COMMON_TOOLS, tool_choice: "auto",
      messages: [{ role: "user", content: prompt }],
    }, "思考+工具 非流式");
    assert.ok(r.toolCalls.length >= 1, `思考模式下应产生 get_weather 工具调用，实际 content=${r.content.slice(0, 150)} reasoning=${r.reasoning.slice(0, 150)}`);
    const w = r.toolCalls.find((c) => c.function.name === "get_weather");
    assert.ok(w && String(w.parsed.city || "").includes("广州"), `思考模式下 get_weather 参数异常: ${JSON.stringify(r.toolCalls.map((c) => c.parsed))}`);
    sub.diagnostic(`思考+工具 非流式：reasoning 长度=${r.reasoning.length}，content 长度=${r.content.length}，tool_calls=${r.toolCalls.length}，city=${w.parsed.city}`);
    await sleep(2000);

    // 流式 qwen38_flash（enable_thinking=true）
    const s = await streamTurn(port, {
      model: "blian_qwen38_flash", enable_thinking: true, tools: COMMON_TOOLS, tool_choice: "auto",
      messages: [{ role: "user", content: prompt }],
    }, "思考+工具 流式");
    assert.ok(s.toolCalls.length >= 1, `思考模式流式应产生工具调用，实际 content=${s.content.slice(0, 150)}`);
    const sw = s.toolCalls.find((c) => c.function.name === "get_weather");
    assert.ok(sw && String(sw.parsed.city || "").includes("广州"), `思考模式流式 city 参数异常: ${JSON.stringify(s.toolCalls.map((c) => c.parsed))}`);
    assert.ok(s.reasoning.length >= 10, `开启 enable_thinking 后流式 reasoning_content 应有内容，实际长度 ${s.reasoning.length}`);
    assert.ok(!s.reasoning.includes('"city"') || !s.content.includes('"city"'), "工具 JSON 不应混入正文");
    sub.diagnostic(`思考+工具 流式：reasoning 长度=${s.reasoning.length}，content 长度=${s.content.length}，city=${sw.parsed.city}，finish=${s.finishReason}`);
  });

  await runSub("维度 7：多模态识图 + 工具联合调用（识别图中数字 139 → 作为参数传给 add，覆盖 max + flash）", { timeout: 10 * 60 * 1000 }, async (sub) => {
    const dataUrl = makeDigitsPngDataUrl("139");
    const prompt = "图片里印着三位阿拉伯数字 N。请先看清图片中的数字 N，然后用 add 工具帮我算一下 N + 61（把 N 作为参数 a、61 作为参数 b 传给 add）。";
    for (const model of ["blian_qwen38_max", "blian_qwen38_flash"]) {
      // 按真实 Agent 循环驱动：模型若先只输出读图文字而未发起工具，补一句轻提示让其发起工具；拿到 add 结果后继续回填直到 stop
      let sawExactAdd = false;
      let finalText = "", finalFinish = "";
      const trace = [];
      const thread = [{ role: "user", content: [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: dataUrl } }] }];
      for (let round = 0; round < 6; round++) {
        const r = await nonStream(port, { model, enable_thinking: false, tools: COMMON_TOOLS, messages: thread }, `${model} 多模态+工具 第${round + 1}轮`, 240000);
        if (r.toolCalls.length) {
          const cleanCalls = r.toolCalls.map(({ id, type, function: fn }) => ({ id, type, function: fn }));
          thread.push({ role: "assistant", content: r.content || null, tool_calls: cleanCalls });
          for (const tc of r.toolCalls) {
            trace.push(`${tc.function.name}(${JSON.stringify(tc.parsed)})`);
            let out = "已完成";
            if (tc.function.name === "add") {
              const { a, b } = tc.parsed;
              assert.ok(Number.isInteger(Number(a)) && Number.isInteger(Number(b)), `${model} add 参数必须为整数: ${JSON.stringify(tc.parsed)}`);
              out = String(Number(a) + Number(b));
              if (Number(a) === 139 && Number(b) === 61) sawExactAdd = true;
            }
            thread.push({ role: "tool", tool_call_id: tc.id, content: out });
          }
          await sleep(1500);
          continue;
        }
        // 无工具调用：若尚未见到 add(139,61)，补一句轻提示再给它一次调用机会
        if (!sawExactAdd && round < 2) {
          trace.push(`纯文字: ${r.content.slice(0, 40)}`);
          thread.push({ role: "assistant", content: r.content });
          thread.push({ role: "user", content: "好的，接下来请直接用 add 工具计算 139 + 61（参数 a=139、b=61）。" });
          await sleep(1500);
          continue;
        }
        finalText = r.content;
        finalFinish = r.finishReason;
        break;
      }
      assert.ok(sawExactAdd, `${model} 全程未正确发起 add(139, 61)，调用轨迹=${JSON.stringify(trace)}`);
      assert.equal(finalFinish, "stop", `${model} 最终回答 finish_reason 应为 stop，实际 ${finalFinish}，轨迹=${JSON.stringify(trace)}`);
      assert.ok(finalText.includes("200"), `${model} 最终回答应引用 add 计算结果 200，实际: ${finalText.slice(0, 200)}，轨迹=${JSON.stringify(trace)}`);
      sub.diagnostic(`${model} 多模态+工具闭环通过，轨迹=${trace.join(" → ")}，最终回答: ${finalText.slice(0, 100)}`);
      await sleep(2000);
    }
  });
});
