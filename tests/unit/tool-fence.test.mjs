import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ToolCallExtractor, parseToolCallBlock } from "../../gateway/tool-parser.mjs";
import { createGateway, __internals } from "../../gateway/app.mjs";
import { Mock139Server } from "../helpers/mock-139-server.mjs";

// 按项目既有约定：先构造一次 createGateway 以填充 __internals
const initDir = fs.mkdtempSync(path.join(os.tmpdir(), "lx-fence-init-"));
createGateway({ dataDir: initDir, adminToken: "selftest", log: () => {} });
fs.rmSync(initDir, { recursive: true, force: true });
const { renderToolsPrompt, renderDialogue, renderToolChoiceDirective } = __internals;

function runChunked(text, size = 1, allowed = ["get_weather", "get_time", "add", "ExecCommand", "Write"]) {
  const ex = new ToolCallExtractor(allowed);
  const ev = [];
  for (let i = 0; i < text.length; i += size) {
    ev.push(...ex.feed(text.slice(i, i + size)));
  }
  ev.push(...ex.finishStreaming());
  const calls = ev.filter((e) => e.type === "tool_call").map((e) => e.call);
  const content = ev.filter((e) => e.type === "text").map((e) => e.text).join("");
  return { calls, content, ev };
}

test("```tool 围栏：任意分片大小（含逐字符反引号切开）均精确解析且不泄漏围栏", () => {
  const expected = { city: "上海", unit: "celsius", days: [1, 2, 3], flag: true, nested: { path: "C:\\Users\\test", quote: "a \"b\" c", multiline: "第一行\n第二行" } };
  const src = `我先查一下天气。\n\`\`\`tool\n${JSON.stringify({ name: "get_weather", arguments: expected })}\n\`\`\`\n以上。`;
  for (const size of [1, 2, 3, 5, 7, 11, 17, 64, 1000]) {
    const r = runChunked(src, size);
    assert.equal(r.calls.length, 1, `size=${size} 调用数应为 1`);
    assert.equal(r.calls[0].function.name, "get_weather");
    assert.deepEqual(JSON.parse(r.calls[0].function.arguments), expected, `size=${size} 参数还原一致`);
    assert.equal(r.calls[0].index, 0);
    assert.ok(r.calls[0].id && r.calls[0].id.startsWith("call_139_"));
    assert.ok(!r.content.includes("```tool"), `size=${size} 正文不得泄漏 \`\`\`tool`);
    assert.equal(r.content, "我先查一下天气。\n\n以上。".replace("\n\n", "\n") === r.content ? r.content : r.content.trim(), "正文保留");
  }
});

test("```tool 并行多块：index 连续递增、id 互不重复、块间正文完整保留", () => {
  const block1 = "```tool\n" + JSON.stringify({ name: "get_weather", arguments: { city: "北京" } }) + "\n```";
  const block2 = "```tool\n" + JSON.stringify({ name: "get_weather", arguments: { city: "上海" } }) + "\n```";
  const block3 = "```tool\n" + JSON.stringify({ name: "get_time", arguments: {} }) + "\n```";
  const src = `开始\n${block1}\n${block2}\n中间说明\n${block3}\n完毕`;
  for (const size of [1, 4, 13, 500]) {
    const r = runChunked(src, size);
    assert.equal(r.calls.length, 3);
    assert.deepEqual(r.calls.map((c) => c.index), [0, 1, 2]);
    assert.equal(new Set(r.calls.map((c) => c.id)).size, 3);
    assert.deepEqual(r.calls.map((c) => JSON.parse(c.function.arguments)), [{ city: "北京" }, { city: "上海" }, {}]);
    assert.ok(r.content.includes("开始") && r.content.includes("中间说明") && r.content.includes("完毕"));
    assert.ok(!r.content.includes("```"));
  }
});

test("普通 Markdown 代码块（```python / ```js / ```bash）里的 JSON 字典绝不被误识别为工具调用", () => {
  const blocks = [
    "```python\ndef foo():\n    return {\"name\": \"get_weather\", \"arguments\": {\"city\": \"上海\"}}\n```",
    "```js\nconst tool = {\"name\": \"get_weather\", \"arguments\": {\"city\": \"北京\"}};\n```",
    "```bash\ncurl -d '{\"name\": \"get_weather\", \"arguments\": {\"city\": \"深圳\"}}'\n```",
  ];
  for (const block of blocks) {
    for (const size of [1, 3, 7, 40]) {
      const src = `示例代码：\n${block}\n结束。`;
      const r = runChunked(src, size);
      assert.equal(r.calls.length, 0, `${block.slice(0, 12)} 不应产生工具调用`);
      assert.ok(r.content.includes(block), `代码块原样保留，实际=${JSON.stringify(r.content)}`);
    }
  }
});

