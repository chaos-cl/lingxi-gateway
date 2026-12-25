/**
 * 多模态图片安全处理与 139 云盘上传（纯模块，零第三方依赖）：
 *
 *  - 图片魔数嗅探（PNG/JPEG/GIF/WEBP）：文件扩展名与 MIME 一律以真实字节魔数为准，不信客户端声明的 Content-Type
 *  - SSRF 防护：仅允许 http/https；拦截环回/私网/链路本地/CGNAT/组播/IPv6 ULA/IPv4-mapped 等地址；
 *    域名经 DNS 解析后校验全部解析 IP；手动跟随重定向（redirect:"manual"，最多 5 跳）且逐跳重新校验；
 *    15s 超时保护；流式读取边读边计数超 maxBytes 立即 reader.cancel() 中止
 *  - CloudImageUploader：云盘目录链与 sha256 图片缓存按账号命名空间隔离（sid + phone 指纹，切账号立即清空）；
 *    遇到云盘 401 鉴权失效自动 invalidate 内存 token 并强制重铸（绝不删除磁盘 token.json），
 *    遇到父目录不存在（04000105）自动清目录与文件缓存重建目录链后重试（带重试上限防死循环）
 */
import crypto from "node:crypto";
import net from "node:net";
import dns from "node:dns/promises";
import { UpstreamError, normalizeMintFailure } from "./upstream.mjs";
import { isTransientNetworkError } from "./token.mjs";

export const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_IMAGE_TIMEOUT_MS = 15000;
export const MAX_REDIRECTS = 5;

/** 按文件魔数识别图片格式；无法识别返回 null */
export function sniffImageType(buf) {
  if (!buf || buf.length < 4) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length >= 8
    && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return { mime: "image/png", ext: "png" };
  }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (b.length >= 6 && b.toString("ascii", 0, 6) === "GIF89a") {
    return { mime: "image/gif", ext: "gif" };
  }
  if (b.length >= 6 && b.toString("ascii", 0, 6) === "GIF87a") {
    return { mime: "image/gif", ext: "gif" };
  }
  if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
    return { mime: "image/webp", ext: "webp" };
  }
  return null;
}

/* ---------------- IP / SSRF 判定 ---------------- */

function ipv4ToInt(ip) {
  const parts = String(ip).split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v < 0 || v > 255) return null;
    n = ((n << 8) | v) >>> 0;
  }
  return n >>> 0;
}

function isPrivateIpv4Int(n) {
  if (n == null) return true;
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  if (a === 0) return true;          // 0.0.0.0/8 本机网络
  if (a === 10) return true;         // 10.0.0.0/8
  if (a === 127) return true;        // 127.0.0.0/8 环回
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 链路本地（含 169.254.169.254 云元数据）
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 IETF 协议分配保留段
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 基准测试保留
  if (a >= 224) return true;         // 224/4 组播 + 240/4 保留 + 255.255.255.255 广播
  return false;
}

/** 展开 IPv6 为 8 个 16-bit 整数数组（支持内嵌点分 IPv4、压缩 ::），失败返回 null */
function parseIpv6Groups(raw) {
  let s = String(raw || "").trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const zoneIdx = s.indexOf("%");
  if (zoneIdx >= 0) s = s.slice(0, zoneIdx);
  if (!s.includes(":")) return null;

  let ipv4Tail = null;
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const n = ipv4ToInt(tail);
    if (n == null) return null;
    ipv4Tail = [(n >>> 16) & 0xffff, n & 0xffff];
    s = s.slice(0, lastColon + 1) + "v4tail";
  }

  const doubleColonIdx = s.indexOf("::");
  let headGroups = [], tailGroups = [];
  const parsePart = (part) => {
    if (!part) return [];
    return part.split(":").map((seg) => {
      if (seg === "v4tail") return "v4";
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return NaN;
      return parseInt(seg, 16);
    });
  };
  if (doubleColonIdx >= 0) {
    if (s.indexOf("::", doubleColonIdx + 2) >= 0) return null; // 多个 ::
    headGroups = parsePart(s.slice(0, doubleColonIdx));
    tailGroups = parsePart(s.slice(doubleColonIdx + 2));
  } else {
    headGroups = parsePart(s);
  }
  if (headGroups.some(Number.isNaN) || tailGroups.some(Number.isNaN)) return null;
  const expand = (arr) => arr.flatMap((x) => (x === "v4" ? ipv4Tail : [x]));
  headGroups = expand(headGroups);
  tailGroups = expand(tailGroups);
  const total = headGroups.length + tailGroups.length;
  if (doubleColonIdx >= 0) {
    if (total > 7) return null;
    return [...headGroups, ...Array(8 - total).fill(0), ...tailGroups];
  }
  if (total !== 8) return null;
  return headGroups;
}

