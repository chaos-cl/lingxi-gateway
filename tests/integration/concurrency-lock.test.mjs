import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGateway } from "../../gateway/app.mjs";
import { Mock139Server } from "../helpers/mock-139-server.mjs";
import { postChat, postChatStream } from "../helpers/sse-client.mjs";

test("WSS 按请求 modelCode 绑定模型：并发混发 5 个模型 A + 5 个模型 B 请求，100% 匹配零串模型", async (t) => {
  const mock = await new Mock139Server().start();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-barrier-"));
  fs.writeFileSync(path.join(tmp, "credentials.json"), JSON.stringify({ sid: "s", cookie: "c" }));
  const gw = createGateway({
    port: 0, dataDir: tmp, adminToken: "t", sessionLog: false,
    aiBaseUrl: mock.aiBaseUrl, mcloudBaseUrl: mock.mcloudBaseUrl, mintUrl: mock.mintUrl,
  });
  const port = await gw.start();
  t.after(async () => {
    await gw.stop();
    await mock.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const A = "blian_qwen38_max", B = "blian_deepseek_v4_pro";
  // Mock 用对话中的 [[EXPECT:模型]] 标签断言首包绑定模型 == 期望模型；思考标记 [[THINK]] 控制思考开关
  mock.scriptResolver = (rec) => {
    const m = /\[\[EXPECT:([a-zA-Z0-9_]+)\]\]/.exec(rec.dialogue);
    const expectModel = m ? m[1] : rec.modelCode;
    const tag = `req-${Math.random().toString(36).slice(2, 7)}`;
    return {
      expectedModel: expectModel,
      beforeFirstByteDelayMs: 25 + Math.floor(Math.random() * 35), // 首包前留出竞争窗口
      text: `${tag}：来自 ${expectModel} 的完整回答。`,
      pieceSize: 6,
      chunkDelayMs: 2,
      finishReason: "stop",
    };
  };

  const jobs = [];
  for (let i = 0; i < 5; i++) {
    jobs.push(postChat(port, { model: A, messages: [{ role: "user", content: `[[EXPECT:${A}]] A轮-${i}` }] }));
    jobs.push(postChat(port, { model: B, messages: [{ role: "user", content: `[[EXPECT:${B}]] B轮-${i}` }] }));
  }
  const results = await Promise.all(jobs);
  for (const r of results) {
    assert.equal(r.httpStatus, 200, r.rawText);
    assert.equal(r.json.choices[0].finish_reason, "stop");
  }
  assert.deepEqual(mock.mismatches, [], "Mock 检测到首包实际绑定模型与请求期望模型不一致（串模型）: " + JSON.stringify(mock.mismatches));

  // 逐个核对：每次 WSS chat.send 的 params.modelCode 与期望模型一致，且绝不通过全局 /chat/config 切模型
  for (const req of mock.chatRequests) {
    const m = /\[\[EXPECT:([a-zA-Z0-9_]+)\]\]/.exec(req.dialogue);
    assert.equal(req.modelCode, m[1], `WSS chat.send modelCode=${req.modelCode} 与期望 ${m[1]} 不一致`);
    assert.equal(req.boundModel, m[1], `WSS 回显绑定模型与期望不符`);
  }
  assert.equal(mock.stats.configPosts, 0, "WSS 模式按请求指定模型，禁止再调用全局 /chat/config 切模型");

  // 流式混发同样验证一轮（同模型并发不被长流串行阻塞）
  mock.chatRequests.length = 0;
  const streamJobs = [];
  for (let i = 0; i < 3; i++) {
    streamJobs.push(postChatStream(port, { model: A, messages: [{ role: "user", content: `[[EXPECT:${A}]] SA-${i}` }] }));
    streamJobs.push(postChatStream(port, { model: B, messages: [{ role: "user", content: `[[EXPECT:${B}]] SB-${i}` }] }));
  }
  const sr = await Promise.all(streamJobs);
  for (const r of sr) assert.equal(r.finishReason, "stop");
  for (const req of mock.chatRequests) {
    const m = /\[\[EXPECT:([a-zA-Z0-9_]+)\]\]/.exec(req.dialogue);
    assert.equal(req.boundModel, m[1], `流式请求期望 ${m[1]} 但首包绑定 ${req.boundModel}`);
  }

  // 同模型并发验证：5 个同模型请求都还没结束时，应有多条请求同时在飞（不被锁串行化到首包之后）
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 5 }, (_, i) =>
    postChat(port, { model: A, messages: [{ role: "user", content: `[[EXPECT:${A}]] 同态并发-${i}` }] })
  ));
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 900, `同态并发请求不应被全局互斥锁串行化，实际耗时 ${elapsed}ms`);
});
