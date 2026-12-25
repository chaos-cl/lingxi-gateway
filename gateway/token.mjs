/**
 * Token 管理器：邮箱 sid+cookie → 铸造 Basic token（缓存 + 失效重铸）
 *
 * 链路（已逆向验证）：
 *   POST https://smsrebuild10.mail.10086.cn/file/disk?func=disk:queryUserToken&sid=...
 *   → var.data.data.{ account(DES加密手机号), token(RCS真实令牌), userDomainId }
 *   → DES-ECB(key="139_mail") 解密 account
 *   → Authorization: Basic base64("mobile:" + 手机号 + ":" + token)
 *
 * token 约 25 天有效（内嵌过期时间戳）；每次铸造产生新 token，旧 token 过期前仍可用，
 * 因此重铸不影响进行中的请求。
 *
 * 可靠性约束：
 *  - mint 强制带超时（默认 10s，AbortSignal.timeout），上游挂起不会锁死全部并发请求；
 *  - invalidate 只清内存缓存，绝不删除磁盘 token.json（重铸失败时旧缓存仍留盘可诊断/兜底）；
 *  - 落盘采用「写临时文件 + rename」原子替换，避免半写损坏 JSON。
 */
import { decryptDES } from "./des.mjs";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_MINT_URL = "https://smsrebuild10.mail.10086.cn/file/disk";
export const DEFAULT_MINT_TIMEOUT_MS = 10000;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
const REFRESH_AHEAD_MS = 24 * 3600 * 1000; // 过期前 1 天主动刷新
export const DEFAULT_MINT_NETWORK_RETRIES = 2;
export const DEFAULT_MINT_RETRY_DELAY_MS = 200;

const NETWORK_CODE_SET = new Set([
  "ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
  "EHOSTUNREACH", "ENETUNREACH", "ECONNABORTED", "EHOSTDOWN",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT", "UND_ERR_ABORTED", "UND_ERR_REQ_RETRY",
]);

/**
 * 判断是否为「网络瞬断 / 传输层失败」（而非凭据失效）。
 * 例如 Node fetch 在 TCP 重置、TLS 握手超时、DNS 抖动时抛 TypeError: fetch failed（cause.code 为 ECONNRESET 等）。
 */