/** 判断 IPv4 / IPv6（含方括号与 ::ffff: 映射）是否为私网/环回/保留/受限地址 */
export function isPrivateIp(rawIp) {
  let s = String(rawIp || "").trim();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  if (net.isIP(s) === 4 || /^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    return isPrivateIpv4Int(ipv4ToInt(s));
  }
  const g = parseIpv6Groups(s);
  if (!g) return true; // 非法/无法识别的地址按不安全处理
  // :: 全零未指定地址、::1 环回
  if (g.slice(0, 7).every((x) => x === 0) && (g[7] === 0 || g[7] === 1)) return true;
  // IPv4-mapped（::ffff:a.b.c.d）或 IPv4-compatible（::a.b.c.d）：解出低 32 位按 IPv4 判
  const isMapped = g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff;
  const isCompat = g.slice(0, 6).every((x) => x === 0) && !(g[7] <= 1);
  if (isMapped || isCompat) {
    const v4 = (((g[6] >>> 8) & 0xff) << 24 | (g[6] & 0xff) << 16 | ((g[7] >>> 8) & 0xff) << 8 | (g[7] & 0xff)) >>> 0;
    return isPrivateIpv4Int(v4);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA（fc00/fd00）
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 组播
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 文档段
  return false;
}

async function defaultLookup(hostname) {
  const list = await dns.lookup(hostname, { all: true, verbatim: true });
  return list.map((x) => x.address);
}

/** 校验单个 URL 的协议与目标主机（含 DNS 解析结果）是否允许访问 */
export async function assertPublicHttpUrl(rawUrl, { lookupImpl = null } = {}) {
  let u;
  try { u = new URL(String(rawUrl || "")); } catch { throw new UpstreamError("无效的图片 URL", { status: 400 }); }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new UpstreamError(`安全拦截：不支持的图片 URL 协议 ${u.protocol}（仅支持 http:// 与 https://）`, { status: 400 });
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new UpstreamError("无效的图片 URL（缺少主机名）", { status: 400 });

  // 主机本身是 IP 字面量（或本地回环名 localhost）→ 直接校验
  if (net.isIP(host) || host.includes(":")) {
    if (isPrivateIp(host)) {
      throw new UpstreamError(`SSRF 安全拦截：禁止访问私网/本地/保留 IP 地址 ${host}`, { status: 400 });
    }
    return u;
  }
  if (host.toLowerCase() === "localhost" || host.toLowerCase().endsWith(".localhost") || host.toLowerCase().endsWith(".local") || host.toLowerCase().endsWith(".internal")) {
    throw new UpstreamError(`SSRF 安全拦截：禁止访问本地/内网主机名 ${host}`, { status: 400 });
  }
  // 域名需解析并检查所有 A/AAAA 记录，防止任一私网解析或多记录绕过
  const lookup = lookupImpl || defaultLookup;
  let addrs;
  try {
    const r = await lookup(host);
    addrs = (Array.isArray(r) ? r : [r]).map((x) => (typeof x === "string" ? x : x?.address)).filter(Boolean);
  } catch (e) {
    throw new UpstreamError(`图片域名 DNS 解析失败（${host}）：${e.message}`, { status: 400 });
  }
  if (!addrs.length) throw new UpstreamError(`图片域名 DNS 解析结果为空（${host}）`, { status: 400 });
  for (const ip of addrs) {
    if (isPrivateIp(ip)) {
      throw new UpstreamError(`SSRF 安全拦截：域名 ${host} 解析到私网/受限地址 ${ip}，禁止下载`, { status: 400 });
    }
  }
  return u;
}

/** 带魔数校验与超体积流式拦截的图片字节读取 */
export async function fetchImageSafe(rawUrl, opts = {}) {
  const {
    fetchImpl = null,
    lookupImpl = null,
    maxBytes = DEFAULT_MAX_IMAGE_BYTES,
    timeoutMs = DEFAULT_IMAGE_TIMEOUT_MS,
    signal = null,
    maxRedirects = MAX_REDIRECTS,
  } = opts;
  const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));

  const timeoutSig = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  const sig = timeoutSig ? (signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig) : signal;

  try {
    let current = await assertPublicHttpUrl(rawUrl, { lookupImpl });
    let redirects = 0;
    while (true) {
      const res = await doFetch(current.href, {
        method: "GET",
        redirect: "manual",
        signal: sig,
        headers: {
          Accept: "image/png,image/jpeg,image/webp,image/gif,image/*;q=0.8,*/*;q=0.5",
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) LingxiGateway/1.5",
        },
      });

      // 手动处理重定向，逐跳重新做 SSRF 校验，防止 302 跳 127.0.0.1 / 169.254.169.254
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        if (redirects >= maxRedirects) {
          throw new UpstreamError(`图片下载重定向次数超过上限（>${maxRedirects} 次）`, { status: 400 });
        }
        const loc = res.headers.get("location");
        if (!loc) throw new UpstreamError(`图片下载收到 ${res.status} 重定向但缺少 Location 头`, { status: 400 });
        let nextUrl;
        try { nextUrl = new URL(loc, current.href).href; } catch { throw new UpstreamError(`图片下载重定向地址非法: ${loc}`, { status: 400 }); }
        current = await assertPublicHttpUrl(nextUrl, { lookupImpl });
        redirects++;
        continue;
      }

      if (!res.ok) {
        throw new UpstreamError(`图片下载失败（HTTP ${res.status}）`, { status: 400 });
      }

      const cl = res.headers.get("content-length");
      if (cl && Number(cl) > maxBytes) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        throw new UpstreamError(`图片大小 ${cl} 字节超过上限 ${Math.round(maxBytes / 1048576)}MB（${maxBytes} 字节）`, { status: 400 });
      }

      const chunks = [];
      let total = 0;
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength) {
              total += value.byteLength;
              if (total > maxBytes) {
                try { await reader.cancel(); } catch { /* ignore */ }
                throw new UpstreamError(`图片体积超过上限 ${Math.round(maxBytes / 1048576)}MB（已读取 ${total} 字节，已中止下载）`, { status: 400 });
              }
              chunks.push(Buffer.from(value));
            }
          }
        } finally {
          try { reader.releaseLock(); } catch { /* ignore */ }
        }
      } else {
        const ab = Buffer.from(await res.arrayBuffer());
        total = ab.length;
        if (total > maxBytes) throw new UpstreamError(`图片大小超过上限 ${Math.round(maxBytes / 1048576)}MB`, { status: 400 });
        chunks.push(ab);
      }

      const buffer = Buffer.concat(chunks);
      if (!buffer.length) throw new UpstreamError("图片内容为空（0 字节）", { status: 400 });
      const sniffed = sniffImageType(buffer);
      if (!sniffed) {
        throw new UpstreamError("下载内容不是有效的图片（魔数校验失败：非 PNG/JPEG/GIF/WEBP，可能返回了 HTML 登录页或伪造 Content-Type）", { status: 400 });
      }
      return { buffer, mime: sniffed.mime, ext: sniffed.ext };
    }
  } catch (e) {
    if (e instanceof UpstreamError) throw e;
    if (e?.name === "TimeoutError" || timeoutSig?.aborted) {
      throw new UpstreamError(`图片下载超时（>${timeoutMs}ms 未响应），已中止`, { status: 400 });
    }
    if (signal?.aborted || e?.name === "AbortError") throw e;
    throw new UpstreamError(`图片下载异常：${e.message || e}`, { status: 400 });
  }
}

