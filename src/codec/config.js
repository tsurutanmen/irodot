/**
 * いろドット（仮）符号設定・パレット・運び方・格子レイアウト定義（仕様 v0.2）
 */

export const FRAME_MAGIC = new Uint8Array([0x49, 0x52, 0x44, 0x54]); // "IRDT"
export const FRAME_VERSION = 1;
export const FRAME_HEADER_SIZE = 24;
export const FRAME_CRC_SIZE = 4;

export const ENVELOPE_MAGIC = new Uint8Array([0x49, 0x52, 0x45, 0x4e]); // "IREN"
export const ENVELOPE_VERSION = 2; // v0.2: 包みの頭に「運び方 (transport)」欄を追加

/**
 * 運び方（仕様 4.7）
 * 受ける側はこの値を見て処理を分ける
 */
export const TRANSPORT = {
  DIRECT: 0,      // 直接（データそのもの）
  P2P_OFFER: 1,   // P2P のつなぐ情報
  P2P_ANSWER: 2,  // P2P の返事
  STORAGE_KEY: 3, // 置き場の場所と鍵
};

export const TRANSPORT_INFO = {
  [TRANSPORT.DIRECT]: { id: 0, key: 'direct', label: '直接' },
  [TRANSPORT.P2P_OFFER]: { id: 1, key: 'p2p-offer', label: 'P2P のつなぐ情報' },
  [TRANSPORT.P2P_ANSWER]: { id: 2, key: 'p2p-answer', label: 'P2P の返事' },
  [TRANSPORT.STORAGE_KEY]: { id: 3, key: 'storage-key', label: '置き場の場所と鍵' },
};

const TRANSPORT_BY_KEY = {
  direct: TRANSPORT.DIRECT,
  'p2p-offer': TRANSPORT.P2P_OFFER,
  'p2p-answer': TRANSPORT.P2P_ANSWER,
  'storage-key': TRANSPORT.STORAGE_KEY,
};

/**
 * 運び方の指定（数値または文字列キー）を正規化する
 * @param {number|string} [transport='direct']
 * @returns {{ id: number, key: string, label: string }}
 */
export function resolveTransport(transport = TRANSPORT.DIRECT) {
  if (typeof transport === 'number') {
    const info = TRANSPORT_INFO[transport];
    if (!info) throw new Error(`Unknown transport id: ${transport}`);
    return info;
  }
  const id = TRANSPORT_BY_KEY[transport];
  if (id === undefined) throw new Error(`Unknown transport: ${transport}`);
  return TRANSPORT_INFO[id];
}

/**
 * 8色パレット（RGB立方体の8頂点: 黒・白・赤・緑・青・黄・水色・紫）
 */
export const PALETTE_8 = [
  [0, 0, 0],       // 0: 黒
  [255, 255, 255], // 1: 白
  [255, 0, 0],     // 2: 赤
  [0, 255, 0],     // 3: 緑
  [0, 0, 255],     // 4: 青
  [255, 255, 0],   // 5: 黄
  [0, 255, 255],   // 6: 水色
  [255, 0, 255],   // 7: 紫
];

/**
 * 4色パレット（RGB立方体内で全ペア間距離が最大の正四面体頂点: 黒・黄・水色・紫）
 * 白い余白とも区別しやすい組み合わせ
 */
export const PALETTE_4 = [
  [0, 0, 0],       // 0: 黒
  [255, 255, 0],   // 1: 黄
  [0, 255, 255],   // 2: 水色
  [255, 0, 255],   // 3: 紫
];

/**
 * 位置合わせ印・色見本・余白の共通幾何定数（セル単位）
 */
export const FINDER_SIZE = 7;          // 7x7 の 1:1:3:1:1 同心正方形
export const FINDER_RESERVED = 8;      // 7x7 + 1セルの白セパレータ
export const CALIB_ROWS = 2;           // 上端の色見本列の高さ（2セル）
export const CALIB_SEPARATOR_ROWS = 1; // 色見本下の白セパレータ（1セル）
export const CALIB_REPEATS = 2;        // 色見本を左右に2回繰り返す
export const QUIET_ZONE = 3;           // 周囲の白い余白（セル単位）

/**
 * 強さの段（仕様 4.2）
 */
