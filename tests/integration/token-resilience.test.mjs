import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TokenManager, DEFAULT_MINT_TIMEOUT_MS } from "../../gateway/token.mjs";
import { isAuthFailure } from "../../gateway/upstream.mjs";
import { createGateway } from "../../gateway/app.mjs";
import { Mock139Server } from "../helpers/mock-139-server.mjs";
import { postChat } from "../helpers/sse-client.mjs";

test("TokenManager 默认铸造超时配置为 10000ms，invalidate() 绝不删除磁盘 token.json", async (t) => {
  assert.equal(DEFAULT_MINT_TIMEOUT_MS, 10000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-tok-safe-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cacheFile = path.join(tmp, "token.json");
  const mock = await new Mock139Server().start();
  t.after(() => mock.stop());

  const tm = new TokenManager({ sid: "s", cookie: "c", cacheFile, mintUrl: mock.mintUrl });
  await tm.get();
  assert.ok(fs.existsSync(cacheFile), "首次铸造后应原子写入磁盘 token.json");
  const beforeContent = fs.readFileSync(cacheFile, "utf8");

  tm.invalidate();
  assert.equal(tm.cache, null, "invalidate 清空内存缓存");
  assert.ok(fs.existsSync(cacheFile), "invalidate 绝不能 unlink 磁盘 token.json");
  assert.equal(fs.readFileSync(cacheFile, "utf8"), beforeContent, "invalidate 不能改动磁盘内容");

  // 重铸失败时磁盘旧文件依然完好保留
  mock.mintMode = "expired";
  await assert.rejects(tm.get(true));
  assert.equal(fs.readFileSync(cacheFile, "utf8"), beforeContent, "重铸失败后旧磁盘缓存完整保留");

  // 重铸成功后原子替换
  mock.mintMode = "normal";
  const fresh = await tm.get(true);
  const after = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  assert.equal(after.basic, fresh.basic);
  assert.ok(!fs.readdirSync(tmp).some((f) => f.includes(".tmp-")), "临时文件已 rename 清理，无残留");
});

test("TokenManager 铸造接口挂起时默认 10s 内超时返回（AbortSignal.timeout(10000)），且超时后能立即恢复后续铸造", async (t) => {
  const mock = await new Mock139Server().start();
  t.after(() => mock.stop());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-tok-hang-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 实测真实默认 10000ms 超时：挂起 30s 的接口必须在 <10.5s 拒绝（注入超时不修改默认值）
  const tm = new TokenManager({ sid: "s", cookie: "c", cacheFile: path.join(tmp, "token.json"), mintUrl: mock.mintUrl });
  mock.mintMode = "hang";
  const t0 = Date.now();
  await assert.rejects(tm.get(true), /超时|timeout|aborted/i);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 9500 && elapsed < 10500, `默认铸造超时应在 10s 左右触发，实际 ${elapsed}ms`);

  // 超时后 minting 锁已释放，接口恢复后下一次请求立刻成功（不被卡死）
  mock.mintMode = "normal";
  const tk = await tm.get(true);
  assert.ok(tk.basic.startsWith("Basic "));
});

test("业务错误文案含 session / token 字样不触发 Token 误杀与重铸", async (t) => {
  const mock = await new Mock139Server().start();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-tok-fp-"));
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

  const tokenFile = path.join(tmp, "data", "token.json");

  // 1) 流前业务错误包含 session/token 单词，但语义是会话长度/token 数超限（非鉴权失效）
  mock.pushChat({ preError: { status: 400, code: "CONTEXT_OVERFLOW", message: "当前 session 中的 token 数量超过上下文长度限制" } });
  const r1 = await postChat(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "业务超限1" }] });
  assert.equal(r1.httpStatus, 400);
  assert.ok(fs.existsSync(tokenFile), "普通业务报错含 token/session 绝不能删磁盘 token.json");
  assert.equal(mock.stats.mintPosts, 1, "不应触发无谓的 token 重铸（仍只有首次铸造 1 次）");

  // 2) 流内错误帧 message 含 token 字样（如“业务 token 计费字段缺失”）
  mock.pushChat({ text: "处理中", midError: { code: "BIZ_ERR", message: "会话 session 的 token 统计接口异常" } });
  const r2 = await postChat(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "业务超限2" }] });
  assert.ok(r2.httpStatus >= 400);
  assert.equal(mock.stats.mintPosts, 1, "流内非鉴权错误也不应误杀重铸 Token");
  assert.ok(fs.existsSync(tokenFile));
});

test("Token 铸造阶段会话失效（FA_INVALID_SESSION）→ 网关返回 HTTP 401 而非 502，且内嵌错误码可识别", async (t) => {
  assert.equal(isAuthFailure(200, { message: "邮箱会话已过期（FA_INVALID_SESSION：User Session Expired）" }), true, "内嵌 FA_INVALID_SESSION 字符串必须识别为鉴权失效");
  assert.equal(isAuthFailure(200, { message: "邮箱会话已过期" }), true, "邮箱会话已过期必须识别为鉴权失效");
  assert.equal(isAuthFailure(200, { message: "当前 session 中的 token 数量超过上下文长度限制" }), false, "业务上下文超限不得误判为鉴权失效");

  const mock = await new Mock139Server().start();
  mock.mintMode = "expired";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-tok-401-"));
  fs.writeFileSync(path.join(tmp, "credentials.json"), JSON.stringify({ sid: "expired-sid", cookie: "expired-cookie" }));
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

  for (const stream of [false, true]) {
    const r = await postChat(port, { stream, model: "blian_qwen38_max", messages: [{ role: "user", content: "凭据失效测试" }] });
    assert.equal(r.httpStatus, 401, `凭据过期应返回 HTTP 401（${stream ? "流式" : "非流式"}），实际 ${r.httpStatus}: ${r.rawText.slice(0, 200)}`);
    assert.match(r.json?.error?.message || "", /会话已过期|FA_INVALID_SESSION/);
    assert.equal(r.json?.error?.type, "authentication_error", "鉴权错误应标为 authentication_error");
  }

  // 带图请求在图片上传阶段发现凭据失效，同样返回 401 而非 400 或 502
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(32)]);
  const withImg = await postChat(port, {
    model: "blian_qwen38_max",
    messages: [{ role: "user", content: [
      { type: "text", text: "看图" },
      { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } },
    ] }],
  });
  assert.equal(withImg.httpStatus, 401, `带图请求凭据失效应返回 401，实际 ${withImg.httpStatus}: ${withImg.rawText.slice(0, 200)}`);
  assert.equal(withImg.json?.error?.type, "authentication_error");
});
