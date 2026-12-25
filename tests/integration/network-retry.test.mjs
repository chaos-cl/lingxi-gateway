import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TokenManager, isTransientNetworkError } from "../../gateway/token.mjs";
import { Upstream, UpstreamError, normalizeMintFailure, isTransientUpstreamFailure } from "../../gateway/upstream.mjs";
import { createGateway } from "../../gateway/app.mjs";
import { Mock139Server } from "../helpers/mock-139-server.mjs";
import { postChat, postChatStream } from "../helpers/sse-client.mjs";

async function withGateway(t, extraOpts = {}) {
  const mock = await new Mock139Server().start();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-net-retry-"));
  fs.writeFileSync(path.join(tmp, "credentials.json"), JSON.stringify({ sid: "s", cookie: "c" }), { mode: 0o600 });
  const logs = [];
  const gw = createGateway({
    port: 0, dataDir: tmp, adminToken: "t", sessionLog: false,
    aiBaseUrl: mock.aiBaseUrl, mcloudBaseUrl: mock.mcloudBaseUrl, mintUrl: mock.mintUrl,
    mintRetryDelayMs: 30, networkRetryDelayMs: 30,
    onLog: (l) => logs.push(l),
    ...extraOpts,
  });
  const port = await gw.start();
  t.after(async () => {
    await gw.stop();
    await mock.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { gw, port, mock, logs, tmp };
}

const PNG_DATA_URL = `data:image/png;base64,${Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(32)]).toString("base64")}`;
const imgMessages = (text = "看图") => [{ role: "user", content: [{ type: "text", text }, { type: "image_url", image_url: { url: PNG_DATA_URL } }] }];

/* ==================== 纯函数与分类器单测 ==================== */

test("isTransientNetworkError：准确区分网络瞬断与真凭据失效", () => {
  assert.equal(isTransientNetworkError(new TypeError("fetch failed")), true);
  assert.equal(isTransientNetworkError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })), true);
  assert.equal(isTransientNetworkError(new Error("fetch failed: terminated")), true);
  assert.equal(isTransientNetworkError(Object.assign(new Error("not found"), { cause: { code: "ENOTFOUND" } })), true);
  assert.equal(isTransientNetworkError(Object.assign(new Error("bad gateway"), { status: 502 })), true);

  assert.equal(isTransientNetworkError(Object.assign(new Error("邮箱会话已过期（FA_INVALID_SESSION）"), { status: 401 })), false);
  assert.equal(isTransientNetworkError(new Error("User Session Expired / FA_INVALID_SESSION")), false);
  assert.equal(isTransientNetworkError(Object.assign(new Error("forbidden"), { status: 403 })), false);
});

test("normalizeMintFailure：重铸阶段的 fetch failed / 超时 / 503 绝不返回 401，只有明确会话失效才返回 401", () => {
  for (const err of [
    new TypeError("fetch failed"),
    Object.assign(new Error("token 铸造网络请求失败（连接异常：fetch failed）"), { status: 502, isNetworkError: true }),
    Object.assign(new Error("token 铸造超时（>10000ms 未响应）"), { status: 504 }),
    Object.assign(new Error("token 铸造接口暂不可用（HTTP 503）"), { status: 503 }),
    Object.assign(new Error("token 铸造失败（HTTP 200，{\"code\":\"BUSY\"}）：非明确会话过期"), { status: 502 }),
  ]) {
    const norm = normalizeMintFailure(err, new UpstreamError("ws closed", { status: 502 }));
    assert.notEqual(norm.status, 401, `"${err.message}" 绝不能被误报成 401`);
    assert.ok(norm.status === 502 || norm.status === 504, `应返回 502/504，实际 ${norm.status}`);
  }
  for (const err of [
    Object.assign(new Error("邮箱会话已过期（FA_INVALID_SESSION：User Session Expired）"), { status: 401, isAuthError: true }),
    new Error("包含内嵌硬错误码 FA_INVALID_SESSION 的响应"),
  ]) {
    const norm = normalizeMintFailure(err, null);
    assert.equal(norm.status, 401, `"${err.message}" 明确会话失效应返回 401`);
  }
});

/* ==================== TokenManager 铸造网络重试 ==================== */

test("TokenManager 铸造遇到 2 次 TCP 瞬断（真实 fetch failed）自动重试成功，不清凭据", async (t) => {
  const mock = await new Mock139Server().start();
  t.after(() => mock.stop());
  mock.mintFaults.push("reset", "reset");

  const tm = new TokenManager({
    sid: "s", cookie: "c", mintUrl: mock.mintUrl,
    mintNetworkRetries: 2, mintRetryDelayMs: 20,
  });
  const tk = await tm.get(true);
  assert.ok(tk.basic.startsWith("Basic "), "重试后应拿到有效 Basic Token");
  assert.equal(mock.stats.mintPosts, 3, "2 次网络故障 + 第 3 次成功 = 3 次请求");
  assert.equal(tm.creds.sid, "s", "网络故障绝不清空 sid/cookie");
});

