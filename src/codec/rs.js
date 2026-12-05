/**
 * GF(256) 演算および Reed-Solomon 符号化・復号（原始多項式 0x11d, FCR = 0）
 * 外部ライブラリ不使用
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

// GF(256) 指数・対数テーブルの構築（0x11d = x^8 + x^4 + x^3 + x^2 + 1）
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

export function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

export function gfDiv(a, b) {
  if (b === 0) throw new Error('GF(256) division by zero');
  if (a === 0) return 0;
  return GF_EXP[(GF_LOG[a] + 255 - GF_LOG[b]) % 255];
}

export function gfInv(a) {
  if (a === 0) throw new Error('GF(256) inverse of zero');
  return GF_EXP[255 - GF_LOG[a]];
}

const genPolyCache = new Map();

/**
 * 生成多項式 g(x) = prod_{i=0}^{nsym-1} (x - alpha^i) を高次から順に格納して返す
 * @param {number} nsym パリティバイト数
 * @returns {Uint8Array} 長さ nsym + 1
 */
function getGeneratorPoly(nsym) {
  if (genPolyCache.has(nsym)) return genPolyCache.get(nsym);
  let g = new Uint8Array([1]);
  for (let i = 0; i < nsym; i++) {
    const next = new Uint8Array(g.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < g.length; j++) {
      next[j] ^= g[j];
      next[j + 1] ^= gfMul(g[j], root);
    }
    g = next;
  }
  genPolyCache.set(nsym, g);
  return g;
}

/**
 * Reed-Solomon 組織符号化
 * @param {Uint8Array} message データ部（長さ k, k + nsym <= 255）
 * @param {number} nsym パリティバイト数（最大 floor(nsym/2) バイトの誤りを訂正可能）
 * @returns {Uint8Array} 長さ k + nsym の符号語
 */
export function rsEncode(message, nsym) {
  if (message.length + nsym > 255) {
    throw new Error(`RS codeword too long: ${message.length + nsym} > 255`);
  }
  const gen = getGeneratorPoly(nsym);
  const out = new Uint8Array(message.length + nsym);
  out.set(message, 0);

  for (let i = 0; i < message.length; i++) {
    const coef = out[i];
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j++) {
        out[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  // 組織符号なので先頭に元の message を復元
  out.set(message, 0);
  return out;
}

/**
 * シンドローム S_i = r(alpha^i) (i = 0..nsym-1) を計算する
 */
function calcSyndromes(codeword, nsym) {
  const synd = new Uint8Array(nsym);
  let hasError = false;
  for (let i = 0; i < nsym; i++) {
    const alphaI = GF_EXP[i];
    let val = 0;
    for (let j = 0; j < codeword.length; j++) {
      val = gfMul(val, alphaI) ^ codeword[j];
    }
    synd[i] = val;
    if (val !== 0) hasError = true;
  }
  return { synd, hasError };
}

/**
 * Reed-Solomon 復号
 * @param {Uint8Array} received 受信符号語（長さ k + nsym）
 * @param {number} nsym パリティバイト数
 * @returns {{ data: Uint8Array, correctedErrors: number } | null} 訂正不能時は null
 */
export function rsDecode(received, nsym) {
  const n = received.length;
  if (n > 255 || n <= nsym) return null;
  const k = n - nsym;

  const { synd, hasError } = calcSyndromes(received, nsym);
  if (!hasError) {
    return { data: received.slice(0, k), correctedErrors: 0 };
  }

  // Berlekamp-Massey 法で誤り位置多項式 Lambda(x)（低次から順）を求める
  let C = new Uint8Array([1]);
  let B = new Uint8Array([1]);
  let L = 0;
  let m = 1;
  let b = 1;

  for (let step = 0; step < nsym; step++) {
    let d = synd[step];
    for (let i = 1; i <= L; i++) {
      d ^= gfMul(C[i], synd[step - i]);
    }
    if (d === 0) {
      m++;
    } else {
      const T = C.slice();
      const coef = gfDiv(d, b);
      const neededLen = Math.max(C.length, B.length + m);
      if (neededLen > C.length) {
        const grown = new Uint8Array(neededLen);
        grown.set(C);
        C = grown;
      }
      for (let i = 0; i < B.length; i++) {
        C[i + m] ^= gfMul(coef, B[i]);
      }
      if (2 * L <= step) {
        L = step + 1 - L;
        B = T;
        b = d;
        m = 1;
      } else {
        m++;
      }
    }
  }

  if (L === 0 || L > (nsym >>> 1)) {
    return null;
  }

  // Chien 探索で Lambda(X_j^-1) == 0 となる誤り位置を見つける
  const errPos = [];
  for (let pos = 0; pos < n; pos++) {
    const power = n - 1 - pos;
    const invX = GF_EXP[(255 - (power % 255)) % 255];
    let evalVal = C[0];
    let invXPow = 1;
    for (let j = 1; j <= L; j++) {
      invXPow = gfMul(invXPow, invX);
      evalVal ^= gfMul(C[j], invXPow);
    }
    if (evalVal === 0) {
      errPos.push(pos);
    }
  }

  if (errPos.length !== L) {
    return null;
  }

  // 誤り評価多項式 Omega(x) = S(x) * Lambda(x) mod x^nsym
  const omega = new Uint8Array(nsym);
  for (let i = 0; i < nsym; i++) {
    let sum = 0;
    const limit = Math.min(i, L);
    for (let j = 0; j <= limit; j++) {
      sum ^= gfMul(C[j], synd[i - j]);
    }
    omega[i] = sum;
  }

  // Forney 法で各誤り位置の誤り大きさを計算して訂正（FCR = 0）
  const corrected = received.slice();
  for (let idx = 0; idx < errPos.length; idx++) {
    const pos = errPos[idx];
    const power = n - 1 - pos;
    const X = GF_EXP[power % 255];
    const invX = GF_EXP[(255 - (power % 255)) % 255];

    // Omega(invX)
    let omegaVal = 0;
    let invXPow = 1;
    for (let i = 0; i < nsym; i++) {
      omegaVal ^= gfMul(omega[i], invXPow);
      invXPow = gfMul(invXPow, invX);
    }

    // 形式微分 Lambda'(invX) = sum_{j odd} C[j] * invX^(j-1)
    let derivVal = 0;
    const invX2 = gfMul(invX, invX);
    let evenPow = 1;
    for (let j = 1; j <= L; j += 2) {
      derivVal ^= gfMul(C[j], evenPow);
      evenPow = gfMul(evenPow, invX2);
    }

    if (derivVal === 0) return null;

    const magnitude = gfMul(X, gfDiv(omegaVal, derivVal));
    corrected[pos] ^= magnitude;
  }

  // 訂正後のシンドロームが全て 0 であることを再検証
  const verify = calcSyndromes(corrected, nsym);
  if (verify.hasError) {
    return null;
  }

  return { data: corrected.slice(0, k), correctedErrors: L };
}
