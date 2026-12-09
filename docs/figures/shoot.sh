#!/bin/bash
# README 用の図（docs/images/*.png）を Orca の内蔵ブラウザで撮る。
# usage: bash docs/figures/shoot.sh <pageId> <figure.html> <width> <out.png>
#   例: bash docs/figures/shoot.sh $PAGE fig-diagnosis.html 1400 docs/images/compare-pc.png
# 前提: リポジトリのルートを http://localhost:8765/ で配信していること。Python と Pillow。
# 内蔵ブラウザは画面に収まる大きさまでしか撮れず、倍率（--scale 2）を付けても
# 等倍の絵が並ぶだけなので、等倍のまま高さ 600px ずつスクロールして撮り、縦につなぐ。
set -euo pipefail
P=$1; FIG=$2; W=$3; OUT=$4
H=600
TMP=$(cygpath -m "$(mktemp -d)")  # orca と python に渡すため Windows 形式のパスにする

val() { node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).result.result))"; }

# 図の HTML を直したあとに古い版が写らないよう、URL に毎回違う値を付ける
orca goto --page "$P" --url "http://localhost:8765/docs/figures/$FIG?v=$(date +%s)" --json >/dev/null
orca viewport --page "$P" --width "$W" --height "$H" --scale 1 --json >/dev/null
# 図の準備（フォントと iframe の読み込み、印の配置）が終わるまで待つ
for i in $(seq 1 30); do
  R=$(orca eval --page "$P" --expression "document.documentElement.dataset.ready||''" --json | val)
  [ "$R" = "1" ] && break
  sleep 1
done
TOTAL=$(orca eval --page "$P" --expression "document.documentElement.scrollHeight" --json | val)
Y=0; N=0
: > "$TMP/offsets.txt"
while [ "$Y" -lt "$TOTAL" ]; do
  # 最後の1枚はスクロールが下端で止まるので、実際の位置を記録しておく
  ACT=$(orca eval --page "$P" --expression "window.scrollTo(0,$Y); new Promise(r=>setTimeout(r,400)).then(()=>Math.round(scrollY))" --json | val)
  orca exec --page "$P" --command "screenshot $TMP/part-$N.png" --json >/dev/null
  echo "$ACT" >> "$TMP/offsets.txt"
  Y=$((Y + H)); N=$((N + 1))
done
python - "$TMP" "$N" "$TOTAL" "$OUT" <<'PY'
import sys
from PIL import Image
tmp, n, total, out = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
offsets = [int(x) for x in open(f"{tmp}/offsets.txt").read().split()]
parts = [Image.open(f"{tmp}/part-{i}.png").convert("RGB") for i in range(n)]
canvas = Image.new("RGB", (parts[0].width, total), "white")
for im, y in zip(parts, offsets):
    canvas.paste(im, (0, y))
canvas.save(out, optimize=True)
print(out, canvas.size)
PY
rm -rf "$TMP"
