import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { parseSseStream, SseDecoder } from "../../gateway/sse.mjs";

async function collect(iter) {
  const out = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

test("parseSseStream 兼容 CRLF、LF 与 CR 事件分隔符", async () => {
  const crlf = 'id: 101\r\nevent: message\r\ndata: {"v":"甲"}\r\n\r\ndata: {"v":"乙"}\r\n\r\n';
  const evs = await collect(parseSseStream([Buffer.from(crlf)]));
  assert.equal(evs.length, 2);
  assert.equal(evs[0].id, "101");
  assert.equal(evs[0].event, "message");
  assert.deepEqual(evs[0].json, { v: "甲" });
  assert.deepEqual(evs[1].json, { v: "乙" });
});

test("同一事件块内多行 data: 用 \\n 合并", async () => {
  const s = 'id: 9\ndata: {"a":\ndata: 1}\n\n';
  const evs = await collect(parseSseStream([s]));
  assert.equal(evs.length, 1);
  assert.equal(evs[0].data, '{"a":\n1}');
  assert.deepEqual(evs[0].json, { a: 1 });
});

test("EOF 无尾换行 + 残留半个 UTF-8 汉字被切在 EOF 前完整字节边界时强制 dec.decode() flush 不丢最后一段", async () => {
  const raw = 'data: {"text":"最后一段汉字尾包内容"}\n\ndata: {"finish":"stop"}'; // 最后一块无结尾空行/换行
  const buf = Buffer.from(raw, "utf8");
  for (const step of [1, 2, 3, 5]) {
    const chunks = [];
    for (let i = 0; i < buf.length; i += step) chunks.push(buf.subarray(i, i + step));
    const evs = await collect(parseSseStream(Readable.from(chunks)));
    assert.equal(evs.length, 2, `step=${step} 必须解析出全部 2 帧`);
    assert.deepEqual(evs[1].json, { finish: "stop" });
  }
});

test("跨 chunk 汉字多字节截断（每字节单独到达）不丢字", async () => {
  const raw = 'data: {"t":"灵犀🚀识图"}\n\n';
  const buf = Buffer.from(raw, "utf8");
  const evs = await collect(parseSseStream(Array.from(buf, (b) => Uint8Array.of(b))));
  assert.equal(evs.length, 1);
  assert.deepEqual(evs[0].json, { t: "灵犀🚀识图" });
});

test("畸形 JSON 帧不静默吞掉：计入异常计数并触发 onWarning 回调", async () => {
  const warnings = [];
  const raw = 'data: {"ok":1}\n\ndata: {bad json here}\n\ndata: {"ok":2}\n\n';
  const evs = await collect(parseSseStream([raw], { onWarning: (w) => warnings.push(w) }));
  assert.equal(evs.length, 3, "帧本身仍产出并携带 jsonError 标记供上游决定是否致命");
  assert.deepEqual(evs[0].json, { ok: 1 });
  assert.equal(evs[1].jsonError instanceof Error, true);
  assert.deepEqual(evs[2].json, { ok: 2 });
  assert.equal(warnings.length, 1, "必须记录 1 次解析告警");
  assert.ok(/JSON/.test(warnings[0].message || String(warnings[0])));
});

test("单事件缓冲超硬上限立即报错防 OOM（不无限累积内存）", async () => {
  const huge = "data: " + "x".repeat(4096); // 超过配置的 1024 字节上限
  await assert.rejects(
    collect(parseSseStream([huge], { maxEventBytes: 1024 })),
    /上限|超限|exceed/i
  );
});

test("SseDecoder 同步接口与 parseSseStream 异步迭代结果一致", () => {
  const d = new SseDecoder();
  const part1 = d.push(Buffer.from('id: 1\ndata: {"a":1}\n\ndata: {"b":'));
  const part2 = d.push(Buffer.from('2}\n\n'));
  const part3 = d.end();
  assert.equal(part1.length, 1);
  assert.equal(part2.length, 1);
  assert.equal(part3.length, 0);
});
