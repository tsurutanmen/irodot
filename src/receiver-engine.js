/**
 * いろドット（仮）ブラウザ受信エンジン（段 3: 動画ファイル・静止画・画面共有）
 * receive.html と test/receive-selftest.html で共通利用する
 * 外部ライブラリ不使用
 */

import {
  IrodotReceiver,
  decodeFrameFromRGBA,
  peekEnvelopeHeader,
  unpackEnvelope,
  getMode,
} from './codec/index.js';

/**
 * 画面共有などで大きな映像の一部に点が写っている場合、
 * 前回検出した 4 隅の周囲 (ROI) を優先的に切り出して高速化するラッパー
 */
export class VideoFrameFeed {
  constructor() {
    this.receiver = new IrodotReceiver();
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.lastRoi = null; // { x, y, w, h }
    this.detectedModeKey = null;
    this.lastCorners = null;
  }

  /**
   * HTMLVideoElement または HTMLImageElement の現在フレームを読み取って復号する
   * @param {HTMLVideoElement|HTMLImageElement} source
   */
  processVisualSource(source) {
    const srcW = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
    const srcH = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight;
    if (!srcW || !srcH) {
      return { frameOk: false, reason: 'NO_VIDEO_FRAME', ...this.getStats() };
    }

    // 1. 前回の ROI がある場合はまずそこだけ切り出して高速に試す
    if (this.lastRoi) {
      const roi = this.lastRoi;
      if (roi.x >= 0 && roi.y >= 0 && roi.x + roi.w <= srcW && roi.y + roi.h <= srcH) {
        const res = this._readRegion(source, roi.x, roi.y, roi.w, roi.h, true);
        if (res.frameOk) return res;
        // ROI で読めなかったらリセットして全体スキャンへ
        this.lastRoi = null;
      } else {
        this.lastRoi = null;
      }
    }

    // 2. 画面全体から検出（大きすぎる解像度でも原寸を優先し、2560px 超のみ縮小検討）
    return this._readRegion(source, 0, 0, srcW, srcH, false);
  }

  _readRegion(source, sx, sy, sw, sh, isRoi) {
    if (this.canvas.width !== sw || this.canvas.height !== sh) {
      this.canvas.width = sw;
      this.canvas.height = sh;
    }
    this.ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
    const imgData = this.ctx.getImageData(0, 0, sw, sh);

    this.receiver.totalFramesTried++;
    const frame = decodeFrameFromRGBA(imgData.data, sw, sh, {
      modeKey: this.detectedModeKey || undefined,
    });

    if (!frame.ok) {
      // ROI 失敗時は全体スキャンで再試行するため、ここでは rejectedFrames を重複加算しない
      if (!isRoi) {
        this.receiver.rejectedFrames++;
      } else {
        this.receiver.totalFramesTried--;
      }
      return {
        frameOk: false,
        reason: frame.reason,
        ...this.getStats(),
      };
    }

    this.receiver.validFrames++;
    this.receiver.totalCorrectedErrors += frame.correctedErrors;
    this.detectedModeKey = frame.modeKey;

    // 検出された 4 隅を元映像座標に変換して次フレーム用の ROI を更新
    if (frame.corners && frame.corners.length === 4) {
      const absCorners = frame.corners.map(([cx, cy]) => [cx + sx, cy + sy]);
      this.lastCorners = absCorners;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [cx, cy] of absCorners) {
        if (cx < minX) minX = cx;
        if (cy < minY) minY = cy;
        if (cx > maxX) maxX = cx;
        if (cy > maxY) maxY = cy;
      }
      const span = Math.max(maxX - minX, maxY - minY);
      const pad = Math.max(40, Math.round(span * 0.22));
      const fullW = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
      const fullH = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight;
      const rx = Math.max(0, Math.floor(minX - pad));
      const ry = Math.max(0, Math.floor(minY - pad));
      const rw = Math.min(fullW - rx, Math.ceil(maxX - minX + pad * 2));
      const rh = Math.min(fullH - ry, Math.ceil(maxY - minY + pad * 2));
      // 元映像より十分小さい場合のみ ROI を使う
      if (rw * rh < fullW * fullH * 0.65) {
        this.lastRoi = { x: rx, y: ry, w: rw, h: rh };
      } else {
        this.lastRoi = null;
      }
    }

