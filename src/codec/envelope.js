/**
 * 包み（エンベロープ）モジュール（仕様 v0.2: 4.5, 4.6, 4.7）
 * 外側ヘッダ（7バイト）: [MAGIC "IREN"(4)] [VERSION(1)] [FLAGS(1)] [TRANSPORT(1)]
 * メタデータ（名前・MIME・大きさ・SHA-256）、deflate圧縮（縮まない場合はそのまま）、
 * 文字フラグ、運び方（直接 / P2P のつなぐ情報 / P2P の返事 / 置き場の場所と鍵）、
 * および任意で PBKDF2 + AES-GCM 暗号化を行う
 */

import {
  ENVELOPE_MAGIC,
  ENVELOPE_VERSION,
  TRANSPORT,
  resolveTransport,
} from './config.js';

const ENVELOPE_OUTER_HEADER_SIZE = 7;

const FLAG_IS_TEXT = 0x01;
const FLAG_IS_COMPRESSED = 0x02;
const FLAG_IS_ENCRYPTED = 0x04;

const PBKDF2_ITERATIONS = 100000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let cachedCrypto = null;

/**
 * ブラウザおよび Node 18+ 両方で動く WebCrypto 取得ヘルパー
 */
export async function getWebCrypto() {
  if (cachedCrypto) return cachedCrypto;
  if (globalThis.crypto && globalThis.crypto.subtle) {
    cachedCrypto = globalThis.crypto;
    return cachedCrypto;
  }
  const nodeCrypto = await import('node:crypto');
  cachedCrypto = nodeCrypto.webcrypto;
  return cachedCrypto;
}

/**
 * SHA-256 ハッシュを小文字16進文字列（64文字）で返す
 * @param {Uint8Array} data
 * @returns {Promise<string>}
 */
export async function sha256Hex(data) {
  const cryptoObj = await getWebCrypto();
  const digest = await cryptoObj.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function deflateCompress(data) {
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  writer.write(data);
  writer.close();
  const ab = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(ab);
}

async function deflateDecompress(data) {
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  writer.write(data);
  writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

async function deriveAesKey(passphrase, salt, iterations) {
  const cryptoObj = await getWebCrypto();
  const keyMaterial = await cryptoObj.subtle.importKey(
    'raw',
    textEncoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return cryptoObj.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * 包みの外側ヘッダだけを読み取り、運び方や暗号化フラグを復号前に確認する
 * @param {Uint8Array} bytes
 */
export function peekEnvelopeHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < ENVELOPE_OUTER_HEADER_SIZE) {
    throw Object.assign(new Error('Invalid envelope: too short'), { code: 'INVALID_ENVELOPE' });
  }
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== ENVELOPE_MAGIC[i]) {
      throw Object.assign(new Error('Invalid envelope magic'), { code: 'INVALID_ENVELOPE' });
    }
  }
  const version = bytes[4];
  if (version !== ENVELOPE_VERSION) {
    throw Object.assign(new Error(`Unsupported envelope version: ${version}`), {
      code: 'UNSUPPORTED_VERSION',
    });
  }
  const flags = bytes[5];
  const transportInfo = resolveTransport(bytes[6]);
  return {
    version,
    transport: transportInfo.key,
    transportId: transportInfo.id,
    transportLabel: transportInfo.label,
    isText: Boolean(flags & FLAG_IS_TEXT),
    compressed: Boolean(flags & FLAG_IS_COMPRESSED),
    encrypted: Boolean(flags & FLAG_IS_ENCRYPTED),
  };
}

/**
 * 元のデータまたは文字を「包み」に変換する
 */
export async function packEnvelope({
  data,
  name = '',
  mime = '',
  isText = false,
  transport = TRANSPORT.DIRECT,
  passphrase = '',
}) {
  const transportInfo = resolveTransport(transport);

  let rawBytes;
  if (typeof data === 'string') {
    rawBytes = textEncoder.encode(data);
    isText = true;
    if (!mime) mime = 'text/plain; charset=utf-8';
  } else if (data instanceof Uint8Array) {
    rawBytes = data;
    if (!mime) mime = isText ? 'text/plain; charset=utf-8' : 'application/octet-stream';
  } else {
    throw new Error('data must be Uint8Array or string');
  }

  const hash = await sha256Hex(rawBytes);

  // deflate 圧縮を試み、縮んだときだけ採用する（仕様 4.5）
  let body = rawBytes;
  let compressed = false;
  if (rawBytes.length > 0 && typeof CompressionStream === 'function') {
    const deflated = await deflateCompress(rawBytes);
    if (deflated.length < rawBytes.length) {
      body = deflated;
      compressed = true;
    }
  }

  const metaObj = {
    name,
    mime,
    size: rawBytes.length,
    sha256: hash,
    isText,
    compressed,
    transport: transportInfo.key,
  };
  const metaJsonBytes = textEncoder.encode(JSON.stringify(metaObj));

  // 内側ペイロード: [metaLen(4)] [metaJson] [body]
  const inner = new Uint8Array(4 + metaJsonBytes.length + body.length);
  const innerView = new DataView(inner.buffer);
  innerView.setUint32(0, metaJsonBytes.length, false);
  inner.set(metaJsonBytes, 4);
  inner.set(body, 4 + metaJsonBytes.length);

  let flags = 0;
  if (isText) flags |= FLAG_IS_TEXT;
  if (compressed) flags |= FLAG_IS_COMPRESSED;

  let payloadAfterHeader;
  const encrypted = Boolean(passphrase && passphrase.length > 0);
  if (encrypted) {
    flags |= FLAG_IS_ENCRYPTED;
    const cryptoObj = await getWebCrypto();
    const salt = new Uint8Array(16);
    const iv = new Uint8Array(12);
    cryptoObj.getRandomValues(salt);
    cryptoObj.getRandomValues(iv);
    const key = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS);
    const cipherBuf = await cryptoObj.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      inner
    );
    const cipherBytes = new Uint8Array(cipherBuf);
    payloadAfterHeader = new Uint8Array(16 + 12 + 4 + cipherBytes.length);
    payloadAfterHeader.set(salt, 0);
    payloadAfterHeader.set(iv, 16);
    new DataView(payloadAfterHeader.buffer).setUint32(28, PBKDF2_ITERATIONS, false);
    payloadAfterHeader.set(cipherBytes, 32);
  } else {
    payloadAfterHeader = inner;
  }

  // 外側ヘッダ (7バイト): [MAGIC(4)] [VERSION(1)] [FLAGS(1)] [TRANSPORT(1)]
  const out = new Uint8Array(ENVELOPE_OUTER_HEADER_SIZE + payloadAfterHeader.length);
  out.set(ENVELOPE_MAGIC, 0);
  out[4] = ENVELOPE_VERSION;
  out[5] = flags;
  out[6] = transportInfo.id;
  out.set(payloadAfterHeader, ENVELOPE_OUTER_HEADER_SIZE);

  return {
    bytes: out,
    meta: {
      ...metaObj,
      transportId: transportInfo.id,
      transportLabel: transportInfo.label,
      encrypted,
    },
  };
}

