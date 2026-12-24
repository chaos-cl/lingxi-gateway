/**
 * 低频真机冒烟测试（打真实 139 上游，默认自动 skip，绝不进入 npm test 离线套件）
 *
 * 运行方式：
 *   LINGXI_LIVE_TEST=1 npm run test:live
 *   # 或直接对已在运行的网关跑（不会自起新网关）：
 *   LINGXI_LIVE_TEST=1 GATEWAY_URL=http://127.0.0.1:8317 npm run test:live
 *
 * 凭据说明（自起临时网关模式）：
 *   从环境变量 MAIL_SID / MAIL_COOKIE，或 gateway/credentials.json 读取 sid + cookie，
 *   写入系统临时目录启动独立网关实例；token 铸造缓存也只写临时目录。
 *   测试结束自动关闭网关并删除临时目录，绝不修改仓库凭据或磁盘 token.json。
 *
 * 注意：139 上游对并发/频控敏感，5 条黄金路径严格串行执行。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const LIVE = process.env.LINGXI_LIVE_TEST === "1";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/* ---------- 零依赖生成「白底黑字 139」大字测试图（5x7 点阵放大 18 倍） ---------- */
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
function makeText139PngDataUrl() {
  const FONT = {
    "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
    "3": [".###.", "#...#", "....#", "..##.", "....#", "#...#", ".###."],
    "9": [".###.", "#...#", "#...#", ".####", "....#", "#...#", ".###."],
  };
  const scale = 18, gap = 24, padX = 48, padY = 48;
  const chars = ["1", "3", "9"];
  const width = padX * 2 + chars.length * 5 * scale + (chars.length - 1) * gap;
  const height = padY * 2 + 7 * scale;
  const raw = Buffer.alloc((width * 3 + 1) * height, 255); // 全白
  for (let y = 0; y < height; y++) raw[y * (width * 3 + 1)] = 0; // filter byte 0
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

async function startIsolatedGateway(t) {
  const external = process.env.GATEWAY_URL || process.env.LINGXI_BASE_URL || "";
  if (external) {
    const base = external.replace(/\/+$/, "");
    return {
      baseUrl: base.endsWith("/v1") ? base : `${base}/v1`,
      label: `外部网关 ${base}`,
    };
  }

  let sid = process.env.MAIL_SID || "";
  let cookie = process.env.MAIL_COOKIE || "";
  if (!sid || !cookie) {
    const credFile = path.join(REPO_ROOT, "gateway", "credentials.json");
    if (fs.existsSync(credFile)) {
      const j = JSON.parse(fs.readFileSync(credFile, "utf8"));
      sid = sid || j.sid || "";
      cookie = cookie || j.cookie || "";
    }
  }
  assert.ok(sid && cookie, "缺少真机凭据：请先在桌面 App/网页登录并更新 gateway/credentials.json，或设置 MAIL_SID 与 MAIL_COOKIE");

  const { createGateway } = await import("../../gateway/app.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-live-smoke-"));
  fs.writeFileSync(path.join(tmp, "credentials.json"), JSON.stringify({ sid, cookie }), { mode: 0o600 });
  fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ sessionLog: false }), { mode: 0o600 });
  const gw = createGateway({ port: 0, dataDir: tmp, sessionLog: false });
  const port = await gw.start(0);
  t.after(async () => {
    await gw.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { baseUrl: `http://127.0.0.1:${port}/v1`, label: `临时隔离网关 :${port}` };
}

async function callChat(baseUrl, body, timeoutMs = 180000) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res;
}