/** data:base64 或 http(s) URL → { buffer, mime, ext }（扩展名严格以魔数为准） */
export async function decodeImageInput(url, opts = {}) {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const s = String(url || "").trim();
  if (s.startsWith("data:")) {
    const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i.exec(s);
    if (!m) throw new UpstreamError("无效的 data: 图片 URL 格式", { status: 400 });
    const declaredMime = (m[1] || "application/octet-stream").toLowerCase();
    if (!declaredMime.startsWith("image/")) {
      throw new UpstreamError(`不支持的附件类型 ${declaredMime}：当前网关仅支持图片附件（PNG/JPEG/GIF/WEBP）`, { status: 400 });
    }
    const rawB64 = m[3].replace(/\s+/g, "");
    const buffer = Buffer.from(rawB64, "base64");
    if (!buffer.length) throw new UpstreamError("图片内容为空（base64 解码后 0 字节）", { status: 400 });
    if (buffer.length > maxBytes) {
      throw new UpstreamError(`图片大小超过上限 ${Math.round(maxBytes / 1048576)}MB（${buffer.length} 字节）`, { status: 400 });
    }
    const sniffed = sniffImageType(buffer);
    if (!sniffed) {
      throw new UpstreamError(`图片格式无效或伪造 Content-Type（声明 ${declaredMime}，但字节魔数不是合法的 PNG/JPEG/GIF/WEBP 图片）`, { status: 400 });
    }
    return { buffer, mime: sniffed.mime, ext: sniffed.ext };
  }
  return fetchImageSafe(s, opts);
}

