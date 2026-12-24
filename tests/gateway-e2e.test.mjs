/**
 * 网关端到端测试（打桩上游，真实 HTTP + SSE）
 *
 *   node tests/gateway-e2e.test.mjs
 *
 * 覆盖线上真实出现过的四类畸形输出，以及网关的兜底行为：
 *   A. invoke 方言 + 缺闭合标签        → 正常解析
 *   B. JSON 被截断                     → 补发空参数调用 + 原因说明（不掐断循环）
 *   C. 畸形工具名（tools__X / tool_call 套娃） → 归一成本次请求的工具名
 *   D. 只吐半截 <thinking>             → 拆到 reasoning + 自动续写一次
 *   E. 裸 JSON（无 <tool_call> 包裹）   → 识别为工具调用
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGateway } from "../gateway/app.mjs";
import { Mock139Server } from "./helpers/mock-139-server.mjs";

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lx-e2e-"));
fs.writeFileSync(path.join(DATA, "credentials.json"), JSON.stringify({ sid: "stub", cookie: "stub" }));

/* ---------- 打桩上游（本地 Mock139Server：HTTP 铸造/云盘 + 真实 WSS 对话） ---------- */
const realFetch = globalThis.fetch;
const mock = await new Mock139Server().start();

let script = [];
let chatCalls = 0;
let seenDialogues = [];
let seenAttachments = [];

const gw0Opts = { aiBaseUrl: mock.aiBaseUrl, wsUrl: mock.wsBaseUrl, mcloudBaseUrl: mock.mcloudBaseUrl, mintUrl: mock.mintUrl };

const gw = createGateway({ port: 0, dataDir: DATA, adminToken: "t", includeUsage: true, ...gw0Opts }); // includeUsage:true 保持本文件旧有用量断言兼容
const PORT = await gw.start();

const TOOLS = [
  { type: "function", function: { name: "Write", description: "写文件", parameters: { type: "object", properties: { file_path: { type: "string" }, payload: { type: "string" } }, required: ["file_path", "payload"] } } },
  { type: "function", function: { name: "Read", description: "读文件", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "CallDeferredTool", description: "延迟工具", parameters: { type: "object", properties: { tool_name: { type: "string" }, args: { type: "object" } }, required: ["tool_name", "args"] } } },
];

async function ask(stream, { messages, tools = TOOLS } = {}) {
  const r = await realFetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "blian_qwen38_flash", messages: messages || [{ role: "user", content: "任务" }], tools, stream }),
  });
  if (!stream) {
    const j = await r.json();
    const m = j.choices?.[0]?.message || {};
    return { finish: j.choices?.[0]?.finish_reason, text: m.content || "", reasoning: m.reasoning_content || "", calls: m.tool_calls || [], usage: j.usage };
  }
  const rd = r.body.getReader(); const dec = new TextDecoder();
  let buf = "", text = "", reasoning = "", calls = [], finish = null, usage = null;
  while (true) {
    const { done, value } = await rd.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    const parts = buf.split("\n\n"); buf = parts.pop();
    for (const p of parts) {
      const l = p.trim(); if (!l.startsWith("data:")) continue;
      const d = l.slice(5).trim(); if (d === "[DONE]") continue;
      let o; try { o = JSON.parse(d); } catch { continue; }
      if (o.usage) usage = o.usage;
      const ch = o.choices?.[0];
      if (ch?.delta?.content) text += ch.delta.content;
      if (ch?.delta?.reasoning_content) reasoning += ch.delta.reasoning_content;
      if (ch?.delta?.tool_calls) calls.push(...ch.delta.tool_calls);
      if (ch?.finish_reason) finish = ch.finish_reason;
    }
  }
  return { finish, text, reasoning, calls, usage };
}

