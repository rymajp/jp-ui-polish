# jp-ui-audit.js の回帰テスト

`skills/jp-ui-polish/scripts/jp-ui-audit.js` の検出が崩れていないかを確かめるためのテスト。3つの固定ページ（フィクスチャ）をブラウザで計測し、結果を `expected.json` と照合する。

| ファイル | 内容 |
|---|---|
| `fixtures/problems.html` | わざと問題を詰め込んだページ（テンプレ部品、英語基準の組版、palt が効かない書体の見出し、横スクロールの枠で列が隠れる表と右端の列だけ切れる表、【要確認】の枠、コントラスト不足、拡大禁止、ラベルの無いフォーム、出典のない No.1 表示など） |
| `fixtures/clean.html` | 基準を満たすように作ったページ（誤検出が出ないことの確認用。0.62em の約物、`<small>` の単位つきの大きな価格、01〜03 の通し番号、蛍光ペン風のマーカーを含む） |
| `fixtures/embed-form.html` | フォームが埋め込み（iframe）だけのページ（フォーム軸が「測定不可」になり、点が付かないことの確認用。外部には接続しない） |
| `expected.json` | ケースごとの期待値。`mustDetect`（必ず出る指摘）、`mustNotDetect`（出てはいけない指摘）、`maxCriticals` / `minCriticals`（重大の件数）、`maxErrors`（要修正の件数）、総合スコアの範囲、テンプレ兆候の数、`coverage`（軸ごとの測定範囲） |
| `check-results.mjs` | 結果JSONと期待値を照合して PASS / FAIL を出す |

## 1. 結果JSONを作る

1. リポジトリのルートを静的サーバーで配信する（スクリプトを `fetch` で読み込むため、`file://` ではなく `http://` で開く）。

   ```bash
   python -m http.server 8765
   ```

2. `expected.json` の各ケースの幅でフィクスチャを開く。`"mobile": true` のケースは、モバイル端末として（タッチ・デバイスピクセル比 2）表示する。**幅を設定してからページを読み込む**（読み込み後に幅を変えると、レイアウトのずれが CLS に数えられる）。

   | ケース | URL | 幅 × 高さ |
   |---|---|---|
   | problems-1280 | `http://localhost:8765/tests/fixtures/problems.html` | 1280 × 800 |
   | problems-375 | 同上 | 375 × 812（モバイル） |
   | clean-1280 | `http://localhost:8765/tests/fixtures/clean.html` | 1280 × 800 |
   | clean-375 | 同上 | 375 × 812（モバイル） |
   | embed-form-1280 | `http://localhost:8765/tests/fixtures/embed-form.html` | 1280 × 800 |

   `problems.html` は、palt が効かない書体の検出のために Google Fonts から Zen Maru Gothic の数文字分を読み込む。ネットワークにつながらない環境では代替フォント（palt が効く書体）で表示され、`palt-unsupported` が未検出になる。

   ブラウザによっては、ページを読み込み直すたびに幅が既定に戻る（Orca の内蔵ブラウザなど）。その場合は読み込み後1秒以上待ってから幅を設定し、`innerWidth` を確かめてから評価する。

3. ページの文脈で次を評価し、返ってきたオブジェクトを `<フィクスチャ名>-<幅>.json`（例: `problems-1280.json`）として1つのフォルダに保存する。

   ```js
   (async () => {
     window.__JP_UI_AUDIT_OPTS = { format: 'json' };
     const src = await (await fetch('/skills/jp-ui-polish/scripts/jp-ui-audit.js', { cache: 'no-store' })).text();
     return await eval(src);
   })();
   ```

   Playwright なら、`browser.newContext({ viewport, isMobile, hasTouch, deviceScaleFactor })` で幅を決めてから `page.goto()` し、`page.evaluate()` に上の式を渡して、戻り値を `JSON.stringify` して保存する。ほかのブラウザ自動化ツールでも、JavaScript を評価できれば同じ手順で作れる。

## 2. 照合する

```bash
node tests/check-results.mjs <結果JSONを置いたフォルダ>
```

```text
PASS fixtures/problems.html @1280px（総合 47＝軸の平均 58 − 重大 11、指摘 49件）
PASS fixtures/problems.html @375px（総合 32＝軸の平均 53 − 重大 21、指摘 54件）
PASS fixtures/clean.html @1280px（総合 100、指摘 0件）
PASS fixtures/clean.html @375px（総合 99、指摘 3件）
PASS fixtures/embed-form.html @1280px（総合 99、指摘 3件）
```

結果JSONが無いケースは SKIP になる。1件でも FAIL があれば終了コードは 1。重大の指摘があるケースでは、総合が軸の平均（`subtotal`）より下がっていることも確かめる。

## 3. 検出ロジックを変えたとき

- 新しい指摘IDを足したら、`problems.html` にその問題を再現する要素を足し、`expected.json` の `mustDetect` に加える。
- 実際のページで誤検出を見つけたら、`clean.html` に同じ構造を足し、`mustNotDetect` に加える。
- 指摘IDと直し方の対応表（`skills/jp-ui-polish/references/audit-script.md` の4章）も合わせて更新する。
