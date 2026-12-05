import assert from 'node:assert/strict';
import {
  MODES,
  encodeFrameSymbols,
  decodeFrameSymbols,
} from '../src/codec/index.js';
import { PRNG } from '../src/codec/prng.js';

export async function runFrameTests() {
  const rng = new PRNG(0x55aa55aa, 4);

  for (const mode of Object.values(MODES)) {
    const payload = new Uint8Array(mode.blockSize);
    for (let i = 0; i < payload.length; i++) payload[i] = rng.nextUint32() & 0xff;

    const symbols = encodeFrameSymbols({
      modeKey: mode.key,
      sessionId: 0x11223344,
      totalLength: mode.blockSize * 3,
      blockSize: mode.blockSize,
      frameIndex: 42,
      payload,
    });

    // クリーンな復号
    const clean = decodeFrameSymbols(symbols, mode.key);
    assert.equal(clean.ok, true, `${mode.key}: clean decode`);
    assert.equal(clean.sessionId, 0x11223344);
    assert.equal(clean.frameIndex, 42);
    assert.equal(clean.correctedErrors, 0);
    assert.deepEqual(clean.payload, payload);

    // ランダムなセル誤りを混ぜても RS で訂正できること（各ブロック訂正限界の約半分の負荷）
    const noisy = symbols.slice();
    const corruptCells = Math.floor(mode.rsBlocks * (mode.rsParity / 6));
    for (let i = 0; i < corruptCells; i++) {
      const idx = rng.nextInt(noisy.length);
      noisy[idx] = (noisy[idx] + 1 + rng.nextInt(mode.colors - 1)) % mode.colors;
    }
    const recovered = decodeFrameSymbols(noisy, mode.key);
    assert.equal(recovered.ok, true, `${mode.key}: recover from ${corruptCells} cell errors`);
    assert.ok(recovered.correctedErrors > 0);
    assert.deepEqual(recovered.payload, payload);

    // 大量破壊は確実に弾かれること
    const destroyed = symbols.slice();
    for (let i = 0; i < Math.floor(destroyed.length * 0.45); i++) {
      destroyed[i] = (destroyed[i] + 1) % mode.colors;
    }
    const failed = decodeFrameSymbols(destroyed, mode.key);
    assert.equal(failed.ok, false, `${mode.key}: reject destroyed frame`);
  }
}
