import test from "node:test";
import assert from "node:assert/strict";
import { Mock139Server, aiSseFrame, makeFlowEvent } from "../helpers/mock-139-server.mjs";
import { validateOpenAiSse, createSseLineDecoder } from "../helpers/sse-client.mjs";

test("Mock139Server 自检：WSS 握手 + PING/PONG + 按 chat.send 的 modelCode 绑定模型", async (t) => {
  const mock = await new Mock139Server().start();
  t.after(() => mock.stop());

  const ws = new WebSocket(`${mock.wsBaseUrl}?sourceChannel=10175&token=Basic%20x&deviceId=dev-1`);
  const texts = [];
  ws.addEventListener("message", (ev) => { if (typeof ev.data === "string") texts.push(ev.data); });
  await new Promise((r) => ws.addEventListener("open", r));
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(texts.some((s) => s.includes("hello-ok")) && texts.includes("连接成功"), "握手后应收到 hello-ok 与连接成功");
  ws.send("PING");
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(texts.includes("PONG"), "PING 必须收到 PONG");

  mock.pushChat({ text: "你好世界", pieceSize: 2 });
  ws.send(JSON.stringify({
    type: "req",
    header: { xYunTid: "t1" },
    method: "chat.send",
    params: { modelCode: "blian_qwen38_max", message: "hi", extra: { enableModelThinking: true } },
  }));
  await new Promise((r) => setTimeout(r, 100));
  ws.close();
  assert.equal(mock.chatRequests.length, 1);
  assert.equal(mock.chatRequests[0].modelCode, "blian_qwen38_max");
  assert.equal(mock.chatRequests[0].boundModel, "blian_qwen38_max");
  assert.equal(mock.chatRequests[0].think, true);
  assert.equal(mock.stats.configPosts, 0, "不应依赖全局 /chat/config");
});

test("Mock139Server 自检：CRLF、任意字节切分、云盘三步与秒传、Token 铸造与挂起模式", async (t) => {
  const mock = await new Mock139Server().start();
  t.after(() => mock.stop());

  // 云盘目录 + 文件 + PUT + complete
  const h = { "content-type": "application/json" };
  const f1 = await (await fetch(`${mock.mcloudBaseUrl}/hcy/file/create`, { method: "POST", headers: h, body: JSON.stringify({ parentFileId: "/", name: "AI空间", type: "folder", fileRenameMode: "refuse" }) })).json();
  assert.equal(f1.code, "0000");
  const f2 = await (await fetch(`${mock.mcloudBaseUrl}/hcy/file/create`, { method: "POST", headers: h, body: JSON.stringify({ parentFileId: f1.data.fileId, name: "子目录", type: "folder", fileRenameMode: "refuse" }) })).json();
  const createFile = () => fetch(`${mock.mcloudBaseUrl}/hcy/file/create`, {
    method: "POST", headers: h,
    body: JSON.stringify({ parentFileId: f2.data.fileId, name: "a.png", type: "file", size: 4, contentHash: "abc", contentHashAlgorithm: "sha256", fileRenameMode: "auto_rename", partInfos: [{ partNumber: 1, partSize: 4, parallelHashCtx: { partOffset: 0 } }] }),
  }).then((r) => r.json());
  const c1 = await createFile();
  assert.equal(c1.data.exist, false);
  assert.ok(c1.data.partInfos[0].uploadUrl);
  const putRes = await fetch(c1.data.partInfos[0].uploadUrl, { method: "PUT", body: Buffer.from("test") });
  assert.equal(putRes.status, 200);
  const comp = await (await fetch(`${mock.mcloudBaseUrl}/hcy/file/complete`, { method: "POST", headers: h, body: JSON.stringify({ fileId: c1.data.fileId, uploadId: c1.data.uploadId }) })).json();
  assert.equal(comp.code, "0000");
  const c2 = await createFile();
  assert.equal(c2.data.exist, true, "同 contentHash 第二次创建应命中平台秒传");

  // Token 正常与挂起
  const mintOk = await (await fetch(`${mock.mintUrl}?func=disk:queryUserToken&sid=x`, { method: "POST" })).json();
  assert.equal(mintOk.code, "S_OK");
  mock.mintMode = "hang";
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 120);
  await assert.rejects(fetch(`${mock.mintUrl}?func=disk:queryUserToken&sid=x`, { method: "POST", signal: ac.signal }));
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(mock.stats.mintAborts >= 1, "客户端超时断开后 Mock 应观测到连接关闭");
});

test("严格 SSE 校验器自检：按 1/3/7 字节切分依然正确解析 CRLF 与多字节中文", async () => {
  const sse = aiSseFrame({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "汉" }, finish_reason: null }] }, { crlf: true })
    + ": PING\r\n\r\n"
    + aiSseFrame({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Read", arguments: '{"pa' } }] }, finish_reason: null }] }, { crlf: true })
    + aiSseFrame({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"/a"}' } }] }, finish_reason: null }] }, { crlf: true })
    + aiSseFrame({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }, { crlf: true })
    + "data: [DONE]\r\n\r\n";
  const buf = Buffer.from(sse, "utf8");
  for (const step of [1, 3, 7]) {
    const chunks = [];
    for (let i = 0; i < buf.length; i += step) chunks.push(buf.subarray(i, i + step));
    const r = await validateOpenAiSse(chunks, { includeUsage: false });
    assert.equal(r.content, "汉");
    assert.equal(r.finishReason, "tool_calls");
    assert.equal(r.toolCalls.length, 1);
    assert.deepEqual(r.toolCalls[0].parsed, { path: "/a" });
  }

  // 严格门控：choices:[] 在 includeUsage=false 时必须报错
  const usageSse = sse.replace("data: [DONE]\r\n\r\n", `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\r\n\r\ndata: [DONE]\r\n\r\n`);
  await assert.rejects(validateOpenAiSse([Buffer.from(usageSse)], { includeUsage: false }), /choices:\[\]/);
  const okUsage = await validateOpenAiSse([Buffer.from(usageSse)], { includeUsage: true });
  assert.equal(okUsage.usage.total_tokens, 2);
  void makeFlowEvent;
  void createSseLineDecoder;
});
