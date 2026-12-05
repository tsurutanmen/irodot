/**
 * 総合試験（仕様 7, 8, v0.2）
 * 絵を作る → ぼかし・ずれ（並進・回転・斜め射影歪み）・色ずれ・局所汚れ・コマの抜けを足す →
 * 絵から読む → 元のファイルが戻って SHA-256 ハッシュが一致することを検証する
 * あわせて v0.2 の「小さい物を 1 枚の絵だけで送って戻す」試験も行う
 */

import assert from 'node:assert/strict';
import {
  IrodotSender,
  IrodotReceiver,
  encodeSingleFrameRGBA,
  decodeSingleFrameRGBA,
  computeHomography,
  applyHomography,
  sha256Hex,
} from '../src/codec/index.js';
import { PRNG } from '../src/codec/prng.js';

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/**
 * 分離型ガウスぼかし（半径 radius, sigma）
 */
function applyGaussianBlur(rgba, width, height, sigma) {
  if (sigma <= 0) return rgba.slice();
  const radius = Math.max(1, Math.ceil(sigma * 2.2));
  const kernel = new Float64Array(radius * 2 + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const w = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + radius] = w;
    sum += w;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;

  const tmp = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0;
      for (let k = -radius; k <= radius; k++) {
        const sx = Math.max(0, Math.min(width - 1, x + k));
        const idx = (y * width + sx) * 4;
        const w = kernel[k + radius];
        r += rgba[idx] * w;
        g += rgba[idx + 1] * w;
        b += rgba[idx + 2] * w;
      }
      const outIdx = (y * width + x) * 4;
      tmp[outIdx] = r;
      tmp[outIdx + 1] = g;
      tmp[outIdx + 2] = b;
      tmp[outIdx + 3] = 255;
    }
  }

  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0;
      for (let k = -radius; k <= radius; k++) {
        const sy = Math.max(0, Math.min(height - 1, y + k));
        const idx = (sy * width + x) * 4;
        const w = kernel[k + radius];
        r += tmp[idx] * w;
        g += tmp[idx + 1] * w;
        b += tmp[idx + 2] * w;
      }
      const outIdx = (y * width + x) * 4;
      out[outIdx] = clampByte(r);
      out[outIdx + 1] = clampByte(g);
      out[outIdx + 2] = clampByte(b);
      out[outIdx + 3] = 255;
    }
  }
  return out;
}

/**
 * ずれ（並進・回転・斜め撮影の射影歪み）を画像に適用する
 */
function applyGeometricDistortion(rgba, width, height, {
  shiftX = 0,
  shiftY = 0,
  angleDeg = 0,
  perspectiveX = 0,
  perspectiveY = 0,
  pad = 24,
}) {
  const outW = width + pad * 2;
  const outH = height + pad * 2;
  const out = new Uint8ClampedArray(outW * outH * 4);
  out.fill(240);
  for (let i = 3; i < out.length; i += 4) out[i] = 255;

  const cx = width / 2;
  const cy = height / 2;
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const srcCorners = [
    [0, 0],
    [width, 0],
    [width, height],
    [0, height],
  ];
  const offsets = [
    [perspectiveX, perspectiveY],
    [-perspectiveX * 0.8, -perspectiveY * 0.5],
    [perspectiveX * 0.4, -perspectiveY],
    [-perspectiveX * 0.5, perspectiveY * 0.6],
  ];
  const dstCorners = srcCorners.map(([x, y], i) => {
    const dx = x - cx;
    const dy = y - cy;
    const rx = dx * cos - dy * sin + cx + pad + shiftX + offsets[i][0];
    const ry = dx * sin + dy * cos + cy + pad + shiftY + offsets[i][1];
    return [rx, ry];
  });

  const Hinv = computeHomography(dstCorners, srcCorners);
  if (!Hinv) throw new Error('Failed to build distortion homography');

  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const [sx, sy] = applyHomography(Hinv, x, y);
      if (sx < 0 || sx >= width - 1 || sy < 0 || sy >= height - 1) continue;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const i00 = (y0 * width + x0) * 4;
      const i10 = (y0 * width + x0 + 1) * 4;
      const i01 = ((y0 + 1) * width + x0) * 4;
      const i11 = ((y0 + 1) * width + x0 + 1) * 4;
      const o = (y * outW + x) * 4;
      out[o] = clampByte(rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11);
      out[o + 1] = clampByte(rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11);
      out[o + 2] = clampByte(rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11);
      out[o + 3] = 255;
    }
  }
  return { data: out, width: outW, height: outH };
}

