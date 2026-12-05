/**
 * 系統的 LT 符号（ファウンテン符号）エンコーダ・デコーダ（仕様 4.4 / A1 改善版）
 * - 先頭 K コマ (frameIndex = 0..K-1) は元ブロックをそのまま 1 つずつ流す（系統的フェーズ）
 * - frameIndex >= K は Robust Soliton 分布で混ぜた LT ドロップレットを無限に流し続ける
 * - 受信側は高速な Peeling に加え、未解決方程式が残り未知数以上に揃った時点で
 *   GF(2) ガウス消去（ビットセット演算）で残りを一括解決し、低オーバーヘッドを実現する
 * - 途中参加・抜け・順不同でも従来通り確実に揃う
 */

import { PRNG, buildRobustSolitonCDF, sampleDegree, sampleBlockIndices } from './prng.js';

function xorInPlace(dst, src) {
  for (let i = 0; i < dst.length; i++) {
    dst[i] ^= src[i];
  }
}

function generateRandomSessionId() {
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return buf[0] >>> 0;
  }
  const high = Math.floor(Math.random() * 0x10000) << 16;
  const low = Math.floor(Math.random() * 0x10000);
  return ((high ^ low ^ (Date.now() & 0xffffffff)) >>> 0) || 1;
}

/**
 * sessionId と frameIndex から、混ぜるソースブロックのインデックス配列を決定論的に求める
 * frameIndex < K は系統的フェーズ（元ブロックそのまま）、frameIndex >= K は LT 符号
 */
export function getDropletIndices(K, sessionId, frameIndex, cdf) {
  if (K <= 1) return new Int32Array([0]);
  const fIdx = frameIndex >>> 0;
  if (fIdx < K) {
    return new Int32Array([fIdx]);
  }
  const prng = new PRNG(sessionId, fIdx);
  const degree = sampleDegree(cdf, prng);
  return sampleBlockIndices(K, degree, prng);
}

/**
 * 残存する未解決ブロックに対する GF(2) ガウス消去ソルバ
 * まずビットセットのみでフルランク判定を行い、フルランク時のみ実データの XOR を実行する
 * @param {Array<{ indices: Set<number>, data: Uint8Array }>} equations
 * @param {number[]} unknownBlockIds
 * @param {number} blockSize
 * @returns {{ solved: true, blocks: Map<number, Uint8Array> } | { solved: false, rank: number }}
 */
function solveGF2Gaussian(equations, unknownBlockIds, blockSize) {
  const numVars = unknownBlockIds.length;
  const numEqs = equations.length;
  if (numEqs < numVars) return { solved: false, rank: numEqs };

  const varIndex = new Map();
  for (let i = 0; i < numVars; i++) {
    varIndex.set(unknownBlockIds[i], i);
  }

  const varWords = (numVars + 31) >>> 5;
  const eqWords = (numEqs + 31) >>> 5;

  // 各行は [係数ビットセット(varWords), どの元方程式をXORしたかの履歴ビットセット(eqWords)]
  const mat = new Array(numEqs);
  const hist = new Array(numEqs);
  for (let r = 0; r < numEqs; r++) {
    const row = new Uint32Array(varWords);
    for (const bIdx of equations[r].indices) {
      const col = varIndex.get(bIdx);
      if (col !== undefined) {
        row[col >>> 5] |= 1 << (col & 31);
      }
    }
    mat[r] = row;
    const h = new Uint32Array(eqWords);
    h[r >>> 5] |= 1 << (r & 31);
    hist[r] = h;
  }

  // ガウス・ジョルダン消去（ビット並列 XOR）
  let pivotRow = 0;
  for (let col = 0; col < numVars && pivotRow < numEqs; col++) {
    const wIdx = col >>> 5;
    const bit = 1 << (col & 31);

    // ピボット行を探す
    let found = -1;
    for (let r = pivotRow; r < numEqs; r++) {
      if (mat[r][wIdx] & bit) {
        found = r;
        break;
      }
    }
    if (found === -1) continue;

    // 行入替
    if (found !== pivotRow) {
      const tmpM = mat[pivotRow];
      mat[pivotRow] = mat[found];
      mat[found] = tmpM;
      const tmpH = hist[pivotRow];
      hist[pivotRow] = hist[found];
      hist[found] = tmpH;
    }

    const pRow = mat[pivotRow];
    const pHist = hist[pivotRow];

    // ピボット以外の全行から col 列を消去（RREF 化）
    for (let r = 0; r < numEqs; r++) {
      if (r === pivotRow) continue;
      if (mat[r][wIdx] & bit) {
        const targetM = mat[r];
        for (let w = wIdx; w < varWords; w++) {
          targetM[w] ^= pRow[w];
        }
        const targetH = hist[r];
        for (let w = 0; w < eqWords; w++) {
          targetH[w] ^= pHist[w];
        }
      }
    }
    pivotRow++;
  }

  if (pivotRow < numVars) {
    return { solved: false, rank: pivotRow };
  }

  // フルランク達成！各変数 i (0..numVars-1) に対応する履歴ビットから元ペイロードを XOR 復元
  const solvedBlocks = new Map();
  for (let i = 0; i < numVars; i++) {
    const out = new Uint8Array(blockSize);
    const h = hist[i];
    for (let w = 0; w < eqWords; w++) {
      let word = h[w];
      while (word !== 0) {
        const lsb = word & -word;
        const bitPos = 31 - Math.clz32(lsb);
        const eqIdx = (w << 5) + bitPos;
        xorInPlace(out, equations[eqIdx].data);
        word ^= lsb;
      }
    }
    solvedBlocks.set(unknownBlockIds[i], out);
  }

  return { solved: true, blocks: solvedBlocks };
}

