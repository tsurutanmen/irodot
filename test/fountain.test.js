import assert from 'node:assert/strict';
import { FountainEncoder, FountainDecoder } from '../src/codec/index.js';
import { PRNG } from '../src/codec/prng.js';

export async function runFountainTests() {
  const rng = new PRNG(0xfeedface, 2);

  // 様々なブロック数 (K = 1, 3, 15, 60) で、抜け・順不同・途中参加を検証
  const cases = [
    { size: 200, blockSize: 332, dropRate: 0.4, startFrame: 0 },       // K=1
    { size: 900, blockSize: 332, dropRate: 0.35, startFrame: 50 },     // K=3, 途中参加
    { size: 15000, blockSize: 1070, dropRate: 0.35, startFrame: 200 }, // K=15, 途中参加
    { size: 60000, blockSize: 1070, dropRate: 0.3, startFrame: 1000 }, // K=57, 途中参加
  ];

  for (const tc of cases) {
    const original = new Uint8Array(tc.size);
    for (let i = 0; i < tc.size; i++) original[i] = rng.nextUint32() & 0xff;

    const enc = new FountainEncoder(original, tc.blockSize, rng.nextUint32());
    const dec = new FountainDecoder();

    // 途中から受信・ランダムドロップ・順不同シャッフルをバッチで模擬
    let frameIdx = tc.startFrame;
    const maxAttempts = enc.numBlocks * 8 + 50;
    let sent = 0;
    while (!dec.completed && sent < maxAttempts) {
      // 8コマずつ作ってシャッフルし、dropRate で間引く
      const batch = [];
      for (let b = 0; b < 8; b++) {
        const droplet = enc.encodeFrame(frameIdx++);
        sent++;
        if (rng.nextFloat() >= tc.dropRate) {
          batch.push(droplet);
        }
      }
      // 重複も混ぜる
      if (batch.length > 0) batch.push(batch[0]);
      // シャッフル
      for (let i = batch.length - 1; i > 0; i--) {
        const j = rng.nextInt(i + 1);
        [batch[i], batch[j]] = [batch[j], batch[i]];
      }
      for (const d of batch) {
        dec.addDroplet(d);
        if (dec.completed) break;
      }
    }

    assert.ok(dec.completed, `Fountain decode did not complete for size=${tc.size}, K=${enc.numBlocks}`);
    const restored = dec.getData();
    assert.deepEqual(restored, original, `Fountain data mismatch for size=${tc.size}`);
  }
}
