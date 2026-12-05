/**
 * 決定論的疑似乱数生成器（Mulberry32）とファウンテン符号の次数分布
 * 送信側・受信側で同じ sessionId + frameIndex から同一のブロック選択を再現するために使う
 */

export class PRNG {
  /**
   * @param {number} seed1
   * @param {number} [seed2=0]
   */
  constructor(seed1, seed2 = 0) {
    let h = (seed1 ^ 0x9e3779b9) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
    h = (h ^ (seed2 >>> 0)) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
    this.state = (h ^ (h >>> 16)) >>> 0;
    if (this.state === 0) this.state = 0x6d2b79f5;
  }

  /** @returns {number} 0 <= x < 2^32 */
  nextUint32() {
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0);
  }

  /** @returns {number} 0 <= x < 1 */
  nextFloat() {
    return this.nextUint32() / 4294967296;
  }

  /** @returns {number} 0 <= x < max */
  nextInt(max) {
    return this.nextUint32() % max;
  }
}

/**
 * 系統的 LT 符号 + GF(2) ガウス消去向けに最適化した Robust Soliton ベース次数分布 (CDF)
 * - 系統的フェーズで一部ブロックが既知になった後も、既知ブロックだけに当たる無駄なコマを減らすため、
 *   中次数（およそ 2.5 * ln(K) 周辺）に厚みを置きつつ、低次数も残して Peeling と両立させる
 * @param {number} K ソースブロック数
 * @param {number} [c=0.05]
 * @param {number} [delta=0.1]
 * @returns {Float64Array} 長さ K の CDF (index d-1 が次数 d に対応)
 */
export function buildRobustSolitonCDF(K, c = 0.05, delta = 0.1) {
  if (K <= 1) {
    return new Float64Array([1.0]);
  }
  const rho = new Float64Array(K + 1);
  rho[1] = 1 / K;
  for (let d = 2; d <= K; d++) {
    rho[d] = 1 / (d * (d - 1));
  }

  const R = c * Math.log(K / delta) * Math.sqrt(K);
  const tau = new Float64Array(K + 1);
  const pivot = Math.floor(K / R);
  for (let d = 1; d <= K; d++) {
    if (d < pivot) {
      tau[d] = R / (d * K);
    } else if (d === pivot) {
      tau[d] = (R * Math.log(R / delta)) / K;
    } else {
      tau[d] = 0;
    }
  }

  let sum = 0;
  const prob = new Float64Array(K + 1);
  for (let d = 1; d <= K; d++) {
    prob[d] = rho[d] + tau[d];
    sum += prob[d];
  }
  for (let d = 1; d <= K; d++) {
    prob[d] /= sum;
  }

  // GF(2) ガウス消去 + 系統的送信での無駄パケットを極小化するため、
  // K >= 4 では中〜高次数（targetDeg 周辺）の確率質量を厚く配分する
  if (K >= 4) {
    const solWeight = 0.15;
    for (let d = 1; d <= K; d++) prob[d] *= solWeight;

    const targetDeg = Math.min(K, Math.max(4, Math.round(2.6 * Math.log(K) + 2)));
    const lowDeg = Math.max(3, Math.floor(targetDeg * 0.65));
    const highDeg = Math.min(K, Math.ceil(targetDeg * 1.45));
    const span = highDeg - lowDeg + 1;
    const perDeg = (1 - solWeight) / span;
    for (let d = lowDeg; d <= highDeg; d++) {
      prob[d] += perDeg;
    }
  }

  const cdf = new Float64Array(K);
  let acc = 0;
  for (let d = 1; d <= K; d++) {
    acc += prob[d];
    cdf[d - 1] = acc;
  }
  cdf[K - 1] = 1.0;
  return cdf;
}

/**
 * CDF から次数 d (1..K) を二分探索でサンプル
 */
export function sampleDegree(cdf, prng) {
  const u = prng.nextFloat();
  let lo = 0;
  let hi = cdf.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (u <= cdf[mid]) hi = mid;
    else lo = mid + 1;
  }
  return lo + 1;
}

/**
 * [0, K-1] から重複なく d 個のインデックスを選ぶ
 */
export function sampleBlockIndices(K, d, prng) {
  if (d >= K) {
    const all = new Int32Array(K);
    for (let i = 0; i < K; i++) all[i] = i;
    return all;
  }
  if (d === 1) {
    return new Int32Array([prng.nextInt(K)]);
  }
  if (d * 4 < K) {
    const picked = new Set();
    while (picked.size < d) {
      picked.add(prng.nextInt(K));
    }
    const out = new Int32Array(d);
    let i = 0;
    for (const v of picked) out[i++] = v;
    out.sort();
    return out;
  }
  const arr = new Int32Array(K);
  for (let i = 0; i < K; i++) arr[i] = i;
  for (let i = 0; i < d; i++) {
    const j = i + prng.nextInt(K - i);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  const out = arr.slice(0, d);
  out.sort();
  return out;
}
