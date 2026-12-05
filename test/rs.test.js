import assert from 'node:assert/strict';
import { rsEncode, rsDecode, MODES } from '../src/codec/index.js';
import { PRNG } from '../src/codec/prng.js';

export async function runRsTests() {
  const rng = new PRNG(0x12345678, 1);

  for (const mode of Object.values(MODES)) {
    const k = mode.rsN - mode.rsParity;
    const maxErrors = mode.rsParity / 2;

    // ランダムデータ生成
    const msg = new Uint8Array(k);
    for (let i = 0; i < k; i++) msg[i] = rng.nextUint32() & 0xff;

    const cw = rsEncode(msg, mode.rsParity);
    assert.equal(cw.length, mode.rsN, `${mode.key}: codeword length`);

    // 誤りなし
    const res0 = rsDecode(cw, mode.rsParity);
    assert.ok(res0, `${mode.key}: decode clean`);
    assert.equal(res0.correctedErrors, 0);
    assert.deepEqual(res0.data, msg);

    // 訂正限界ちょうどの誤りをランダム位置に挿入
    const corrupted = cw.slice();
    const positions = new Set();
    while (positions.size < maxErrors) {
      positions.add(rng.nextInt(cw.length));
    }
    for (const pos of positions) {
      corrupted[pos] ^= 1 + rng.nextInt(254);
    }
    const resMax = rsDecode(corrupted, mode.rsParity);
    assert.ok(resMax, `${mode.key}: decode at max errors (${maxErrors})`);
    assert.equal(resMax.correctedErrors, maxErrors);
    assert.deepEqual(resMax.data, msg);

    // 訂正限界 + 2 バイトの誤りは訂正不能 (null) になること
    const tooBad = corrupted.slice();
    let added = 0;
    for (let p = 0; p < tooBad.length && added < 2; p++) {
      if (!positions.has(p)) {
        tooBad[p] ^= 0x5a;
        added++;
      }
    }
    const resFail = rsDecode(tooBad, mode.rsParity);
    assert.equal(resFail, null, `${mode.key}: reject uncorrectable errors`);
  }
}
