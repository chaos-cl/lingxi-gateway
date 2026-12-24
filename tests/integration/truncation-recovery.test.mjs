import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGateway } from "../../gateway/app.mjs";
import { __internals } from "../../gateway/app.mjs";
import { Mock139Server, aiSseFrame, makeFlowEvent } from "../helpers/mock-139-server.mjs";
import { postChat, postChatStream } from "../helpers/sse-client.mjs";

async function withGateway(t, extraOpts = {}) {
  const mock = await new Mock139Server().start();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-trunc-"));
  fs.writeFileSync(path.join(tmp, "credentials.json"), JSON.stringify({ sid: "s", cookie: "c" }));
  const logs = [];
  const gw = createGateway({
    port: 0, dataDir: tmp, adminToken: "t", sessionLog: false,
    aiBaseUrl: mock.aiBaseUrl, mcloudBaseUrl: mock.mcloudBaseUrl, mintUrl: mock.mintUrl,
    onLog: (l) => logs.push(l),
    ...extraOpts,
  });
  const port = await gw.start();
  t.after(async () => {
    await gw.stop();
    await mock.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { gw, port, mock, logs };
}

test("WSS 上游多帧流式 delta 与 final fullContent 快照不重复累加，客户端完整收到正文", async (t) => {
  const { port, mock } = await withGateway(t);
  // 显式 rawWssEvents：模拟真实上游 update(deltaContent) 后 final(fullContent 为全文快照) 的序列
  const mk = (payload) => ({ type: "res", event: "agent", header: {}, payload: { modelName: "Qwen3.8-Max", agentType: "lingxi", ...payload } });
  const bid = "b-1";
  mock.pushChat({
    rawWssEvents: [
      mk({ phase: "started" }),
      mk({ stream: "lifecycle", phase: "start", index: 0 }),
      mk({ stream: "assistant", phase: "start", index: 1, blocks: [{ blockId: bid, blockType: "content", phase: "start" }] }),
      mk({ stream: "assistant", phase: "update", index: 2, blocks: [{ blockId: bid, blockType: "content", phase: "update", deltaContent: { content: "这是第一段" } }] }),
      mk({ stream: "assistant", phase: "update", index: 3, blocks: [{ blockId: bid, blockType: "content", phase: "update", deltaContent: { content: "，这是尾段" } }] }),
      mk({ stream: "assistant", phase: "final", index: 4, blocks: [{ blockId: bid, blockType: "content", phase: "final", fullContent: "这是第一段，这是尾段" }] }),
      mk({ stream: "assistant", phase: "final", index: 5, blocks: [{ blockId: "t-rec", blockType: "tool", phase: "final", title: "执行工具", reference: { resultRecommend: { queryList: [{ query: "猜你想问" }] } } }] }),
      mk({ stream: "lifecycle", phase: "final", index: 6 }),
    ],
  });
  const r = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "分片去重测试" }] });
  assert.equal(r.httpStatus, 200, JSON.stringify(r.errorBody));
  assert.equal(r.content, "这是第一段，这是尾段", "final fullContent 不得重复拼到 delta 正文后面");
  assert.equal(r.finishReason, "stop");
});

test("WSS 多段 content block（带图中间段 + 最终答案段）合并时不粘连且完整", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.pushChat({
    segments: [
      { toolTitle: "图片读取" },
      { text: "图片正中央的数字是7、2、9、4。" },
      { text: "7294" },
    ],
    finishReason: "stop",
  });
  const r = await postChat(port, { model: "blian_qwen38_flash", messages: [{ role: "user", content: "图里数字" }] });
  assert.equal(r.httpStatus, 200, r.rawText);
  assert.equal(r.json.choices[0].message.content, "图片正中央的数字是7、2、9、4。\n\n7294");
  assert.equal(r.json.choices[0].finish_reason, "stop");
});

test("流前配额错误（上游 errorCode 配额/限流）准确返回 HTTP 429 而非 200 SSE 错误", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.pushChat({ preError: { status: 429, code: "QUOTA_EXCEEDED", message: "今日调用配额已耗尽" } });
  const r = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "配额测试" }] });
  assert.equal(r.httpStatus, 429, "流前配额耗尽必须返回真实 HTTP 429: " + JSON.stringify(r));
  assert.ok((r.errorBody?.error?.message || "").includes("配额"));
});