test("TokenManager 铸造持续网络故障（重试耗尽）抛出 502 isNetworkError，而不是 401；超时挂起不做重试", async (t) => {
  const mock = await new Mock139Server().start();
  t.after(() => mock.stop());

  mock.mintFaults.push("reset", "reset", "reset", "reset");
  const tm = new TokenManager({ sid: "s", cookie: "c", mintUrl: mock.mintUrl, mintNetworkRetries: 2, mintRetryDelayMs: 20 });
  await assert.rejects(tm.get(true), (err) => {
    assert.equal(err.status, 502, `重试耗尽应为 502，实际 ${err.status}`);
    assert.equal(err.isNetworkError, true);
    return true;
  });
  assert.equal(mock.stats.mintPosts, 3, "最多尝试 1+2=3 次后停止");

  // 挂起超时不重试（避免 10s×3 阻塞 30s+）
  mock.mintFaults.length = 0; // 清掉上面用例刻意多塞但未消费完的 reset
  const postsBeforeHang = mock.stats.mintPosts;
  mock.mintMode = "hang";
  const tmHang = new TokenManager({ sid: "s", cookie: "c", mintUrl: mock.mintUrl, mintTimeoutMs: 300, mintNetworkRetries: 2, mintRetryDelayMs: 20 });
  const t0Hang = Date.now();
  await assert.rejects(tmHang.get(true), (err) => {
    assert.equal(err.status, 504, `超时应为 504，实际 ${err.status}`);
    return true;
  });
  const elapsedHang = Date.now() - t0Hang;
  await new Promise((r) => setTimeout(r, 100)); // 等待服务端 close 事件落账
  assert.equal(mock.stats.mintPosts - postsBeforeHang, 1, `超时挂起不应触发重试叠加（实际请求数 ${mock.stats.mintPosts - postsBeforeHang}）`);
  assert.ok(elapsedHang >= 280 && elapsedHang < 1000, `单次超时应在 300ms 左右快速失败，实际 ${elapsedHang}ms`);
});

test("TokenManager 铸造返回非明确会话过期的业务失败（带“请重新登录”提示字样）不被误判为 401", async (t) => {
  const mock = await new Mock139Server().start();
  t.after(() => mock.stop());
  mock.mintStatus = 200;
  mock.mintBody = { code: "E_TEMP", message: "服务繁忙" };
  const tm = new TokenManager({ sid: "s", cookie: "c", mintUrl: mock.mintUrl });
  await assert.rejects(tm.get(true), (err) => {
    assert.equal(err.status, 502, `非 FA_INVALID_SESSION 的业务失败应为 502，实际 ${err.status}（msg=${err.message}）`);
    assert.equal(err.isAuthError, undefined);
    return true;
  });
});

/* ==================== 网关端到端：返回真实 HTTP 状态与错误类型 ==================== */

test("网关端到端：首次铸造遭遇 2 次 fetch failed 自动恢复，非流式与流式都正常 200 返回", async (t) => {
  const { port, mock } = await withGateway(t, { mintNetworkRetries: 2 });
  mock.mintFaults.push("reset", "reset");
  mock.pushChats([{ text: "非流式恢复成功" }, { text: "流式恢复成功" }]);

  const r1 = await postChat(port, { model: "blian_qwen38_flash", messages: [{ role: "user", content: "hi" }] });
  assert.equal(r1.httpStatus, 200, r1.rawText);
  assert.equal(r1.json.choices[0].message.content, "非流式恢复成功");

  const r2 = await postChatStream(port, { model: "blian_qwen38_flash", messages: [{ role: "user", content: "hi2" }] });
  assert.equal(r2.httpStatus, 200);
  assert.equal(r2.content, "流式恢复成功");
  assert.equal(r2.finishReason, "stop");
  assert.equal(mock.stats.mintPosts, 3, "首次 2 次网络重试 + 第 3 次铸造成功，后续复用缓存不再铸造");
});

test("网关端到端：首次铸造持续 fetch failed（重试全失败）返回 HTTP 502 upstream_error，绝不报 401 authentication_error", async (t) => {
  const { port, mock, tmp } = await withGateway(t, { mintNetworkRetries: 1, networkRetries: 1 });
  // 持续注入足够多 TCP 故障，覆盖首次 + 重试
  for (let i = 0; i < 30; i++) mock.mintFaults.push("reset");

  const rNonStream = await postChat(port, { model: "blian_qwen38_flash", messages: [{ role: "user", content: "网络全断" }] });
  assert.equal(rNonStream.httpStatus, 502, `持续网络故障应返回 502，实际 ${rNonStream.httpStatus}: ${rNonStream.rawText}`);
  assert.equal(rNonStream.json?.error?.type, "upstream_error");
  assert.notEqual(rNonStream.json?.error?.type, "authentication_error");

  const rStream = await postChatStream(port, { model: "blian_qwen38_flash", messages: [{ role: "user", content: "网络全断流式" }] });
  assert.equal(rStream.httpStatus, 502, `流式持续网络故障也应在流前返回 HTTP 502，实际 ${rStream.httpStatus}`);
  assert.equal(rStream.errorBody?.error?.type, "upstream_error");

  assert.ok(fs.existsSync(path.join(tmp, "credentials.json")), "网络故障绝不能删除凭据文件");
});

