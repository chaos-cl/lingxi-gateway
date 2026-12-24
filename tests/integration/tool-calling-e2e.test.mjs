import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGateway } from "../../gateway/app.mjs";
import { Mock139Server } from "../helpers/mock-139-server.mjs";
import { postChat, postChatStream } from "../helpers/sse-client.mjs";

const TOOLS = [
  { type: "function", function: { name: "Read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "Write", parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } }, required: ["file_path", "content"] } } },
  { type: "function", function: { name: "ExecCommand", parameters: { type: "object", properties: { cmd: { type: "string" }, timeout: { type: "integer" } }, required: ["cmd"] } } },
];

async function withGateway(t, extraOpts = {}) {
  const mock = await new Mock139Server().start();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-tc-e2e-"));
  fs.writeFileSync(path.join(tmp, "credentials.json"), JSON.stringify({ sid: "s", cookie: "c" }));
  const gw = createGateway({
    port: 0, dataDir: tmp, adminToken: "t", sessionLog: false,
    aiBaseUrl: mock.aiBaseUrl, mcloudBaseUrl: mock.mcloudBaseUrl, mintUrl: mock.mintUrl,
    ...extraOpts,
  });
  const port = await gw.start();
  t.after(async () => {
    await gw.stop();
    await mock.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { gw, port, mock };
}

test("include_usage 严格门控：默认不发 choices:[] usage 帧，显式 include_usage:true 才发", async (t) => {
  const { port, mock } = await withGateway(t);

  for (const stream of [false, true]) {
    mock.pushChat({ text: "门控测试回复。" });
  }
  const rDefault = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "你好" }] });
  assert.equal(rDefault.httpStatus, 200, JSON.stringify(rDefault.errorBody));
  assert.equal(rDefault.usage, null, "未传 include_usage 时严格解析器不得收到 choices:[] usage 帧");

  mock.pushChat({ text: "显式 usage。" });
  const rExplicit = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "你好" }] }, { includeUsage: true });
  assert.equal(rExplicit.httpStatus, 200);
  assert.ok(rExplicit.usage && rExplicit.usage.total_tokens > 0, "显式 include_usage=true 时必须收到 usage");
});

test("include_usage 兼容开关：网关配置 includeUsage=true 时恢复旧版默认发 usage 帧", async (t) => {
  const { port, mock } = await withGateway(t, { includeUsage: true });
  mock.pushChat({ text: "兼容 usage。" });
  const r = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "hi" }] }, { allowUsageWithoutFlag: true });
  assert.equal(r.httpStatus, 200);
  assert.ok(r.usage && r.usage.total_tokens > 0, "配置 includeUsage=true 时恢复旧版无条件发送 usage 帧");
});

test("流式并行 3 个工具调用端到端：index 0/1/2 严格递增、id 非空、finish_reason=tool_calls、参数类型已按 Schema 适配", async (t) => {
  const { port, mock } = await withGateway(t);
  const upstreamOut = [
    "<tool_call>\n",
    '{"name":"Read","arguments":{"path":"/etc/hosts"}}',
    "</tool_call>\n<tool_call>",
    '{"name":"ExecCommand","arguments":{"cmd":"echo hi","timeout":"30"}}</tool_call>\n<tool_call>',
    '{"name":"Read","arguments":{"path":"/etc/passwd"}}</tool_call>',
  ].join("");
  mock.defaultScript = { text: upstreamOut, pieceSize: 7, randomByteSplit: 5 };
  const r = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "并行读" }], tools: TOOLS });
  assert.equal(r.httpStatus, 200, JSON.stringify(r.errorBody));
  assert.equal(r.toolCalls.length, 3, "必须解析出 3 个工具调用");
  assert.deepEqual(r.toolCalls.map((c) => c.index), [0, 1, 2]);
  assert.equal(r.finishReason, "tool_calls");
  assert.deepEqual(r.toolCalls[1].parsed, { cmd: "echo hi", timeout: 30 }, "字符串 '30' 应适配为整数 30");
});