test("上游鉴权失效触发重铸重试后仍 401（重铸阶段会话失效）时返回 HTTP 401", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.pushChat({ preError: { status: 401, code: "01000002", message: "鉴权失败，token 已过期" } });
  // 上游返回 01000002 触发网关 invalidate + 重铸，将重铸接口设为会话过期（mintPosts=1 后重铸失败）
  const origResolver = mock.scriptResolver;
  mock.scriptResolver = (rec, m) => {
    if (m.stats.mintPosts >= 1) m.mintMode = "expired";
    return { preError: { status: 401, code: "01000002", message: "鉴权失败，token 已过期" } };
  };
  void origResolver;
  const r = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "鉴权测试" }] });
  assert.equal(r.httpStatus, 401, "鉴权失败必须返回 HTTP 401: " + JSON.stringify(r));
});

test("WSS 未收到 lifecycle:final 即断连：不谎报 finish_reason=stop（报 length 或错误帧），已收正文保留", async (t) => {
  const { port, mock } = await withGateway(t);
  // 每次都在吐出半截正文后不发 lifecycle:final 直接关闭 WS
  mock.scriptResolver = () => ({
    text: "已到达的半截正文。",
    finishReason: null, // 不发 stop / 不发 lifecycle final，发完关闭 WS
  });
  const r = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "无法恢复的断流" }] }, { allowErrorFrame: true });
  assert.equal(r.httpStatus, 200);
  assert.ok(r.sawError || r.finishReason === "length", `必须输出 finish_reason=length 或流式错误帧，实际 finish=${r.finishReason} err=${JSON.stringify(r.sawError)}`);
  assert.notEqual(r.finishReason, "stop");
  assert.ok(r.content.includes("已到达的半截正文"), "已到达正文不能丢");
});

test("流中途收到上游 errorCode 错误帧时按错误语义透传，不当作正常 stop 结束", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.pushChat({
    text: "部分输出",
    midError: { code: "MODEL_INTERNAL_ERROR", message: "上游模型服务异常中断" },
  });
  const r = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "流中错误帧" }] }, { allowErrorFrame: true });
  assert.equal(r.httpStatus, 200);
  assert.ok(r.sawError, "流中错误帧必须透传为流式 error 帧而非正常结束");
  assert.ok(String(r.sawError.message).includes("上游模型服务异常中断") || String(r.sawError.message).includes("异常"));
});

test("启发式续写门禁：含 tools 或 response_format=json_object 或正文以 }/] 结尾时不触发标点续写", async (t) => {
  const { port, mock } = await withGateway(t);
  const longThink = "深思".repeat(200);

  // 1) response_format=json_object：正文是未加句号的字符串值文本，禁止误续写
  mock.pushChat({ reasoning: longThink, text: '{"answer": "很长的一段没有句号的结论值"', finishReason: "stop" });
  const r1 = await postChat(port, {
    model: "blian_qwen38_max",
    messages: [{ role: "user", content: "json 测试1" }],
    response_format: { type: "json_object" },
  });
  assert.equal(r1.httpStatus, 200);
  assert.equal(mock.chatRequests.length, 1, "response_format=json_object 禁止标点启发式续写");
  assert.equal(mock.chatRequests.length > 1 ? "multi" : mock.chatRequests[0].body ? "ok" : "", "ok");

  // 2) 正文以闭合 JSON 花括号 } 结尾且无 tools：不触发续写
  mock.chatRequests.length = 0;
  mock.pushChat({ reasoning: longThink, text: '结果如下：{"code": 200, "status": "ok"}', finishReason: "stop" });
  const r2 = await postChat(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "json 测试2" }] });
  assert.equal(r2.httpStatus, 200);
  assert.equal(mock.chatRequests.length, 1, "闭合 JSON 结构结尾禁止标点启发式续写");
});

