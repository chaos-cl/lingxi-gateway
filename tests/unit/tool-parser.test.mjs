import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as tp from "../../gateway/tool-parser.mjs";

const { ToolCallExtractor, ThinkingSplitter, parseToolCallBlock } = tp;

function collectFromChunks(text, step, allowed = ["Read", "Write", "ExecCommand", "mcp__dosbox__screen_capture"], extraOpts = {}) {
  const ex = new ToolCallExtractor(allowed, null, { captureDir: null, ...extraOpts });
  const events = [];
  if (step <= 0) events.push(...ex.feed(text));
  else for (let i = 0; i < text.length; i += step) events.push(...ex.feed(text.slice(i, i + step)));
  if (extraOpts.beforeFinish) events.push(...extraOpts.beforeFinish(ex));
  events.push(...ex.finishStreaming());
  return normalizeForCompare(events);
}

/** 汇总文本相邻段与工具调用，消除 chunk 切分导致的 text 分段粒度差异 */
function normalizeForCompare(events) {
  const out = [];
  for (const e of events) {
    if (e.type === "text") {
      if (!e.text) continue;
      if (out.length && out[out.length - 1].type === "text") out[out.length - 1].text += e.text;
      else out.push({ type: "text", text: e.text });
    } else if (e.type === "tool_call") {
      out.push({ type: "tool_call", index: e.call.index, name: e.call.function.name, args: JSON.parse(e.call.function.arguments) });
    } else {
      out.push(e);
    }
  }
  return out;
}

