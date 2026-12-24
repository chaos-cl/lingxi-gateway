import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGateway } from "../../gateway/app.mjs";
import { MODELS, openaiModels } from "../../gateway/models.mjs";
import { Mock139Server } from "../helpers/mock-139-server.mjs";
import { postChat, postChatStream } from "../helpers/sse-client.mjs";

const PNG_1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
// 另一张字节不同的合法 PNG（改变尾部填充字节，魔数依然合法；或直接用第二段 PNG 数据）
const PNG_2 = Buffer.concat([PNG_1, Buffer.from("extra-bytes")]);
const PNG_3 = Buffer.concat([PNG_1, Buffer.from("third-image-different")]);

const asDataUrl = (buf, mime = "image/png") => `data:${mime};base64,${buf.toString("base64")}`;
const imgMsg = (text, urls) => [
  { role: "user", content: [{ type: "text", text }, ...urls.map((u) => ({ type: "image_url", image_url: { url: u } }))] },
];

async function withGateway(t, extraOpts = {}) {
  const mock = await new Mock139Server().start();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-mm-"));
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
  return { gw, port, mock, logs, tmp };
}

test("模型表带布尔 vision 字段，/v1/models 输出 supports_vision", async (t) => {
  assert.ok(MODELS.every((m) => typeof m.vision === "boolean"), "models.mjs 每个模型必须声明布尔 vision");
  assert.equal(MODELS.find((m) => m.id === "blian_qwen38_max").vision, true);
  assert.equal(MODELS.find((m) => m.id === "jiutian").vision, false);
  assert.equal(MODELS.find((m) => m.id === "huoshan_glm_5_3").vision, false);

  const { port } = await withGateway(t);
  const res = await fetch(`http://127.0.0.1:${port}/v1/models`);
  const j = await res.json();
  assert.ok(j.data.every((m) => typeof m.supports_vision === "boolean"));
  assert.equal(j.data.find((m) => m.id === "blian_qwen38_max").supports_vision, true);
  assert.equal(j.data.find((m) => m.id === "jiutian").supports_vision, false);
  assert.ok(openaiModels().data.find((m) => m.id === "blian_qwen35_plus").supports_vision === true);
});

test("非视觉模型带图：默认 HTTP 400 并列出支持视觉的模型（不上传云盘、不打上游）", async (t) => {
  const { port, mock } = await withGateway(t);
  const r = await postChat(port, { model: "jiutian", messages: imgMsg("看图", [asDataUrl(PNG_1)]) });
  assert.equal(r.httpStatus, 400, JSON.stringify(r.json));
  const msg = r.json?.error?.message || "";
  assert.ok(/视觉|多模态|不支持/.test(msg), msg);
  assert.ok(msg.includes("blian_qwen38_max"), "报错需列出支持视觉的模型 ID: " + msg);
  assert.equal(mock.stats.fileCreates, 0, "非视觉模型被拒绝时不应向云盘上传文件");
  assert.equal(mock.stats.folderCreates, 0);
  assert.equal(mock.stats.chatPosts, 0, "非视觉模型被拒绝时不应调用上游 chat");
});

test("非视觉模型带图：开启 visionPolicy=fallback 自动切到默认视觉模型并回传 fallback 响应头", async (t) => {
  const { port, mock } = await withGateway(t, { visionPolicy: "fallback", defaultVisionModel: "blian_qwen38_max" });
  mock.pushChat({ text: "我看到了图中的内容。" });
  const r = await postChat(port, { model: "jiutian", messages: imgMsg("看图", [asDataUrl(PNG_1)]) });
  assert.equal(r.httpStatus, 200, JSON.stringify(r.json));
  const hdr = r.headers.get("x-lingxi-model-fallback") || "";
  assert.ok(hdr.includes("blian_qwen38_max"), "响应头 x-lingxi-model-fallback 应标明实际切换的视觉模型: " + hdr);
  assert.equal(r.json.model, "blian_qwen38_max");
  assert.equal(mock.chatRequests.length, 1);
  assert.equal(mock.chatRequests.at(-1).modelCode, "blian_qwen38_max", "WSS chat.send 的 params.modelCode 应为视觉模型");
  const att = mock.chatRequests[0].attachments;
  assert.equal(att.length, 1);
  assert.equal(att[0].kind, "image");
  assert.equal(att[0].fileType, "image");

  // 流式同样带头与正确 model
  mock.pushChat({ text: "流式识图结果。" });
  const rs = await postChatStream(port, { model: "jiutian", messages: imgMsg("再看一次", [asDataUrl(PNG_1)]) });
  assert.equal(rs.httpStatus, 200);
  assert.ok(String(rs.headers.get("x-lingxi-model-fallback") || "").includes("blian_qwen38_max"));
});

