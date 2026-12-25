import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGateway, __internals } from "../../gateway/app.mjs";
import { Mock139Server } from "../helpers/mock-139-server.mjs";
import { postChat, postChatStream } from "../helpers/sse-client.mjs";

const TOOLS = [
  { type: "function", function: { name: "get_weather", description: "查询指定城市的当前气温", parameters: { type: "object", properties: { city: { type: "string", description: "城市中文名，如 北京" } }, required: ["city"] } } },
  { type: "function", function: { name: "get_time", description: "查询指定时区的当前时间字符串", parameters: { type: "object", properties: { timezone: { type: "string", description: "如 Asia/Shanghai" } }, required: ["timezone"] } } },
];

async function withGateway(t, extraOpts = {}) {
  const mock = await new Mock139Server().start();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-tchoice-"));
  fs.writeFileSync(path.join(tmp, "credentials.json"), JSON.stringify({ sid: "s", cookie: "c" }));
  const gw = createGateway({
    port: 0, dataDir: tmp, adminToken: "t", sessionLog: false,
    aiBaseUrl: mock.aiBaseUrl, mcloudBaseUrl: mock.mcloudBaseUrl, mintUrl: mock.mintUrl,
    ...extraOpts,
  });
  const port = await gw.start(0);
  t.after(async () => {
    try { await gw.stop(); } catch { /* ignore */ }
    try { await mock.stop(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { gw, port, mock };
}

test("流式 tool_choice=required：首轮寒暄文字在缓冲预检中被整轮丢弃，客户端只收到重试后的工具调用", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.chatRequests.length = 0;
  mock.pushChats([
    { text: "你好呀！很高兴见到你，请问有什么可以帮你的吗？", pieceSize: 3 },
    { text: '```tool\n{"name":"get_time","arguments":{"timezone":"Asia/Shanghai"}}\n```', pieceSize: 5 },
  ]);

  const r = await postChatStream(port, {
    model: "blian_qwen38_max", stream: true, tool_choice: "required", tools: TOOLS,
    messages: [{ role: "user", content: "你好呀" }],
  });
  assert.equal(r.httpStatus, 200, JSON.stringify(r.errorBody));
  assert.equal(mock.chatRequests.length, 2, "首轮纯文字 + 重试一次 = 2 次上游请求");
  assert.equal(r.content, "", `首轮被丢弃的寒暄文字绝不能泄漏给客户端，实际 content=${JSON.stringify(r.content)}`);
  assert.equal(r.toolCalls.length, 1);
  assert.equal(r.toolCalls[0].function.name, "get_time");
  assert.equal(r.finishReason, "tool_calls");
  const secondDialogue = mock.chatRequests[1].params?.message || "";
  assert.ok(secondDialogue.includes("系统重试反馈") && secondDialogue.includes("你好呀"), "第二次请求应携带上一轮错误内容反馈");
});

test("流式 tool_choice 指定函数 forced：首轮调错工具被缓冲拦截丢弃，只下发符合 forced 的工具", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.chatRequests.length = 0;
  mock.pushChats([
    { text: '```tool\n{"name":"get_weather","arguments":{"city":"上海"}}\n```', pieceSize: 7 },
    { text: '```tool\n{"name":"get_time","arguments":{"timezone":"Asia/Shanghai"}}\n```', pieceSize: 7 },
  ]);
  const r = await postChatStream(port, {
    model: "blian_qwen38_max", stream: true,
    tool_choice: { type: "function", function: { name: "get_time" } }, tools: TOOLS,
    messages: [{ role: "user", content: "上海天气怎么样？" }],
  });
  assert.equal(r.httpStatus, 200, JSON.stringify(r.errorBody));
  assert.equal(r.toolCalls.length, 1, "首轮错误的 get_weather 不得发给客户端");
  assert.equal(r.toolCalls[0].function.name, "get_time");
  assert.equal(r.toolCalls[0].index, 0, "工具 index 必须重新从 0 开始连续编号");
  assert.equal(r.content, "");
  assert.equal(r.finishReason, "tool_calls");
});

test("流式 tool_choice=required：重试次数耗尽仍纯文字时如实返回模型输出，绝不伪造空参数调用", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.chatRequests.length = 0;
  for (let i = 0; i < 3; i++) mock.pushChat({ text: `第${i + 1}次仍然只回文字`, pieceSize: 4 });
  const r = await postChatStream(port, {
    model: "blian_qwen38_max", stream: true, tool_choice: "required", tools: TOOLS,
    messages: [{ role: "user", content: "打个招呼" }],
  });
  assert.equal(r.httpStatus, 200, JSON.stringify(r.errorBody));
  assert.equal(mock.chatRequests.length, 3, "最多初始 1 次 + 重试 2 次 = 3 次，不得无限重试或叠加 nudge");
  assert.equal(r.toolCalls.length, 0, "重试失败绝不伪造 tool_calls");
  assert.equal(r.content, "第3次仍然只回文字", "重试耗尽后如实下发最后一次真实回复，不拼接前几轮废弃文字");
  assert.equal(r.finishReason, "stop");
});

test("非流式 tool_choice：required 纯文字与 forced 调错工具均触发反馈重试", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.chatRequests.length = 0;
  mock.pushChats([
    { text: "你好，请问需要什么帮助？" },
    { text: '```tool\n{"name":"get_time","arguments":{"timezone":"Asia/Shanghai"}}\n```' },
  ]);
  const r1 = await postChat(port, {
    model: "blian_qwen38_max", stream: false, tool_choice: "required", tools: TOOLS,
    messages: [{ role: "user", content: "你好呀" }],
  });
  assert.equal(r1.httpStatus, 200);
  assert.equal(r1.json.choices[0].message.tool_calls?.length, 1);
  assert.equal(r1.json.choices[0].message.tool_calls[0].function.name, "get_time");
  assert.equal(r1.json.choices[0].finish_reason, "tool_calls");

  mock.pushChats([
    { text: '```tool\n{"name":"get_weather","arguments":{"city":"上海"}}\n```' },
    { text: '```tool\n{"name":"get_time","arguments":{"timezone":"Asia/Shanghai"}}\n```' },
  ]);
  const r2 = await postChat(port, {
    model: "blian_qwen38_max", stream: false,
    tool_choice: { type: "function", function: { name: "get_time" } }, tools: TOOLS,
    messages: [{ role: "user", content: "上海天气" }],
  });
  assert.equal(r2.httpStatus, 200);
  const calls = r2.json.choices[0].message.tool_calls || [];
  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, "get_time", "非流式 forced 也禁止下发调错的 get_weather");
});

