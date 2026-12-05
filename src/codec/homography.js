/**
 * 2D 射影変換（ホモグラフィ）行列の計算と座標変換
 * 4組の対応点 (src -> dst) から 3x3 行列 H (h[8] = 1) を求める
 */

/**
 * 8x8 連立一次方程式を部分ピボット選択付きガウス消去法で解く
 * @param {Float64Array[]} A 8x8 行列
 * @param {Float64Array} b 長さ 8 の右辺ベクトル
 * @returns {Float64Array|null}
 */
function solve8x8(A, b) {
  const n = 8;
  const M = A.map((row, i) => {
    const r = new Float64Array(n + 1);
    r.set(row);
    r[n] = b[i];
    return r;
  });

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let row = col + 1; row < n; row++) {
      const v = Math.abs(M[row][col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = row;
      }
    }
    if (maxVal < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const piv = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= piv;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = M[row][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) {
        M[row][j] -= factor * M[col][j];
      }
    }
  }

  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = M[i][n];
  return x;
}

/**
 * 4組の対応点からホモグラフィ行列 H (長さ 9 の Float64Array) を求める
 * @param {Array<[number, number]>} src 変換元の 4 点
 * @param {Array<[number, number]>} dst 変換先の 4 点
 * @returns {Float64Array|null}
 */
export function computeHomography(src, dst) {
  const A = [];
  const b = new Float64Array(8);
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i];
    const [u, v] = dst[i];
    A.push(new Float64Array([x, y, 1, 0, 0, 0, -u * x, -u * y]));
    b[2 * i] = u;
    A.push(new Float64Array([0, 0, 0, x, y, 1, -v * x, -v * y]));
    b[2 * i + 1] = v;
  }
  const h = solve8x8(A, b);
  if (!h) return null;
  return new Float64Array([h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1]);
}

/**
 * ホモグラフィ行列 H で点 (x, y) を変換する
 * @param {Float64Array} H
 * @param {number} x
 * @param {number} y
 * @returns {[number, number]}
 */
export function applyHomography(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [
    (H[0] * x + H[1] * y + H[2]) / w,
    (H[3] * x + H[4] * y + H[5]) / w,
  ];
}