    const status = this.receiver.decoder.addDroplet(frame);
    return {
      frameOk: true,
      frameIndex: frame.frameIndex,
      modeKey: frame.modeKey,
      correctedErrors: frame.correctedErrors,
      ...status,
      ...this.getStats(),
    };
  }

  getStats() {
    const dec = this.receiver.decoder;
    return {
      completed: dec.completed,
      decodedCount: dec.decodedCount,
      numBlocks: dec.numBlocks,
      receivedCount: dec.receivedCount,
      validFrames: this.receiver.validFrames,
      rejectedFrames: this.receiver.rejectedFrames,
      totalFramesTried: this.receiver.totalFramesTried,
      totalCorrectedErrors: this.receiver.totalCorrectedErrors,
      modeKey: this.detectedModeKey,
      modeLabel: this.detectedModeKey ? getMode(this.detectedModeKey).label : null,
    };
  }

  getRawEnvelope() {
    if (!this.receiver.completed) return null;
    return this.receiver.decoder.getData();
  }

  inspectHeader() {
    const raw = this.getRawEnvelope();
    if (!raw) return null;
    return peekEnvelopeHeader(raw);
  }

  async unpack(options = {}) {
    const raw = this.getRawEnvelope();
    if (!raw) throw new Error('Transfer is not complete yet');
    return unpackEnvelope(raw, options);
  }
}

/**
 * 静止画ファイル (PNG / JPEG / WebP 等) から 1 枚読み取る
 * @param {Blob|File} blob
 * @param {{ onProgress?: (stats: object) => void }} [options]
 */
export async function decodeImageBlob(blob, options = {}) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('画像を読み込めませんでした'));
      img.src = url;
    });
    const feed = new VideoFrameFeed();
    const res = feed.processVisualSource(img);
    options.onProgress?.(res);
    return {
      completed: feed.receiver.completed,
      rawEnvelope: feed.getRawEnvelope(),
      stats: feed.getStats(),
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * 動画ファイル (WebM / MP4 等) を 1 コマずつ撮り逃しなく読み取る
 * - requestVideoFrameCallback が使える場合: コールバックごとに一時停止して確実に 1 コマ復号してから次へ進める
 * - 使えない場合: currentTime を 1/30 秒刻みで seek しながら全コマを読む
 * @param {Blob|File} blob
 * @param {{ onProgress?: (stats: object) => void, signal?: AbortSignal, previewVideo?: HTMLVideoElement }} [options]
 */
export async function decodeVideoBlob(blob, options = {}) {
  const { onProgress, signal, previewVideo } = options;
  const url = URL.createObjectURL(blob);
  const video = previewVideo || document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';

  const feed = new VideoFrameFeed();

  try {
    await new Promise((resolve, reject) => {
      const onLoaded = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        reject(new Error('動画ファイルを読み込めませんでした'));
      };
      const cleanup = () => {
        video.removeEventListener('loadeddata', onLoaded);
        video.removeEventListener('error', onErr);
      };
      video.addEventListener('loadeddata', onLoaded);
      video.addEventListener('error', onErr);
      video.src = url;
      video.load();
    });

    if (signal?.aborted) {
      return { completed: false, aborted: true, rawEnvelope: null, stats: feed.getStats() };
    }

    // 先頭フレームをまず読む（1 枚静止画動画ならここで即完了する）
    const firstRes = feed.processVisualSource(video);
    onProgress?.(firstRes);
    if (feed.receiver.completed) {
      return { completed: true, rawEnvelope: feed.getRawEnvelope(), stats: feed.getStats() };
    }

    const hasRVFC = typeof video.requestVideoFrameCallback === 'function';

    if (hasRVFC) {
      await readVideoWithRVFC(video, feed, { onProgress, signal });
    } else {
      await readVideoWithSeek(video, feed, { onProgress, signal });
    }

    return {
      completed: feed.receiver.completed,
      aborted: Boolean(signal?.aborted),
      rawEnvelope: feed.getRawEnvelope(),
      stats: feed.getStats(),
    };
  } finally {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {
      // ignore cleanup error
    }
    URL.revokeObjectURL(url);
  }
}

function readVideoWithRVFC(video, feed, { onProgress, signal }) {
  return new Promise((resolve) => {
    let finished = false;
    let lastMediaTime = -1;
    let handle = null;

    const done = () => {
      if (finished) return;
      finished = true;
      if (handle !== null && typeof video.cancelVideoFrameCallback === 'function') {
        video.cancelVideoFrameCallback(handle);
      }
      video.removeEventListener('ended', onEnded);
      signal?.removeEventListener('abort', onAbort);
      try {
        video.pause();
      } catch {
        // ignore
      }
      resolve();
    };

    const onEnded = () => done();
    const onAbort = () => done();
    video.addEventListener('ended', onEnded);
    signal?.addEventListener('abort', onAbort);

    const onFrame = (_now, metadata) => {
      if (finished) return;
      // 再生を一時停止してから復号することで、重い処理中でも次のコマを飛ばさない
      video.pause();

      if (metadata.mediaTime !== lastMediaTime) {
        lastMediaTime = metadata.mediaTime;
        const res = feed.processVisualSource(video);
        onProgress?.(res);
        if (feed.receiver.completed) {
          done();
          return;
        }
      }

      if (video.ended || signal?.aborted) {
        done();
        return;
      }

      handle = video.requestVideoFrameCallback(onFrame);
      const p = video.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => done());
      }
    };

    handle = video.requestVideoFrameCallback(onFrame);
    const p = video.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => done());
    }
  });
}