let pass = 0, fail = 0;
const ok = (c, m, extra = "") => { c ? (pass++, console.log(`  ✓ ${m}`)) : (fail++, console.log(`  ✗ ${m}${extra ? " → " + extra : ""}`)); };
const setScript = (arr) => {
  script = arr; chatCalls = 0; seenDialogues = []; seenAttachments = [];
  mock.chatScripts = [];
  mock.scriptResolver = (rec) => {
    const entry = script[Math.min(chatCalls++, script.length - 1)] ?? "";
    const r = typeof entry === "object" ? entry : { outContent: entry };
    seenDialogues.push(rec.dialogue);
    seenAttachments.push({ attachments: rec.attachments });
    return { text: r.outContent || "", reasoning: r.reasoningContent || "", finishReason: "stop", pieceSize: 17 };
  };
};

for (const stream of [false, true]) {
  const tag = stream ? "流式" : "非流式";

  console.log(`\n=== A. invoke 方言缺闭合（${tag}） ===`);
  setScript(['<tool_call>\n<invoke name="Write"><parameter name="file_path">/a.html</parameter><parameter name="payload">+++ /a.html\n<b>x</b>']);
  {
    const o = await ask(stream);
    ok(o.calls.length === 1, "解析出 1 个调用", `got ${o.calls.length}`);
    ok(o.calls[0]?.function.name === "Write", "工具名 Write", o.calls[0]?.function.name);
    ok(!/<tool_call>|<invoke/.test(o.text), "正文无协议残留", JSON.stringify(o.text.slice(0, 40)));
    ok(o.finish === "tool_calls", "finish_reason=tool_calls", o.finish);
  }

  console.log(`\n=== B. JSON 截断 → 降级说明不伪造 {}（${tag}） ===`);
  setScript(['明白了。\n<tool_call>\n{"name": "Write", "arguments": {"payload": "+++ /big.html\\n<div class=\\"a']);
  {
    const o = await ask(stream);
    ok(o.calls.length === 0, "截断时不伪造 Write 空参数调用", `got ${o.calls.length}`);
    ok(!o.text.includes("arguments"), "不携带半截 payload 进正文", o.text);
    ok(o.text.includes("[网关]"), "正文有明确原因说明");
    ok(o.finish === "stop", "无工具调用时 finish_reason=stop", o.finish);
  }

  console.log(`\n=== C. 畸形工具名归一（${tag}） ===`);
  setScript(['<tool_call>\n{"name": "tool_call", "arguments": {"name": "tools__Read", "arguments": {"path": "/etc/hosts"}}}\n</tool_call>']);
  {
    const o = await ask(stream);
    ok(o.calls[0]?.function.name === "Read", "tool_call{tools__Read} → Read", o.calls[0]?.function.name);
    ok(JSON.parse(o.calls[0]?.function.arguments || "{}").path === "/etc/hosts", "参数保留");
  }

  console.log(`\n=== D. 只吐半截 <thinking> → 自动续写（${tag}） ===`);
  setScript([
    "<thinking>我需要先确认鹈鹕的喉囊位置，先看",
    '好的。\n<tool_call>\n{"name": "CallDeferredTool", "arguments": {"tool_name": "ControlHub", "args": {"action": "screenshot"}}}\n</tool_call>',
  ]);
  {
    const o = await ask(stream);
    ok(seenDialogues.length === 2, "自动发起第二次上游请求", `实际 ${seenDialogues.length} 次`);
    ok(seenDialogues[1]?.includes("只有思考"), "第二次请求带续写提示");
    ok(o.calls.length === 1, "最终拿到工具调用", `got ${o.calls.length}`);
    ok(!o.text.includes("<thinking>"), "正文无 <thinking> 残留");
    ok(o.reasoning.includes("鹈鹕"), "半截思考映射到 reasoning_content", JSON.stringify(o.reasoning.slice(0, 20)));
  }

  console.log(`\n=== E. 裸 JSON（无标签，${tag}） ===`);
  setScript(['先确认下环境。\n{"name": "Read", "arguments": {"path": "/tmp/x.txt"}}']);
  {
    const o = await ask(stream);
    ok(o.calls.length === 1 && o.calls[0].function.name === "Read", "裸 JSON 识别为调用", `got ${o.calls.length}`);
    ok(o.text.trim() === "先确认下环境。", "前面的正文保留、JSON 不残留", JSON.stringify(o.text));
    ok(o.usage?.total_tokens > 0, "usage 正常上报", JSON.stringify(o.usage?.total_tokens));
  }
  console.log(`\n=== F. 句中截断（长思考后短正文自停）→ 自动续写拼接（${tag}） ===`);
  setScript([
    { reasoningContent: "x".repeat(300), outContent: "\\n\\n我将为你构建这个完整的 Schwarzschild 黑洞" },
    { outContent: "光线追踪器，包含以下模块：\n1. 视界渲染\n2. 光子环\n3. 吸积盘。" },
  ]);
  {
    const o = await ask(stream, { tools: null }); // 纯文本无 tools 时才启用标点启发式续写
    ok(seenDialogues.length === 2, "检测到截断并自动续写（第二次上游请求）", `实际 ${seenDialogues.length} 次`);
    ok(seenDialogues[1]?.includes("从中断处直接继续"), "续写请求携带截断续写指令");
    ok(seenDialogues[1]?.includes("Schwarzschild 黑洞"), "指令携带截断点原文", (seenDialogues[1] || "").slice(-120));
    ok(o.text.includes("我将为你构建") && o.text.includes("吸积盘"), "两段输出拼接为同一份回复", JSON.stringify(o.text.slice(0, 60)));
    ok(!o.text.startsWith("\\n"), "字面 \\n 残影已剥除", JSON.stringify(o.text.slice(0, 12)));
    ok(o.finish === "stop", "finish 正常收尾", o.finish);
  }
  console.log(`\n=== G. 工具调用被截断 → 定向续写补全（${tag}） ===`);
  setScript([
    '<tool_call>\n{"name": "Write", "arguments": {"file_path": "/tmp/plan.md", "payload": "计划：第一',
    '步搭建骨架，第二步填充数据。"}}\n</tool_call>',
  ]);
  {
    const o = await ask(stream);
    ok(o.calls.length === 1, "续写后解析出 1 个完整调用", `got ${o.calls.length}`);
    let a = null; try { a = JSON.parse(o.calls[0]?.function.arguments || "null"); } catch { /* 保持 null */ }
    ok(a?.file_path === "/tmp/plan.md", "file_path 完整", JSON.stringify(a?.file_path));
    ok(a?.payload === "计划：第一步搭建骨架，第二步填充数据。", "参数在截断处完整续上", JSON.stringify(a?.payload || "").slice(0, 60));
    ok(o.finish === "tool_calls", "finish_reason=tool_calls", o.finish);
    ok(seenDialogues[1]?.includes("被意外截断"), "续写请求携带截断指令", (seenDialogues[1] || "").slice(-80));
    ok(seenDialogues[1]?.includes("payload\": \"计划：第一"), "指令携带截断块尾部原文", (seenDialogues[1] || "").slice(-100));
    ok(!o.text.includes("[网关]"), "无失败提示文本", o.text.slice(0, 60));
    // 会话全量日志（data/sessions/）：完整输入 + 逐轮往返 + 最终 tool_calls
    const sessDir = path.join(DATA, "data", "sessions");
    const sessFiles = fs.readdirSync(sessDir).filter((f) => f.endsWith(".json")).sort();
    ok(sessFiles.length >= 1, "会话日志已落盘", `${sessFiles.length} 份`);
    const sessRec = JSON.parse(fs.readFileSync(path.join(sessDir, sessFiles.at(-1)), "utf8"));
    ok(sessRec.dialogue?.includes("任务"), "完整上游输入已入档", (sessRec.dialogue || "").slice(0, 40));
    ok(sessRec.rounds?.length === 2, "两轮上游往返（初始 + 截断修复）", `got ${sessRec.rounds?.length}`);
    ok(sessRec.rounds?.[0]?.kind === "initial" && sessRec.rounds?.[1]?.kind === "tool-repair", "轮次类型标记正确", sessRec.rounds?.map((r) => r.kind).join(","));
    ok((sessRec.rounds?.[1]?.note || "").includes("被意外截断"), "修复轮指令入档", (sessRec.rounds?.[1]?.note || "").slice(0, 60));
    ok((sessRec.rounds?.[1]?.out || "").includes("第二步填充数据"), "修复轮输出入档", (sessRec.rounds?.[1]?.out || "").slice(0, 40));
    ok(sessRec.toolCalls?.[0]?.function?.name === "Write", "最终 tool_calls 入档", sessRec.toolCalls?.[0]?.function?.name);
    ok(sessRec.usage?.total_tokens > 0, "usage 入档", JSON.stringify(sessRec.usage?.total_tokens));
  }
  console.log(`\n=== H. 工具调用截断 + 续写仍截断 → 降级说明不伪造 {}（${tag}） ===`);
  setScript([
    '<tool_call>\n{"name": "Write", "arguments": {"file_path": "/a.md", "payload": "AAA',
    'BBB',
  ]);
  {
    const o = await ask(stream);
    ok(o.text.includes("[网关]"), "有截断原因提示", o.text.slice(0, 60));
    let leaked = false;
    for (const c of o.calls) { try { const a = JSON.parse(c.function.arguments); if (typeof a?.payload === "string" && /AAA|BBB/.test(a.payload)) leaked = true; } catch { /* 非法参数不算泄漏 */ } }
    ok(!leaked, "绝不携带半截 payload", "");
    ok(o.calls.length === 0 && o.text.includes("Write"), "修复失败不伪造空参数调用，但正文明确提及 Write", o.calls.map((c) => c.function.name).join(","));
  }
  console.log(`\n=== I. 视觉：image_url → 云盘上传 → attachment（${tag}） ===`);
  setScript(["图片里是一个红色圆和一个绿色方框。"]);
  {
    const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const o = await ask(stream, {
      messages: [{ role: "user", content: [{ type: "text", text: "图片里有什么？" }, { type: "image_url", image_url: { url: tinyPng } }] }],
      tools: null,
    });
    const att = seenAttachments.at(-1);
    const items = att?.attachments || [];
    ok(items.length === 1 && items[0].kind === "image" && items[0].fileType === "image", "WSS attachments 含 1 个 kind=image 项", JSON.stringify(items));
    ok(typeof items[0]?.attachmentId === "string" && items[0].attachmentId.length > 0, "attachmentId 引用云盘 fileId", JSON.stringify(items));
    ok(String(items[0]?.name).endsWith(".png"), "图片名带扩展名", items[0]?.name);
    ok(items[0]?.fileSize > 0 && items[0]?.size > 0, "图片 size 入档", String(items[0]?.fileSize));
    ok(seenDialogues.at(-1) === "图片里有什么？", "对话文本干净（图片不污染正文）", JSON.stringify(seenDialogues.at(-1)));
    ok(o.finish === "stop", "正常收尾", o.finish);
  }
  console.log(`\n=== I2. 纯文本请求不携带图片附件（${tag}） ===`);
  setScript(["好的。"]);
  {
    await ask(stream, { tools: null });
    const att = seenAttachments.at(-1);
    ok(Array.isArray(att?.attachments) && att.attachments.length === 0, "WSS attachments 为空数组", JSON.stringify(att?.attachments));
  }
}

await gw.stop();
await mock.stop();
fs.rmSync(DATA, { recursive: true, force: true });
console.log(`\n===== ${pass} 通过 / ${fail} 失败 =====`);
process.exit(fail ? 1 : 0);