test("复现并修复线上原始 bug：WSS 鉴权失效(01000002)触发重铸，但重铸请求遇 fetch failed → 返回 502 而非 401，网络恢复后下一次请求自动成功", async (t) => {
  const { port, mock, tmp } = await withGateway(t, { mintNetworkRetries: 0, networkRetries: 1 });
  // 先正常建立一次会话，让网关持有有效 Token
  mock.pushChat({ text: "预热成功" });
  const warm = await postChat(port, { model: "blian_qwen38_flash", messages: [{ role: "user", content: "预热" }] });
  assert.equal(warm.httpStatus, 200);
  assert.equal(mock.stats.mintPosts, 1);

  // 第一次 chat.send 返回鉴权失效（code=01000002 或握手 401）触发重铸；
  // 重铸阶段 TokenManager 内层 mintNetworkRetries=0 直接失败 → 外层 chat() 网络重试 1 次仍走新鉴权/重铸，
  // 把所有重试路径的铸造接口全部注入 TCP 断开（总计 mintPosts 达到 12 次后恢复）
  mock.scriptResolver = () => ({ preError: { status: 401, code: "01000002", message: "鉴权失败，token 已过期" } });
  for (let i = 0; i < 40; i++) mock.mintFaults.push("reset");

  const r = await postChat(port, { model: "blian_qwen38_flash", messages: [{ role: "user", content: "重铸遇网络抖动" }] });
  assert.equal(r.httpStatus, 502, `重铸遇 fetch failed 必须返回 502，实际 ${r.httpStatus}: ${r.rawText}`);
  assert.equal(r.json?.error?.type, "upstream_error", `错误类型必须是 upstream_error，实际 ${r.json?.error?.type}`);
  assert.doesNotMatch(r.json?.error?.message || "", /^上游鉴权失败/, "不得把重铸网络失败写成「上游鉴权失败」");
  assert.ok(mock.stats.mintPosts > 1, "确实走到了重铸 Token 阶段");

  // 清空剩余故障与鉴权脚本，模拟网络恢复：无需重新登录邮箱，下一次请求应直接成功
  mock.mintFaults.length = 0;
  mock.scriptResolver = null;
  mock.pushChat({ text: "网络恢复后自动成功" });
  const r2 = await postChat(port, { model: "blian_qwen38_flash", messages: [{ role: "user", content: "网络恢复" }] });
  assert.equal(r2.httpStatus, 200, `网络恢复后应直接恢复 200，实际 ${r2.httpStatus}: ${r2.rawText}`);
  assert.equal(r2.json.choices[0].message.content, "网络恢复后自动成功");
  assert.ok(fs.existsSync(path.join(tmp, "credentials.json")), "全程 credentials.json 保留完好");
});

test("WSS 鉴权失效(01000002)后重铸时邮箱会话真的过期（FA_INVALID_SESSION）→ 仍准确返回 HTTP 401", async (t) => {
  const { port, mock } = await withGateway(t, { networkRetries: 1 });
  mock.scriptResolver = (rec, m) => {
    m.mintMode = "expired";
    return { preError: { status: 401, code: "01000002", message: "鉴权失败，token 已过期" } };
  };
  const r = await postChat(port, { model: "blian_qwen38_flash", messages: [{ role: "user", content: "真过期" }] });
  assert.equal(r.httpStatus, 401, `真会话失效必须返回 401，实际 ${r.httpStatus}: ${r.rawText}`);
  assert.equal(r.json?.error?.type, "authentication_error");
  assert.match(r.json?.error?.message || "", /FA_INVALID_SESSION|会话已过期/);
});

