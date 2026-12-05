import assert from 'node:assert/strict';
import {
  packEnvelope,
  unpackEnvelope,
  peekEnvelopeHeader,
  sha256Hex,
  TRANSPORT,
} from '../src/codec/index.js';
import { PRNG } from '../src/codec/prng.js';

export async function runEnvelopeTests() {
  // 1. 文字データ（圧縮が効くケース）
  const text = 'いろドット テスト文字列 🎉 '.repeat(40);
  const packedText = await packEnvelope({ data: text, name: 'memo.txt' });
  assert.equal(packedText.meta.isText, true);
  assert.equal(packedText.meta.compressed, true, 'repetitive text should compress');
  assert.equal(packedText.meta.transport, 'direct');

  const hdr = peekEnvelopeHeader(packedText.bytes);
  assert.equal(hdr.transport, 'direct');
  assert.equal(hdr.isText, true);
  assert.equal(hdr.encrypted, false);

  const unpackedText = await unpackEnvelope(packedText.bytes);
  assert.equal(unpackedText.isText, true);
  assert.equal(unpackedText.text, text);
  assert.equal(unpackedText.name, 'memo.txt');
  assert.equal(unpackedText.transport, 'direct');
  assert.equal(unpackedText.sha256, packedText.meta.sha256);

  // 2. 縮まないバイナリ（ランダムバイト列は非圧縮のまま）
  const rng = new PRNG(0xabcdef01, 3);
  const randomBin = new Uint8Array(1024);
  for (let i = 0; i < randomBin.length; i++) randomBin[i] = rng.nextUint32() & 0xff;
  const packedBin = await packEnvelope({
    data: randomBin,
    name: 'random.bin',
    mime: 'application/octet-stream',
  });
  assert.equal(packedBin.meta.compressed, false, 'random data should stay uncompressed');
  const unpackedBin = await unpackEnvelope(packedBin.bytes);
  assert.equal(unpackedBin.isText, false);
  assert.equal(unpackedBin.text, null);
  assert.deepEqual(unpackedBin.data, randomBin);
  assert.equal(unpackedBin.sha256, await sha256Hex(randomBin));

  // 3. v0.2 の 4 種類の運び方がすべて包みの頭に保持されること
  const transports = [
    ['direct', TRANSPORT.DIRECT],
    ['p2p-offer', TRANSPORT.P2P_OFFER],
    ['p2p-answer', TRANSPORT.P2P_ANSWER],
    ['storage-key', TRANSPORT.STORAGE_KEY],
  ];
  for (const [key, id] of transports) {
    const p = await packEnvelope({
      data: JSON.stringify({ type: key, ts: 12345 }),
      transport: key,
    });
    const peek = peekEnvelopeHeader(p.bytes);
    assert.equal(peek.transport, key);
    assert.equal(peek.transportId, id);
    const u = await unpackEnvelope(p.bytes);
    assert.equal(u.transport, key);
    assert.equal(u.transportId, id);
  }

  // 4. 破損検出（SHA-256 不一致）
  const tampered = packedBin.bytes.slice();
  tampered[tampered.length - 1] ^= 0xff;
  await assert.rejects(
    () => unpackEnvelope(tampered),
    (err) => err.code === 'HASH_MISMATCH'
  );

  // 5. 合言葉による暗号化（ファイル名隠蔽 + 運び方ヘッダは事前確認可能）
  const secretName = 'top-secret-password.txt';
  const packedEnc = await packEnvelope({
    data: 'my-secret-value-999',
    name: secretName,
    transport: 'storage-key',
    passphrase: 'correct horse battery staple',
  });
  assert.equal(packedEnc.meta.encrypted, true);
  const rawStr = new TextDecoder('latin1').decode(packedEnc.bytes);
  assert.equal(rawStr.includes(secretName), false, 'filename must be hidden when encrypted');
  assert.equal(peekEnvelopeHeader(packedEnc.bytes).transport, 'storage-key');

  await assert.rejects(
    () => unpackEnvelope(packedEnc.bytes),
    (err) => err.code === 'PASSPHRASE_REQUIRED'
  );
  await assert.rejects(
    () => unpackEnvelope(packedEnc.bytes, { passphrase: 'wrong' }),
    (err) => err.code === 'DECRYPTION_FAILED'
  );
  const unpackedEnc = await unpackEnvelope(packedEnc.bytes, {
    passphrase: 'correct horse battery staple',
  });
  assert.equal(unpackedEnc.text, 'my-secret-value-999');
  assert.equal(unpackedEnc.name, secretName);
  assert.equal(unpackedEnc.transport, 'storage-key');
}
