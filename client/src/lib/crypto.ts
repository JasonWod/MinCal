// 本地敏感字段加密（v0.2.0 任务 2）。
//
// 背景：IndexedDB 中事件的 title/location/description 明文存储，
// 同机其他进程可直接读取 WebView2 的 IndexedDB 文件。
//
// 方案：AES-GCM 256 位加密，密钥由「设备指纹 + 应用盐」经 PBKDF2 派生，
// 不落盘、不需要用户口令。密文格式：v1:<base64(iv)>:<base64(ciphertext)>。
//
// 限制（已知取舍）：密钥派生材料存在本机，能读取用户配置目录的进程
// 理论上可重建密钥——这防的是「离线拷贝数据文件到别的机器直接读」，
// 不是对抗本机管理员。
//
// 降级：WebCrypto 不可用（如旧测试环境）时保持明文，不阻塞读写。

const DB_SALT = "mincal-local-db-v1";
const IV_BYTES = 12;
const PBKDF2_ITERATIONS = 100_000;
const CIPHER_PREFIX = "v1:";

let keyPromise: Promise<CryptoKey | null> | null = null;

function getSubtle(): SubtleCrypto | null {
  if (typeof globalThis !== "undefined" && globalThis.crypto?.subtle) {
    return globalThis.crypto.subtle;
  }
  return null;
}

function getOrCreateFingerprint(): string {
  const KEY = "mincal_device_fp";
  try {
    let fp = localStorage.getItem(KEY);
    if (!fp) {
      const bytes = new Uint8Array(32);
      globalThis.crypto.getRandomValues(bytes);
      fp = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      localStorage.setItem(KEY, fp);
    }
    return fp;
  } catch {
    // localStorage 不可用时用固定值，保证同会话内可解密
    return "mincal-default-fingerprint";
  }
}

async function deriveKey(): Promise<CryptoKey | null> {
  const subtle = getSubtle();
  if (!subtle) return null;
  const enc = new TextEncoder();
  // 两个窗口首次启动时，必须读取同一个已经持久化的设备标识。
  const fingerprint = typeof navigator !== "undefined" && navigator.locks?.request
    ? await navigator.locks.request("mincal-device-init", getOrCreateFingerprint)
    : getOrCreateFingerprint();
  const baseKey = await subtle.importKey("raw", enc.encode(fingerprint), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "PBKDF2", salt: enc.encode(DB_SALT), iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function getKey(): Promise<CryptoKey | null> {
  if (!keyPromise) keyPromise = deriveKey();
  return keyPromise;
}

function toB64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** 加密单个字符串；WebCrypto 不可用时原样返回（明文降级）。 */
export async function encryptField(plain: string): Promise<string> {
  const key = await getKey();
  const subtle = getSubtle();
  if (!key || !subtle) return plain;
  const iv = new Uint8Array(IV_BYTES);
  globalThis.crypto.getRandomValues(iv);
  const ct = await subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plain));
  return CIPHER_PREFIX + toB64(iv.buffer) + ":" + toB64(ct);
}

/** 解密 encryptField 的产物；非密文（无 v1: 前缀）原样返回。 */
export async function decryptField(cipher: string): Promise<string> {
  if (!cipher.startsWith(CIPHER_PREFIX)) return cipher;
  const key = await getKey();
  const subtle = getSubtle();
  if (!key || !subtle) return cipher; // 无法解密时保持密文原样，避免误显示
  const body = cipher.slice(CIPHER_PREFIX.length);
  const sep = body.indexOf(":");
  if (sep < 0) return cipher;
  const iv = fromB64(body.slice(0, sep));
  const ct = fromB64(body.slice(sep + 1));
  try {
    // 显式转 ArrayBuffer：TS 严格模式下 Uint8Array<ArrayBufferLike> 不满足 BufferSource
    const pt = await subtle.decrypt({ name: "AES-GCM", iv: iv.buffer as ArrayBuffer }, key, ct.buffer as ArrayBuffer);
    return new TextDecoder().decode(pt);
  } catch {
    return cipher; // 密钥不匹配（如指纹被重置）时保留密文，不崩溃
  }
}

/** 测试辅助：清除派生密钥缓存。 */
export function _resetCryptoKey(): void {
  keyPromise = null;
}