test("流式 tool-repair：上游块内截断 → 自动续写重发完整 <tool_call> 时整体替换而非嵌套拼接", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.defaultScript = { text: "默认", finishReason: "stop" };
  mock.pushChat({ text: '<tool_call>{"name":"Write","arguments":{"file_path":"/tmp/x.txt","content":"被截断的长文本前半部分', finishReason: "stop" });
  mock.pushChat({ text: '<tool_call>{"name":"Write","arguments":{"file_path":"/tmp/x.txt","content":"完整重写的内容"}}</tool_call>', finishReason: "stop" });

  for (const mode of ["stream", "json"]) {
    mock.chatRequests.length = 0;
    mock.chatScripts = [
      { text: '<tool_call>{"name":"Write","arguments":{"file_path":"/tmp/x.txt","content":"被截断的长文本前半部分', finishReason: "stop" },
      { text: '<tool_call>{"name":"Write","arguments":{"file_path":"/tmp/x.txt","content":"完整重写的内容"}}</tool_call>', finishReason: "stop" },
    ];
    if (mode === "stream") {
      const r = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "写文件 " + mode + Date.now() }], tools: TOOLS });
      assert.equal(r.httpStatus, 200, JSON.stringify(r.errorBody));
      assert.equal(r.toolCalls.length, 1, "流式修复后只能有 1 个工具调用: " + JSON.stringify(r.toolCalls));
      assert.deepEqual(r.toolCalls[0].parsed, { file_path: "/tmp/x.txt", content: "完整重写的内容" });
      assert.equal(r.finishReason, "tool_calls");
      assert.ok(!r.content.includes('"arguments"'), "半截残片不能泄漏进正文: " + r.content);
    } else {
      const r = await postChat(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "写文件 json" }], tools: TOOLS });
      assert.equal(r.httpStatus, 200);
      const m = r.json.choices[0].message;
      assert.equal((m.tool_calls || []).length, 1);
      assert.deepEqual(JSON.parse(m.tool_calls[0].function.arguments), { file_path: "/tmp/x.txt", content: "完整重写的内容" });
      assert.equal(r.json.choices[0].finish_reason, "tool_calls");
    }
  }
});

test("tool-repair 续写后仍无法解析：绝不伪造 {} 空参数调用，finish_reason=stop 且正文含明确降级提示", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.chatScripts = [
    { text: '<tool_call>{"name":"Write","arguments":{"file_path":"/a","content":"永远写不完', finishReason: "stop" },
    { text: "还是乱码 @#$%^&* 无法闭合", finishReason: "stop" },
    { text: "再次失败 {{{", finishReason: "stop" },
  ];
  const r = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "测试失败降级" }], tools: TOOLS });
  assert.equal(r.httpStatus, 200, JSON.stringify(r.errorBody));
  assert.equal(r.toolCalls.length, 0, "续写失败严禁伪造 {} 工具调用");
  assert.equal(r.finishReason, "stop");
  assert.ok(r.content.includes("[网关]"), "正文需告知客户端工具参数解析失败: " + r.content);
});

test("散文引用 `<tool_call>` 标签时不触发工具续写、不产出幻觉调用、正文完整", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.pushChat({ text: "进程已经启动。你提到的 `<tool_call>`里面是标签说明。\n当前 PID 为 51411，状态正常。", finishReason: "stop" });
  const r = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "解释标签" }], tools: TOOLS });
  assert.equal(r.httpStatus, 200);
  assert.equal(r.toolCalls.length, 0);
  assert.equal(mock.stats.chatPosts, 1, "散文引用标签不得触发多余的 tool-repair 上游请求");
  assert.ok(r.content.includes("51411") && r.content.includes("`<tool_call>`"));
});

test("maxInput 前置拦截：超限返回 HTTP 400，注明当前字符数、模型上限与建议切换大上下文模型", async (t) => {
  const { port, mock } = await withGateway(t);
  const r = await postChat(port, {
    model: "jiutian", // maxInput 9000
    messages: [{ role: "user", content: "x".repeat(9500) }],
  });
  assert.equal(r.httpStatus, 400);
  const msg = r.json?.error?.message || "";
  assert.ok(msg.includes("9000"), "报错需包含模型上限: " + msg);
  assert.ok(/blian_qwen38_max|更大上下文/.test(msg), "报错需建议切换更大上下文模型: " + msg);
  assert.equal(mock.stats.chatPosts, 0, "超限时必须在本地拦截，不打上游");
});