/** 扫描 messages 中是否包含非图片附件（PDF / file / document / 音视频），有则返回明确的中文错误说明 */
export function findNonImageAttachment(messages) {
  for (const m of messages || []) {
    if (Array.isArray(m?.attachments) && m.attachments.length) {
      const bad = m.attachments.find((a) => a && !(a.type === "image" || a.image_url));
      if (bad) return `不支持的非图片附件（${bad.filename || bad.name || bad.type || "file"}）：当前网关仅支持图片附件`;
    }
    if (!Array.isArray(m?.content)) continue;
    for (const part of m.content) {
      if (!part || typeof part !== "object") continue;
      const t = String(part.type || "");
      if (["file", "document", "input_audio", "audio", "audio_url", "video", "video_url"].includes(t)) {
        const fname = part.file?.filename || part.file?.name || part.filename || part.name || t;
        return `检测到非图片附件「${fname}」（type=${t}）：当前网关仅支持图片附件（image_url，PNG/JPEG/GIF/WEBP），请先提取文件文字内容后再提问`;
      }
      if (t === "image_url") {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url || "";
        if (/^data:(?!image\/)/i.test(url)) {
          const mime = /^data:([^;,]+)/i.exec(url)?.[1] || "未知";
          return `image_url 中包含非图片数据（MIME=${mime}）：当前网关仅支持图片附件`;
        }
      }
    }
  }
  return null;
}

/* ---------------- 139 云盘上传器（账号隔离 + 401/目录失效自愈） ---------------- */

const MCLOUD_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

function isMcloudAuthErr(status, j) {
  if (status === 401) return true;
  const code = String(j?.code ?? j?.errorCode ?? "");
  const msg = String(j?.message || j?.summary || "");
  if (code === "04000001") return true;
  return /token\s*(?:无效|已过期|失效)|未授权|鉴权失败|登录失效/i.test(msg);
}

function isMcloudMissingFolderErr(status, j) {
  const code = String(j?.code ?? j?.errorCode ?? "");
  const msg = String(j?.message || j?.summary || "");
  if (code === "04000105") return true;
  if (status === 404) return true;
  return /父目录不存在|目录不存在|文件夹不存在|parent.*not.*exist/i.test(msg);
}