export const MODES = {
  hard: {
    id: 0,
    key: 'hard',
    label: 'かたい',
    description: 'スマホ同士、暗い場所',
    colors: 4,
    bitsPerCell: 2,
    palette: PALETTE_4,
    gridSize: 48,
    fps: 6,
    rsBlocks: 2,
    rsN: 244,      // 2 * 244 = 488 バイト（データセル 1952 * 2bit = 488バイト）
    rsParity: 64,  // 各ブロック最大 32 バイト訂正（合計 64 バイト訂正）
    // dataPerBlock = 180, totalData = 360, blockSize = 360 - 24 - 4 = 332
    blockSize: 332,
  },
  normal: {
    id: 1,
    key: 'normal',
    label: 'ふつう',
    description: 'PC からスマホ',
    colors: 8,
    bitsPerCell: 3,
    palette: PALETTE_8,
    gridSize: 64,
    fps: 10,
    rsBlocks: 6,
    rsN: 231,      // 6 * 231 = 1386 バイト（データセル 3696 * 3bit = 1386バイト）
    rsParity: 48,  // 各ブロック最大 24 バイト訂正（合計 144 バイト訂正）
    // dataPerBlock = 183, totalData = 1098, blockSize = 1098 - 24 - 4 = 1070
    blockSize: 1070,
  },
  fast: {
    id: 2,
    key: 'fast',
    label: 'はやい',
    description: '画面共有、動画ファイル',
    colors: 8,
    bitsPerCell: 3,
    palette: PALETTE_8,
    gridSize: 128,
    fps: 30,
    rsBlocks: 26,
    rsN: 227,      // 26 * 227 = 5902 バイト（データセル 15792 * 3bit = 5922バイト以内）
    rsParity: 32,  // 各ブロック最大 16 バイト訂正（合計 416 バイト訂正）
    // dataPerBlock = 195, totalData = 5070, blockSize = 5070 - 24 - 4 = 5042
    blockSize: 5042,
  },
};

export const MODE_LIST = [MODES.hard, MODES.normal, MODES.fast];

export function getMode(modeKeyOrId) {
  if (typeof modeKeyOrId === 'number') {
    const found = MODE_LIST.find((m) => m.id === modeKeyOrId);
    if (!found) throw new Error(`Unknown mode id: ${modeKeyOrId}`);
    return found;
  }
  const found = MODES[modeKeyOrId];
  if (!found) throw new Error(`Unknown mode: ${modeKeyOrId}`);
  return found;
}

/**
 * 指定モードの格子内で、予約領域（四隅の位置合わせ印・上端の色見本列）かどうか判定
 */
export function isReservedCell(col, row, gridSize) {
  const N = gridSize;
  const r = FINDER_RESERVED;
  if (row < r && col < r) return true;
  if (row < r && col >= N - r) return true;
  if (row >= N - r && col < r) return true;
  if (row >= N - r && col >= N - r) return true;
  if (row < CALIB_ROWS + CALIB_SEPARATOR_ROWS && col >= r && col < N - r) return true;
  return false;
}

const dataCellsCache = new Map();

/**
 * 指定モードのデータセル座標一覧 [col, row] をキャッシュ付きで返す
 */
export function getDataCells(gridSize) {
  if (dataCellsCache.has(gridSize)) return dataCellsCache.get(gridSize);
  const cells = [];
  for (let row = 0; row < gridSize; row++) {
    for (let col = 0; col < gridSize; col++) {
      if (!isReservedCell(col, row, gridSize)) {
        cells.push([col, row]);
      }
    }
  }
  dataCellsCache.set(gridSize, cells);
  return cells;
}

/**
 * 色見本列の各スウォッチ矩形 [{ colorIndex, colStart, colEnd, rowStart, rowEnd }] を返す
 */
export function getCalibrationSwatches(mode) {
  const N = mode.gridSize;
  const startCol = FINDER_RESERVED;
  const availWidth = N - FINDER_RESERVED * 2;
  const totalSwatches = mode.colors * CALIB_REPEATS;
  const swatchWidth = Math.floor(availWidth / totalSwatches);
  const swatches = [];
  for (let rep = 0; rep < CALIB_REPEATS; rep++) {
    for (let c = 0; c < mode.colors; c++) {
      const idx = rep * mode.colors + c;
      const colStart = startCol + idx * swatchWidth;
      const colEnd = colStart + swatchWidth;
      swatches.push({
        colorIndex: c,
        colStart,
        colEnd,
        rowStart: 0,
        rowEnd: CALIB_ROWS,
      });
    }
  }
  return swatches;
}
