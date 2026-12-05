/**
 * いろドット（仮）符号モジュール 公開エントリポイント（仕様 v0.2）
 * 外部ライブラリ不使用・Node / ブラウザ両対応
 */

export {
  MODES,
  MODE_LIST,
  PALETTE_4,
  PALETTE_8,
  TRANSPORT,
  TRANSPORT_INFO,
  resolveTransport,
  getMode,
  getDataCells,
  getCalibrationSwatches,
} from './config.js';
export { crc32 } from './crc32.js';
export { rsEncode, rsDecode } from './rs.js';
export { FountainEncoder, FountainDecoder } from './fountain.js';
export { packEnvelope, unpackEnvelope, peekEnvelopeHeader, sha256Hex } from './envelope.js';
export { encodeFrameSymbols, decodeFrameSymbols } from './frame.js';
export { renderFrameToRGBA, renderFrameToCanvas } from './render.js';
export { decodeFrameFromRGBA, detectFinderPatterns } from './decode.js';
export { computeHomography, applyHomography } from './homography.js';

import { MODES, MODE_LIST, TRANSPORT, getMode } from './config.js';
import { packEnvelope, unpackEnvelope } from './envelope.js';
import { FountainEncoder, FountainDecoder } from './fountain.js';
import { encodeFrameSymbols } from './frame.js';
import { renderFrameToRGBA, renderFrameToCanvas } from './render.js';
import { decodeFrameFromRGBA } from './decode.js';

/**
 * 転送見込み時間を計算する（1枚に収まる場合は 1 コマ、複数コマはファウンテン符号のオーバーヘッドを加味）
 * @param {number} byteLength 送信するバイト数（包み後または元データ）
 * @param {string} modeKey 'hard' | 'normal' | 'fast'
 * @returns {{ numBlocks: number, isSingleFrame: boolean, estimatedFrames: number, estimatedSeconds: number, bytesPerSecond: number }}
 */
export function estimateTransfer(byteLength, modeKey) {
  const mode = getMode(modeKey);
  const numBlocks = Math.max(1, Math.ceil(byteLength / mode.blockSize));
  const isSingleFrame = numBlocks === 1;
  const overhead = isSingleFrame ? 1.0 : numBlocks <= 4 ? 1.5 : numBlocks <= 20 ? 1.25 : 1.15;
  const estimatedFrames = isSingleFrame ? 1 : Math.ceil(numBlocks * overhead);
  const estimatedSeconds = estimatedFrames / mode.fps;
  const bytesPerSecond = Math.round((mode.blockSize * mode.fps) / 1.15);
  return { numBlocks, isSingleFrame, estimatedFrames, estimatedSeconds, bytesPerSecond };
}

/**
 * 指定バイト数が 1 枚の絵に収まる最小（最もかたい）モードを返す。収まらない場合は null
 * @param {number} envelopeByteLength
 * @returns {object|null}
 */
export function pickSingleFrameMode(envelopeByteLength) {
  for (const mode of MODE_LIST) {
    if (envelopeByteLength <= mode.blockSize) return mode;
  }
  return null;
}

/**
 * 小さいデータ（P2P のつなぐ情報・置き場の場所と鍵・短い文字など）を
 * 動画にせず「止まった 1 枚の絵」として符号化・描画する（仕様 v0.2）
 * @param {object} params
 * @param {Uint8Array|string} params.data
 * @param {string} [params.name='']
 * @param {string} [params.mime='']
 * @param {boolean} [params.isText=false]
 * @param {number|string} [params.transport='direct']
 * @param {string} [params.passphrase='']
 * @param {string} [params.modeKey='auto'] 'auto' | 'hard' | 'normal' | 'fast'
 * @param {number} [params.cellPixels]
 * @param {number} [params.sessionId]
 */
export async function encodeSingleFrameRGBA({
  data,
  name = '',
  mime = '',
  isText = false,
  transport = TRANSPORT.DIRECT,
  passphrase = '',
  modeKey = 'auto',
  cellPixels = undefined,
  sessionId = undefined,
}) {
  const { bytes, meta } = await packEnvelope({ data, name, mime, isText, transport, passphrase });

  let mode;
  if (!modeKey || modeKey === 'auto') {
    mode = pickSingleFrameMode(bytes.length);
    if (!mode) {
      throw Object.assign(
        new Error(
          `Envelope size (${bytes.length} bytes) exceeds maximum single-frame capacity (${MODES.fast.blockSize} bytes)`
        ),
        { code: 'PAYLOAD_TOO_LARGE_FOR_SINGLE_FRAME', envelopeSize: bytes.length, maxBytes: MODES.fast.blockSize }
      );
    }
  } else {
    mode = getMode(modeKey);
    if (bytes.length > mode.blockSize) {
      throw Object.assign(
        new Error(
          `Envelope size (${bytes.length} bytes) exceeds single-frame capacity for mode "${mode.key}" (${mode.blockSize} bytes)`
        ),
        { code: 'PAYLOAD_TOO_LARGE_FOR_SINGLE_FRAME', envelopeSize: bytes.length, maxBytes: mode.blockSize }
      );
    }
  }

  const fountain = new FountainEncoder(bytes, mode.blockSize, sessionId);
  const droplet = fountain.encodeFrame(0);
  const symbols = encodeFrameSymbols({
    modeKey: mode.key,
    sessionId: droplet.sessionId,
    totalLength: droplet.totalLength,
    blockSize: droplet.blockSize,
    frameIndex: droplet.frameIndex,
    payload: droplet.payload,
  });
  const image = renderFrameToRGBA(symbols, mode.key, { cellPixels });

  return {
    ...image,
    modeKey: mode.key,
    sessionId: droplet.sessionId,
    envelopeSize: bytes.length,
    maxSingleFrameBytes: mode.blockSize,
    transport: meta.transport,
    transportId: meta.transportId,
    meta,
    symbols,
  };
}