test("WSS 建连网络瞬断：在 chat.send 投递前安全退避重连（沿用原 Token 不重铸），恢复后成功", async (t) => {
  const { port, mock } = await withGateway(t, { networkRetries: 3, mintNetworkRetries: 0 });
  // 注入 2 次 WSS 握手前 TCP 重置（第 1、2 次连接在 open 前失败），第 3 次握手成功
  mock.wsHandshakeFaults.push("reset", "reset");
  mock.pushChat({ text: "重连后正常回答" });

  const r = await postChat(port, { model: "blian_qwen38_flash", messages: [{ role: "user", content: "握手瞬断测试" }] });
  assert.equal(r.httpStatus, 200, r.rawText);
  assert.equal(r.json.choices[0].message.content, "重连后正常回答");
  assert.equal(mock.stats.mintPosts, 1, "建连网络瞬断重连应沿用原 Token，不触发无谓的 Token 重铸");
  assert.equal(mock.stats.chatPosts, 1, "只有最后成功建连的那次真正投递了 chat.send，未发生重复投递");
  assert.equal(mock.stats.wsHandshakeRejected, 2, "前 2 次握手确实被故障注入拒绝");
});

test("安全边界：chat.send 已投递后上游断流（未收到 lifecycle:final）绝不盲目重发同一条消息（避免重复触发工具）", async (t) => {
  const { port, mock } = await withGateway(t, { networkRetries: 3, mintNetworkRetries: 0 });
  // 模拟上游已发出一段正文但异常断开（finishReason: null 不发送 lifecycle final）
  mock.pushChat({ text: "工具即将执行的一半", finishReason: null });
  mock.pushChat({ text: "不应该被第二次请求的回复" });

  const r = await postChat(port, { model: "blian_qwen38_flash", messages: [{ role: "user", content: "请执行危险操作" }] });
  assert.equal(mock.stats.chatPosts, 1, "chat.send 一旦投递，断流后严禁网关自动重发 chat.send（避免重复副作用）");
  assert.ok(r.httpStatus === 200 || r.httpStatus >= 500, `应如实结束/报错，实际 ${r.httpStatus}`);
  assert.notEqual(r.json?.choices?.[0]?.finish_reason, "stop", "未收到 lifecycle:final 绝不伪造 finish_reason=stop");
});

/* ==================== 多模态云盘上传链路的同类误报修复 ==================== */

test("云盘图片上传遇 fetch failed 网络瞬断：自动重试成功；持续网络故障返回 HTTP 502 upstream_error 而非 400/401", async (t) => {
  const { port, mock } = await withGateway(t, { networkRetries: 0 });
  // A. 前 2 次云盘请求 TCP 断开 → _mcloudFetchJson 内层重试后成功
  mock.mcloudNetworkFaults.push("reset", "reset");
  mock.pushChat({ text: "看到图了" });
  const ok = await postChat(port, { model: "blian_qwen38_max", messages: imgMessages("看图A") });
  assert.equal(ok.httpStatus, 200, ok.rawText);
  assert.equal(mock.chatRequests.at(-1).attachments.length, 1, "重试成功后图片必须真实上传到云盘并挂载到附件");

  // B. 换一张内容不同的图（避免命中 A 步骤建立的 sha256→fileId 秒传缓存，确保真实打云盘）
  // 持续注入大量云盘 TCP 断开，让内层重试 + 外层 4 轮自愈全部失败
  mock.mcloudNetworkFaults.length = 0;
  for (let i = 0; i < 120; i++) mock.mcloudNetworkFaults.push("reset");
  const pngB = `data:image/png;base64,${Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("different-image-bytes-for-cache-miss-1234567890")]).toString("base64")}`;
  const fail = await postChat(port, {
    model: "blian_qwen38_max",
    messages: [{ role: "user", content: [{ type: "text", text: "看图B" }, { type: "image_url", image_url: { url: pngB } }] }],
  });
  assert.equal(fail.httpStatus, 502, `云盘持续网络故障必须返回 502，实际 ${fail.httpStatus}: ${fail.rawText}`);
  assert.equal(fail.json?.error?.type, "upstream_error", `错误类型应为 upstream_error，实际 ${fail.json?.error?.type}`);
});

test("云盘返回 401 后触发自愈重铸 Token，但重铸遇网络瞬断 → 返回 502 而非误报 401", async (t) => {
  const { port, mock } = await withGateway(t, { mintNetworkRetries: 0 });
  // 先预热一次 Token
  mock.pushChat({ text: "预热" });
  await postChat(port, { model: "blian_qwen38_max", messages: [{ role: "user", content: "预热" }] });

  // 云盘第一次返回 401 → 触发 invalidate + tokens.get(true) 重铸 → 重铸时铸造接口 TCP 断开
  mock.mcloudAuthFailCount = 1;
  mock.mintFaults.push("reset", "reset", "reset", "reset", "reset", "reset");
  const r = await postChat(port, { model: "blian_qwen38_max", messages: imgMessages("云盘401重铸遇网络故障") });
  assert.notEqual(r.httpStatus, 401, `重铸阶段网络瞬断绝不能返回 401: ${r.rawText}`);
  assert.equal(r.httpStatus, 502, `应返回 502，实际 ${r.httpStatus}: ${r.rawText}`);
  assert.equal(r.json?.error?.type, "upstream_error");
});