/**
 * 色ずれ（色かぶり・明るさ/コントラスト変化・RGBノイズ）を適用する
 */
function applyColorShiftAndNoise(rgba, {
  gain = [0.85, 0.92, 0.78],
  bias = [22, 12, 28],
  noiseAmp = 10,
  rng,
}) {
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const n0 = noiseAmp ? (rng.nextFloat() * 2 - 1) * noiseAmp : 0;
    const n1 = noiseAmp ? (rng.nextFloat() * 2 - 1) * noiseAmp : 0;
    const n2 = noiseAmp ? (rng.nextFloat() * 2 - 1) * noiseAmp : 0;
    out[i] = clampByte(rgba[i] * gain[0] + bias[0] + n0);
    out[i + 1] = clampByte(rgba[i + 1] * gain[1] + bias[1] + n1);
    out[i + 2] = clampByte(rgba[i + 2] * gain[2] + bias[2] + n2);
    out[i + 3] = 255;
  }
  return out;
}

/**
 * 画面の映り込み・汚れを模擬した局所白飛びパッチを中央付近に上書きする（RS訂正の実動作検証用）
 */
function applyGlarePatch(rgba, width, height, radiusPx) {
  const cx = Math.floor(width * 0.52);
  const cy = Math.floor(height * 0.55);
  const r2 = radiusPx * radiusPx;
  for (let y = Math.max(0, cy - radiusPx); y <= Math.min(height - 1, cy + radiusPx); y++) {
    for (let x = Math.max(0, cx - radiusPx); x <= Math.min(width - 1, cx + radiusPx); x++) {
      if ((x - cx) * (x - cx) + (y - cy) * (y - cy) <= r2) {
        const idx = (y * width + x) * 4;
        rgba[idx] = 250;
        rgba[idx + 1] = 250;
        rgba[idx + 2] = 250;
      }
    }
  }
}

/**
 * ぼかし + ずれ + 色ずれ（+ 任意で局所白飛び）を一括適用する
 */
function degradeImage(frame, opts, rng) {
  let img = applyGeometricDistortion(frame.data, frame.width, frame.height, {
    shiftX: opts.shiftX ?? 6.3,
    shiftY: opts.shiftY ?? -4.7,
    angleDeg: opts.angleDeg ?? 3.5,
    perspectiveX: opts.perspectiveX ?? 8,
    perspectiveY: opts.perspectiveY ?? 5,
    pad: opts.pad ?? 20,
  });
  img.data = applyGaussianBlur(img.data, img.width, img.height, opts.blurSigma ?? 1.1);
  img.data = applyColorShiftAndNoise(img.data, {
    gain: opts.gain ?? [0.82, 0.9, 0.76],
    bias: opts.bias ?? [24, 14, 30],
    noiseAmp: opts.noiseAmp ?? 10,
    rng,
  });
  if (opts.glareRadius > 0) {
    applyGlarePatch(img.data, img.width, img.height, opts.glareRadius);
  }
  return img;
}

