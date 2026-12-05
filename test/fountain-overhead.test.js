/**
 * A1 試験：ファウンテン符号の余分（届いたコマ数 ÷ ブロック数）の計測
 * ブロック数 20・50・200・1000 で、抜け 0% と 30%（および途中参加）を乱数の種を変えて 20 回ずつ測る
 * 目標: ブロック数 50 以上で平均 1.15 以下
 */

import assert from 'node:assert/strict';
import { FountainEncoder, FountainDecoder } from '../src/codec/index.js';
import { PRNG } from '../src/codec/prng.js';

export async function runFountainOverheadTests() {
  const ks = [20, 50, 200, 1000];
  const trials = 20;
  const blockSize = 64;
  const rows = [];

  const scenarios = [
    { key: 'drop0', label: '抜け 0%', dropRate: 0.0, lateJoin: false },
    { key: 'drop30', label: '抜け 30%', dropRate: 0.3, lateJoin: false },
    { key: 'late30', label: '途中参加 + 抜け 30%', dropRate: 0.3, lateJoin: true },
  ];

  for (const sc of scenarios) {
    for (const K of ks) {
      const original = new Uint8Array(K * blockSize);
      for (let i = 0; i < original.length; i++) original[i] = (i * 131 + 17) & 0xff;

      let sumRatio = 0;
      let minRatio = Infinity;
      let maxRatio = 0;

      for (let t = 0; t < trials; t++) {
        const rng = new PRNG(0x9001 + t * 7919, K * 31 + (sc.lateJoin ? 999 : 0));
        const enc = new FountainEncoder(original, blockSize, rng.nextUint32());
        const dec = new FountainDecoder();

        let f = sc.lateJoin ? K : 0;
        const limit = K * 6 + 50;
        let sent = 0;
        while (!dec.completed && sent < limit) {
          const drop = sc.dropRate > 0 && rng.nextFloat() < sc.dropRate;
          if (!drop) {
            dec.addDroplet(enc.encodeFrame(f));
          }
          f++;
          sent++;
        }

        assert.ok(dec.completed, `K=${K} (${sc.label}, trial=${t}) did not complete`);
        if (t === 0) {
          assert.deepEqual(dec.getData(), original, `K=${K} (${sc.label}) data mismatch`);
        }

        const ratio = dec.receivedCount / K;
        sumRatio += ratio;
        if (ratio < minRatio) minRatio = ratio;
        if (ratio > maxRatio) maxRatio = ratio;
      }

      const avg = sumRatio / trials;
      if (K >= 50) {
        assert.ok(
          avg <= 1.15,
          `K=${K} (${sc.label}): avg overhead ${avg.toFixed(4)} exceeded target 1.15`
        );
      }

      rows.push({
        scenario: sc.label,
        K,
        trials,
        avg: Number(avg.toFixed(4)),
        min: Number(minRatio.toFixed(4)),
        max: Number(maxRatio.toFixed(4)),
      });
    }
  }

  return rows;
}
