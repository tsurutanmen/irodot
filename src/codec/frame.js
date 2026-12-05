/**
 * 1 コマのバイナリ構造・インターリーブ Reed-Solomon・ホワイトニング・シンボル変換（仕様 4.3）
 */

import {
  FRAME_MAGIC,
  FRAME_VERSION,
  FRAME_HEADER_SIZE,
  FRAME_CRC_SIZE,
  getMode,
  getDataCells,
} from './config.js';
import { crc32 } from './crc32.js';
import { rsEncode, rsDecode } from './rs.js';
import { PRNG } from './prng.js';

const maskCache = new Map();

/**
 * 同じ色の点が固まらないようにするための決定論的ホワイトニングマスク
 */
function getWhiteningMask(length) {
  if (maskCache.has(length)) return maskCache.get(length);
  const mask = new Uint8Array(length);
  const prng = new PRNG(0x49524454, length);
  for (let i = 0; i < length; i++) {
    mask[i] = prng.nextUint32() & 0xff;
  }
  maskCache.set(length, mask);
  return mask;
}

/**
 * 1 コマ分のドロップレットをヘッダ + CRC32 + インターリーブ RS で符号化し、
 * 格子の各データセルに並べる色インデックス配列 (Uint8Array) を返す
 * @param {object} params
 * @param {string|number} params.modeKey 'hard' | 'normal' | 'fast'
 * @param {number} params.sessionId
 * @param {number} params.totalLength
 * @param {number} params.blockSize
 * @param {number} params.frameIndex
 * @param {Uint8Array} params.payload
 * @returns {Uint8Array} 長さ = データセル数 の色インデックス配列
 */
export function encodeFrameSymbols({
  modeKey,
  sessionId,
  totalLength,
  blockSize,
  frameIndex,
  payload,
}) {
  const mode = getMode(modeKey);
  if (blockSize !== mode.blockSize || payload.length !== mode.blockSize) {
    throw new Error(`Payload size must be ${mode.blockSize} for mode ${mode.key}`);
  }

  const rawLen = FRAME_HEADER_SIZE + mode.blockSize + FRAME_CRC_SIZE;
  const raw = new Uint8Array(rawLen);
  const view = new DataView(raw.buffer);

  // ヘッダ (24 バイト)
  raw.set(FRAME_MAGIC, 0);
  raw[4] = FRAME_VERSION;
  raw[5] = mode.id;
  raw[6] = 0;
  raw[7] = 0;
  view.setUint32(8, sessionId >>> 0, false);
  view.setUint32(12, totalLength >>> 0, false);
  view.setUint32(16, blockSize >>> 0, false);
  view.setUint32(20, frameIndex >>> 0, false);

  // 本体 (blockSize バイト)
  raw.set(payload, FRAME_HEADER_SIZE);

  // 末尾 CRC-32 (4 バイト)
  const crc = crc32(raw, 0, FRAME_HEADER_SIZE + mode.blockSize);
  view.setUint32(FRAME_HEADER_SIZE + mode.blockSize, crc, false);

  // インターリーブ RS 符号化
  const rsK = mode.rsN - mode.rsParity;
  const rsTotalBytes = mode.rsBlocks * mode.rsN;
  const interleaved = new Uint8Array(rsTotalBytes);

  for (let b = 0; b < mode.rsBlocks; b++) {
    const chunk = new Uint8Array(rsK);
    for (let i = 0; i < rsK; i++) {
      chunk[i] = raw[i * mode.rsBlocks + b];
    }
    const codeword = rsEncode(chunk, mode.rsParity);
    for (let i = 0; i < mode.rsN; i++) {
      interleaved[i * mode.rsBlocks + b] = codeword[i];
    }
  }

  // ホワイトニング（XOR マスク）
  const mask = getWhiteningMask(rsTotalBytes);
  for (let i = 0; i < rsTotalBytes; i++) {
    interleaved[i] ^= mask[i];
  }

  // バイト列 -> bitsPerCell ビット単位の色インデックス配列にパック
  const dataCells = getDataCells(mode.gridSize);
  const symbols = new Uint8Array(dataCells.length);
  const bitsPerCell = mode.bitsPerCell;
  const symMask = (1 << bitsPerCell) - 1;

  let bitPos = 0;
  const totalBits = rsTotalBytes * 8;
  for (let s = 0; s < symbols.length; s++) {
    let val = 0;
    for (let b = 0; b < bitsPerCell; b++) {
      val <<= 1;
      if (bitPos < totalBits) {
        const byteIdx = bitPos >>> 3;
        const bitOffset = 7 - (bitPos & 7);
        val |= (interleaved[byteIdx] >>> bitOffset) & 1;
      }
      bitPos++;
    }
    symbols[s] = val & symMask;
  }

  return symbols;
}