async function callChatStreamAggregate(baseUrl, body, timeoutMs = 240000) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, stream: true }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`流式 HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  const raw = await res.text();
  let content = "", reasoning = "", finishReason = null, sawDone = false, modelUsed = null;
  const toolMap = new Map();
  for (const block of raw.split(/\r?\n\r?\n/)) {
    if (block.startsWith(":")) continue;
    const dataLines = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
    if (!dataLines.length) continue;
    const data = dataLines.join("\n");
    if (data.trim() === "[DONE]") { sawDone = true; continue; }
    const j = JSON.parse(data);
    assert.ok(!j.error, `流内错误帧: ${JSON.stringify(j.error)}`);
    modelUsed = j.x_139?.model_used || modelUsed;
    const ch = j.choices?.[0];
    if (!ch) continue;
    if (ch.delta?.content) content += ch.delta.content;
    if (ch.delta?.reasoning_content) reasoning += ch.delta.reasoning_content;
    if (ch.finish_reason) finishReason = ch.finish_reason;
    for (const tc of ch.delta?.tool_calls || []) {
      const idx = tc.index ?? 0;
      if (!toolMap.has(idx)) toolMap.set(idx, { id: tc.id || "", type: "function", function: { name: "", arguments: "" } });
      const cur = toolMap.get(idx);
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.function.name += tc.function.name;
      if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
    }
  }
  return {
    content, reasoning, finishReason, sawDone, modelUsed,
    toolCalls: [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v),
  };
}

const SKIP_REASON = !LIVE ? "未设置 LINGXI_LIVE_TEST=1（离线模式自动跳过，防止误打真实 139 上游）" : false;

test("真机黄金路径 5 连测（严格串行）", { skip: SKIP_REASON || false, concurrency: 1, timeout: 20 * 60 * 1000 }, async (t) => {
  const { baseUrl, label } = await startIsolatedGateway(t);
  t.diagnostic(`真机冒烟目标：${label} -> ${baseUrl}`);

  await t.test("黄金路径 1：视觉旗舰模型流式长文本生成（完整结尾 + finish_reason=stop）", { timeout: 5 * 60 * 1000 }, async () => {
    const marker = "Lingxi-End-139";
    const r = await callChatStreamAggregate(baseUrl, {
      model: "blian_qwen38_max",
      enable_thinking: false,
      messages: [{
        role: "user",
        content: `请写一篇关于"人工智能如何改变现代软件开发"的中文文章，正文不少于 900 字，分 4 个小节展开论述。文章正文结束后，最后一行必须原样单独输出结束标记：${marker}（不要加任何多余符号或代码块）。`,
      }],
    });
    assert.equal(r.sawDone, true, "必须收到 [DONE]");
    assert.equal(r.finishReason, "stop", `长文生成必须以 stop 结束，实际 ${r.finishReason}，长度 ${r.content.length}，尾部 ${JSON.stringify(r.content.slice(-120))}`);
    assert.ok(r.content.includes(marker), `结尾缺少完整结束标记 ${marker}，实际尾部：${JSON.stringify(r.content.slice(-160))}`);
    assert.ok(r.content.trim().endsWith(marker), "结束标记必须在全文末尾，不能被截断或追加多余尾巴");
    assert.ok(!/<\/?tool_call>/.test(r.content) && !/<\/thinking>/.test(r.content), "正文不得泄漏内部标签");
  });

  await t.test("黄金路径 2：多轮工具调用闭环（≥2 轮 tool_calls -> role:tool -> final answer）", { timeout: 8 * 60 * 1000 }, async () => {
    const tools = [
      { type: "function", function: { name: "get_weather", description: "查询指定城市的当前气温（摄氏度整数）", parameters: { type: "object", properties: { city: { type: "string", description: "城市名" } }, required: ["city"] } } },
      { type: "function", function: { name: "add", description: "计算两个整数的和", parameters: { type: "object", properties: { a: { type: "integer" }, b: { type: "integer" } }, required: ["a", "b"] } } },
    ];
    const weatherDb = { 北京: 12, 上海: 18, 广州: 25, 深圳: 26 };
    const execTool = (name, args) => {
      if (name === "get_weather") return String(weatherDb[args.city] ?? 20);
      if (name === "add") return String(Number(args.a || 0) + Number(args.b || 0));
      return JSON.stringify({ error: "unknown tool" });
    };

    const messages = [{
      role: "user",
      content: "请严格按顺序完成：第一步，分别调用 get_weather 查询北京和上海的温度（可以先查北京再查上海）；第二步，拿到两个温度数字后调用 add 工具把这两个温度相加；第三步，用一句中文告诉我两地温度之和。",
    }];

    let toolRoundTrips = 0; // 「模型返回 tool_calls → 回填 role:tool → 再次请求模型」的循环轮次
    let finalText = "";
    let finalFinish = null;
    for (let step = 0; step < 6; step++) {
      const res = await callChat(baseUrl, { model: "blian_qwen38_max", enable_thinking: false, tools, tool_choice: "auto", messages });
      assert.equal(res.status, 200, `工具闭环第 ${step + 1} 步 HTTP ${res.status}: ${(await res.clone().text()).slice(0, 200)}`);
      const j = await res.json();
      const msg = j.choices?.[0]?.message;
      assert.ok(msg, "响应缺少 message");
      const calls = msg.tool_calls || [];
      if (calls.length && j.choices[0].finish_reason === "tool_calls") {
        messages.push({ role: "assistant", content: msg.content || "", tool_calls: calls });
        for (const tc of calls) {
          let args = {};
          try { args = JSON.parse(tc.function.arguments || "{}"); } catch { args = {}; }
          const out = execTool(tc.function.name, args);
          messages.push({ role: "tool", tool_call_id: tc.id, content: out });
        }
        toolRoundTrips++;
        continue;
      }
      finalText = msg.content || "";
      finalFinish = j.choices[0].finish_reason;
      break;
    }

    assert.ok(toolRoundTrips >= 2, `要求至少完成 2 轮 tool_calls -> role:tool 回填往返（实测 ${toolRoundTrips} 轮）`);
    assert.ok(finalText.trim().length > 0 && !finalText.includes("<tool_call>"), "必须拿到非空最终自然语言回答且无残留标签");
    assert.equal(finalFinish, "stop", `最终回答 finish_reason 应为 stop，实际 ${finalFinish}`);
  });

  await t.test("黄金路径 3：Base64 含明确文字测试图识别（两款 800k 多模态模型串行核验）", { timeout: 8 * 60 * 1000 }, async () => {
    const dataUrl = makeText139PngDataUrl();
    for (const visionModel of ["blian_qwen38_max", "blian_qwen38_flash"]) {
    const res = await callChat(baseUrl, {
      model: visionModel,
      enable_thinking: false,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "这张图片里印着三个阿拉伯数字，请只回复这三个数字本身，不要任何解释。" },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      }],
    }, 240000);
    const text = await res.text();
    assert.equal(res.status, 200, `带图请求失败 HTTP ${res.status}: ${text.slice(0, 300)}`);
    const j = JSON.parse(text);
    const content = j.choices?.[0]?.message?.content || "";
    assert.ok(/1\s*3\s*9/.test(content) || (content.includes("1") && content.includes("3") && content.includes("9")), `模型 ${visionModel} 识图结果未包含 "139"：${content.slice(0, 200)}`);
    }
  });

  await t.test("黄金路径 4：深度思考模型 reasoning_content 与 content 正确分离", { timeout: 5 * 60 * 1000 }, async () => {
    const res = await callChat(baseUrl, {
      model: "blian_qwen38_max",
      enable_thinking: true,
      messages: [{ role: "user", content: "鸡兔同笼，共有 35 个头、94 条腿，问鸡和兔各有多少只？请推理后给出答案。" }],
    }, 240000);
    const text = await res.text();
    assert.equal(res.status, 200, `思考请求 HTTP ${res.status}: ${text.slice(0, 300)}`);
    const j = JSON.parse(text);
    const msg = j.choices?.[0]?.message;
    assert.ok(msg, "缺少 message");
    assert.equal(typeof msg.reasoning_content, "string", "message.reasoning_content 必须为字符串");
    assert.ok(msg.reasoning_content.trim().length >= 20, `reasoning_content 应包含推理过程，实际长度 ${String(msg.reasoning_content).length}`);
    assert.ok(typeof msg.content === "string" && msg.content.trim().length > 0, "content 必须包含最终回答");
    assert.ok(!/<\/?thinking>/.test(msg.content) && !/<\/?thinking>/.test(msg.reasoning_content), "content / reasoning_content 不得残留 <thinking> 标签");
    assert.notEqual(msg.content.trim(), msg.reasoning_content.trim(), "content 不得与 reasoning_content 相同");
  });

  await t.test("黄金路径 5：两个不同模型交替调用验证无状态错乱", { timeout: 6 * 60 * 1000 }, async () => {
    const pairs = [
      { model: "blian_qwen38_max", token: "ALPHA-A1" },
      { model: "blian_qwen38_flash", token: "BETA-B2" },
    ];
    for (let round = 0; round < 3; round++) {
      for (const p of pairs) {
        const res = await callChat(baseUrl, {
          model: p.model,
          enable_thinking: false,
          messages: [{ role: "user", content: `请只回复口令 ${p.token}，不要输出任何其他文字。` }],
        }, 180000);
        const text = await res.text();
        assert.equal(res.status, 200, `交替调用 ${p.model} 第 ${round + 1} 轮 HTTP ${res.status}: ${text.slice(0, 200)}`);
        const j = JSON.parse(text);
        const content = j.choices?.[0]?.message?.content || "";
        assert.equal(j.choices[0].finish_reason, "stop", `${p.model} finish_reason 异常`);
        assert.equal(j.x_139?.model_used, p.model, `x_139.model_used=${j.x_139?.model_used} 与请求模型 ${p.model} 不一致（发生串模型）`);
        assert.ok(content.includes(p.token), `${p.model} 未按指令回复口令 ${p.token}，实际：${content.slice(0, 120)}`);
      }
    }
  });
});