test("图片上传：首次 create+PUT+complete；第二次同图命中内存缓存 0 次云盘请求", async (t) => {
  const { port, mock } = await withGateway(t);
  mock.pushChat({ text: "第一次回答。" });
  const r1 = await postChat(port, { model: "blian_qwen38_max", messages: imgMsg("看图1", [asDataUrl(PNG_1)]) });
  assert.equal(r1.httpStatus, 200, JSON.stringify(r1.json));
  assert.equal(mock.stats.fileCreates, 1);
  assert.equal(mock.stats.puts, 1);
  assert.equal(mock.stats.completes, 1);

  mock.pushChat({ text: "第二次回答。" });
  const r2 = await postChat(port, { model: "blian_qwen38_max", messages: imgMsg("再看一次同一张图", [asDataUrl(PNG_1)]) });
  assert.equal(r2.httpStatus, 200);
  assert.equal(mock.stats.fileCreates, 1, "同一张图（同 sha256）第二次请求必须命中网关缓存，不再请求云盘 create");
  assert.equal(mock.stats.puts, 1);
  assert.equal(mock.stats.folderCreates, 3, "上传目录链也只应创建一次");
});

test("多图（1~6 张）：attachmentTypeList=[3]，fileList 顺序与图片顺序一致且字段/扩展名/命令完整", async (t) => {
  const { port, mock } = await withGateway(t);
  const bufs = [PNG_1, PNG_2, PNG_3];
  for (let n = 1; n <= 6; n++) {
    mock.chatRequests.length = 0;
    mock.pushChat({ text: `收到 ${n} 张图` });
    const urls = Array.from({ length: n }, (_, i) => asDataUrl(bufs[i % bufs.length]) + `#${i}`); // URL 片段使 extract 后按内容 sha 命中缓存
    // 直接用不同内容字节保证真实顺序可核对：循环构造不同后缀字节
    const distinctUrls = Array.from({ length: n }, (_, i) => asDataUrl(Buffer.concat([PNG_1, Buffer.from(`distinct-${n}-${i}`)])));
    void urls;
    const r = await postChat(port, { model: "blian_qwen38_max", messages: imgMsg(`识别这 ${n} 张图`, distinctUrls) });
    assert.equal(r.httpStatus, 200, JSON.stringify(r.json));
    const d = { attachment: { fileList: mock.chatRequests[0].attachments } };
    assert.equal(d.attachment.fileList.length, n, `n=${n} WSS attachments 数量必须一致`);
    const expectedIds = mock.files.size > 0
      ? [...mock.files.entries()].slice(-n).map(([id]) => id) : [];
    void expectedIds;
    for (let i = 0; i < n; i++) {
      const f = d.attachment.fileList[i];
      assert.ok(typeof f.attachmentId === "string" && f.attachmentId.length > 0);
      assert.ok(typeof f.parentFileId === "string" && f.parentFileId.length > 0);
      assert.equal(f.fileType, "image");
      assert.ok(typeof f.size === "number" && f.size > 0);
      assert.ok(/\.(png|jpg|jpeg|gif|webp)$/i.test(f.name), "name 必须带与魔数一致的扩展名: " + f.name);
      assert.ok(f.name.endsWith(".png"), "PNG 魔数图片文件名应以 .png 结尾: " + f.name);
      // 顺序核对：每个 fileId 对应的 contentHash 应该等于第 i 张图的 sha256
      const meta = mock.files.get(f.attachmentId);
      if (meta) {
        const crypto = await import("node:crypto");
        const expectedHash = crypto.createHash("sha256").update(Buffer.concat([PNG_1, Buffer.from(`distinct-${n}-${i}`)])).digest("hex");
        assert.equal(meta.contentHash, expectedHash, `第 ${i} 个 fileList 位置顺序错乱`);
      }
    }
  }
});