const CASES = [
  {
    name: "散文中反引号引用孤立 `<tool_call>` 标签后接中文解释（线上真实故障样本）",
    input: "好的，10 个调用已全部发出。你看到的 `<tool_call>`里面是：\n进程还在：51411。\n接下来我会继续检查服务状态并汇总结果。",
    verify(out) {
      assert.equal(out.filter((e) => e.type === "tool_call").length, 0, "散文里的 <tool_call> 绝不能被当成工具调用");
      const text = out.filter((e) => e.type === "text").map((e) => e.text).join("");
      assert.ok(text.includes("<tool_call>`里面是："), "孤立标签及后续散文必须完整保留在正文中，不丢字: " + text);
      assert.ok(text.endsWith("接下来我会继续检查服务状态并汇总结果。"), "后续正文完整: " + text);
    },
  },
  {
    name: "普通散文提及 <tool_call> 后接非 JSON 句子，流结束回退正文不丢字",
    input: "工具调用标签 <tool_call> 是给模型看的协议格式，正文写到这里结束。",
    verify(out) {
      assert.equal(out.filter((e) => e.type === "tool_call").length, 0);
      const text = out.filter((e) => e.type === "text").map((e) => e.text).join("");
      assert.ok(text.includes("<tool_call> 是给模型看的协议格式"), "回退后正文完整: " + text);
      assert.ok(text.endsWith("结束。"));
    },
  },
  {
    name: "未闭合但内容为普通散文的孤立 <tool_call>（即使流中断也不伪造 {} 调用）",
    input: "前面解释完毕。\n<tool_call>\n其实这里我想说的是普通文字而不是调用。",
    verify(out) {
      assert.equal(out.filter((e) => e.type === "tool_call").length, 0, "非工具散文禁止伪造工具调用");
      const text = out.filter((e) => e.type === "text").map((e) => e.text).join("");
      assert.ok(text.includes("其实这里我想说的是普通文字而不是调用。"), "散文尾部不丢失: " + text);
    },
  },
  {
    name: "JSON 字符串值内部内嵌 </tool_call> 与 <tool_call> 字面标签不误切状态",
    input: '解释如下：<tool_call>{"name":"Write","arguments":{"file_path":"/a.txt","content":"示例：在 JSON 字符串里写 </tool_call> 和 <tool_call> 以及 \\\\"引号\\\\" 不能切断标签"}}</tool_call> 完毕。',
    verify(out) {
      const calls = out.filter((e) => e.type === "tool_call");
      assert.equal(calls.length, 1, "应恰好解析出 1 个工具调用: " + JSON.stringify(out));
      assert.equal(calls[0].name, "Write");
      assert.ok(calls[0].args.content.includes("</tool_call>"), "字符串内的 </tool_call> 完整保留为参数值: " + calls[0].args.content);
      assert.ok(calls[0].args.content.includes("<tool_call>"), "字符串内的 <tool_call> 完整保留为参数值");
      const text = out.filter((e) => e.type === "text").map((e) => e.text).join("");
      assert.ok(text.startsWith("解释如下：") && text.includes("完毕。"), "前后正文完整: " + JSON.stringify(text));
    },
  },
  {
    name: "参数末尾 } 与 </tool_call> 同一分片到达不吞括号",
    input: '<tool_call>{"name":"Read","arguments":{"path":"/etc/hosts"}}</tool_call>',
    verify(out) {
      const calls = out.filter((e) => e.type === "tool_call");
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].args, { path: "/etc/hosts" });
    },
  },
  {
    name: "并行 3 个工具调用 index 从 0 连续递增、id 非空、arguments 均可 JSON.parse",
    input: '<tool_call>{"name":"Read","arguments":{"path":"/a"}}</tool_call>\n<tool_call>{"name":"Read","arguments":{"path":"/b"}}</tool_call><tool_call>{"name":"ExecCommand","arguments":{"cmd":"ls"}}</tool_call>',
    verify(out) {
      const calls = out.filter((e) => e.type === "tool_call");
      assert.equal(calls.length, 3);
      assert.deepEqual(calls.map((c) => c.index), [0, 1, 2]);
      assert.deepEqual(calls.map((c) => c.args), [{ path: "/a" }, { path: "/b" }, { cmd: "ls" }]);
      const text = out.filter((e) => e.type === "text").map((e) => e.text).join("");
      assert.ok(!text.includes("</tool_call>") && !text.includes("<tool_call>"), "闭合标签绝不泄漏到正文: " + text);
    },
  },
  {
    name: "多个标签前缀跨分片切碎时尾缓冲防泄漏（混合正文与工具）",
    input: '前置说明。<tool_call>{"name":"mcp__dosbox__screen_capture","arguments":{}}</tool_call>后置总结，结束。',
    verify(out) {
      const calls = out.filter((e) => e.type === "tool_call");
      assert.equal(calls.length, 1);
      const text = out.filter((e) => e.type === "text").map((e) => e.text).join("");
      assert.equal(text, "前置说明。后置总结，结束。");
    },
  },
  {
    name: "闭合后格式损坏的工具块不伪造空参数 {}（降级为明确错误说明文本）",
    input: '<tool_call>{"name":"Write","arguments":{"file_path": 坏掉的值: ???}}</tool_call>',
    verify(out) {
      const calls = out.filter((e) => e.type === "tool_call");
      assert.equal(calls.length, 0, "非法参数块严禁伪造 {} 空参数发射，避免下游缺必填参数死循环");
      const text = out.filter((e) => e.type === "text").map((e) => e.text).join("");
      assert.ok(text.includes("[网关]") && text.includes("Write"), "必须给出包含工具名的明确降级说明: " + text);
    },
  },
];

for (const c of CASES) {
  for (const [label, step] of [["非流式(一次性)", 0], ["流式步长1", 1], ["流式步长2", 2], ["流式步长3", 3], ["流式步长7", 7]]) {
    test(`ToolCallExtractor 参数化一致性 [${label}]：${c.name}`, () => {
      const out = collectFromChunks(c.input, step);
      c.verify(out);
    });
  }
}

test("tool-repair 续写：模型从头重发完整 <tool_call> 时整体替换旧残片，不嵌套拼接、不产生重复调用", () => {
  for (const step of [0, 1, 3]) {
    const ex = new ToolCallExtractor(["Write"], null, { captureDir: null });
    const prefix = '先写文件。<tool_call>{"name":"Write","arguments":{"file_path":"/tmp/a.txt","content":"这是一段非常长而且被上游截断的';
    const ev1 = [];
    for (let i = 0; i < prefix.length; i += (step || prefix.length)) ev1.push(...ex.feed(prefix.slice(i, i + (step || prefix.length))));
    assert.ok(ex.truncatedTail(), "真正截断的 JSON 块必须被识别为 truncatedTail");
    // 模型续写时无视“不要重头”的指令，直接从头发了一个完整的新块（甚至尾部带了换行散文）
    const repairOut = '\n<tool_call>{"name":"Write","arguments":{"file_path":"/tmp/a.txt","content":"完整补全后的正文"}}</tool_call>\n已完成写入。';
    const ev2 = [];
    for (let i = 0; i < repairOut.length; i += (step || repairOut.length)) ev2.push(...ex.feedContinuation(repairOut.slice(i, i + (step || repairOut.length))));
    ev2.push(...ex.finishStreaming());
    const all = normalizeForCompare([...ev1, ...ev2]);
    const calls = all.filter((e) => e.type === "tool_call");
    assert.equal(calls.length, 1, "重发完整块后只应得到 1 个干净调用，不应嵌套或重复: " + JSON.stringify(all));
    assert.equal(calls[0].index, 0);
    assert.deepEqual(calls[0].args, { file_path: "/tmp/a.txt", content: "完整补全后的正文" });
    const text = all.filter((e) => e.type === "text").map((e) => e.text).join("");
    assert.ok(text.includes("先写文件。") && text.includes("已完成写入。"), `正文衔接正常不丢字: ${text}`);
    assert.ok(!text.includes('"file_path"'), "旧半截 JSON 残片不能泄漏到正文");
  }
});