/**
 * 読み取った色インデックス配列から 1 コマを復号・誤り訂正・CRC 検証する
 * @param {Uint8Array} symbols 色インデックス配列
 * @param {string|number} modeKey
 * @returns {{ ok: true, modeKey: string, sessionId: number, totalLength: number, blockSize: number, frameIndex: number, payload: Uint8Array, correctedErrors: number } | { ok: false, reason: string }}
 */
export function decodeFrameSymbols(symbols, modeKey) {
  const mode = getMode(modeKey);
  const dataCells = getDataCells(mode.gridSize);
  if (symbols.length < dataCells.length) {
    return { ok: false, reason: 'SYMBOL_COUNT_MISMATCH' };
  }

  const rsTotalBytes = mode.rsBlocks * mode.rsN;
  const interleaved = new Uint8Array(rsTotalBytes);
  const bitsPerCell = mode.bitsPerCell;

  // 色インデックス配列 -> バイト列にアンパック
  let bitPos = 0;
  const totalBits = rsTotalBytes * 8;
  for (let s = 0; s < dataCells.length && bitPos < totalBits; s++) {
    const sym = symbols[s];
    for (let b = bitsPerCell - 1; b >= 0 && bitPos < totalBits; b--) {
      const bit = (sym >>> b) & 1;
      if (bit) {
        const byteIdx = bitPos >>> 3;
        const bitOffset = 7 - (bitPos & 7);
        interleaved[byteIdx] |= 1 << bitOffset;
      }
      bitPos++;
    }
  }

  // ホワイトニング解除
  const mask = getWhiteningMask(rsTotalBytes);
  for (let i = 0; i < rsTotalBytes; i++) {
    interleaved[i] ^= mask[i];
  }

  // デインターリーブ & RS 復号
  const rsK = mode.rsN - mode.rsParity;
  const rawLen = mode.rsBlocks * rsK;
  const raw = new Uint8Array(rawLen);
  let totalCorrected = 0;

  for (let b = 0; b < mode.rsBlocks; b++) {
    const codeword = new Uint8Array(mode.rsN);
    for (let i = 0; i < mode.rsN; i++) {
      codeword[i] = interleaved[i * mode.rsBlocks + b];
    }
    const decoded = rsDecode(codeword, mode.rsParity);
    if (!decoded) {
      return { ok: false, reason: 'RS_UNCORRECTABLE' };
    }
    totalCorrected += decoded.correctedErrors;
    for (let i = 0; i < rsK; i++) {
      raw[i * mode.rsBlocks + b] = decoded.data[i];
    }
  }

  // マジック・バージョン・モード検証
  for (let i = 0; i < 4; i++) {
    if (raw[i] !== FRAME_MAGIC[i]) {
      return { ok: false, reason: 'BAD_MAGIC' };
    }
  }
  if (raw[4] !== FRAME_VERSION) {
    return { ok: false, reason: 'BAD_VERSION' };
  }
  if (raw[5] !== mode.id) {
    return { ok: false, reason: 'MODE_MISMATCH' };
  }

  // CRC-32 検証
  const view = new DataView(raw.buffer);
  const expectedCrc = view.getUint32(FRAME_HEADER_SIZE + mode.blockSize, false);
  const actualCrc = crc32(raw, 0, FRAME_HEADER_SIZE + mode.blockSize);
  if (expectedCrc !== actualCrc) {
    return { ok: false, reason: 'CRC_MISMATCH' };
  }

  const sessionId = view.getUint32(8, false);
  const totalLength = view.getUint32(12, false);
  const blockSize = view.getUint32(16, false);
  const frameIndex = view.getUint32(20, false);

  if (blockSize !== mode.blockSize) {
    return { ok: false, reason: 'BLOCK_SIZE_MISMATCH' };
  }

  const payload = raw.slice(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + mode.blockSize);
  return {
    ok: true,
    modeKey: mode.key,
    sessionId,
    totalLength,
    blockSize,
    frameIndex,
    payload,
    correctedErrors: totalCorrected,
  };
}