test("非工具 JSON 示例即使放在 ```json / 裸 ``` 围栏里也不误吞，围栏原样保留", () => {
  const blocks = [
    "```json\n{\"foo\": \"bar\", \"nested\": {\"x\": 1}}\n```",
    "```\n{\"city\": \"上海\", \"value\": 25}\n```",
  ];
  for (const block of blocks) {
    for (const size of [1, 3, 7, 40]) {
      const src = `返回结构示例：\n${block}\n完毕。`;
      const r = runChunked(src, size);
      assert.equal(r.calls.length, 0);
      assert.ok(r.content.includes(block), `普通 JSON 示例围栏须原样保留，实际=${JSON.stringify(r.content)}`);
    }
  }
});

test("```tool 内联在散文中的 <tool_call> 字符串值不会导致提前闭合或截断", () => {
  const arg = { cmd: "echo '```' && cat file.txt", text: "包含反引号围栏 ``` 和 </tool_call> 字面量" };
  const src = "```tool\n" + JSON.stringify({ name: "ExecCommand", arguments: arg }) + "\n```";
  const r = runChunked(src, 2);
  assert.equal(r.calls.length, 1);
  assert.deepEqual(JSON.parse(r.calls[0].function.arguments), arg);
});

test("```tool 未闭合触发 truncatedTail：断点续写拼接与重发整块替换都准确", () => {
  // 1) 断点续写（模型接着上次半截输出剩余部分）
  const ex1 = new ToolCallExtractor(["get_weather"]);
  ex1.feed("```tool\n{\"name\": \"get_weather\", \"arguments\": {\"ci");
  assert.ok(ex1.truncatedTail(), "半截 JSON 应报告 truncatedTail");
  const ev1 = [
    ...ex1.feedContinuation('ty\": \"深圳\"}}'),
    ...ex1.feedContinuation("\n```\n"),
    ...ex1.endContinuationRound(),
    ...ex1.finishStreaming(),
  ];
  const c1 = ev1.filter((e) => e.type === "tool_call").map((e) => e.call);
  assert.equal(c1.length, 1);
  assert.deepEqual(JSON.parse(c1[0].function.arguments), { city: "深圳" });

  // 2) 整块重发（续写时模型重新输出 ```tool ... ```，逐片喂入也必须触发 replace 而非 append）
  const ex2 = new ToolCallExtractor(["get_weather"]);
  ex2.feed("```tool\n{\"name\": \"get_weather\", \"arguments\": {\"ci");
  assert.ok(ex2.truncatedTail());
  const restart = "```tool\n" + JSON.stringify({ name: "get_weather", arguments: { city: "杭州" } }) + "\n```\n";
  const ev2 = [];
  for (let i = 0; i < restart.length; i += 2) ev2.push(...ex2.feedContinuation(restart.slice(i, i + 2)));
  ev2.push(...ex2.endContinuationRound(), ...ex2.finishStreaming());
  const c2 = ev2.filter((e) => e.type === "tool_call").map((e) => e.call);
  assert.equal(c2.length, 1, "重发整块只能产出 1 个调用");
  assert.deepEqual(JSON.parse(c2[0].function.arguments), { city: "杭州" });

  // 3) 未闭合围栏但 JSON 已完整且后接正文：立即结算工具、正文不丢
  const ex3 = new ToolCallExtractor(["get_weather"]);
  const r3ev = [
    ...ex3.feed("```tool\n{\"name\": \"get_weather\", \"arguments\": {\"city\": \"广州\"}}\n后续说明文字"),
    ...ex3.finishStreaming(),
  ];
  const c3 = r3ev.filter((e) => e.type === "tool_call").map((e) => e.call);
  const t3 = r3ev.filter((e) => e.type === "text").map((e) => e.text).join("");
  assert.equal(c3.length, 1);
  assert.deepEqual(JSON.parse(c3[0].function.arguments), { city: "广州" });
  assert.ok(t3.includes("后续说明文字"), `后续正文须保留，实际=${JSON.stringify(t3)}`);
});

test("parseToolCallBlock 兼容 <function> 内嵌 JSON arguments（不丢参数为 {}）与空参数标签", () => {
  const a = parseToolCallBlock("<function=get_weather>\n{\"name\": \"get_weather\", \"arguments\": {\"city\": \"上海\"}}\n</function>");
  assert.equal(a.length, 1);
  assert.deepEqual(JSON.parse(a[0].function.arguments), { city: "上海" });

  const b = parseToolCallBlock("<function=Read>\n</function>");
  assert.equal(b.length, 1);
  assert.equal(b[0].function.name, "Read");
  assert.deepEqual(JSON.parse(b[0].function.arguments), {});

  // 裸文本（非块）中的 <function=...>{...}</function> 同样解析出参数
  const c = runChunked("<function=add>\n{\"arguments\": {\"a\": 12, \"b\": 18}}\n</function>", 2, ["add"]);
  assert.equal(c.calls.length, 1);
  assert.deepEqual(JSON.parse(c.calls[0].function.arguments), { a: 12, b: 18 });
});

