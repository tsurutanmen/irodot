/**
 * A2 試験：全 3 段で乱数データを 500 コマずつ描いてそのまま読ませ、読めないコマが 0 であること
 * あわせて画面共有のように大きな暗い画面の一部に小さく写った絵でも読めることを検証する
 */

import assert from 'node:assert/strict';
import {
  MODES,
  encodeFrameSymbols,
  renderFrameToRGBA,
  decodeFrameFromRGBA,
} from '../src/codec/index.js';
import { PRNG } from '../src/codec/prng.js';

export async function runClean500Tests() {
  const rng = new PRNG(0xa2500, 2026);
  const summary = [];

  for (const mode of Object.values(MODES)) {
    let fails = 0;
    const count = 500;
    for (let i = 0; i < count; i++) {
      const payload = new Uint8Array(mode.blockSize);
      for (let j = 0; j < payload.length; j++) payload[j] = rng.nextUint32() & 0xff;
      const syms = encodeFrameSymbols({
        modeKey: mode.key,
        sessionId: 0x0a200001 + mode.id,
        totalLength: mode.blockSize * 20,
        blockSize: mode.blockSize,
        frameIndex: i,
        payload,
      });
      const img = renderFrameToRGBA(syms, mode.key);
      const res = decodeFrameFromRGBA(img.data, img.width, img.height);
      if (!res.ok) fails++;
    }
    assert.equal(fails, 0, `${mode.key}: ${fails}/${count} clean frames failed`);
    summary.push({ mode: mode.key, tested: count, fails });
  }

  // 画面共有シミュレーション: 1280x720 の暗い画面の一部に小さく写った点を復号できること
  {
    const mode = MODES.normal;
    const payload = new Uint8Array(mode.blockSize);
    for (let j = 0; j < payload.length; j++) payload[j] = rng.nextUint32() & 0xff;
    const syms = encodeFrameSymbols({
      modeKey: mode.key,
      sessionId: 0x5c2ee001,
      totalLength: mode.blockSize * 2,
      blockSize: mode.blockSize,
      frameIndex: 7,
      payload,
    });
    // cellPixels = 4 -> 280x280 の小さな絵を 1280x720 の暗いデスクトップ右下に配置
    const small = renderFrameToRGBA(syms, mode.key, { cellPixels: 4 });
    const screenW = 1280;
    const screenH = 720;
    const screen = new Uint8ClampedArray(screenW * screenH * 4);
    // 暗い背景 + UI バー風ノイズ
    for (let y = 0; y < screenH; y++) {
      for (let x = 0; x < screenW; x++) {
        const idx = (y * screenW + x) * 4;
        const v = y < 48 ? 42 : 18;
        screen[idx] = v;
        screen[idx + 1] = v + 4;
        screen[idx + 2] = v + 10;
        screen[idx + 3] = 255;
      }
    }
    const ox = 860;
    const oy = 320;
    for (let y = 0; y < small.height; y++) {
      for (let x = 0; x < small.width; x++) {
        const sIdx = (y * small.width + x) * 4;
        const dIdx = ((oy + y) * screenW + (ox + x)) * 4;
        screen[dIdx] = small.data[sIdx];
        screen[dIdx + 1] = small.data[sIdx + 1];
        screen[dIdx + 2] = small.data[sIdx + 2];
        screen[dIdx + 3] = 255;
      }
    }
    const res = decodeFrameFromRGBA(screen, screenW, screenH);
    assert.equal(res.ok, true, 'small dot grid inside 1280x720 dark screen share should decode');
    assert.equal(res.frameIndex, 7);
    assert.deepEqual(res.payload, payload);
  }

  return summary;
}