test("账号切换隔离：切换凭据后不复用旧账号的 fileId 与上传目录缓存", async (t) => {
  const { gw, port, mock } = await withGateway(t);
  mock.pushChat({ text: "账号A看图" });
  const r1 = await postChat(port, { model: "blian_qwen38_max", messages: imgMsg("A", [asDataUrl(PNG_1)]) });
  assert.equal(r1.httpStatus, 200);
  const fileIdA = mock.chatRequests[0].attachments[0].attachmentId;
  const folderA = mock.chatRequests[0].attachments[0].parentFileId;

  // 通过管理接口切换账号凭据（Mock 每次铸造产生新的 userDomainId）
  const credRes = await fetch(`http://127.0.0.1:${port}/admin/api/credentials`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-token": "t" },
    body: JSON.stringify({ sid: "sid-account-B-new", cookie: "RMKEY=accountBcookie123; Os_SSo_Sid=sid-account-B-new" }),
  });
  assert.equal(credRes.status, 200, "切换账号凭据接口应成功");
  void gw;

  mock.pushChat({ text: "账号B看图" });
  const r2 = await postChat(port, { model: "blian_qwen38_max", messages: imgMsg("B", [asDataUrl(PNG_1)]) });
  assert.equal(r2.httpStatus, 200, JSON.stringify(r2.json));
  const attB = { ...mock.chatRequests[1].attachments[0], fileId: mock.chatRequests[1].attachments[0].attachmentId };
  assert.notEqual(attB.attachmentId, fileIdA, "切换账号后同一图片必须重新上传，绝不能把 A 账号的 fileId 发给 B 账号");
  assert.notEqual(attB.parentFileId, folderA, "切换账号后上传目录也应在新账号空间下重新解析/创建");
});

test("云盘自愈：连续 401 鉴权失败后自动重铸 token（不删盘）并重建目录重试上传成功", async (t) => {
  const { port, mock, tmp } = await withGateway(t);
  mock.mcloudAuthFailCount = 3;
  mock.pushChat({ text: "自愈后成功识图。" });
  const r = await postChat(port, { model: "blian_qwen38_max", messages: imgMsg("看图", [asDataUrl(PNG_1)]) });
  assert.equal(r.httpStatus, 200, JSON.stringify(r.json));
  assert.ok(mock.stats.mintPosts >= 2, "云盘 401 后必须触发 token 重铸（mintPosts 增加），实际 mintPosts=" + mock.stats.mintPosts);
  assert.ok(fs.existsSync(path.join(tmp, "data", "token.json")), "token 重铸不能删除磁盘 token.json");
  const d = mock.chatRequests.at(-1).attachments;
  assert.equal(d.length, 1, "自愈成功后图片必须随上游请求送达");
});

test("云盘自愈：上传目录被删除（父目录不存在 04000105）自动清目录缓存重建后重试成功", async (t) => {
  const { port, mock } = await withGateway(t);
  // 先传一张其它图，让目录缓存建立
  mock.pushChat({ text: "预热" });
  await postChat(port, { model: "blian_qwen38_max", messages: imgMsg("预热", [asDataUrl(PNG_2)]) });
  const cachedFolder = mock.chatRequests[0].attachments[0].parentFileId;
  // 在服务端侧模拟目录已被外部删除
  for (const [k, v] of mock.folders.entries()) mock.folders.delete(k);
  mock.deletedFolders.add(cachedFolder);
  mock.mcloudMissingFolderCount = 2;

  mock.pushChat({ text: "目录重建后看图成功" });
  const r = await postChat(port, { model: "blian_qwen38_max", messages: imgMsg("看图", [asDataUrl(PNG_1)]) });
  assert.equal(r.httpStatus, 200, JSON.stringify(r.json));
  const d = mock.chatRequests.at(-1).attachments;
  assert.equal(d.length, 1);
});

