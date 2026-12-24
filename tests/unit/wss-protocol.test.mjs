import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Upstream, splitLongDialogue, mergeSegmentsLikeOfficial } from "../../gateway/upstream.mjs";
import { TokenManager } from "../../gateway/token.mjs";
import { Mock139Server } from "../helpers/mock-139-server.mjs";

function tinyTokens() {
  return {
    invalidated: 0,
    async get(force = false) {
      if (force) this.invalidated++;
      return { basic: "Basic test-token", expireTime: Date.now() + 3600_000 };
    },
    invalidate() { this.tokensInvalidated = (this.tokensInvalidated || 0) + 1; },
  };
}

test("splitLongDialogue：严格保证每段不超过上限，优先换行切分，不丢字符", () => {
  const text = ("A".repeat(100) + "\n").repeat(400); // 40,400 字符
  const parts = splitLongDialogue(text, 12000);
  assert.equal(parts.length, 4);
  for (const p of parts) assert.ok(p.length <= 12000 && p.length > 0);
  assert.equal(parts.join(""), text, "分段拼接必须 100% 还原原文");
  assert.deepEqual(splitLongDialogue("短文本", 12000), ["短文本"]);
});

test("mergeSegmentsLikeOfficial：多段正文用 \\n\\n 合并；前段长且后段是其前缀（复述型）时以后段为准", () => {
  assert.equal(mergeSegmentsLikeOfficial(["图片正中央的数字是7、2、9、4。", "7294"]), "图片正中央的数字是7、2、9、4。\n\n7294");
  const seg1 = "这是一段超过二十个字的总结性开头描述文字内容。";
  const seg2 = seg1 + "接着补充的详细结论内容。";
  assert.equal(mergeSegmentsLikeOfficial([seg1, seg2]), seg2, "前段≥20字且后段以前段开头时视为复述重说，替换为后段");
  assert.equal(mergeSegmentsLikeOfficial(["已有换行\n", "下一段"]), "已有换行\n\n\n下一段"); // 与官方 qr 完全一致：单 \n 不满足双换行正则则补 ll="\n\n"
});

test("WSS 超长输入自动分段：共享同一服务端 sessionId 顺序投喂、只输出最后一段正文、图片只挂最后一段", async (t) => {
  const mock = await new Mock139Server().start();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-wss-split-"));
  t.after(async () => {
    await mock.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 每个 chat.send 回显当前 dialogue 长度作为正文，便于核对哪些段输出给了客户端
  mock.scriptResolver = (rec) => ({
    text: rec.dialogue.includes("系统分段投喂说明") ? `【中间确认${rec.dialogue.slice(0, 20)}】` : `最终段答复：${rec.dialogue.slice(0, 18)}`,
    pieceSize: 7,
  });

  const tokens = tinyTokens();
  const up = new Upstream(tokens, { aiBaseUrl: mock.aiBaseUrl, wsUrl: mock.wsBaseUrl, maxSingleMessageChars: 8000 });

  const longDoc = "背景资料段落内容。\n".repeat(2400); // ~21,600 字，> 3 段
  assert.ok(longDoc.length > 21000);
  const image = { fileId: "f-123", parentFileId: "dir-1", name: "t.png", size: 1234 };

  const events = [];
  for await (const ev of up.chat({
    model: "blian_qwen38_max", think: false,
    dialogue: longDoc + "\n\n问题：请回答最后的数字是多少？",
    images: [image],
  })) {
    events.push(ev);
  }

  assert.ok(mock.chatRequests.length >= 3, `应拆成至少 3 段，实际 ${mock.chatRequests.length}`);
  const restSids = new Set(mock.chatRequests.slice(1).map((r) => r.params.sessionId));
  assert.equal(restSids.size, 1, "除首段新建外，后续分段必须全部携带同一个服务端 sessionId");
  assert.equal(mock.chatRequests[0].params.sessionId, undefined, "首段未指定 sid 时不传 sessionId");
  assert.equal(mock.chatRequests[1].params.sessionId, mock.chatRequests.at(-1).params.sessionId, "第 2 段与末段共享 sid");

  for (const r of mock.chatRequests) {
    assert.ok(r.dialogue.length <= 8000, `每段 message 长度必须 <= 8000，实际 ${r.dialogue.length}`);
    assert.equal(r.modelCode, "blian_qwen38_max", "所有分段 modelCode 一致");
  }

  // 图片只在最后一段出现
  mock.chatRequests.slice(0, -1).forEach((r, i) => assert.equal(r.attachments.length, 0, `第 ${i + 1} 段不应带图`));
  assert.equal(mock.chatRequests.at(-1).attachments.length, 1, "最后一段必须携带图片");
  assert.equal(mock.chatRequests.at(-1).attachments[0].attachmentId, "f-123");

  const bodyText = events.map((e) => e.data?.flowResult?.outContent || "").join("");
  assert.ok(!bodyText.includes("【中间确认"), "中间分段的确认文本绝不能泄露给客户端正文");
  assert.ok(bodyText.startsWith("最终段答复："), `正文应只来自最后一段，实际 ${JSON.stringify(bodyText.slice(0, 60))}`);
  const stops = events.filter((e) => e.data?.flowResult?.finishReason === "stop");
  assert.equal(stops.length, 1, "整个 chat() 只产一次 finishReason=stop");
});

test("WSS 中间分段断流未收到 lifecycle final：直接抛 502 错误，不伪造空回复的 finish_reason=length", async (t) => {
  const mock = await new Mock139Server().start();
  t.after(() => mock.stop());
  let calls = 0;
  mock.scriptResolver = () => {
    calls++;
    if (calls === 1) return { text: "第一段确认", finishReason: null }; // 第 1 段不发 lifecycle final 直接断开
    return { text: "末段回复", finishReason: "stop" };
  };
  const up = new Upstream(tinyTokens(), { aiBaseUrl: mock.aiBaseUrl, wsUrl: mock.wsBaseUrl, maxSingleMessageChars: 5000 });
  let err = null;
  try {
    for await (const _ev of up.chat({ model: "blian_qwen38_max", dialogue: "X".repeat(12000) })) { void _ev; }
  } catch (e) { err = e; }
  assert.ok(err, "中间段断流必须抛错");
  assert.equal(err.status, 502, `期望 HTTP 502，实际 ${err?.status}`);
  assert.equal(calls, 1, "中间段失败后绝不能继续往后发送剩余分段");
});
