/**
 * いろドット（仮）Node 試験ランナー（外部ライブラリ不使用・Node 標準のみで実行）
 */

import { runRsTests } from './rs.test.js';
import { runFountainTests } from './fountain.test.js';
import { runFountainOverheadTests } from './fountain-overhead.test.js';
import { runEnvelopeTests } from './envelope.test.js';
import { runFrameTests } from './frame.test.js';
import { runClean500Tests } from './clean-500.test.js';
import { runE2ETests } from './e2e.test.js';

const suites = [
  { name: 'Reed-Solomon 符号化・復号 (rs.test.js)', fn: runRsTests },
  { name: 'ファウンテン符号 LT 基本 (fountain.test.js)', fn: runFountainTests },
  { name: 'A1: ファウンテン符号の余分計測 K=20,50,200,1000 × 20回 (fountain-overhead.test.js)', fn: runFountainOverheadTests },
  { name: '包み・圧縮・SHA-256・運び方・暗号化 (envelope.test.js)', fn: runEnvelopeTests },
  { name: '1コマ構造・RS訂正・CRC32 (frame.test.js)', fn: runFrameTests },
  { name: 'A2: 全3段 500コマ無雑音 + 画面共有小領域 (clean-500.test.js)', fn: runClean500Tests },
  { name: '総合試験：ぼかし・ずれ・色ずれ・抜け・1枚静止画 (e2e.test.js)', fn: runE2ETests },
];

let passed = 0;
let failed = 0;
const totalStart = performance.now();

console.log('=== いろドット（仮）Node 試験開始 ===\n');

for (const suite of suites) {
  const start = performance.now();
  try {
    const detail = await suite.fn();
    const ms = (performance.now() - start).toFixed(1);
    console.log(`[PASS] ${suite.name} (${ms} ms)`);
    if (Array.isArray(detail)) {
      for (const row of detail) {
        if ('scenario' in row) {
          console.log(
            `       - ${row.scenario} / K=${String(row.K).padStart(4)}: avg=${row.avg.toFixed(4)} (min=${row.min.toFixed(4)}, max=${row.max.toFixed(4)})`
          );
        } else if ('tested' in row) {
          console.log(
            `       - ${row.mode}: ${row.tested} コマ中 失敗 ${row.fails}`
          );
        } else {
          console.log(
            `       - ${row.label}: blocks=${row.numBlocks}, frames=${row.generated} (drop=${row.dropped}, ok=${row.validFrames}), rsFixed=${row.correctedErrors}, sha256=${row.sha256}`
          );
        }
      }
    }
    passed++;
  } catch (err) {
    const ms = (performance.now() - start).toFixed(1);
    console.error(`[FAIL] ${suite.name} (${ms} ms)`);
    console.error(err);
    failed++;
  }
}

const totalMs = (performance.now() - totalStart).toFixed(1);
console.log(`\n=== 結果: ${passed}/${suites.length} 成功, ${failed} 失敗 (${totalMs} ms) ===`);

if (failed > 0) {
  process.exit(1);
}