export class FountainEncoder {
  constructor(data, blockSize, sessionId = undefined) {
    this.data = data;
    this.totalLength = data.length;
    this.blockSize = blockSize;
    this.numBlocks = Math.max(1, Math.ceil(this.totalLength / blockSize));
    this.sessionId = sessionId === undefined ? generateRandomSessionId() : sessionId >>> 0;
    this.cdf = buildRobustSolitonCDF(this.numBlocks);

    this.blocks = new Array(this.numBlocks);
    for (let i = 0; i < this.numBlocks; i++) {
      const block = new Uint8Array(blockSize);
      const start = i * blockSize;
      const end = Math.min(start + blockSize, this.totalLength);
      if (start < end) {
        block.set(data.subarray(start, end), 0);
      }
      this.blocks[i] = block;
    }
  }

  encodeFrame(frameIndex) {
    const idx = frameIndex >>> 0;
    const indices = getDropletIndices(this.numBlocks, this.sessionId, idx, this.cdf);
    const payload = new Uint8Array(this.blockSize);
    for (let i = 0; i < indices.length; i++) {
      xorInPlace(payload, this.blocks[indices[i]]);
    }
    return {
      sessionId: this.sessionId,
      totalLength: this.totalLength,
      blockSize: this.blockSize,
      frameIndex: idx,
      payload,
      indices,
    };
  }
}

export class FountainDecoder {
  constructor() {
    this.sessionId = null;
    this.totalLength = 0;
    this.blockSize = 0;
    this.numBlocks = 0;
    this.cdf = null;
    this.decodedBlocks = null;
    this.decodedCount = 0;
    this.seenFrames = new Set();
    this.receivedCount = 0;
    this.pendingDroplets = new Set();
    this.blockToDroplets = null;
    this.completed = false;
    this._nextGaussThreshold = 0;
  }