export async function runE2ETests() {
  const rng = new PRNG(0x20261206, 99);
  const stats = [];

  // =========================================================================
  // 1. 複数コマの総合試験（ぼかし・ずれ・色ずれ・局所白飛び・コマ抜け）
  // =========================================================================
  const multiFrameCases = [
    {
      label: 'かたい (hard) / ランダムバイナリ 1.5KB / ぼかし+ずれ+色ずれ+白飛び+30%抜け',
      modeKey: 'hard',
      data: (() => {
        const b = new Uint8Array(1500);
        for (let i = 0; i < b.length; i++) b[i] = rng.nextUint32() & 0xff;
        return b;
      })(),
      name: 'photo-sample.bin',
      mime: 'application/octet-stream',
      dropRate: 0.3,
      skipInitial: 3,
      cellPixels: 8,
      expectRsFix: true,
      degrade: {
        blurSigma: 1.2,
        angleDeg: 4.0,
        perspectiveX: 9,
        perspectiveY: 6,
        noiseAmp: 12,
        glareRadius: 16, // 約 4x4 セルを白飛びさせて RS 訂正が実際に働くことを確認
      },
    },
    {
      label: 'ふつう (normal) / 日本語テキスト+JSON 8KB / ぼかし+ずれ+色ずれ+25%抜け',
      modeKey: 'normal',
      data: JSON.stringify({
        title: 'いろドット総合試験',
        items: Array.from({ length: 120 }, (_, i) => ({
          id: i,
          text: `テスト項目_${i}_あいうえお`,
          val: (i * 37) % 1000,
        })),
      }),
      name: 'report.json',
      mime: 'application/json',
      dropRate: 0.25,
      skipInitial: 2,
      cellPixels: 7,
      degrade: { blurSigma: 1.0, angleDeg: -3.2, perspectiveX: 7, perspectiveY: 5, noiseAmp: 9 },
    },
    {
      label: 'はやい (fast) / ランダムバイナリ 16KB / ぼかし+ずれ+色ずれ+20%抜け',
      modeKey: 'fast',
      data: (() => {
        const b = new Uint8Array(16000);
        for (let i = 0; i < b.length; i++) b[i] = rng.nextUint32() & 0xff;
        return b;
      })(),
      name: 'archive.zip',
      mime: 'application/zip',
      dropRate: 0.2,
      skipInitial: 1,
      cellPixels: 5,
      degrade: { blurSigma: 0.75, angleDeg: 1.8, perspectiveX: 5, perspectiveY: 4, noiseAmp: 7 },
    },
  ];

  for (const tc of multiFrameCases) {
    const expectedBytes =
      typeof tc.data === 'string' ? new TextEncoder().encode(tc.data) : tc.data;
    const expectedHash = await sha256Hex(expectedBytes);

    const sender = await IrodotSender.create({
      modeKey: tc.modeKey,
      data: tc.data,
      name: tc.name,
      mime: tc.mime,
    });
    const receiver = new IrodotReceiver();

    let generated = 0;
    let dropped = 0;
    const maxFrames = sender.numBlocks * 6 + 20;

    while (!receiver.completed && generated < maxFrames) {
      const frame = sender.nextFrameRGBA({ cellPixels: tc.cellPixels });
      generated++;

      if (generated <= tc.skipInitial || rng.nextFloat() < tc.dropRate) {
        dropped++;
        continue;
      }

      const degraded = degradeImage(frame, tc.degrade, rng);
      receiver.feedRGBA(degraded.data, degraded.width, degraded.height);
    }

    assert.ok(receiver.completed, `${tc.label}: receiver did not complete (generated=${generated})`);
    if (tc.expectRsFix) {
      assert.ok(receiver.totalCorrectedErrors > 0, `${tc.label}: expected RS to correct glare errors`);
    }
    const restored = await receiver.finalize();
    assert.equal(restored.sha256, expectedHash, `${tc.label}: SHA-256 mismatch`);
    assert.deepEqual(restored.data, expectedBytes, `${tc.label}: restored bytes mismatch`);
    assert.equal(restored.name, tc.name);
    assert.equal(restored.transport, 'direct');

    stats.push({
      label: tc.label,
      numBlocks: sender.numBlocks,
      generated,
      dropped,
      validFrames: receiver.validFrames,
      correctedErrors: receiver.totalCorrectedErrors,
      sha256: restored.sha256.slice(0, 12) + '...',
    });
  }

  // =========================================================================
  // 2. v0.2 試験：小さい物を「1 枚の絵だけ」で送って戻す
  // =========================================================================
  const singleFrameCases = [
    {
      label: '1枚静止画 / 置き場の場所と鍵 (storage-key, 約120B, 自動で hard 選択)',
      transport: 'storage-key',
      expectedMode: 'hard',
      data: JSON.stringify({
        u: 'https://r2.example.invalid/irodot/9f8e7d6c',
        k: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
        iv: 'YWJjZGVmZ2hpamts',
      }),
      name: '',
      degrade: { blurSigma: 1.2, angleDeg: 4.5, perspectiveX: 8, perspectiveY: 6, noiseAmp: 12 },
    },
    {
      label: '1枚静止画 / P2P のつなぐ情報 (p2p-offer, 約520B, 自動で normal 選択)',
      transport: 'p2p-offer',
      expectedMode: 'normal',
      data: JSON.stringify({
        type: 'offer',
        sdp: 'v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' +
          'a=ice-ufrag:abcd1234\r\na=ice-pwd:efgh5678ijkl9012mnop3456\r\n' +
          'a=fingerprint:sha-256 ' +
          Array.from({ length: 32 }, (_, i) => ((i * 19 + 7) & 0xff).toString(16).padStart(2, '0')).join(':') +
          '\r\n',
        candidates: [
          'candidate:1 1 UDP 2122252543 192.168.1.15 54321 typ host',
          'candidate:2 1 UDP 1686052607 203.0.113.42 61234 typ srflx',
        ],
      }),
      name: 'offer.json',
      degrade: { blurSigma: 0.95, angleDeg: -3.0, perspectiveX: 7, perspectiveY: 4, noiseAmp: 9 },
    },
    {
      label: '1枚静止画 / P2P の返事 (p2p-answer, 約300B)',
      transport: 'p2p-answer',
      expectedMode: null,
      data: JSON.stringify({
        type: 'answer',
        sdp: 'v=0\r\no=- 9988776655 2 IN IP4 192.168.1.20\r\na=ice-ufrag:wxyz9876\r\na=ice-pwd:0123456789abcdefghijkl\r\n',
        candidates: ['candidate:1 1 UDP 2122252543 192.168.1.20 51111 typ host'],
      }),
      name: 'answer.json',
      degrade: { blurSigma: 1.0, angleDeg: 2.5, perspectiveX: 6, perspectiveY: 5, noiseAmp: 10 },
    },
    {
      label: '1枚静止画 / 直接 小さいバイナリ 2KB (direct, 自動で fast 選択)',
      transport: 'direct',
      expectedMode: 'fast',
      data: (() => {
        const b = new Uint8Array(2048);
        for (let i = 0; i < b.length; i++) b[i] = rng.nextUint32() & 0xff;
        return b;
      })(),
      name: 'key.bin',
      degrade: { blurSigma: 0.7, angleDeg: -1.5, perspectiveX: 5, perspectiveY: 3, noiseAmp: 7 },
    },
  ];

  for (const tc of singleFrameCases) {
    const expectedBytes =
      typeof tc.data === 'string' ? new TextEncoder().encode(tc.data) : tc.data;
    const expectedHash = await sha256Hex(expectedBytes);

    const encoded = await encodeSingleFrameRGBA({
      data: tc.data,
      name: tc.name,
      transport: tc.transport,
      modeKey: 'auto',
    });

    if (tc.expectedMode) {
      assert.equal(encoded.modeKey, tc.expectedMode, `${tc.label}: auto mode selection`);
    }
    assert.equal(encoded.transport, tc.transport);

    const degraded = degradeImage(encoded, tc.degrade, rng);
    const decoded = await decodeSingleFrameRGBA(degraded.data, degraded.width, degraded.height);

    assert.equal(decoded.transport, tc.transport, `${tc.label}: transport mismatch`);
    assert.equal(decoded.sha256, expectedHash, `${tc.label}: SHA-256 mismatch`);
    assert.deepEqual(decoded.data, expectedBytes, `${tc.label}: data mismatch`);
    assert.equal(decoded.name, tc.name);

    stats.push({
      label: tc.label,
      numBlocks: 1,
      generated: 1,
      dropped: 0,
      validFrames: 1,
      correctedErrors: decoded.correctedErrors,
      sha256: decoded.sha256.slice(0, 12) + '...',
    });
  }

  // 1枚に入りきらない大きいデータは明示的にエラーになること
  const tooLarge = new Uint8Array(6000);
  for (let i = 0; i < tooLarge.length; i++) tooLarge[i] = rng.nextUint32() & 0xff;
  await assert.rejects(
    () => encodeSingleFrameRGBA({ data: tooLarge, transport: 'direct' }),
    (err) => err.code === 'PAYLOAD_TOO_LARGE_FOR_SINGLE_FRAME'
  );

  return stats;
}