export class CloudImageUploader {
  constructor({ tokens, fetchImpl = null, mcloudBaseUrl, log = null, maxBytes = DEFAULT_MAX_IMAGE_BYTES } = {}) {
    this.tokens = tokens;
    this.fetchImpl = fetchImpl || ((...args) => globalThis.fetch(...args));
    this.mcloudBaseUrl = String(mcloudBaseUrl || "https://personal-kd-njs.yun.139.com").replace(/\/+$/, "");
    this.log = log || (() => {});
    this.maxBytes = maxBytes;
    this.clearCache();
  }

  _accountKey() {
    // 用凭据本身（sid + cookie）锚定账号命名空间：同账号 token 重铸不改变凭据，
    // 只有用户真正切换账号（saveCredentials / updateCreds）才会改变 key 触发缓存清理。
    const sid = this.tokens.creds?.sid || "";
    const cookie = this.tokens.creds?.cookie || "";
    return crypto.createHash("sha256").update(`${sid}\u0000${cookie}`).digest("hex").slice(0, 24);
  }

  _syncOwner() {
    const owner = this._accountKey();
    if (this._owner !== owner) {
      this.clearCache();
      this._owner = owner;
    }
  }

  clearCache() {
    this._folderId = null;
    this._fileCache = new Map(); // sha256 → { fileId, parentFileId, name, size, ext, mime }
    this._inflight = new Map();  // sha256 → Promise（并发请求同一张图只上传一次）
    this._owner = null;
  }

  _headers(basic) {
    return {
      Accept: "application/json, text/plain, */*",
      Authorization: basic,
      "Content-Type": "application/json;charset=UTF-8",
      "INNER-HCY-ROUTER-HTTPS": "1",
      "mcloud-channel": "1000101",
      "mcloud-client": "10904",
      "mcloud-network": "102",
      "mcloud-skey": "",
      "mcloud-version": "2.0.0",
      "User-Agent": MCLOUD_UA,
      "x-DeviceInfo": "||||chrome|152.0.7977.130|||windows 10||zh-CN|||",
      "x-NetType": "4",
      "x-huawei-channelSrc": "10254500",
      "x-inner-ntwk": "2",
      "x-yun-api-version": "v1",
      "x-yun-app-channel": "10175",
      "x-yun-client-info": "||||chrome|152.0.7977.130|||windows 10||zh-CN|||",
      "x-yun-tid": crypto.randomUUID(),
      Origin: "https://appmail10.mail.10086.cn",
      Referer: "https://appmail10.mail.10086.cn/",
    };
  }

