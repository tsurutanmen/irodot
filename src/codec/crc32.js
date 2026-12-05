/**
 * CRC-32 (IEEE 802.3, polynomial 0xEDB88320)
 */

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

/**
 * Uint8Array の CRC-32 を計算して符号なし 32bit 整数で返す
 * @param {Uint8Array} data
 * @param {number} [offset=0]
 * @param {number} [length=data.length - offset]
 * @returns {number}
 */
export function crc32(data, offset = 0, length = data.length - offset) {
  let crc = 0xffffffff;
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
