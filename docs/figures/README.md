# README 用の図

`docs/images/` の比較画像と計測結果の図は、このフォルダの HTML を Orca の内蔵ブラウザで撮って作っています。

| HTML | 出力先 | 内容 |
|---|---|---|
| `fig-diagnosis.html` | `docs/images/compare-pc.png` | PC 1280px の Before / After。Before の問題5点と After での直し方を番号で対応させる |
| `fig-typography.html` | `docs/images/compare-type.png` | スマホ 375px の見出しと本文を 1.6倍に拡大。孤立文字、行頭禁則、読点の幅、和欧間 |
| `fig-audit.html` | `docs/images/audit-report.png` | `jp-ui-audit.js` の計測結果（総合スコア、10軸、主な検出項目と根拠の区分） |

`compare-sp.png` と `compare-flow.png` は、デモの比較ビューア（`demo/index.html`）をそのまま撮ったものです。

## 撮り方

1. リポジトリのルートを `http://localhost:8765/` で配信する（例: `npx serve -l 8765`）。
2. `orca tab list --json` で内蔵ブラウザのページ ID を調べる。
3. 次のように実行する（Git Bash。Python と Pillow が必要）。

```bash
bash docs/figures/shoot.sh <pageId> fig-diagnosis.html 1400 docs/images/compare-pc.png
bash docs/figures/shoot.sh <pageId> fig-typography.html 1400 docs/images/compare-type.png
bash docs/figures/shoot.sh <pageId> fig-audit.html 1400 docs/images/audit-report.png
```

内蔵ブラウザは画面に収まる大きさまでしか正しく撮れず、`--scale 2` を付けても等倍の絵が並ぶだけでした。そのため、等倍のまま高さ 600px ずつスクロールして撮り、縦につないでいます。

## 数字を更新するとき

- `fig-diagnosis.html` と `fig-audit.html` のスコアや件数は、`jp-ui-audit.js` の出力から手で転記しています。デモを直したら測り直し、図の数字と README の表をそろえてください。
- `fig-typography.html` の読点の幅は、撮るたびにブラウザで測った値が入ります。
- 印の位置はページの要素から計算するので、デモのクラス名を変えたら `MARKS`（`fig-diagnosis.html`）と `data-from` / `data-marks`（`fig-typography.html`）も直してください。