export function isTransientNetworkError(err) {
  if (!err) return false;
  if (err.isNetworkError === true) return true;
  const status = Number(err.status ?? err.httpStatus ?? 0);
  if (status === 401 || status === 403) return false;
  if (status === 429 || (status >= 500 && status < 600)) return true;
  const code = String(err?.cause?.code || err?.code || "");
  if (code && NETWORK_CODE_SET.has(code)) return true;
  const msg = String(err.message || err || "");
  if (/FA_INVALID_SESSION|会话已过期|会话(?:已)?失效|User Session Expired/i.test(msg)) return false;
  return /fetch failed|socket hang up|terminated|network\s*(?:error|unreachable)|TLS handshake timeout|connect timeout|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/i.test(msg);
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export class TokenManager {
  /**
   * @param {object} opts
   * @param {string|null} [opts.cacheFile] Token 落盘路径
   * @param {string} [opts.mintUrl] 铸造接口基础 URL（测试可注入本地 Mock）
   * @param {Function} [opts.fetchImpl] fetch 实现（默认 globalThis.fetch）
   * @param {number} [opts.mintTimeoutMs] 铸造超时毫秒数（默认 10000）
   * @param {number} [opts.mintNetworkRetries] 铸造遇到快速网络瞬断/5xx 时的额外重试次数（默认 2，不含超时挂起）
   * @param {number} [opts.mintRetryDelayMs] 铸造网络重试基础退避毫秒数（默认 200，第 n 次重试前等 n*delay）
   */
  constructor({
    sid, cookie, cacheFile = null, mintUrl = DEFAULT_MINT_URL, fetchImpl = null,
    mintTimeoutMs = DEFAULT_MINT_TIMEOUT_MS,
    mintNetworkRetries = DEFAULT_MINT_NETWORK_RETRIES,
    mintRetryDelayMs = DEFAULT_MINT_RETRY_DELAY_MS,
  } = {}) {
    this.creds = { sid, cookie };
    this.cacheFile = cacheFile;
    this.mintUrl = mintUrl || DEFAULT_MINT_URL;
    this.fetchImpl = fetchImpl || ((...args) => globalThis.fetch(...args));
    this.mintTimeoutMs = mintTimeoutMs > 0 ? mintTimeoutMs : DEFAULT_MINT_TIMEOUT_MS;
    this.mintNetworkRetries = Number.isFinite(mintNetworkRetries) && mintNetworkRetries >= 0 ? Math.floor(mintNetworkRetries) : DEFAULT_MINT_NETWORK_RETRIES;
    this.mintRetryDelayMs = Number.isFinite(mintRetryDelayMs) && mintRetryDelayMs >= 0 ? mintRetryDelayMs : DEFAULT_MINT_RETRY_DELAY_MS;
    this.cache = this._loadFromDisk();
    this.minting = null;
  }

  _loadFromDisk() {
    if (!this.cacheFile) return null;
    try {
      const t = JSON.parse(fs.readFileSync(this.cacheFile, "utf8"));
      if (!t?.basic || !t?.expiryMs) return null;
      if (t.expiryMs - Date.now() <= REFRESH_AHEAD_MS) return null; // 快过期，直接重铸
      return { ...t, fromDisk: true };
    } catch { return null; }
  }

  _saveToDisk(t) {
    if (!this.cacheFile || !t?.basic) return;
    const tmp = `${this.cacheFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ ...t, fromDisk: undefined, savedAt: new Date().toISOString() }, null, 1), { mode: 0o600 });
      fs.renameSync(tmp, this.cacheFile);
      try { fs.chmodSync(this.cacheFile, 0o600); } catch { /* ignore */ }
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  /** 是否有可用 token（含磁盘缓存，不触发网络） */
  cachedToken() {
    return this.cache && this.cache.expiryMs - Date.now() > REFRESH_AHEAD_MS ? this.cache : null;
  }

  updateCreds({ sid, cookie }) {
    const changed = (sid && sid !== this.creds.sid) || (cookie && cookie !== this.creds.cookie);
    if (sid) this.creds.sid = sid;
    if (cookie) this.creds.cookie = cookie;
    if (changed) {
      this.cache = null;
      this._loggedDisk = false;
    }
  }

  /** realToken 第 4 段为过期时间戳(ms) */
  static expiryOf(realToken) {
    const n = Number(String(realToken).split("|")[3]);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  async mint() {
    const { sid, cookie } = this.creds;
    if (!sid || !cookie) {
      const err = new Error("缺少邮箱凭据（sid/cookie）：请登录 mail.10086.cn 后导出，写入 gateway/credentials.json 或设置 MAIL_SID/MAIL_COOKIE");
      err.status = 401;
      throw err;
    }
    const sep = this.mintUrl.includes("?") ? "&" : "?";
    const url = `${this.mintUrl}${sep}func=disk:queryUserToken&sid=${encodeURIComponent(sid)}&cguid=${Date.now()}&randnum=${Math.random()}`;
    let res = null, raw = "";
    // 只对「快速网络瞬断（fetch failed / TCP 重置等）与 5xx/429」做有限重试；
    // 挂起超时（10s 无响应）不重试，避免单次请求被拉长到 30s+。每次重试必须重建 AbortSignal（旧 signal 超时后已永久 aborted）。
    for (let attempt = 0; ; attempt++) {
      const timeoutSignal = AbortSignal.timeout(this.mintTimeoutMs);
      let stage = "fetch";
      try {
        res = await this.fetchImpl(url, {
          method: "POST",
          headers: {
            Cookie: cookie,
            "Content-Type": "application/xml",
            Accept: "text/javascript",
            Referer: "https://smsrebuild10.mail.10086.cn/proxy_2.htm",
            "User-Agent": UA,
          },
          body: "<object></object>",
          signal: timeoutSignal,
        });
        stage = "body";
        raw = await res.text();
      } catch (e) {
        const errCode = String(e?.cause?.code || e?.code || "");
        const isTimeout = e?.name === "TimeoutError" || e?.code === 23 || errCode === "UND_ERR_HEADERS_TIMEOUT" || (timeoutSignal.aborted && timeoutSignal.reason?.name === "TimeoutError");
        if (isTimeout) {
          // 超时（无论来自本次 AbortSignal.timeout 还是 undici headersTimeout）一律不重试，避免挂起接口叠加数倍等待
          const err = new Error(`token 铸造超时（${this.mintTimeoutMs}ms 内未收到完整响应）：上游邮件令牌接口无响应，请稍后重试`);
          err.status = 504;
          err.isNetworkError = true;
          err.isTimeout = true;
          throw err;
        }
        if (isTransientNetworkError(e) && attempt < this.mintNetworkRetries) {
          await sleepMs(this.mintRetryDelayMs * (attempt + 1));
          continue;
        }
        const err = new Error(`token 铸造网络请求失败（${stage === "body" ? "读取响应中断" : "连接异常"}：${e?.message || String(e)}）`);
        err.status = 502;
        err.isNetworkError = true;
        err.cause = e;
        throw err;
      }
      // 5xx / 429 属于上游服务或限流瞬态异常，可重试；重试仍失败按对应非 401 状态返回
      if (res.status >= 500 || res.status === 429) {
        if (attempt < this.mintNetworkRetries) {
          await sleepMs(this.mintRetryDelayMs * (attempt + 1));
          continue;
        }
        const err = new Error(`token 铸造接口暂不可用（HTTP ${res.status}），非凭据失效，请稍后重试`);
        err.status = res.status;
        throw err;
      }
      break;
    }
    let j = null;
    try {
      j = JSON.parse(raw);
    } catch {
      // 上游错误体是单引号 JS 字面量（非合法 JSON），如 {'code':'FA_INVALID_SESSION','summary':'User Session Expired'}
      const code = raw.match(/['"]?code['"]?\s*:\s*['"]([A-Z_]+)['"]/)?.[1];
      const summary = raw.match(/['"]?summary['"]?\s*:\s*['"]([^'"]+)['"]/)?.[1];
      if (code) j = { code, summary };
    }
    if (!j || j.code !== "S_OK" || !j.var?.data?.data?.token) {
      const codeUpper = String(j?.code || "").toUpperCase();
      if (codeUpper === "FA_INVALID_SESSION" || codeUpper === "01000002") {
        const err = new Error(
          `邮箱会话已过期（${codeUpper}：${j.summary || "User Session Expired"}）。请重新登录 mail.10086.cn → 打开 AI工作台 → 从 DevTools 导出新的 sid + cookie，写入 gateway/credentials.json`
        );
        err.status = 401;
        err.isAuthError = true;
        throw err;
      }
      const detail = j ? JSON.stringify(j).slice(0, 200) : `HTTP ${res.status}，响应：${raw.slice(0, 120)}`;
      const isHttp401 = res.status === 401;
      const err = new Error(isHttp401
        ? `token 铸造接口返回 HTTP 401（${detail}）：邮箱登录态无效，请重新登录 mail.10086.cn 更新凭据`
        : `token 铸造失败（HTTP ${res.status}，${detail}）：非明确会话过期，可能为上游临时异常或参数异常`);
      err.status = isHttp401 ? 401 : 502;
      if (isHttp401) err.isAuthError = true;
      throw err;
    }
    const T = j.var.data.data;
    const phone = decryptDES(T.account, "139_mail");
    if (!/^\d{11}$/.test(phone)) throw new Error("手机号解密异常: " + JSON.stringify(phone));
    const basic = "Basic " + Buffer.from(`mobile:${phone}:${T.token}`).toString("base64");
    return { basic, userId: T.userDomainId, phone, realToken: T.token, expiryMs: TokenManager.expiryOf(T.token), mintedAt: Date.now() };
  }

  /** 取有效 token；并发调用共享同一次铸造 */
  async get(force = false) {
    if (!force && this.cache && this.cache.expiryMs - Date.now() > REFRESH_AHEAD_MS) {
      if (this.cache.fromDisk && !this._loggedDisk) {
        this._loggedDisk = true;
        (process.env.NODE_TEST_CONTEXT ? console.error : console.log)(`[token] 复用磁盘缓存的 Token，有效期至 ${new Date(this.cache.expiryMs).toISOString()}（无需重新登录）`);
      }
      return this.cache;
    }
    if (!this.minting) {
      this.minting = this.mint()
        .then((t) => {
          this.cache = t;
          this._saveToDisk(t);
          const exp = t.expiryMs ? new Date(t.expiryMs).toISOString() : "未知";
          (process.env.NODE_TEST_CONTEXT ? console.error : console.log)(`[token] 铸造成功 ${t.phone.slice(0, 3)}****${t.phone.slice(-4)}，有效期至 ${exp}`);
          return t;
        })
        .finally(() => { this.minting = null; });
    }
    return this.minting;
  }

  /** 仅使内存缓存失效；绝不 unlink 磁盘 token.json，防止重铸失败导致有效缓存永久丢失 */
  invalidate() {
    this.cache = null;
    this._loggedDisk = false;
  }
}