  addDroplet(droplet) {
    const { sessionId, totalLength, blockSize, frameIndex, payload } = droplet;

    if (this.sessionId === null) {
      this.sessionId = sessionId >>> 0;
      this.totalLength = totalLength;
      this.blockSize = blockSize;
      this.numBlocks = Math.max(1, Math.ceil(totalLength / blockSize));
      this.cdf = buildRobustSolitonCDF(this.numBlocks);
      this.decodedBlocks = new Array(this.numBlocks).fill(null);
      this.blockToDroplets = Array.from({ length: this.numBlocks }, () => new Set());
      this._nextGaussThreshold = this.numBlocks;
    } else if (this.sessionId !== (sessionId >>> 0)) {
      return {
        accepted: false,
        sessionMismatch: true,
        completed: this.completed,
        decodedCount: this.decodedCount,
        numBlocks: this.numBlocks,
        receivedCount: this.receivedCount,
      };
    }

    if (this.completed) {
      return {
        accepted: false,
        completed: true,
        decodedCount: this.decodedCount,
        numBlocks: this.numBlocks,
        receivedCount: this.receivedCount,
      };
    }

    const fIdx = frameIndex >>> 0;
    if (this.seenFrames.has(fIdx)) {
      return {
        accepted: false,
        duplicate: true,
        completed: false,
        decodedCount: this.decodedCount,
        numBlocks: this.numBlocks,
        receivedCount: this.receivedCount,
      };
    }
    this.seenFrames.add(fIdx);
    this.receivedCount++;

    const rawIndices = getDropletIndices(this.numBlocks, this.sessionId, fIdx, this.cdf);
    const data = payload.slice();
    const unresolved = new Set();

    for (let i = 0; i < rawIndices.length; i++) {
      const bIdx = rawIndices[i];
      if (this.decodedBlocks[bIdx] !== null) {
        xorInPlace(data, this.decodedBlocks[bIdx]);
      } else {
        unresolved.add(bIdx);
      }
    }

    const queue = [];
    if (unresolved.size === 1) {
      const onlyIdx = unresolved.values().next().value;
      queue.push([onlyIdx, data]);
    } else if (unresolved.size > 1) {
      const entry = { indices: unresolved, data };
      this.pendingDroplets.add(entry);
      for (const bIdx of unresolved) {
        this.blockToDroplets[bIdx].add(entry);
      }
    }

    // 1. 高速な Peeling（リップル伝播）
    while (queue.length > 0 && this.decodedCount < this.numBlocks) {
      const [bIdx, bData] = queue.pop();
      if (this.decodedBlocks[bIdx] !== null) continue;

      this.decodedBlocks[bIdx] = bData;
      this.decodedCount++;

      const dependents = this.blockToDroplets[bIdx];
      if (dependents.size > 0) {
        for (const dep of dependents) {
          xorInPlace(dep.data, bData);
          dep.indices.delete(bIdx);
          if (dep.indices.size === 1) {
            const nextIdx = dep.indices.values().next().value;
            this.pendingDroplets.delete(dep);
            this.blockToDroplets[nextIdx].delete(dep);
            queue.push([nextIdx, dep.data]);
          } else if (dep.indices.size === 0) {
            this.pendingDroplets.delete(dep);
          }
        }
        dependents.clear();
      }
    }

    // 2. Peeling で解け切らず、未解決方程式数が残り未知数以上に達したら GF(2) ガウス消去で解く
    if (this.decodedCount < this.numBlocks) {
      const remaining = this.numBlocks - this.decodedCount;
      if (
        this.pendingDroplets.size >= remaining &&
        this.receivedCount >= this._nextGaussThreshold
      ) {
        const unknownIds = [];
        for (let i = 0; i < this.numBlocks; i++) {
          if (this.decodedBlocks[i] === null) unknownIds.push(i);
        }
        const eqs = Array.from(this.pendingDroplets);
        const res = solveGF2Gaussian(eqs, unknownIds, this.blockSize);
        if (res.solved) {
          for (const [bIdx, bData] of res.blocks) {
            this.decodedBlocks[bIdx] = bData;
            this.decodedCount++;
            this.blockToDroplets[bIdx].clear();
          }
          this.pendingDroplets.clear();
        } else {
          // ランク不足分だけ次のパケットが来るまで再実行を待つ
          const deficit = Math.max(1, remaining - res.rank);
          this._nextGaussThreshold = this.receivedCount + deficit;
        }
      }
    }

    if (this.decodedCount === this.numBlocks) {
      this.completed = true;
      this.pendingDroplets.clear();
    }

    return {
      accepted: true,
      completed: this.completed,
      decodedCount: this.decodedCount,
      numBlocks: this.numBlocks,
      receivedCount: this.receivedCount,
    };
  }

  getData() {
    if (!this.completed) return null;
    const out = new Uint8Array(this.totalLength);
    let offset = 0;
    for (let i = 0; i < this.numBlocks; i++) {
      const block = this.decodedBlocks[i];
      const remaining = this.totalLength - offset;
      const copyLen = Math.min(block.length, remaining);
      out.set(block.subarray(0, copyLen), offset);
      offset += copyLen;
    }
    return out;
  }
}
