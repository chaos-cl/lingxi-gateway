import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGateway } from "../../gateway/app.mjs";
import { Mock139Server } from "../helpers/mock-139-server.mjs";
import { postChat, postChatStream } from "../helpers/sse-client.mjs";
import { assertNoLeaks } from "../../scripts/session-to-fixture.mjs";

const FIX_DIR = path.dirname(fileURLToPath(import.meta.url));

function listFixtureFiles() {
  if (!fs.existsSync(FIX_DIR)) return [];
  return fs.readdirSync(FIX_DIR).filter((f) => f.endsWith(".json")).sort();
}

test("fixtures 目录结构与脱敏安全自检", () => {
  assert.ok(fs.existsSync(FIX_DIR), "tests/fixtures 目录必须存在");
  const jsonFixtures = listFixtureFiles();
  assert.ok(jsonFixtures.length >= 3, `应至少沉淀 3 份脱敏真实会话 Fixture（当前 ${jsonFixtures.length} 份）`);
  for (const f of jsonFixtures) {
    const raw = fs.readFileSync(path.join(FIX_DIR, f), "utf8");
    assertNoLeaks(raw, f);
    const j = JSON.parse(raw);
    assert.ok(j && typeof j === "object" && typeof j.name === "string" && j.name, `fixture ${f} 结构需包含非空 name`);
    assert.ok(Array.isArray(j.rounds) && j.rounds.length >= 1, `fixture ${f} 必须包含非空 rounds`);
    assert.ok(Array.isArray(j.tools), `fixture ${f} tools 必须为数组`);
    assert.ok(!Object.prototype.hasOwnProperty.call(j, "dialogue"), `fixture ${f} 不得携带原始完整 dialogue`);
    for (const r of j.rounds) {
      assert.equal(typeof r.out, "string", `fixture ${f} rounds[].out 必须为字符串`);
    }
  }
});

for (const file of listFixtureFiles()) {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIX_DIR, file), "utf8"));

  test(`Fixture 回放（流式 + 非流式）：${fixture.name}`, async (t) => {
    const mock = await new Mock139Server().start();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lx-replay-"));
    fs.writeFileSync(path.join(tmp, "credentials.json"), JSON.stringify({ sid: "replay-sid", cookie: "replay-cookie" }));
    const gw = createGateway({
      port: 0,
      dataDir: tmp,
      adminToken: "t",
      sessionLog: false,
      aiBaseUrl: mock.aiBaseUrl,
      mcloudBaseUrl: mock.mcloudBaseUrl,
      mintUrl: mock.mintUrl,
    });
    const port = await gw.start();
    t.after(async () => {
      await gw.stop();
      await mock.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const payload = {
      model: fixture.model || "blian_qwen38_max",
      messages: [{ role: "user", content: `请完成本次任务（脱敏会话回放 ${fixture.name}，category=${fixture.category || "general"}）。` }],
      ...(fixture.tools?.length ? { tools: fixture.tools } : {}),
    };
    const expectCfg = fixture.expect || {};
    const forbidContent = expectCfg.forbidContentSubstrings || ["</thinking>", "</tool_call>"];

    let jsonResult = null;
    for (const mode of ["json", "stream"]) {
      mock.chatScripts = [];
      mock.resumeScripts = [];
      for (const r of fixture.rounds) {
        mock.pushChat({
          text: r.out || "",
          reasoning: r.reasoning || "",
          finishReason: r.finishReason || "stop",
          pieceSize: r.pieceSize || 13,
          randomByteSplit: mode === "stream" ? 17 : 0,
          crlf: mode === "stream",
        });
      }
      // 队列耗尽后的兜底：防止网关自身续写策略额外发起请求时拿到不确定内容
      mock.defaultScript = { text: "", finishReason: "stop" };

      let content = "";
      let finishReason = null;
      let toolCalls = [];

      if (mode === "stream") {
        const r = await postChatStream(
          port,
          payload,
          {
            allowErrorFrame: expectCfg.allowErrorFrame === true,
            timeoutMs: 20000,
            validateOpts: { forbidSubstrings: forbidContent },
          }
        );
        assert.equal(r.httpStatus, 200, `[${fixture.name}/stream] HTTP 非 200: ${JSON.stringify(r.errorBody)}`);
        assert.equal(r.sawDone, true, "流式必须以 [DONE] 收尾");
        assert.ok(["stop", "length", "tool_calls"].includes(r.finishReason), `非法 finish_reason: ${r.finishReason}`);
        for (const sub of forbidContent) assert.ok(!r.content.includes(sub), `流式正文泄漏 ${sub}`);
        content = r.content;
        finishReason = r.finishReason;
        toolCalls = r.toolCalls;
      } else {
        const r = await postChat(port, payload, { timeoutMs: 20000 });
        assert.equal(r.httpStatus, 200, `[${fixture.name}/json] HTTP 非 200: ${r.rawText.slice(0, 200)}`);
        const ch = r.json?.choices?.[0];
        assert.ok(ch && ch.message, `非流式必须返回 choices[0].message: ${r.rawText.slice(0, 200)}`);
        assert.ok(["stop", "length", "tool_calls"].includes(ch.finish_reason), `非法 finish_reason: ${ch.finish_reason}`);
        content = ch.message.content || "";
        finishReason = ch.finish_reason;
        for (const sub of forbidContent) assert.ok(!content.includes(sub), `非流式正文泄漏 ${sub}`);
        toolCalls = (ch.message.tool_calls || []).map((tc) => {
          let parsed;
          try { parsed = JSON.parse(tc.function.arguments); }
          catch (e) { throw new Error(`非流式 arguments 非合法 JSON (${tc.function.name}): ${e.message}`); }
          assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed), `arguments 必须是对象: ${tc.function.arguments}`);
          assert.ok(tc.id && typeof tc.id === "string", "每个工具调用必须带非空 id");
          return { ...tc, parsed };
        });
      }

      const maxToolCalls = expectCfg.maxToolCalls ?? 16;
      assert.ok(toolCalls.length <= maxToolCalls, `[${mode}] 工具调用数 ${toolCalls.length} 超出上限 ${maxToolCalls}（可能发生工具解析爆炸）`);

      // 流式与非流式行为一致性：工具调用名序列一致，正文去首尾空白后一致（流式允许保留标签前分隔换行）
      const callNames = toolCalls.map((tc) => tc.function.name).join(",");
      if (mode === "json") {
        jsonResult = { callNames, contentTrim: content.trim() };
      } else if (jsonResult) {
        assert.equal(callNames, jsonResult.callNames, "流式与非流式解析出的工具名序列必须一致");
        assert.equal(content.trim(), jsonResult.contentTrim, "流式与非流式正文（去首尾空白）必须一致");
      }

      // 若截断/损坏无法恢复，必须给出 [网关] 明确降级提示，且不能把无法恢复的参数伪装成正常空对象工具调用
      if (expectCfg.expectDegradationNotice) {
        assert.ok(content.includes("[网关]") || toolCalls.length > 0, `[${mode}] 预期降级说明或恢复调用`);
      }
      t.diagnostic(`[${mode}] finish=${finishReason} tools=${toolCalls.map((c) => c.function.name).join("|")} contentLen=${content.length}`);
    }
  });
}
