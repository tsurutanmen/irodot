/**
 * 1 コマの絵を生成するモジュール（仕様 4.1）
 * Node でもブラウザでも動くよう、RGBA ピクセルバッファ (Uint8ClampedArray) を生成できる
 * ブラウザでは Canvas 2D コンテキストへの直接描画ヘルパーも提供する
 */

import {
  FINDER_SIZE,
  QUIET_ZONE,
  getMode,
  getDataCells,
  getCalibrationSwatches,
} from './config.js';

/**
 * 7x7 の位置合わせ印（1:1:3:1:1 同心正方形）で (dx, dy) が黒かどうか
 */
function isFinderBlack(dx, dy) {
  if (dx === 0 || dx === 6 || dy === 0 || dy === 6) return true;
  if (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4) return true;
  return false;
}

/**
 * 1 コマ分の色セルグリッド (N x N の RGB 配列) を構築する
 */
function fillRectRGBA(data, imgWidth, x0, y0, w, h, r, g, b) {
  for (let y = y0; y < y0 + h; y++) {
    let idx = (y * imgWidth + x0) * 4;
    for (let x = 0; x < w; x++) {
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
      idx += 4;
    }
  }
}

/**
 * シンボル配列から 1 コマの RGBA 画像バッファを生成する（Node / ブラウザ両対応）
 * @param {Uint8Array} symbols encodeFrameSymbols の戻り値
 * @param {string|number} modeKey 'hard' | 'normal' | 'fast'
 * @param {{ cellPixels?: number }} [options] 1セルあたりのピクセル数（既定: hard=16, normal=8, fast=8）
 * @returns {{ width: number, height: number, data: Uint8ClampedArray, cellPixels: number, quietZone: number, gridSize: number }}
 */
export function renderFrameToRGBA(symbols, modeKey, options = {}) {
  const mode = getMode(modeKey);
  const N = mode.gridSize;
  // 動画の圧縮は 8px の区切りで行うので、点も 8 の倍数にそろえる。はやいを 6px にすると VP9 で多くのコマが読めなくなった
  const defaultCellPx = mode.key === 'hard' ? 16 : 8;
  const cellPixels = Math.max(2, Math.floor(options.cellPixels ?? defaultCellPx));
  const totalCells = N + QUIET_ZONE * 2;
  const width = totalCells * cellPixels;
  const height = width;

  // 白い余白で初期化
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);

  const ox = QUIET_ZONE * cellPixels;
  const oy = QUIET_ZONE * cellPixels;

  // 1. 四隅の位置合わせ印 (7x7)
  const finderOrigins = [
    [0, 0],
    [N - FINDER_SIZE, 0],
    [0, N - FINDER_SIZE],
    [N - FINDER_SIZE, N - FINDER_SIZE],
  ];
  for (const [fx, fy] of finderOrigins) {
    for (let dy = 0; dy < FINDER_SIZE; dy++) {
      for (let dx = 0; dx < FINDER_SIZE; dx++) {
        const v = isFinderBlack(dx, dy) ? 0 : 255;
        fillRectRGBA(
          data,
          width,
          ox + (fx + dx) * cellPixels,
          oy + (fy + dy) * cellPixels,
          cellPixels,
          cellPixels,
          v,
          v,
          v
        );
      }
    }
  }

  // 2. 上端の色見本列
  const swatches = getCalibrationSwatches(mode);
  for (const sw of swatches) {
    const [r, g, b] = mode.palette[sw.colorIndex];
    fillRectRGBA(
      data,
      width,
      ox + sw.colStart * cellPixels,
      oy + sw.rowStart * cellPixels,
      (sw.colEnd - sw.colStart) * cellPixels,
      (sw.rowEnd - sw.rowStart) * cellPixels,
      r,
      g,
      b
    );
  }

  // 3. データセル
  const dataCells = getDataCells(N);
  for (let i = 0; i < dataCells.length; i++) {
    const [col, row] = dataCells[i];
    const [r, g, b] = mode.palette[symbols[i]];
    fillRectRGBA(
      data,
      width,
      ox + col * cellPixels,
      oy + row * cellPixels,
      cellPixels,
      cellPixels,
      r,
      g,
      b
    );
  }

  return { width, height, data, cellPixels, quietZone: QUIET_ZONE, gridSize: N };
}

/**
 * ブラウザの HTMLCanvasElement に 1 コマを描画する
 * @param {HTMLCanvasElement} canvas
 * @param {Uint8Array} symbols
 * @param {string|number} modeKey
 * @param {{ cellPixels?: number }} [options]
 */
export function renderFrameToCanvas(canvas, symbols, modeKey, options = {}) {
  const frame = renderFrameToRGBA(symbols, modeKey, options);
  if (canvas.width !== frame.width || canvas.height !== frame.height) {
    canvas.width = frame.width;
    canvas.height = frame.height;
  }
  const ctx = canvas.getContext('2d');
  const imgData = new ImageData(frame.data, frame.width, frame.height);
  ctx.putImageData(imgData, 0, 0);
  return frame;
}