/**
 * 「包み」をほどいて元のデータ・メタデータ・運び方を取り出し、SHA-256 を検証する
 */
export async function unpackEnvelope(bytes, options = {}) {
  const header = peekEnvelopeHeader(bytes);
  const isEncrypted = header.encrypted;

  let inner;
  if (isEncrypted) {
    const passphrase = options.passphrase || '';
    if (!passphrase) {
      throw Object.assign(new Error('Passphrase is required to decrypt'), {
        code: 'PASSPHRASE_REQUIRED',
        transport: header.transport,
        transportId: header.transportId,
      });
    }
    if (bytes.length < ENVELOPE_OUTER_HEADER_SIZE + 32) {
      throw Object.assign(new Error('Corrupted encrypted envelope'), { code: 'INVALID_ENVELOPE' });
    }
    const base = ENVELOPE_OUTER_HEADER_SIZE;
    const salt = bytes.subarray(base, base + 16);
    const iv = bytes.subarray(base + 16, base + 28);
    const iterations = new DataView(bytes.buffer, bytes.byteOffset + base + 28, 4).getUint32(0, false);
    const ciphertext = bytes.subarray(base + 32);
    const cryptoObj = await getWebCrypto();
    const key = await deriveAesKey(passphrase, salt, iterations);
    try {
      const plainBuf = await cryptoObj.subtle.decrypt(
        { name: 'AES-GCM', iv },
        key,
        ciphertext
      );
      inner = new Uint8Array(plainBuf);
    } catch {
      throw Object.assign(new Error('Decryption failed: wrong passphrase or corrupted data'), {
        code: 'DECRYPTION_FAILED',
      });
    }
  } else {
    inner = bytes.subarray(ENVELOPE_OUTER_HEADER_SIZE);
  }

  if (inner.length < 4) {
    throw Object.assign(new Error('Invalid inner envelope'), { code: 'INVALID_ENVELOPE' });
  }
  const metaLen = new DataView(inner.buffer, inner.byteOffset, 4).getUint32(0, false);
  if (4 + metaLen > inner.length) {
    throw Object.assign(new Error('Invalid metadata length'), { code: 'INVALID_ENVELOPE' });
  }

  let meta;
  try {
    meta = JSON.parse(textDecoder.decode(inner.subarray(4, 4 + metaLen)));
  } catch {
    throw Object.assign(new Error('Corrupted metadata JSON'), { code: 'INVALID_ENVELOPE' });
  }

  const body = inner.subarray(4 + metaLen);
  const isCompressed = Boolean(meta.compressed);
  let data;
  if (isCompressed) {
    try {
      data = await deflateDecompress(body);
    } catch {
      throw Object.assign(new Error('Deflate decompression failed'), {
        code: 'DECOMPRESSION_FAILED',
      });
    }
  } else {
    data = body.slice();
  }

  if (data.length !== meta.size) {
    throw Object.assign(
      new Error(`Size mismatch: expected ${meta.size}, got ${data.length}`),
      { code: 'HASH_MISMATCH' }
    );
  }

  const actualHash = await sha256Hex(data);
  if (actualHash !== meta.sha256) {
    throw Object.assign(
      new Error(`SHA-256 mismatch: expected ${meta.sha256}, got ${actualHash}`),
      { code: 'HASH_MISMATCH' }
    );
  }

  const isText = Boolean(meta.isText);
  return {
    data,
    text: isText ? textDecoder.decode(data) : null,
    name: meta.name || '',
    mime: meta.mime || 'application/octet-stream',
    size: meta.size,
    sha256: actualHash,
    isText,
    compressed: isCompressed,
    encrypted: isEncrypted,
    transport: header.transport,
    transportId: header.transportId,
    transportLabel: header.transportLabel,
  };
}
