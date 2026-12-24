import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import { deflateSync } from "node:zlib";
import {
  sniffImageType,
  decodeImageInput,
  fetchImageSafe,
  isPrivateIp,
  findNonImageAttachment,
} from "../../gateway/multimodal.mjs";

// 零依赖生成一张合法 PNG（含真实 zlib IDAT 与 CRC32）
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
export function makePng(width = 2, height = 2) {
  const sig = Buffer.from("89504e470d0a1a0a", "hex");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width * 3 + 1) * height, 0x33);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

export function makeJpeg() {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
    Buffer.alloc(64, 0x11),
    Buffer.from([0xff, 0xd9]),
  ]);
}
export function makeGif() {
  return Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.alloc(32, 0x01)]);
}
export function makeWebp() {
  const b = Buffer.alloc(32, 0);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(24, 4);
  b.write("WEBP", 8, "ascii");
  b.write("VP8 ", 12, "ascii");
  return b;
}

test("魔数识别：PNG / JPEG / GIF / WEBP 正确识别，文本/HTML/PDF 与空文件一律拒绝", () => {
  assert.deepEqual(sniffImageType(makePng()), { mime: "image/png", ext: "png" });
  assert.deepEqual(sniffImageType(makeJpeg()), { mime: "image/jpeg", ext: "jpg" });
  assert.deepEqual(sniffImageType(makeGif()), { mime: "image/gif", ext: "gif" });
  assert.deepEqual(sniffImageType(makeWebp()), { mime: "image/webp", ext: "webp" });
  assert.equal(sniffImageType(Buffer.from("<html><body>not image</body></html>")), null);
  assert.equal(sniffImageType(Buffer.from("%PDF-1.7\nxxxx")), null);
  assert.equal(sniffImageType(Buffer.alloc(0)), null);
});

test("data:base64 解码严格按魔数定扩展名：声明 image/png 实为文本/JPEG 内容时分别拦截与纠正", async () => {
  const png = makePng();
  const okPng = await decodeImageInput(`data:image/png;base64,${png.toString("base64")}`);
  assert.equal(okPng.ext, "png");
  assert.equal(okPng.mime, "image/png");
  assert.ok(okPng.buffer.equals(png));

  // 伪造 Content-Type：声明 PNG 但字节是 HTML → 拒绝
  await assert.rejects(
    decodeImageInput(`data:image/png;base64,${Buffer.from("<html>fake</html>").toString("base64")}`),
    /图片|格式|魔数|image|PNG|JPEG/i
  );

  // data:application/pdf → 明确非图片附件报错
  await assert.rejects(
    decodeImageInput(`data:application/pdf;base64,${Buffer.from("%PDF-1.4").toString("base64")}`),
    /图片|附件|PDF/i
  );

  // 声明 jpeg 但真实字节是 PNG → 以魔数为准返回 ext=png（扩展名与魔数一致）
  const mismatched = await decodeImageInput(`data:image/jpeg;base64,${png.toString("base64")}`);
  assert.equal(mismatched.ext, "png");
  assert.equal(mismatched.mime, "image/png");
});

test("SSRF：私网/环回/链路本地/CGNAT/IPv6 ULA/IPv4-mapped 地址全部判定为私网", () => {
  const blocked = [
    "0.0.0.0", "127.0.0.1", "10.1.2.3", "172.16.0.5", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", "100.64.0.1", "100.127.255.254", "192.0.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12::1", "fe80::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:a00:1", "::ffff:192.168.0.1", "[::1]", "[fd00::1]",
  ];
  for (const ip of blocked) {
    assert.equal(isPrivateIp(ip), true, `${ip} 必须判定为私网/受限地址`);
  }
  const publics = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "100.128.0.1", "11.0.0.1", "2001:4860:4860::8888"];
  for (const ip of publics) {
    assert.equal(isPrivateIp(ip), false, `${ip} 是公网地址不应误判`);
  }
});

test("SSRF：直接私网 URL、云元数据 URL、非 http(s) 协议全部拒绝，不发起网络请求", async () => {
  let fetchCalls = 0;
  const fakeFetch = async () => { fetchCalls++; return new Response(makePng()); };
  for (const url of [
    "http://127.0.0.1:8080/a.png",
    "https://169.254.169.254/latest/meta-data/",
    "http://[::1]:8080/x.png",
    "http://[::ffff:127.0.0.1]/x.png",
    "http://10.0.0.5/x.png",
    "http://192.168.1.1/x.png",
    "file:///etc/passwd",
    "ftp://example.com/x.png",
    "gopher://127.0.0.1/",
  ]) {
    await assert.rejects(fetchImageSafe(url, { fetchImpl: fakeFetch }), /私网|禁止|协议|不支持|安全|SSRF/i, url);
  }
  assert.equal(fetchCalls, 0, "私网/非法协议目标必须在发起网络请求前拦截");
});

