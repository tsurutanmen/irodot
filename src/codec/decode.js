/**
 * 1 コマの絵（RGBA バッファ）から位置合わせ印を検出し、射影補正・色見本補正を行って復号するモジュール（仕様 4.1 / A2 改善版）
 * - 1:1:3:1:1 クロスチェック + 7x7 2D テンプレート検証により、データ領域内の誤検出を排除
 * - 大津の二値化で高速検出し、失敗時は積分画像ベースの局所適応二値化へフォールバック
 *   （画面共有で暗いデスクトップの一部に小さく写った場合にも対応）
 */

import {
  FINDER_SIZE,
  MODE_LIST,
  getMode,
  getDataCells,
  getCalibrationSwatches,
} from './config.js';
import { computeHomography, applyHomography } from './homography.js';
import { decodeFrameSymbols } from './frame.js';

function toGrayscale(rgba, width, height) {
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = (77 * rgba[p] + 150 * rgba[p + 1] + 29 * rgba[p + 2]) >>> 8;
  }
  return gray;
}

function computeOtsuThreshold(gray) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;

  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];

  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let threshold = 128;

  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const diff = mB - mF;
    const varBetween = wB * wF * diff * diff;
    if (varBetween > maxVar) {
      maxVar = varBetween;
      threshold = t;
    }
  }
  return threshold;
}

function binarizeOtsu(gray) {
  const threshold = computeOtsuThreshold(gray);
  const binary = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) {
    binary[i] = gray[i] < threshold ? 1 : 0;
  }
  return binary;
}

/**
 * 積分画像（Summed-Area Table）を使った高速な局所適応二値化
 * 画面共有などで暗い背景の中に小さく点が写っている場合でも、白余白と位置合わせ印を安定抽出する
 */
function binarizeAdaptive(gray, width, height) {
  const w1 = width + 1;
  const integral = new Int32Array(w1 * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const gOff = y * width;
    const iOff = (y + 1) * w1;
    const pOff = y * w1;
    for (let x = 0; x < width; x++) {
      rowSum += gray[gOff + x];
      integral[iOff + x + 1] = integral[pOff + x + 1] + rowSum;
    }
  }

  const radius = Math.max(8, Math.min(32, Math.floor(Math.min(width, height) / 24)));
  const binary = new Uint8Array(width * height);
  const bias = 8;

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    const r0 = y0 * w1;
    const r1 = y1 * w1;
    const gRow = y * width;
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const area = (x1 - x0) * (y1 - y0);
      const sum = integral[r1 + x1] - integral[r0 + x1] - integral[r1 + x0] + integral[r0 + x0];
      binary[gRow + x] = gray[gRow + x] * area < sum - bias * area ? 1 : 0;
    }
  }
  return binary;
}

function matchesFinderRatio(counts) {
  const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
  if (total < 7) return false;
  const unit = total / 7;
  const maxVar = unit * 0.65;
  return (
    Math.abs(counts[0] - unit) <= maxVar &&
    Math.abs(counts[1] - unit) <= maxVar &&
    Math.abs(counts[2] - 3 * unit) <= maxVar * 1.5 &&
    Math.abs(counts[3] - unit) <= maxVar &&
    Math.abs(counts[4] - unit) <= maxVar
  );
}

function crossCheckLine(binary, width, height, startX, startY, dx, dy, maxCount) {
  let x = startX;
  let y = startY;
  if (x < 0 || x >= width || y < 0 || y >= height || binary[y * width + x] !== 1) {
    return null;
  }

  let c2Neg = 0;
  let cx = x;
  let cy = y;
  while (cx >= 0 && cx < width && cy >= 0 && cy < height && binary[cy * width + cx] === 1) {
    c2Neg++;
    cx -= dx;
    cy -= dy;
    if (c2Neg > maxCount * 4) return null;
  }
  let c1 = 0;
  while (cx >= 0 && cx < width && cy >= 0 && cy < height && binary[cy * width + cx] === 0) {
    c1++;
    cx -= dx;
    cy -= dy;
    if (c1 > maxCount * 2) return null;
  }
  let c0 = 0;
  while (cx >= 0 && cx < width && cy >= 0 && cy < height && binary[cy * width + cx] === 1) {
    c0++;
    cx -= dx;
    cy -= dy;
    if (c0 > maxCount * 2) return null;
  }
  if (c0 === 0 || c1 === 0) return null;

  let c2Pos = 0;
  cx = x + dx;
  cy = y + dy;
  while (cx >= 0 && cx < width && cy >= 0 && cy < height && binary[cy * width + cx] === 1) {
    c2Pos++;
    cx += dx;
    cy += dy;
    if (c2Pos > maxCount * 4) return null;
  }
  const c2 = c2Neg + c2Pos;

  let c3 = 0;
  while (cx >= 0 && cx < width && cy >= 0 && cy < height && binary[cy * width + cx] === 0) {
    c3++;
    cx += dx;
    cy += dy;
    if (c3 > maxCount * 2) return null;
  }
  let c4 = 0;
  while (cx >= 0 && cx < width && cy >= 0 && cy < height && binary[cy * width + cx] === 1) {
    c4++;
    cx += dx;
    cy += dy;
    if (c4 > maxCount * 2) return null;
  }
  if (c3 === 0 || c4 === 0) return null;

  const counts = [c0, c1, c2, c3, c4];
  if (!matchesFinderRatio(counts)) return null;

  const total = c0 + c1 + c2 + c3 + c4;
  const centerOffset = (c2Pos - (c2Neg - 1)) / 2;
  return {
    cx: startX + centerOffset * dx,
    cy: startY + centerOffset * dy,
    unit: total / 7,
  };
}