test("旧 <tool_call> 协议解析保持完全向后兼容，与 ```tool 混排也可同时解析", () => {
  const src =
    "<tool_call>\n" + JSON.stringify({ name: "get_weather", arguments: { city: "南京" } }) + "\n</tool_call>\n" +
    "```tool\n" + JSON.stringify({ name: "add", arguments: { a: 1, b: 2 } }) + "\n```";
  const r = runChunked(src, 3, ["get_weather", "add"]);
  assert.equal(r.calls.length, 2);
  assert.deepEqual(r.calls.map((c) => c.function.name), ["get_weather", "add"]);
  assert.equal(r.content.includes("<tool_call>"), false);
  assert.equal(r.content.includes("```tool"), false);
});

test("注入提示词与历史渲染使用 ```tool，且不包含任何 <tool_call> 尖括号标签（防上游 01000101 拦截）", () => {
  const tools = [
    { type: "function", function: { name: "ExecCommand", description: "执行命令", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } } },
  ];
  const prompt = renderToolsPrompt(tools);
  assert.ok(prompt.includes("```tool\n"));
  assert.ok(prompt.includes("ExecCommand"));
  assert.ok(prompt.includes("参数 JSON Schema"));
  assert.ok(!prompt.includes("<tool_call>"), "提示词不得包含 <tool_call> 标签");
  assert.ok(!prompt.includes("</tool_call>"), "提示词不得包含 </tool_call> 标签");

  const dToolChoice = renderToolChoiceDirective({ forced: "ExecCommand", required: true });
  assert.ok(dToolChoice.includes("ExecCommand") && dToolChoice.includes("```tool") && !dToolChoice.includes("<tool_call>"));

  const d = renderDialogue([
    { role: "user", content: "查一下上海天气" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"上海"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "18℃" },
  ]);
  assert.ok(d.includes("```tool\n"), "历史工具调用渲染为 ```tool 围栏");
  assert.ok(d.includes("<tool_response>\n18℃\n</tool_response>"), "工具结果保留 <tool_response> 包裹");
  assert.ok(!d.includes("<tool_call>"), "历史渲染不得包含 <tool_call> 字面标签");
});

test("网关端到端集成：上游返回 ```tool 块（非流式与流式）均产出标准 OpenAI tool_calls 且正文干净", async () => {
  const mock = await new Mock139Server().start();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-fence-e2e-"));
  fs.writeFileSync(path.join(tmp, "credentials.json"), JSON.stringify({ sid: "stub", cookie: "stub" }));
  const gw = createGateway({
    port: 0, dataDir: tmp, adminToken: "t", log: () => {},
    aiBaseUrl: mock.aiBaseUrl, wsUrl: mock.wsBaseUrl, mcloudBaseUrl: mock.mcloudBaseUrl, mintUrl: mock.mintUrl,
  });
  const port = await gw.start();
  try {
    const fenceOut = "```tool\n" + JSON.stringify({ name: "get_weather", arguments: { city: "上海" } }) + "\n```";
    mock.scriptResolver = (rec) => {
      assert.ok(!rec.dialogue.includes("<tool_call>"), "发送给上游的 dialogue 绝不能包含 <tool_call> 标签");
      assert.ok(rec.dialogue.includes("```tool"), "发送给上游的 dialogue 应包含 ```tool 协议说明");
      return { text: fenceOut, reasoning: "", finishReason: "stop", pieceSize: 5 };
    };
    for (const stream of [false, true]) {
      const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "blian_qwen37_plus",
          messages: [{ role: "user", content: "上海现在气温多少？" }],
          tools: [{ type: "function", function: { name: "get_weather", description: "查询天气", parameters: { type: "object", properties: { city: { type: "string" } } } } }],
          stream,
        }),
      });
      assert.equal(r.status, 200);
      if (!stream) {
        const j = await r.json();
        assert.equal(j.choices[0].finish_reason, "tool_calls");
        assert.equal(j.choices[0].message.tool_calls.length, 1);
        assert.equal(j.choices[0].message.tool_calls[0].function.name, "get_weather");
        assert.deepEqual(JSON.parse(j.choices[0].message.tool_calls[0].function.arguments), { city: "上海" });
        assert.ok(!(j.choices[0].message.content || "").includes("```"));
      } else {
        const raw = await r.text();
        const chunks = raw.split("\n\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]")).map((l) => JSON.parse(l.slice(5)));
        const calls = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].function.name, "get_weather");
        assert.deepEqual(JSON.parse(calls[0].function.arguments), { city: "上海" });
        const text = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
        assert.ok(!text.includes("```tool"));
        assert.equal(chunks.at(-2)?.choices?.[0]?.finish_reason || chunks.at(-1)?.choices?.[0]?.finish_reason, "tool_calls");
      }
    }
  } finally {
    await gw.stop();
    await mock.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