/**
 * 止まった 1 枚の絵（RGBA バッファ）から直接データを復元・ハッシュ検証する（仕様 v0.2）
 * @param {Uint8ClampedArray|Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @param {{ modeKey?: string, passphrase?: string }} [options]
 */
export async function decodeSingleFrameRGBA(rgba, width, height, options = {}) {
  const frame = decodeFrameFromRGBA(rgba, width, height, { modeKey: options.modeKey });
  if (!frame.ok) {
    throw Object.assign(new Error(`Failed to decode frame: ${frame.reason}`), {
      code: frame.reason,
    });
  }
  if (frame.totalLength > frame.blockSize) {
    throw Object.assign(
      new Error(`Frame is part of a multi-frame stream (${frame.totalLength} > ${frame.blockSize})`),
      { code: 'MULTI_FRAME_REQUIRED', totalLength: frame.totalLength, blockSize: frame.blockSize }
    );
  }
  const envelopeBytes = frame.payload.subarray(0, frame.totalLength);
  const unpacked = await unpackEnvelope(envelopeBytes, { passphrase: options.passphrase });
  return {
    ...unpacked,
    modeKey: frame.modeKey,
    sessionId: frame.sessionId,
    correctedErrors: frame.correctedErrors,
    corners: frame.corners,
  };
}

/**
 * 高レベル送信セッション
 */
export class IrodotSender {
  /**
   * @param {{ modeKey?: string, data: Uint8Array|string, name?: string, mime?: string, isText?: boolean, transport?: number|string, passphrase?: string, sessionId?: number }} params
   * @returns {Promise<IrodotSender>}
   */
  static async create({
    modeKey = 'normal',
    data,
    name = '',
    mime = '',
    isText = false,
    transport = TRANSPORT.DIRECT,
    passphrase = '',
    sessionId = undefined,
  }) {
    const mode = getMode(modeKey);
    const { bytes, meta } = await packEnvelope({ data, name, mime, isText, transport, passphrase });
    const fountain = new FountainEncoder(bytes, mode.blockSize, sessionId);
    return new IrodotSender(mode, bytes, meta, fountain);
  }

  constructor(mode, envelopeBytes, meta, fountain) {
    this.mode = mode;
    this.envelopeBytes = envelopeBytes;
    this.meta = meta;
    this.fountain = fountain;
    this.frameIndex = 0;
  }

  get sessionId() {
    return this.fountain.sessionId;
  }

  get numBlocks() {
    return this.fountain.numBlocks;
  }

  get isSingleFrame() {
    return this.fountain.numBlocks === 1;
  }

  get transport() {
    return this.meta.transport;
  }

  get estimate() {
    return estimateTransfer(this.envelopeBytes.length, this.mode.key);
  }

  nextFrameSymbols() {
    const idx = this.frameIndex++;
    const droplet = this.fountain.encodeFrame(idx);
    const symbols = encodeFrameSymbols({
      modeKey: this.mode.key,
      sessionId: droplet.sessionId,
      totalLength: droplet.totalLength,
      blockSize: droplet.blockSize,
      frameIndex: droplet.frameIndex,
      payload: droplet.payload,
    });
    return { frameIndex: idx, symbols };
  }

  nextFrameRGBA(options = {}) {
    const { frameIndex, symbols } = this.nextFrameSymbols();
    const image = renderFrameToRGBA(symbols, this.mode.key, options);
    return { frameIndex, ...image };
  }

  nextFrameToCanvas(canvas, options = {}) {
    const { frameIndex, symbols } = this.nextFrameSymbols();
    const image = renderFrameToCanvas(canvas, symbols, this.mode.key, options);
    return { frameIndex, ...image };
  }
}

/**
 * 高レベル受信セッション
 */
export class IrodotReceiver {
  constructor(options = {}) {
    this.modeKey = options.modeKey || undefined;
    this.decoder = new FountainDecoder();
    this.totalFramesTried = 0;
    this.validFrames = 0;
    this.rejectedFrames = 0;
    this.totalCorrectedErrors = 0;
  }

  feedRGBA(rgba, width, height) {
    this.totalFramesTried++;
    const frame = decodeFrameFromRGBA(rgba, width, height, { modeKey: this.modeKey });
    if (!frame.ok) {
      this.rejectedFrames++;
      return {
        frameOk: false,
        reason: frame.reason,
        completed: this.decoder.completed,
        decodedCount: this.decoder.decodedCount,
        numBlocks: this.decoder.numBlocks,
        receivedCount: this.decoder.receivedCount,
      };
    }

    this.validFrames++;
    this.totalCorrectedErrors += frame.correctedErrors;
    const status = this.decoder.addDroplet(frame);
    return {
      frameOk: true,
      frameIndex: frame.frameIndex,
      modeKey: frame.modeKey,
      correctedErrors: frame.correctedErrors,
      ...status,
    };
  }

  get completed() {
    return this.decoder.completed;
  }

  async finalize(options = {}) {
    if (!this.decoder.completed) {
      throw new Error('Transfer is not complete yet');
    }
    const rawEnvelope = this.decoder.getData();
    return unpackEnvelope(rawEnvelope, options);
  }
}