/**
 * 7x7 同心正方形テンプレートで 2D 一致率 (0..1) を評価する
 * データ領域内で偶然 1:1:3:1:1 の十字が揃った偽候補を確実に排除する
 */
function scoreFinder2D(binary, width, height, cx, cy, unit) {
  let matched = 0;
  let total = 0;
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      const px = Math.round(cx + dx * unit);
      const py = Math.round(cy + dy * unit);
      if (px < 0 || px >= width || py < 0 || py >= height) return 0;
      const isOuter = Math.abs(dx) === 3 || Math.abs(dy) === 3;
      const isInner = Math.abs(dx) <= 1 && Math.abs(dy) <= 1;
      const expected = isOuter || isInner ? 1 : 0;
      if (binary[py * width + px] === expected) matched++;
      total++;
    }
  }
  return matched / total;
}

/**
 * 4点を重心周りの時計回り [TL, TR, BR, BL] に整列し、凸四角形かつ縦横比が妥当か検証する
 */
function orderAndValidateQuad(pts) {
  let mx = 0;
  let my = 0;
  for (const p of pts) {
    mx += p.x;
    my += p.y;
  }
  mx /= 4;
  my /= 4;

  const ordered = pts.slice().sort((a, b) => {
    return Math.atan2(a.y - my, a.x - mx) - Math.atan2(b.y - my, b.x - mx);
  });

  const [tl, tr, br, bl] = ordered;

  // モジュールサイズの整合性（射影歪みを考慮しても 2.0 倍以内）
  const units = ordered.map((p) => p.unit);
  const minU = Math.min(...units);
  const maxU = Math.max(...units);
  if (maxU > minU * 2.0) return null;

  // 4辺の長さと凸性チェック
  const dTop = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const dRight = Math.hypot(br.x - tr.x, br.y - tr.y);
  const dBottom = Math.hypot(bl.x - br.x, bl.y - br.y);
  const dLeft = Math.hypot(tl.x - bl.x, tl.y - bl.y);
  const minSide = Math.min(dTop, dRight, dBottom, dLeft);
  const maxSide = Math.max(dTop, dRight, dBottom, dLeft);
  if (minSide < minU * 20) return null; // 最小モード (48-7=41) でも十分大きい辺長があるはず
  if (maxSide > minSide * 2.2) return null;

  // 凸四角形チェック（外積の符号が全て同方向）
  const cross = (a, b, c) => (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
  const c1 = cross(tl, tr, br);
  const c2 = cross(tr, br, bl);
  const c3 = cross(br, bl, tl);
  const c4 = cross(bl, tl, tr);
  if (!(c1 > 0 && c2 > 0 && c3 > 0 && c4 > 0)) return null;

  const avgScore = (tl.score + tr.score + br.score + bl.score) / 4;
  const unitConsistency = minU / maxU;
  const sideConsistency = minSide / maxSide;
  const quadScore = avgScore * 10 + unitConsistency * 2 + sideConsistency * 2;

  return { ordered, quadScore };
}

/**
 * 二値画像から四隅の 7x7 位置合わせ印の中心座標を検出する
 */
function detectFinderPatternsFromBinary(binary, width, height) {
  const clusters = [];
  const step = Math.max(1, Math.floor(height / 720));

  for (let y = 0; y < height; y += step) {
    const counts = [0, 0, 0, 0, 0];
    let state = 0;
    const rowOff = y * width;

    for (let x = 0; x < width; x++) {
      const isBlack = binary[rowOff + x] === 1;
      if (isBlack) {
        if ((state & 1) === 1) state++;
        counts[state]++;
      } else {
        if ((state & 1) === 0) {
          if (state === 4) {
            if (matchesFinderRatio(counts)) {
              const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
              const estUnit = total / 7;
              const estCx = x - counts[4] - counts[3] - counts[2] / 2;
              const vCheck = crossCheckLine(
                binary,
                width,
                height,
                Math.round(estCx),
                y,
                0,
                1,
                estUnit * 1.5
              );
              if (vCheck) {
                const hCheck = crossCheckLine(
                  binary,
                  width,
                  height,
                  Math.round(vCheck.cx),
                  Math.round(vCheck.cy),
                  1,
                  0,
                  vCheck.unit * 1.5
                );
                if (hCheck) {
                  const unit = (vCheck.unit + hCheck.unit) / 2;
                  const fx = hCheck.cx;
                  const fy = vCheck.cy;
                  let merged = false;
                  for (const cl of clusters) {
                    const dist = Math.hypot(cl.x - fx, cl.y - fy);
                    if (dist <= Math.max(cl.unit, unit) * 2.5) {
                      const n = cl.count + 1;
                      cl.x = (cl.x * cl.count + fx) / n;
                      cl.y = (cl.y * cl.count + fy) / n;
                      cl.unit = (cl.unit * cl.count + unit) / n;
                      cl.count = n;
                      merged = true;
                      break;
                    }
                  }
                  if (!merged) {
                    clusters.push({ x: fx, y: fy, unit, count: 1, score: 0 });
                  }
                }
              }
            }
            counts[0] = counts[2];
            counts[1] = counts[3];
            counts[2] = counts[4];
            counts[3] = 1;
            counts[4] = 0;
            state = 3;
          } else {
            state++;
            counts[state]++;
          }
        } else {
          counts[state]++;
        }
      }
    }
  }

  if (clusters.length < 4) return null;

  // 各クラスタに 7x7 2D テンプレート一致率を付与して偽候補を除外
  const verified = [];
  for (const cl of clusters) {
    const sc = scoreFinder2D(binary, width, height, cl.x, cl.y, cl.unit);
    if (sc >= 0.80) {
      cl.score = sc;
      verified.push(cl);
    }
  }
  if (verified.length < 4) return null;

  // 2D スコアと検出回数で上位候補に絞る
  verified.sort((a, b) => (b.score * 100 + Math.min(b.count, 30)) - (a.score * 100 + Math.min(a.count, 30)));
  const pool = verified.slice(0, Math.min(12, verified.length));

  if (pool.length === 4) {
    const q = orderAndValidateQuad(pool);
    return q ? q.ordered : null;
  }

  // 候補が 5 個以上ある場合は幾何整合性と 2D スコアが最良の 4 点組を選ぶ
  let best = null;
  for (let i = 0; i < pool.length - 3; i++) {
    for (let j = i + 1; j < pool.length - 2; j++) {
      for (let k = j + 1; k < pool.length - 1; k++) {
        for (let l = k + 1; l < pool.length; l++) {
          const q = orderAndValidateQuad([pool[i], pool[j], pool[k], pool[l]]);
          if (q && (!best || q.quadScore > best.quadScore)) {
            best = q;
          }
        }
      }
    }
  }
  return best ? best.ordered : null;
}

/**
 * グレースケール画像から四隅の 7x7 位置合わせ印を検出する
 */
export function detectFinderPatterns(gray, width, height) {
  const binOtsu = binarizeOtsu(gray);
  const corners = detectFinderPatternsFromBinary(binOtsu, width, height);
  if (corners) return corners;
  const binAdapt = binarizeAdaptive(gray, width, height);
  return detectFinderPatternsFromBinary(binAdapt, width, height);
}

function sampleBilinearRGB(rgba, width, height, x, y) {
  const cx = Math.max(0, Math.min(width - 1.001, x));
  const cy = Math.max(0, Math.min(height - 1.001, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;

  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;

  const i00 = (y0 * width + x0) * 4;
  const i10 = (y0 * width + x1) * 4;
  const i01 = (y1 * width + x0) * 4;
  const i11 = (y1 * width + x1) * 4;

  return [
    rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11,
    rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11,
    rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11,
  ];
}

function guessModeOrder(corners) {
  const [tl, tr, br, bl] = corners;
  const avgDist =
    (Math.hypot(tr.x - tl.x, tr.y - tl.y) +
      Math.hypot(br.x - bl.x, br.y - bl.y) +
      Math.hypot(bl.x - tl.x, bl.y - tl.y) +
      Math.hypot(br.x - tr.x, br.y - tr.y)) /
    4;
  const avgUnit = (tl.unit + tr.unit + br.unit + bl.unit) / 4;
  const ratio = avgDist / avgUnit;

  return MODE_LIST.slice().sort((a, b) => {
    const expA = a.gridSize - FINDER_SIZE;
    const expB = b.gridSize - FINDER_SIZE;
    return Math.abs(ratio - expA) - Math.abs(ratio - expB);
  });
}

function tryDecodeWithMode(rgba, width, height, corners, mode) {
  const N = mode.gridSize;
  const halfF = FINDER_SIZE / 2;
  const srcPts = [
    [halfF, halfF],
    [N - halfF, halfF],
    [N - halfF, N - halfF],
    [halfF, N - halfF],
  ];
  const dstPts = corners.map((c) => [c.x, c.y]);
  const H = computeHomography(srcPts, dstPts);
  if (!H) return { ok: false, reason: 'HOMOGRAPHY_FAILED' };

  const swatches = getCalibrationSwatches(mode);
  const sumR = new Float64Array(mode.colors);
  const sumG = new Float64Array(mode.colors);
  const sumB = new Float64Array(mode.colors);
  const cnt = new Uint32Array(mode.colors);

  for (const sw of swatches) {
    const midCol = (sw.colStart + sw.colEnd) / 2;
    const midRow = (sw.rowStart + sw.rowEnd) / 2;
    const sampleCols = [midCol - 0.35, midCol, midCol + 0.35];
    for (const sc of sampleCols) {
      const [px, py] = applyHomography(H, sc, midRow);
      const [r, g, b] = sampleBilinearRGB(rgba, width, height, px, py);
      sumR[sw.colorIndex] += r;
      sumG[sw.colorIndex] += g;
      sumB[sw.colorIndex] += b;
      cnt[sw.colorIndex]++;
    }
  }

  const calPalette = new Array(mode.colors);
  for (let c = 0; c < mode.colors; c++) {
    calPalette[c] = [sumR[c] / cnt[c], sumG[c] / cnt[c], sumB[c] / cnt[c]];
  }

  const dataCells = getDataCells(N);
  const symbols = new Uint8Array(dataCells.length);

  for (let i = 0; i < dataCells.length; i++) {
    const [col, row] = dataCells[i];
    const [px, py] = applyHomography(H, col + 0.5, row + 0.5);
    const [r, g, b] = sampleBilinearRGB(rgba, width, height, px, py);

    let bestIdx = 0;
    let bestDist = Infinity;
    for (let c = 0; c < mode.colors; c++) {
      const dr = r - calPalette[c][0];
      const dg = g - calPalette[c][1];
      const db = b - calPalette[c][2];
      const dist = dr * dr + dg * dg + db * db;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = c;
      }
    }
    symbols[i] = bestIdx;
  }

  const decoded = decodeFrameSymbols(symbols, mode.key);
  if (!decoded.ok) return decoded;
  return {
    ...decoded,
    corners: dstPts,
    calibratedPalette: calPalette,
  };
}

function decodeWithCorners(rgba, width, height, corners, options) {
  const modesToTry = options.modeKey ? [getMode(options.modeKey)] : guessModeOrder(corners);
  let lastError = { ok: false, reason: 'DECODE_FAILED' };
  for (const mode of modesToTry) {
    for (let rot = 0; rot < 4; rot++) {
      const rotatedCorners = [
        corners[rot % 4],
        corners[(rot + 1) % 4],
        corners[(rot + 2) % 4],
        corners[(rot + 3) % 4],
      ];
      const res = tryDecodeWithMode(rgba, width, height, rotatedCorners, mode);
      if (res.ok) return res;
      if (rot === 0) lastError = res;
    }
  }
  return lastError;
}

/**
 * RGBA 画像バッファから 1 コマを検出・復号する
 */
export function decodeFrameFromRGBA(rgba, width, height, options = {}) {
  const gray = toGrayscale(rgba, width, height);

  // パス 1: 高速な大津の二値化
  const binOtsu = binarizeOtsu(gray);
  const cornersOtsu = detectFinderPatternsFromBinary(binOtsu, width, height);
  if (cornersOtsu) {
    const res = decodeWithCorners(rgba, width, height, cornersOtsu, options);
    if (res.ok) return res;
  }

  // パス 2: 局所適応二値化フォールバック（暗い画面共有や不均一照明向け）
  const binAdapt = binarizeAdaptive(gray, width, height);
  const cornersAdapt = detectFinderPatternsFromBinary(binAdapt, width, height);
  if (!cornersAdapt) {
    return { ok: false, reason: 'FINDERS_NOT_FOUND' };
  }
  return decodeWithCorners(rgba, width, height, cornersAdapt, options);
}