test("正文续写重叠去重（≥64 字符窗口）：模型重头复述一大段时去除重叠不重复拼接", async (t) => {
  const { port, mock } = await withGateway(t);
  const existingTail = "这里是一段已经连续输出了超过七十二个汉字的正文内容，专门用来检验网关前后缀最长重叠去重算法的准确性，确保模型在自动续写时即使从头复述一大段已输出文本也不会在最终回复里产生任何重复拼接现象";
  assert.ok(existingTail.length >= 64);
  const overlapPart = existingTail.slice(-72);
  const firstOut = existingTail;
  const secondOut = overlapPart + "，后面接上全新的收尾部分，一切正常。";

  // 纯文本（无 tools）+ 围栏未闭合触发续写：首轮以 ``` 围栏包裹中段但未闭合
  const p1 = "```markdown\n" + existingTail; // 奇数围栏 → 必然触发句中截断续写
  const p2 = overlapPart + "，后面接上全新的收尾部分，一切正常。\n```";
  mock.pushChat({ text: p1, finishReason: "stop" });
  mock.pushChat({ text: p2, finishReason: "stop" });

  // 非流式
  const rJson = await postChat(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "去重测试非流式 " + Date.now() }] });
  assert.equal(rJson.httpStatus, 200, rJson.rawText);
  const c = rJson.json.choices[0].message.content;
  const firstOccur = c.indexOf(overlapPart.slice(0, 30));
  const secondOccur = c.indexOf(overlapPart.slice(0, 30), firstOccur + 10);
  assert.equal(secondOccur, -1, `非流式续写不能把重叠的 72 字重复拼两遍: ${c}`);

  // 流式也验证一次（新 prompt 避免缓存前缀干扰）
  mock.pushChat({ text: p1, finishReason: "stop" });
  mock.pushChat({ text: p2, finishReason: "stop" });
  const rStream = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "去重测试流式 " + Date.now() }] });
  assert.equal(rStream.httpStatus, 200);
  const sc = rStream.content;
  const s1 = sc.indexOf(overlapPart.slice(0, 30));
  const s2 = sc.indexOf(overlapPart.slice(0, 30), s1 + 10);
  assert.equal(s2, -1, `流式续写不能把重叠的 72 字重复发两遍: ${sc}`);
});

test("safeWrite 与 PING 保活：首包延迟窗口期发送 : PING 注释帧，客户端中途 abort 零未捕获异常", async (t) => {
  const uncaught = [];
  const unhandled = [];
  const onUncaught = (e) => uncaught.push(String(e?.stack || e));
  const onUnhandled = (e) => unhandled.push(String(e?.stack || e));
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onUnhandled);
  });

  const { port, mock } = await withGateway(t, { pingIntervalMs: 60 });
  mock.pushChat({ text: "这段输出会在客户端断开后继续生成一段时间，用来测试网关写入安全与清理逻辑。", beforeFirstByteDelayMs: 200, chunkDelayMs: 30, pieceSize: 4 });

  // 客户端发起请求后 100ms（仍处于首包等待期）立即 abort
  const ac = new AbortController();
  const p = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "blian_qwen38_max", stream: true, messages: [{ role: "user", content: "abort 测试 " + Date.now() }] }),
    signal: ac.signal,
  }).then(async (res) => {
    const reader = res.body.getReader();
    let raw = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        raw += Buffer.from(value).toString("utf8");
      }
    } catch { /* aborted */ }
    return raw;
  }).catch(() => "");
  setTimeout(() => ac.abort(), 110);
  await p;
  // 等网关上游流自然跑完（触发后续 write 在已关闭 socket 上执行的路径）
  await new Promise((r) => setTimeout(r, 700));
  assert.deepEqual(uncaught, [], "不得产生 uncaughtException: " + uncaught.join("\n"));
  assert.deepEqual(unhandled, [], "不得产生 unhandledRejection: " + unhandled.join("\n"));

  // 验证慢首包 + 长间隔流过程中确实发出了 : PING 注释（用长 chunkDelay 且客户端保持读取到结束）
  mock.pushChat({ text: "保活后的正常输出。", beforeFirstByteDelayMs: 260, pieceSize: 2, chunkDelayMs: 20 });
  const res2 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "blian_qwen38_max", stream: true, messages: [{ role: "user", content: "PING 保活检测 " + Date.now() }] }),
  });
  assert.equal(res2.status, 200);
  const raw2 = await res2.text();
  assert.ok(raw2.includes(": PING"), "首包等待/慢生成期间必须发送 : PING 注释保活帧: " + JSON.stringify(raw2.slice(0, 200)));
});

void __internals;
