import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGateway } from "../../gateway/app.mjs";
import { TokenManager } from "../../gateway/token.mjs";
import { Upstream } from "../../gateway/upstream.mjs";
import { Mock139Server } from "../helpers/mock-139-server.mjs";
import { postChat, postChatStream } from "../helpers/sse-client.mjs";

test("TokenManager 支持注入 mintUrl / fetchImpl 打本地 Mock", async (t) => {
  const mock = await new Mock139Server().start();
  t.after(() => mock.stop());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-di-tok-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const tm = new TokenManager({ sid: "s1", cookie: "c1", cacheFile: path.join(tmp, "token.json"), mintUrl: mock.mintUrl });
  const tk = await tm.get();
  assert.ok(tk.basic.startsWith("Basic "));
  assert.equal(mock.stats.mintPosts, 1, "TokenManager 应请求注入的 mintUrl 而非线上地址");
});

test("Upstream 支持注入 aiBaseUrl / fetchImpl 打本地 Mock", async (t) => {
  const mock = await new Mock139Server().start();
  t.after(() => mock.stop());
  const fakeTokens = { async get() { return { basic: "Basic test", userId: "u1" }; }, invalidate() {} };
  const up = new Upstream(fakeTokens, { aiBaseUrl: mock.aiBaseUrl });
  mock.pushChat({ text: "来自 Mock 的回答", modelType: undefined });
  let out = "";
  for await (const ev of up.chat({ model: "blian_qwen38_max", think: false, dialogue: "hi" })) {
    out += ev.data?.flowResult?.outContent || "";
  }
  assert.equal(out, "来自 Mock 的回答");
  assert.equal(mock.stats.chatPosts, 1);
});

test("createGateway 全链路依赖注入 aiBaseUrl/mintUrl/mcloudBaseUrl 后 100% 走本地 Mock", async (t) => {
  const mock = await new Mock139Server().start();
  t.after(() => mock.stop());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-di-gw-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, "credentials.json"), JSON.stringify({ sid: "s", cookie: "c" }));
  const gw = createGateway({
    port: 0, dataDir: tmp, adminToken: "t",
    aiBaseUrl: mock.aiBaseUrl, mcloudBaseUrl: mock.mcloudBaseUrl, mintUrl: mock.mintUrl,
  });
  const port = await gw.start();
  t.after(async () => { await gw.stop(); });

  mock.pushChat({ text: "网关离线注入成功。" });
  const r = await postChat(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "测试注入" }] });
  assert.equal(r.httpStatus, 200, r.rawText);
  assert.equal(r.json.choices[0].message.content, "网关离线注入成功。");
  assert.equal(mock.stats.chatPosts, 1);

  mock.pushChat({ text: "流式也走 Mock。" });
  const s = await postChatStream(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "测试流式" }] }, { includeUsage: true });
  assert.equal(s.httpStatus, 200);
  assert.equal(s.content, "流式也走 Mock。");
  assert.equal(s.finishReason, "stop");
  assert.equal(mock.stats.chatPosts, 2);
});