  async _mcloudFetchJson(url, init) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.fetchImpl(url, init);
        const j = await res.json().catch(() => null);
        // 云盘 5xx / 429 暂态失败：若还有重试机会则短退避重试
        if ((res.status >= 500 || res.status === 429) && attempt < 2) {
          await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
          continue;
        }
        return { status: res.status, j };
      } catch (e) {
        if (init?.signal?.aborted || e?.name === "AbortError") throw e;
        lastErr = e;
        if (!isTransientNetworkError(e) || attempt >= 2) break;
        await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
      }
    }
    throw new UpstreamError(`云盘接口网络异常：${lastErr?.message || lastErr || "fetch failed"}`, { status: 502 });
  }

  async _mcloudJson(path, payload, signal) {
    const { basic } = await this.tokens.get(); // Token 获取失败（如 401 会话失效或网络故障）直接向上抛，不包成上传 502/401
    return this._mcloudFetchJson(this.mcloudBaseUrl + path, {
      method: "POST",
      headers: this._headers(basic),
      body: JSON.stringify(payload),
      signal,
    });
  }

  async _ensureFolder(signal) {
    if (this._folderId) return this._folderId;
    let parent = "/";
    for (const name of ["AI空间", "灵犀互动记录", "本地上传"]) {
      const { status, j } = await this._mcloudJson("/hcy/file/create", {
        parentFileId: parent, name, type: "folder", fileRenameMode: "refuse",
      }, signal);
      if (!j || j.code !== "0000" || !j.data?.fileId) {
        const err = new Error(`云盘目录创建失败（${name}）：${j ? JSON.stringify(j).slice(0, 150) : "HTTP " + status}`);
        err.auth = isMcloudAuthErr(status, j);
        err.missingFolder = isMcloudMissingFolderErr(status, j);
        err.upstreamStatus = status === 401 ? 401 : 502;
        throw err;
      }
      parent = j.data.fileId;
    }
    this._folderId = parent;
    return parent;
  }

  async _uploadOnce({ buffer, mime, ext, name }, signal) {
    const hash = crypto.createHash("sha256").update(buffer).digest("hex");
    const hit = this._fileCache.get(hash);
    if (hit) return { ...hit };

    const parentId = await this._ensureFolder(signal);
    const { status: cs, j: create } = await this._mcloudJson("/hcy/file/create", {
      fileRenameMode: "auto_rename",
      contentType: mime || "application/octet-stream",
      type: "file",
      name, size: buffer.length,
      contentHashAlgorithm: "sha256",
      contentHash: hash,
      partInfos: [{ parallelHashCtx: { partOffset: 0 }, partNumber: 1, partSize: buffer.length }],
      parentFileId: parentId,
    }, signal);
    if (!create || create.code !== "0000" || !create.data?.fileId) {
      const err = new Error(`图片上传失败（create）：${create ? JSON.stringify(create).slice(0, 150) : "HTTP " + cs}`);
      err.auth = isMcloudAuthErr(cs, create);
      err.missingFolder = isMcloudMissingFolderErr(cs, create);
      err.upstreamStatus = cs === 401 ? 401 : 502;
      throw err;
    }

    const meta = create.data;
    if (!((meta.exist || meta.rapidUpload) && meta.fileId)) {
      const part = (meta.partInfos || [])[0];
      if (!meta.uploadId || !part?.uploadUrl) {
        throw new UpstreamError("图片上传失败（create 未返回 uploadId/uploadUrl）", { status: 502 });
      }
      // 对象存储 PUT 同样带网络瞬断重试；PUT 的 403 是预签名 URL 过期/签名拒绝（非账号会话失效），触发重新 create 而非硬报 401
      let put = null;
      let lastPutErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          put = await this.fetchImpl(part.uploadUrl, {
            method: "PUT",
            body: buffer,
            headers: { "Content-Type": mime || "application/octet-stream" },
            signal,
          });
          if ((put.status >= 500 || put.status === 429) && attempt < 2) {
            await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
            continue;
          }
          break;
        } catch (e) {
          if (signal?.aborted || e?.name === "AbortError") throw e;
          lastPutErr = e;
          if (!isTransientNetworkError(e) || attempt >= 2) break;
          await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
        }
      }
      if (!put) {
        throw new UpstreamError(`图片上传网络异常（对象存储 PUT 连接失败）：${lastPutErr?.message || "fetch failed"}`, { status: 502 });
      }
      if (!put.ok) {
        const err = new UpstreamError(`图片上传失败（对象存储 PUT HTTP ${put.status}）`, { status: put.status === 401 ? 401 : (put.status === 403 ? 502 : (put.status >= 500 ? 502 : put.status)) });
        // 403 预签名过期可通过重新 create 获取新 URL 自愈，但不要把它标成会话鉴权失效 401
        err.auth = false;
        err.reupload = put.status === 403;
        throw err;
      }
      const { j: complete, status: completeStatus } = await this._mcloudJson("/hcy/file/complete", {
        fileId: meta.fileId, uploadId: meta.uploadId, contentHash: hash, contentHashAlgorithm: "sha256",
      }, signal);
      if (!complete || complete.code !== "0000") {
        throw new UpstreamError(`图片上传失败（complete HTTP ${completeStatus}）：${complete ? JSON.stringify(complete).slice(0, 150) : "响应非 JSON"}`, { status: completeStatus === 401 ? 401 : 502 });
      }
    }

    const finalParent = meta.parentFileId || parentId;
    // 记录按目录维度重建后的 fileId（与目录生命周期绑定）
    const out = {
      fileId: meta.fileId,
      parentFileId: finalParent,
      name: meta.fileName || name,
      size: buffer.length,
      ext: ext || "png",
      mime: mime || "image/png",
    };
    this._fileCache.set(hash, out);
    if (this._fileCache.size > 128) this._fileCache.delete(this._fileCache.keys().next().value);
    return { ...out };
  }

  async uploadImage({ buffer, mime = "image/png", ext = "png", name = null, signal = null }) {
    if (!buffer || !buffer.length) throw new UpstreamError("图片内容为空", { status: 400 });
    if (buffer.length > this.maxBytes) {
      throw new UpstreamError(`图片超过 ${Math.round(this.maxBytes / 1048576)}MB 上限（${buffer.length} 字节）`, { status: 400 });
    }
    const sniffed = sniffImageType(buffer);
    if (!sniffed) throw new UpstreamError("图片魔数校验失败：非合法 PNG/JPEG/GIF/WEBP 图片", { status: 400 });
    mime = sniffed.mime;
    ext = sniffed.ext;
    const fname = name || `gateway-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`;

    this._syncOwner();
    const hash = crypto.createHash("sha256").update(buffer).digest("hex");
    const hit = this._fileCache.get(hash);
    if (hit) return { ...hit };
    if (this._inflight.has(hash)) return this._inflight.get(hash);

    const p = this._uploadWithHeal({ buffer, mime, ext, name: fname }, signal).finally(() => {
      this._inflight.delete(hash);
    });
    this._inflight.set(hash, p);
    return p;
  }

  async _uploadWithHeal({ buffer, mime, ext, name }, signal) {
    const MAX_ATTEMPTS = 4; // 首次 + 最多 3 次自愈（401 与目录失效可能连续发生）
    let lastErr = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      this._syncOwner();
      try {
        return await this._uploadOnce({ buffer, mime, ext, name }, signal);
      } catch (e) {
        if (signal?.aborted || e?.name === "AbortError") throw e;
        lastErr = e;
        const isNetworkFault = isTransientNetworkError(e) || e.status === 502 || e.status === 503 || e.status === 504;
        const canHeal = (e.auth || e.missingFolder || e.reupload || isNetworkFault) && attempt < MAX_ATTEMPTS - 1;
        if (!canHeal) break;

        // 1) 清目录缓存（鉴权/目录/重传自愈都可能伴随目录引用失效）
        this._folderId = null;
        // 2) 目录不存在、重传或网络故障时同时清 sha→fileId 缓存（可能缓存了半成功条目）
        if (e.missingFolder || e.reupload || isNetworkFault) this._fileCache.clear();

        if (e.auth) {
          this.log(`[mcloud] 云盘鉴权失效（401/Token 过期），执行自愈：invalidate 内存 token + 强制重铸（保留磁盘 token.json）并重试（第 ${attempt + 1} 次）`);
          try {
            this.tokens.invalidate(); // 只清内存缓存，绝不 unlink 磁盘 token.json
            await this.tokens.get(true); // 强制重铸并原子落盘
          } catch (re) {
            // 重铸阶段网络瞬断不得伪装成 401：只有明确会话失效才返回 401，其余返回 502/504
            const norm = normalizeMintFailure(re, e);
            throw new UpstreamError(`云盘鉴权失效且 Token 重铸未成功：${norm.message}`, { status: norm.status });
          }
          this._syncOwner();
        } else if (e.missingFolder) {
          this.log(`[mcloud] 云盘父目录不存在（目录可能被外部删除），执行自愈：清目录与文件缓存 → 重建目录链后重试（第 ${attempt + 1} 次）`);
        } else {
          this.log(`[mcloud] 云盘上传遇到瞬态网络/服务异常（${String(e.message || "").slice(0, 80)}），退避后自动重试（第 ${attempt + 1} 次）`);
          await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
        }
      }
    }
    const rawStatus = Number(lastErr?.upstreamStatus || lastErr?.status || 0);
    // 明确鉴权失效（401）保留 401；明确客户端图片参数错误（400）保留 400；其余云盘/网络失败一律 502（不伪装成 400/401）
    const finalStatus = (rawStatus === 401 || rawStatus === 400) ? rawStatus : 502;
    const err = new UpstreamError(lastErr?.message || "图片上传失败", { status: finalStatus });
    if (lastErr?.isNetworkError || isTransientNetworkError(lastErr)) err.isNetworkError = true;
    throw err;
  }
}