async function readVideoWithSeek(video, feed, { onProgress, signal }) {
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 600;
  const stepSec = 1 / 30;
  let t = stepSec;

  while (t <= duration && !feed.receiver.completed && !signal?.aborted) {
    const seekOk = await new Promise((resolve) => {
      const onSeeked = () => {
        cleanup();
        resolve(true);
      };
      const onErr = () => {
        cleanup();
        resolve(false);
      };
      const cleanup = () => {
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onErr);
      };
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('error', onErr);
      video.currentTime = Math.min(t, duration);
    });

    if (!seekOk || signal?.aborted) break;
    const res = feed.processVisualSource(video);
    onProgress?.(res);
    if (video.ended) break;
    t += stepSec;
  }
}

/**
 * 画面共有 (getDisplayMedia) を開始して映像からリアルタイムに読み続けるコントローラ
 */
export class ScreenShareReceiver {
  constructor({ videoElement, onProgress, onComplete, onStop, onError, getStream }) {
    this.video = videoElement;
    this.getStream = getStream || null;
    this.onProgress = onProgress;
    this.onComplete = onComplete;
    this.onStop = onStop;
    this.onError = onError;
    this.stream = null;
    this.feed = null;
    this.running = false;
    this._rafId = null;
    this._rvfcId = null;
  }

  async start() {
    if (this.getStream) {
      this.stream = await this.getStream();
    } else {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
        throw new Error('このブラウザは画面共有 (getDisplayMedia) に対応していません');
      }
      this.stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: { ideal: 30, max: 60 },
        },
        audio: false,
      });
    }

    const [track] = this.stream.getVideoTracks();
    if (track) {
      track.addEventListener('ended', () => {
        if (this.running) this.stop();
      });
    }

    this.feed = new VideoFrameFeed();
    this.video.srcObject = this.stream;
    this.video.muted = true;
    this.video.playsInline = true;
    await this.video.play();

    this.running = true;
    this._scheduleNext();
  }

  _scheduleNext() {
    if (!this.running) return;
    if (typeof this.video.requestVideoFrameCallback === 'function') {
      this._rvfcId = this.video.requestVideoFrameCallback(() => this._tick());
    } else {
      this._rafId = requestAnimationFrame(() => this._tick());
    }
  }

  _tick() {
    if (!this.running) return;
    try {
      const res = this.feed.processVisualSource(this.video);
      this.onProgress?.(res);
      if (this.feed.receiver.completed) {
        const rawEnvelope = this.feed.getRawEnvelope();
        const stats = this.feed.getStats();
        this.stop();
        this.onComplete?.({ rawEnvelope, stats });
        return;
      }
    } catch (err) {
      this.onError?.(err);
    }
    this._scheduleNext();
  }

  stop() {
    if (!this.running && !this.stream) return;
    this.running = false;
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    if (this._rvfcId !== null && typeof this.video.cancelVideoFrameCallback === 'function') {
      this.video.cancelVideoFrameCallback(this._rvfcId);
      this._rvfcId = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    this.video.srcObject = null;
    this.onStop?.();
  }
}

/**
 * カメラで画面を撮って読み続ける。読み方は画面共有と同じで、映像の出どころだけが違う
 */
export class CameraReceiver extends ScreenShareReceiver {
  constructor(options) {
    super({
      ...options,
      getStream: () => CameraReceiver.openCamera(options.deviceId),
    });
  }

  static async openCamera(deviceId) {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      // http で LAN の IP を開くと、スマホのブラウザはカメラを出さない
      throw new Error('このブラウザではカメラを使えません。https のページで開いてください');
    }
    // 点が細かいので、できるだけ高い解像度で撮る
    const video = {
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      frameRate: { ideal: 30 },
    };
    if (deviceId) video.deviceId = { exact: deviceId };
    else video.facingMode = { ideal: 'environment' };
    return navigator.mediaDevices.getUserMedia({ video, audio: false });
  }

  static async listCameras() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'videoinput');
  }

  get currentDeviceId() {
    return this.stream?.getVideoTracks()[0]?.getSettings().deviceId || null;
  }
}
