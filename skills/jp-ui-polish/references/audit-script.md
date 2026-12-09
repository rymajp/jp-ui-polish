# 実測監査スクリプト（jp-ui-audit.js）リファレンス

`scripts/jp-ui-audit.js` は、ブラウザに表示した日本語ページを **レンダリング後の DOM と計算済みスタイルから実測** し、10軸の指摘・スコア・テンプレ兆候の該当数を返すスクリプト。依存ライブラリは無く、ページ内で評価するだけで動く。

目的は2つ。

1. **診断の精度を上げる**: 読点の実際の幅、見出しの最終行の文字数、1行の文字数、コントラスト比、タップ領域など、コードを読むだけでは分からない値を測る。
2. **改善を数値で示す**: 修正前と修正後に同じ幅で実行し、スコアと指摘数の差をレポートに載せる。

自動計測で分かるのは **兆候まで**。構図の良し悪し、写真の質、コピー、ブランドとの適合、法令の適否は判定しない。最終判断は SKILL.md の手順と目視で行う。

## 目次

- [1. 実行方法](#1-実行方法)
- [2. 実行する幅と順番](#2-実行する幅と順番)
- [3. 出力の読み方](#3-出力の読み方)
- [4. 指摘IDと直し方の対応表](#4-指摘idと直し方の対応表)
- [5. スコアの算出方法と限界](#5-スコアの算出方法と限界)
- [6. 誤検出の扱い](#6-誤検出の扱い)

---

## 1. 実行方法

ファイルの中身を、表示中のページの文脈で評価する。評価結果は `Promise` で、解決すると結果オブジェクトになる（LCP と CLS の記録を約0.6秒待つため）。

| 環境 | 実行のしかた |
|---|---|
| Playwright | `const r = await page.evaluate(fs.readFileSync('scripts/jp-ui-audit.js', 'utf8'));` |
| Chrome DevTools MCP など JS 評価ツール | ファイルの中身を評価関数（`evaluate_script` など）に渡す |
| Orca の内蔵ブラウザ | `orca eval --page <id> --expression "<ファイルの中身>" --json` |
| 開発者ツールのコンソール | 中身を貼り付けて実行し、`await` で結果を受け取る |

コマンドラインの長さに制限がある環境では、ページと同じオリジンでスクリプトを配信し、`fetch` で読み込んで評価する。

```js
// 静的サーバーでリポジトリ（またはスクリプトを置いたフォルダ）を配信している場合
(async () => {
  const src = await (await fetch('/skills/jp-ui-polish/scripts/jp-ui-audit.js', { cache: 'no-store' })).text();
  return await eval(src);
})();
```

オプションは評価の前に `window.__JP_UI_AUDIT_OPTS` で渡す。

| オプション | 既定値 | 内容 |
|---|---|---|
| `format` | `'both'` | `'json'`（結果オブジェクト）、`'markdown'`（レポート用の文字列だけ）、`'both'`（結果オブジェクトに `markdown` を含める） |
| `maxSamples` | `3` | 1件の指摘につき返す該当要素の数 |
| `charBudget` | `24000` | 改行解析で文字ごとに位置を測る文字数の上限（長いページで時間がかかる場合に下げる） |
| `waitVitalsMs` | `600` | LCP・CLS の記録を待つ時間 |

ページの状態に注意する。

- 読み込み直後に実行する。スクロール連動のアニメーションで要素が透明のままだと、その要素は「見えない」として除外される。必要ならページ末尾までスクロールしてから先頭に戻り、実行する。
- テキスト間隔の検査（WCAG 1.4.12）のために、一時的にスタイルを1つ追加して、測り終えたら取り除く。ページの内容は書き換えない。

## 2. 実行する幅と順番

1回の実行は「今のビューポート幅」での計測になる。幅を変えるたびにページを読み込み直してから実行する（幅を変えた直後のレイアウトのずれを CLS に数えないため、スクリプトは読み込み完了から1秒以内のずれだけを合計する）。

| 順 | 幅 × 高さ | 主に見るもの |
|---|---|---|
| 1 | 1440 × 900 | 構図・面の配分・テンプレ兆候・ファーストビューの写真面積 |
| 2 | 768 × 1024 | 見出しの孤立文字・語の分断（最も出やすい） |
| 3 | 375 × 812（モバイル扱い） | 横はみ出し・タップ領域・本文サイズ・入力欄の文字サイズ |

改行を調整した場合は 1024px と 390px も追加する。

修正の前（Step 0）と後（Step 4）に **同じ幅・同じ高さ** で実行し、差をレポートに載せる。

## 3. 出力の読み方

```text
{
  total: 71,                       // 10軸の加重平均（自動計測できた範囲）
  scores: { structure: { label: '構造・構図', score: 47, grade: 'D', errors: 1, warns: 5 }, ... },
  templateSignals: { count: 4, of: 6, items: [...] },   // モダン系テンプレの兆候（自動判定できた分）
  wireframeSignals: { count: 1, of: 7, items: [...] },  // ワイヤーフレーム化の兆候（自動判定できた分）
  findings: [ { axis, id, severity, message, count, samples: [{ selector, text, value }] } ],
  metrics: { ... },                 // 判定に使った実測値（セクションの面、文字サイズの分布など）
  markdown: '...'                   // レポートにそのまま貼れる要約
}
```

- `severity`: `error`（要修正）/ `warn`（注意）/ `info`（参考）。info はスコアを下げない。
- `samples.selector`: 該当要素の短い CSS パス。ソースの該当箇所を探す手がかりにする。
- `templateSignals` と `wireframeSignals` は **自動判定できた分だけ** の数。目視で判定する項目（ヒーローの構図の弱さなど）は SKILL.md の手順で足して、レポートには合算した数を書く。
- `metrics.sections`: 上から順のセクションと、その面（`light` / `ink` / `image`）、見せる面かどうか（`showy`）、高さ。面の配分を設計するときの現状把握に使う。

## 4. 指摘IDと直し方の対応表

直し方の正本はリンク先。ここには対応関係だけを書く。

### 構造・構図（structure）

| ID | 重さ | 内容 | 直し方 |
|---|---|---|---|
| `equal-grid-repeat` | 要修正 | 均等カラムのカード群が2か所以上 | [visual-and-layout.md 3-3](visual-and-layout.md#3-3-均等3カラム反復からの組み替え) |
| `centered-heads` / `eyebrow-labels` | 注意 | 中央揃えのH2が3個以上 / 中央揃えの見出しに英字・ピルのラベル | [visual-and-layout.md 3-1](visual-and-layout.md#3-1-セクション頭の型の反復をやめる) |
| `fv-media-small` | 注意 | PC のファーストビューで写真・画面の面積が30%未満 | [visual-and-layout.md 4-2](visual-and-layout.md#4-2-ファーストビューの3構図とヒーロー部品の整理) |
| `light-run` / `read-run` | 注意 | 淡色セクションの4連続（写真の少ないページ）/ 読ませる面の3連続 | [visual-and-layout.md 4-3](visual-and-layout.md#4-3-視覚温度の配分と濃色面) |
| `card-heavy` | 参考 | カード状の箱が多い | [visual-and-layout.md 3-2](visual-and-layout.md#3-2-全部カードからの脱却) |

### 配色・トーン（color）

| ID | 重さ | 内容 | 直し方 |
|---|---|---|---|
| `no-ink-surface` / `too-many-ink` | 注意 | 濃色面が0か所 / 4か所以上 | [visual-and-layout.md 4-3](visual-and-layout.md#4-3-視覚温度の配分と濃色面) |
| `one-text-color` | 注意 | 日本語テキストの色が1種類 | [visual-and-layout.md 4-4](visual-and-layout.md#4-4-濃度4段階と3段スケール) |
| `glow-shadow` / `gradient-text` / `glass` | 注意・参考 | 発光の影、グラデーション文字、ガラス効果 | [visual-and-layout.md 2-4](visual-and-layout.md#2-4-旧来の配色装飾の引き算) |
| `near-same-bg` | 参考 | 明度差3%未満の背景の切り替え | [visual-and-layout.md 4-1](visual-and-layout.md#4-1-ワイヤーフレーム化の兆候と引き算のやりすぎ防止) |

### 部品・細部（components）

| ID | 重さ | 内容 | 直し方 |
|---|---|---|---|
| `icon-boxes` | 要修正 | 淡色の箱に入れたアイコンが3個以上（頭文字アバターも含む） | [visual-and-layout.md 2-2](visual-and-layout.md#2-2-アイコンボックス量産の整理) |
| `dot-pill` / `pills-fv` | 要修正・注意 | ドット付きピル / ファーストビューのピルが3個以上 | [visual-and-layout.md 2-3](visual-and-layout.md#2-3-ピル型バッジドット付きピルの整理) |
| `float-card` | 要修正 | 写真に浮かせた小カード | [visual-and-layout.md 4-2](visual-and-layout.md#4-2-ファーストビューの3構図とヒーロー部品の整理) |
| `radius-kinds` / `photo-radius` | 注意 | 角丸が3種類以上 / 写真に12px以上の角丸 | [visual-and-layout.md 5章](visual-and-layout.md#5-余白と角丸の階層)、[4-5](visual-and-layout.md#4-5-写真ボタンフッターのクラフト) |
| `thin-footer` / `no-footer` | 注意・参考 | 1行だけのフッター / フッターが無い | [visual-and-layout.md 4-5](visual-and-layout.md#4-5-写真ボタンフッターのクラフト) |
| `emoji` | 注意 | 絵文字を含む要素 | [visual-and-layout.md 2-2](visual-and-layout.md#2-2-アイコンボックス量産の整理) |
| `uniform-reveal` / `nested-card` / `left-stripe` | 参考 | 一律のスクロール出現アニメーション / 入れ子カード / 色付き左縁ストライプ | [visual-and-layout.md 2-5](visual-and-layout.md#2-5-補助の兆候) |

### 日本語タイポグラフィ（typography）

| ID | 重さ | 内容 | 直し方 |
|---|---|---|---|
| `heading-line-height` / `line-height-normal` / `heading-too-loose` | 要修正・注意・参考 | 見出しの行間が1.3未満 / `normal` のまま / 1.8超 | [typography-ja.md 2章](typography-ja.md#2-日本語向けの行間と字間) |
| `body-line-height` / `body-line-height-long` | 要修正・注意 | 本文の行間が1.5未満 / 1行30字以上なのに1.7未満 | [typography-ja.md 2章](typography-ja.md#2-日本語向けの行間と字間) |
| `punctuation-gap` / `no-palt` / `palt-long-text` | 注意・参考 | 見出しの読点・括弧の実幅が全角のまま / palt が無い / 3行以上に palt（行数は PC 幅で数えるため、1024px 以上でだけ判定） | [typography-ja.md 1章](typography-ja.md#1-見出し等の読点約物のアキ詰め) |
| `negative-tracking` | 注意 | 日本語に負の字間 | [typography-ja.md 1章](typography-ja.md#1-見出し等の読点約物のアキ詰め) |
| `measure-long` / `measure-short` / `centered-long-text` | 注意・参考 | 本文1行が40字超（フッターは除く） / PCで15字未満 / 3行以上の中央揃え | [typography-ja.md 2章](typography-ja.md#2-日本語向けの行間と字間) |
| `tiny-ja` / `small-body` | 要修正・注意 | 12px未満の日本語 / 30字以上の文章が14px未満 | [typography-ja.md 2章](typography-ja.md#2-日本語向けの行間と字間) |
| `weak-jump` / `mid-size-crowd` / `too-many-sizes` | 注意・参考 | H2と本文の比が1.6倍未満 / 18〜24pxに集中 / サイズが10種類超 | [visual-and-layout.md 4-4](visual-and-layout.md#4-4-濃度4段階と3段スケール) |
| `no-ja-font` | 注意 | 和文フォントの指定が無い（`button` などフォームの部品がフォントを継承していない場合も含む） | [typography-ja.md 4章](typography-ja.md#4-フォント選定和欧混植数字揃えジャンプ率) |
| `no-text-autospace` / `mixed-manual-space` / `fullwidth-alnum` / `no-tabular-nums` | 参考 | 和欧間のアキ、全角英数字、等幅数字 | [typography-ja.md 4章](typography-ja.md#4-フォント選定和欧混植数字揃えジャンプ率) |
| `lang-mismatch` | 要修正 | 日本語ページなのに `lang` が日本語でない | [accessibility-ja.md 2章](accessibility-ja.md#2-自動で検出できる項目と直し方) |

### 改行・レスポンシブ（linebreak）

| ID | 重さ | 内容 | 直し方 |
|---|---|---|---|
| `orphan-heading` / `orphan-text` | 要修正・注意 | 最終行が1〜2文字だけ | [typography-ja.md 3章](typography-ja.md#3-レスポンシブデザインにおける改行タイミングの設計) |
| `katakana-split` / `latin-split` / `number-unit-split` | 注意 | 見出し・短文でカタカナ語・英単語・数字と単位が分断 | 同上 |
| `kinsoku` | 注意 | 行頭に句読点・小書き仮名、行末に開き括弧 | 同上（`line-break: strict`） |
| `early-break` | 注意 | 最終行以外で右端に3割以上の空き（H1・H2、中央揃え、読点・句点の直後と開き括弧の直前での改行は除く） | 同上「早すぎる改行」 |
| `horizontal-overflow` / `no-viewport` | 要修正 | 横スクロール / meta viewport が無い | [qa-checklist.md](qa-checklist.md) |

### アクセシビリティ（a11y）

| ID | 重さ | 内容 | 直し方 |
|---|---|---|---|
| `contrast` / `contrast-on-image` | 要修正・参考 | 文字のコントラスト不足 / 写真上の文字（目視） | [accessibility-ja.md 2章](accessibility-ja.md#2-自動で検出できる項目と直し方) |
| `img-alt` / `no-accessible-name` / `iframe-title` | 要修正・注意 | 代替テキスト・名前の欠落 | 同上 |
| `focus-hidden` / `scroll-padding` | 要修正・参考 | フォーカスが見えない / 固定ヘッダーに隠れる | 同上 |
| `zoom-disabled` / `text-spacing` | 要修正・注意 | 拡大禁止 / 字間・行間を広げると欠ける | 同上 |
| `h1-count` / `heading-skip` / `no-main` / `fake-heading` / `no-title` / `no-lang` | 注意など | 文書構造 | 同上 |
| `no-reduced-motion` / `vague-link` | 注意・参考 | 動きの配慮 / 「こちら」だけのリンク | 同上、[microcopy-review.md](microcopy-review.md) |

### 導線・操作（interaction）

| ID | 重さ | 内容 | 直し方 |
|---|---|---|---|
| `target-24` / `target-44` | 要修正・参考 | 押せる要素が24px未満（間隔の例外を除く）/ スマホで44px未満 | [accessibility-ja.md 2章](accessibility-ja.md#2-自動で検出できる項目と直し方) |
| `filled-cta-fv` / `no-cta-fv` | 注意 | ファーストビューの塗りボタンが2個以上 / 0個 | [usability-and-performance.md 1章](usability-and-performance.md#1-導線とボタンの階層) |
| `tel-not-linked` / `fixed-too-tall` | 注意 | 電話番号が `tel:` でない / 固定バーが画面高の20%超 | 同上 |

### フォーム（forms）

| ID | 重さ | 内容 | 直し方 |
|---|---|---|---|
| `no-label` / `paste-blocked` | 要修正 | ラベルなし（placeholder だけ）/ 貼り付け禁止 | [forms-ja.md](forms-ja.md) |
| `autocomplete` / `nonstandard-autocomplete` / `autocomplete-off` | 注意 | 入力の種類と自動入力の指定 | [forms-ja.md 2章](forms-ja.md#2-入力欄ごとの指定) |
| `number-type-misuse` / `split-input` | 注意 | 郵便番号・電話の `type="number"` / 分割入力 | 同上 |
| `required-attr` / `input-border-contrast` / `ios-zoom` / `field-count` | 注意・参考 | 必須の属性 / 枠線のコントラスト / 16px未満の入力文字 / 項目数 | [forms-ja.md 3章](forms-ja.md#3-必須表示エラーヒント) |

### 信頼・表示（trust）

| ID | 重さ | 内容 | 直し方 |
|---|---|---|---|
| `no-entity` / `no-privacy-link` | 注意 | 運営者情報・プライバシーポリシーが見つからない | [trust-and-compliance-ja.md](trust-and-compliance-ja.md) |
| `tokushoho` / `tax-display` / `superlative-claims` / `stat-without-source` / `medical-ad` / `external-transmission` | 注意・参考 | 表示ルールの確認を促す項目（判定はしない） | 同上 |

### 表示性能（performance）

| ID | 重さ | 内容 | 直し方 |
|---|---|---|---|
| `font-weight` / `unsubset-font` | 注意 | Webフォントの転送量が1.5MB超 / 800KB超のフォントファイル | [usability-and-performance.md 4章](usability-and-performance.md#4-表示性能日本語webフォントと画像) |
| `lazy-fv` / `img-dimensions` / `img-low-res` / `img-oversized` | 注意・参考 | 画像の読み込みと解像度 | 同上 |
| `lcp` / `cls` | 注意 | ローカル計測の参考値 | 同上 |

## 5. スコアの算出方法と限界

- 各軸は100点から、指摘ごとに減点する。要修正は12点＋該当数に応じて最大24点、注意は5点＋最大10点、参考は0点。
- 総合は加重平均。重みは構造・タイポ・アクセシビリティが1.2、配色・部品・改行・導線が1.0、フォームが0.8（入力欄があるときだけ）、信頼・性能が0.6。
- スコアは **比較のための目安** で、品質の絶対評価ではない。同じページの修正前後、同じ幅どうしで比べる。
- 90点以上でも、構図が弱い、写真の質が低い、コピーが空虚、という状態はありうる。レポートでは「自動計測の範囲のスコア」と明記し、目視で判定した項目と分けて書く。
- 自動の a11y 検査で見つかるのは問題全体の一部にとどまる、というのが業界の一般的な見方。スクリーンリーダーでの読み上げ、キーボードだけでの操作は別途確かめる（[accessibility-ja.md 3章](accessibility-ja.md#3-目視と操作で確かめる項目)）。

## 6. 誤検出の扱い

- 指摘は「該当箇所を確かめる手がかり」。誤検出と判断したら直さず、レポートの「基準の例外」に理由を1行で書く。
- よくある誤検出: 製品画面モックの内部UI（角丸・タグ）を部品として数える、意図したキャッチの改行を「早すぎる改行」とみなす、ロゴの欧文を英単語の分断とみなす、写真の上の文字を背景色だけで判定できない（`contrast-on-image` として目視に回す）。
- 誤検出を見つけたら、`tests/fixtures/` に再現ページを足して `tests/expected.json` の `mustNotDetect` に加えると、スクリプトの改善に使える（リポジトリの `tests/README.md`）。
