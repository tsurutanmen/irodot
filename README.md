# irodot

[日本語](#日本語) / [English](#english)

画面に色の点を流して、ファイルや文字を渡すブラウザのツールです。
送る側は点のパラパラ動画を出し、受ける側はそれをカメラ・動画ファイル・画面共有のどれかで読みます。
ネットも Bluetooth も使いません。アプリも入れません。

---

## 日本語

### できること

- ファイルでも文字でも送れる
- 受け方は 3 つ
  - カメラ：スマホや PC のカメラで画面を撮る
  - 動画ファイル：録画した動画や、書き出した動画を読み込む
  - 画面共有：PC で、点が流れているウィンドウやタブを選ぶ
- 合言葉をかけられる（PBKDF2 と AES-GCM。ファイル名も隠れる）
- 送る画面から、点の動画を WebM で書き出せる
- 配信用の URL を作れる。OBS のブラウザソースに入れると、点だけが流れ続ける。中身は URL の `#` の後ろに入るので、サーバーには送られない
- 途中から見始めても、コマを撮り逃しても、流し続けていればそろう

### 使い方

1. 送る側で `send.html` を開き、ファイルか文字を選んで「流す」を押す
2. 受ける側で `receive.html` を開き、読む方法を選ぶ
3. そろったら保存する。文字ならコピーする

カメラを使うには、ページを https か localhost で開く必要があります。

手元で動かすときは、このフォルダで静的なサーバーを立てます。

```
python -m http.server 8000
```

`http://localhost:8000/send.html` と `http://localhost:8000/receive.html` を開きます。

### 自分の Cloudflare に置く

スマホのカメラで使うには https のページが要ります。Cloudflare Workers の無料の枠に、静的なファイルとして置けます。

```
npx wrangler login
npx wrangler deploy
```

`https://irodot.<あなたのサブドメイン>.workers.dev/send` と `/receive` で開けます。名前は `wrangler.jsonc` の `name` で変えられます。置かれるのは `send.html`・`receive.html`・`src/` だけで、ほかは `.assetsignore` で外しています。

### 強さの段

| 段 | 色 | 格子 | 1 秒のコマ | 1 コマの量 | 向く場面 |
|---|---|---|---|---|---|
| かたい | 4 色 | 48×48 | 6 | 332 バイト | スマホ同士、暗い場所、遠くから |
| ふつう | 8 色 | 64×64 | 10 | 1,070 バイト | PC からスマホ |
| はやい | 8 色 | 128×128 | 30 | 5,042 バイト | 画面共有、動画ファイル |

### 測った値

手元の試験で測った値です。本物のカメラで撮った値ではありません。

- 画面共有：はやいの段で 300KB が 2.3 秒でそろった
- 動画に録画して読む：3 段 × 1KB・100KB・1MB の 9 通りで、全部元のファイルとハッシュが一致した
- 動画の圧縮：VP9 2.5Mbps と H.264 crf28 で、3 段とも読めないコマは 0
- コマの余分：ブロック数 50 以上で、30% のコマを落としても平均 1.08 倍以内でそろった

### 仕組み

- 1 コマは、四隅の位置合わせの印・上の端の色見本・データの格子でできている。斜めから撮っても形を戻し、色見本でその場の光に色を合わせ直す
- コマの中は Reed-Solomon で誤りを直し、CRC-32 で確かめる
- コマをまたいで LT 符号（ファウンテン符号）を使う。最初はブロックをそのまま流し、そのあとは混ぜたコマを流し続ける。受ける側は peeling と GF(2) の消去で戻す
- 点の大きさは 8 の倍数にしている。動画の圧縮が 8px の区切りで行われるため
- 外のライブラリは使っていない

### 試験

```
node test/run.js
```

録画して読む試験は、ブラウザで `test/receive-selftest.html` を開くと走ります。

### まだ無いもの

- P2P（WebRTC）で大きいファイルを直接送る
- 暗号化して置き場に置き、場所と鍵だけを点で渡す

### 似たもの

色つきの記号を動画で流してファイルを送るものに [cimbar](https://github.com/sz3/libcimbar) があります。irodot はコードを借りずに書いています。

### ライセンス

Apache-2.0。[LICENSE](LICENSE) を見てください。

Built with Claude Code. Most of the code here was written together with Claude.

---

## English

irodot sends files and text through a screen. The sender shows an animation of colored dots; the receiver reads it with a camera, a video file, or screen sharing. No network, no Bluetooth, no app to install. Everything runs in the browser.

### Features

- Send any file or text
- Three ways to receive: camera, video file, screen share
- Optional passphrase (PBKDF2 + AES-GCM; the file name is hidden too)
- Export the dot animation as a WebM video
- Streaming URL for an OBS browser source. The payload lives after `#` in the URL, so it is never sent to a server
- Fountain coding: viewers can join late or miss frames and still finish

### Usage

1. Open `send.html`, pick a file or type text, press the play button
2. Open `receive.html` and choose how to read
3. Save the file or copy the text when it completes

The camera needs https or localhost. To run locally:

```
python -m http.server 8000
```

### Deploy to your own Cloudflare

The camera needs an https page. You can host irodot as static files on the Cloudflare Workers free plan:

```
npx wrangler login
npx wrangler deploy
```

Then open `https://irodot.<your-subdomain>.workers.dev/send` and `/receive`. Change `name` in `wrangler.jsonc` to use another name. Only `send.html`, `receive.html` and `src/` are uploaded; everything else is listed in `.assetsignore`.

### Tests

```
node test/run.js
```

Open `test/receive-selftest.html` in a browser for the record-and-decode test.

### Not yet

- Direct transfer of large files over WebRTC
- Encrypted upload with only the location and key sent as dots

### Related

[cimbar](https://github.com/sz3/libcimbar) also sends files with animated color codes. irodot does not use its code.

### License

Apache-2.0. See [LICENSE](LICENSE).

Built with Claude Code. Most of the code here was written together with Claude.