test("tool-repair 续写：模型从断点续写半截 JSON（不重发开标签）时正确拼接闭合", () => {
  const ex = new ToolCallExtractor(["Write"], null, { captureDir: null });
  ex.feed('<tool_call>{"name":"Write","arguments":{"file_path":"/b.txt","content":"前半段');
  assert.ok(ex.truncatedTail());
  const ev = [...ex.feedContinuation('后半段"}}</tool_call>，结束。'), ...ex.finishStreaming()];
  const norm = normalizeForCompare(ev);
  const calls = norm.filter((e) => e.type === "tool_call");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { file_path: "/b.txt", content: "前半段后半段" });
});

test("tool-repair 续写后仍损坏：禁止伪造 {} 参数，输出清晰降级文本", () => {
  const ex = new ToolCallExtractor(["Write"], null, { captureDir: null });
  ex.feed('<tool_call>{"name":"Write","arguments":{"file_path":"/c.txt","content":"截断');
  ex.feedContinuation("仍然完全不是 JSON @@@###");
  const ev = ex.finishStreaming();
  const norm = normalizeForCompare(ev);
  assert.equal(norm.filter((e) => e.type === "tool_call").length, 0, "修复失败严禁发射空参数 {} 调用");
  assert.ok(norm.some((e) => e.type === "text" && e.text.includes("[网关]")));
});

test("ThinkingSplitter：</thinking> 跨分片切碎时绝不向 reasoning 或 content 泄漏半截标签", () => {
  const input = "<thinking>先分析一个问题</thinking>这是正式回答。";
  for (const step of [0, 1, 2, 3, 4, 5]) {
    const sp = new ThinkingSplitter();
    const ev = [];
    if (step === 0) ev.push(...sp.feed(input));
    else for (let i = 0; i < input.length; i += step) ev.push(...sp.feed(input.slice(i, i + step)));
    ev.push(...sp.flush());
    const reasoning = ev.filter((e) => e.type === "reasoning").map((e) => e.text).join("");
    const content = ev.filter((e) => e.type === "content").map((e) => e.text).join("");
    assert.equal(reasoning, "先分析一个问题", `step=${step} reasoning 泄漏: ${JSON.stringify(reasoning)}`);
    assert.equal(content, "这是正式回答。", `step=${step} content 异常: ${JSON.stringify(content)}`);
  }
});

test("deterministic id：相同 index+名称+参数生成相同的非空 id，不同 index 生成不同 id", () => {
  const a = parseToolCallBlock('{"name":"Read","arguments":{"path":"/x"}}', 0)[0];
  const b = parseToolCallBlock('{"name":"Read","arguments":{"path":"/x"}}', 0)[0];
  const c = parseToolCallBlock('{"name":"Read","arguments":{"path":"/x"}}', 1)[0];
  assert.ok(a.id && a.id === b.id && a.id !== c.id);
});

test("parseToolCallBlock 单引号与未转义换行宽松修复", () => {
  const calls = parseToolCallBlock(`{'name': 'ExecCommand', 'arguments': {'cmd': 'echo 'hello'\\nworld',}}`, 0);
  assert.equal(calls.length, 1);
  const args = JSON.parse(calls[0].function.arguments);
  assert.ok(typeof args.cmd === "string" && args.cmd.includes("world"));
  void fs; void os; void path;
});