test("长对话丢图：默认显式告警头 x-lingxi-warning + 日志 + 上游不带图（保留提示）；严格模式 HTTP 400 拒绝", async (t) => {
  const { port, mock, logs } = await withGateway(t, { imageMaxDialogueChars: 1000 });
  const longText = "很长的对话背景。".repeat(150); // 约 1050+ 字符，低于模型 maxInput
  assert.ok(longText.length > 1000 && longText.length < 800000);

  // 非流式默认：200 + 告警头 + 上游无 fileList + 对话带提示
  mock.pushChat({ text: "基于文字的回答。" });
  const r1 = await postChat(port, { model: "blian_qwen38_max", messages: imgMsg(longText, [asDataUrl(PNG_1)]) });
  assert.equal(r1.httpStatus, 200);
  assert.equal(r1.headers.get("x-lingxi-warning"), "images-dropped-dialogue-too-long", "长对话省略图片必须在响应头显式告警");
  assert.ok(logs.some((l) => /省略|丢弃|图片|多模态预算/.test(l)), "日志中必须记录丢图告警");
  const lastRec = mock.chatRequests.at(-1);
  const d1 = { attachment: { fileList: lastRec.attachments }, dialogue: lastRec.dialogue };
  assert.ok(!d1.attachment?.fileList?.length, "丢图模式下上游 attachment 不得携带 fileList");
  assert.ok(d1.dialogue.includes("图片") && d1.dialogue.length > longText.length, "dialogue 中应保留给模型的丢图提示");

  // 流式默认：同样在响应头带 x-lingxi-warning
  mock.pushChat({ text: "流式基于文字回答。" });
  const rs = await postChatStream(port, { model: "blian_qwen38_max", messages: imgMsg(longText, [asDataUrl(PNG_1)]) });
  assert.equal(rs.httpStatus, 200);
  assert.equal(rs.headers.get("x-lingxi-warning"), "images-dropped-dialogue-too-long");

  // 严格模式：直接 400 不打上游
  const strict = await withGateway(t, { imageMaxDialogueChars: 1000, strictImageBudget: true });
  const beforeChats = strict.mock.stats.chatPosts;
  const r2 = await postChat(strict.port, { model: "blian_qwen38_max", messages: imgMsg(longText, [asDataUrl(PNG_1)]) });
  assert.equal(r2.httpStatus, 400, "strictImageBudget=true 时长对话带图必须直接返回 400");
  assert.equal(strict.mock.stats.chatPosts, beforeChats, "严格模式拒绝时不应打上游");
});

test("坏图 / 伪造 Content-Type 图片 / 非图片附件：返回明确 HTTP 400 而不是静默 200 丢图", async (t) => {
  const { port, mock } = await withGateway(t);
  // 1) 伪造 image/png 实为 HTML
  const badImg = asDataUrl(Buffer.from("<html>not an image</html>"), "image/png");
  const r1 = await postChat(port, { model: "blian_qwen38_max", messages: imgMsg("看图", [badImg]) });
  assert.equal(r1.httpStatus, 400, "伪造图片魔数必须返回 400，不允许静默降级纯文本: " + JSON.stringify(r1.json));
  assert.equal(mock.stats.chatPosts, 0);

  // 2) 非图片附件（PDF 文件块）
  const r2 = await postChat(port, {
    model: "blian_qwen38_max",
    messages: [{ role: "user", content: [{ type: "text", text: "总结" }, { type: "file", file: { filename: "report.pdf", file_data: "data:application/pdf;base64,JVBERi0xLjQ=" } }] }],
  });
  assert.equal(r2.httpStatus, 400);
  assert.ok(/图片|附件|不支持/.test(r2.json?.error?.message || ""));
  assert.equal(mock.stats.chatPosts, 0);
});