test("SSRF：公网域名 DNS 解析到内网 IP（DNS 重绑定/内网解析）时拒绝", async () => {
  let fetchCalls = 0;
  const fakeFetch = async () => { fetchCalls++; return new Response(makePng()); };
  await assert.rejects(
    fetchImageSafe("https://evil-rebind.example.com/a.png", {
      fetchImpl: fakeFetch,
      lookupImpl: async () => [{ address: "127.0.0.1", family: 4 }],
    }),
    /私网|安全|SSRF|解析|地址/i
  );
  // 混合解析（一个公网一个私网）也必须拒绝，防止多 A 记录绕过
  await assert.rejects(
    fetchImageSafe("https://mixed.example.com/a.png", {
      fetchImpl: fakeFetch,
      lookupImpl: async () => ["93.184.216.34", "10.0.0.2"],
    }),
    /私网|安全|SSRF|解析|地址/i
  );
  assert.equal(fetchCalls, 0);
});

test("图片下载：伪造 Content-Type（头写 image/png 字节是 HTML/文本）直接拒绝", async () => {
  const fakeFetch = async () => new Response(Buffer.from("<!DOCTYPE html><html>login</html>"), {
    status: 200,
    headers: { "content-type": "image/png" },
  });
  await assert.rejects(
    fetchImageSafe("https://img.example.com/fake.png", {
      fetchImpl: fakeFetch,
      lookupImpl: async () => ["93.184.216.34"],
    }),
    /图片|格式|魔数/i
  );
});

test("图片下载：超体积流式拦截（Content-Length 谎报/缺失时按实际读取字节边读边取消 reader）", async () => {
  const pngHead = makePng();
  let canceled = false;
  const fakeFetch = async () => {
    let sent = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (sent >= 20 * 1024) { controller.close(); return; }
        const chunk = sent === 0 ? pngHead : Buffer.alloc(1024, 0xab);
        sent += chunk.length;
        controller.enqueue(chunk);
      },
      cancel() { canceled = true; },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "image/png" } }); // 故意不给 content-length
  };
  await assert.rejects(
    fetchImageSafe("https://big.example.com/huge.png", {
      fetchImpl: fakeFetch,
      lookupImpl: async () => ["93.184.216.34"],
      maxBytes: 2048,
    }),
    /大小|上限|超过|体积|字节|MB/i
  );
  assert.equal(canceled, true, "超过 maxBytes 必须立即取消底层流 reader.cancel()");
});

test("重定向手动跟随（redirect=manual）：302 跳内网/云元数据拦截，公网互跳成功，超跳数与缺 Location 报错", async () => {
  const seenInit = [];
  const png = makePng();
  const fakeFetch = async (url, init) => {
    seenInit.push({ url: String(url), redirect: init?.redirect });
    const u = String(url);
    if (u.includes("/to-internal")) {
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    }
    if (u.includes("/to-loop")) {
      return new Response(null, { status: 302, headers: { location: "https://pub.example.com/to-loop" } });
    }
    if (u.includes("/no-loc")) {
      return new Response(null, { status: 302 });
    }
    if (u.includes("/step1")) {
      return new Response(null, { status: 302, headers: { location: "/step2" } }); // 相对路径 Location
    }
    if (u.includes("/step2")) {
      return new Response(null, { status: 307, headers: { location: "https://cdn.example.com/final.jpg" } });
    }
    return new Response(png, { status: 200, headers: { "content-type": "image/jpeg" } });
  };
  const opts = { fetchImpl: fakeFetch, lookupImpl: async () => ["93.184.216.34"] };

  await assert.rejects(fetchImageSafe("https://pub.example.com/to-internal", opts), /私网|安全|SSRF/i);
  await assert.rejects(fetchImageSafe("https://pub.example.com/to-loop", opts), /重定向/);
  await assert.rejects(fetchImageSafe("https://pub.example.com/no-loc", opts), /重定向|Location/i);

  const ok = await fetchImageSafe("https://pub.example.com/step1", opts);
  assert.equal(ok.ext, "png");
  assert.equal(ok.mime, "image/png");
  assert.ok(seenInit.every((s) => s.redirect === "manual"), "每次重定向请求都必须带 redirect: 'manual'，禁止 fetch 自动跟随绕过 SSRF 检查");
});

test("图片下载超时：挂起响应在 timeoutMs 内主动中止拒绝", async () => {
  const fakeFetch = async (url, init) => new Promise((resolve, reject) => {
    const onAbort = () => reject(init.signal?.reason || new DOMException("Aborted", "AbortError"));
    if (init.signal?.aborted) return onAbort();
    init.signal?.addEventListener("abort", onAbort, { once: true });
  });
  const t0 = Date.now();
  await assert.rejects(
    fetchImageSafe("https://slow.example.com/slow.png", {
      fetchImpl: fakeFetch,
      lookupImpl: async () => ["93.184.216.34"],
      timeoutMs: 150,
    }),
    /超时|timeout|abort/i
  );
  assert.ok(Date.now() - t0 < 2000);
});

test("非图片附件识别：PDF/file/document/audio 等附件块与 data:application/* 被识别并返回明确说明", () => {
  assert.ok(findNonImageAttachment([{ role: "user", content: [{ type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,JVBERi0=" } }] }]));
  assert.ok(findNonImageAttachment([{ role: "user", content: [{ type: "document" }] }]));
  assert.ok(findNonImageAttachment([{ role: "user", content: [{ type: "image_url", image_url: { url: "data:application/pdf;base64,JVBERi0=" } }] }]));
  assert.equal(findNonImageAttachment([{ role: "user", content: [{ type: "text", text: "你好" }, { type: "image_url", image_url: { url: "https://example.com/a.png" } }] }]), null);
});