test("tool_choice=auto 普通流式不做预检缓冲：首块正文立即下发且多轮工具块照常流式解析", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.chatRequests.length = 0;
  mock.pushChat({ text: "上海现在 18 度。", pieceSize: 4 });
  const r = await postChatStream(port, {
    model: "blian_qwen38_flash", stream: true, tool_choice: "auto", tools: TOOLS,
    messages: [{ role: "user", content: "上海天气" }],
  });
  assert.equal(r.httpStatus, 200);
  assert.equal(r.content, "上海现在 18 度。");
  assert.equal(r.finishReason, "stop");
  assert.equal(mock.chatRequests.length, 1);
});

test("提示词与约束辅助函数：不引入清单外编程工具词汇，tool_choice 判定严格", () => {
  const prompt = __internals.renderToolsPrompt(TOOLS);
  for (const bad of ["ExecCommand", "shell 命令", "bash", "terminal", "Edit 分段", "<tool_call>"]) {
    assert.ok(!prompt.includes(bad), `通用工具清单提示词不得出现注入触发词/标签：${bad}`);
  }
  assert.ok(prompt.includes("```tool\n") && prompt.includes("get_weather") && prompt.includes("get_time"));
  assert.ok(__internals.satisfiesToolChoice(["get_time"], { required: true, forced: "get_time" }));
  assert.ok(!__internals.satisfiesToolChoice(["get_weather"], { required: true, forced: "get_time" }));
  assert.ok(!__internals.satisfiesToolChoice([], { required: true, forced: "" }));
  assert.ok(__internals.satisfiesToolChoice(["get_weather"], { required: false, forced: "" }));
  const forcedDir = __internals.renderToolChoiceDirective({ required: true, forced: "get_time" }, TOOLS);
  assert.ok(forcedDir.includes('"timezone":"Asia/Shanghai"'), "forced 指令示例应从 Schema description 提取真实示例值");
});

test("工具说明与 tool_choice 要求前置到对话正文之前、用户最新问题位于末尾（规避上游 data_boundary 把尾部工具说明误判为用户资料）", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.chatRequests.length = 0;
  mock.pushChat({ text: '```tool\n{"name":"get_weather","arguments":{"city":"广州"}}\n```' });
  const r = await postChat(port, {
    model: "blian_qwen38_flash", stream: false, tools: TOOLS, tool_choice: "required",
    messages: [
      { role: "system", content: "你是助手" },
      { role: "user", content: "用户最新问题：查一下广州气温" },
    ],
  });
  assert.equal(r.httpStatus, 200);
  const sent = mock.chatRequests[0].params?.message || "";
  const idxTools = sent.indexOf("# 可用工具");
  const idxChoice = sent.indexOf("# 本轮调用要求");
  const idxUserQ = sent.indexOf("用户最新问题：查一下广州气温");
  assert.ok(idxTools >= 0 && idxChoice > idxTools && idxUserQ > idxChoice, `顺序应为 可用工具(${idxTools}) < 本轮要求(${idxChoice}) < 用户问题(${idxUserQ})`);
  assert.ok(sent.trim().includes("如需调用上面列出的工具来处理上述请求"));
});
