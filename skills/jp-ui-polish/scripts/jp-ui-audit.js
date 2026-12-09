/*
 * jp-ui-audit.js — jp-ui-polish の実測監査スクリプト（MIT License）
 *
 * レンダリング後の DOM と計算済みスタイルから、日本語Webページの品質指標を実測する。
 * 依存なし。ブラウザのページ内で評価すると Promise<結果オブジェクト> を返す。
 *
 * 使い方（どれか1つ）:
 *   - Playwright:            await page.evaluate(fs.readFileSync('jp-ui-audit.js', 'utf8'))
 *   - Chrome DevTools MCP:   evaluate_script にファイルの中身を渡す
 *   - Orca 内蔵ブラウザ:      orca eval --page <id> --expression "<ファイルの中身>"
 *   - 開発者ツールのコンソール: 中身を貼り付けて実行
 * オプションは評価前に window.__JP_UI_AUDIT_OPTS = { ... } で渡す（下の DEFAULTS を参照）。
 *
 * 1回の実行は「今のビューポート幅」での計測。1440 / 768 / 375px など幅を変えて複数回実行する。
 * 自動計測で分かるのは兆候まで。最終判断は SKILL.md の手順と目視で行う。
 */
(async () => {
  'use strict';
  try {

  const DEFAULTS = {
    maxSamples: 3,        // 1件の指摘につき返す該当例の数
    charBudget: 24000,    // 改行解析で文字単位に測る文字数の上限
    waitVitalsMs: 600,    // LCP / CLS の記録を待つ時間
    format: 'both',       // 'json' | 'markdown' | 'both'
  };
  const OPT = Object.assign({}, DEFAULTS, (typeof window !== 'undefined' && window.__JP_UI_AUDIT_OPTS) || {});

  const VW = window.innerWidth;
  const VH = window.innerHeight;
  const DOC_W = document.documentElement.clientWidth;
  const IS_SP = VW < 768;
  const IS_PC = VW >= 1024;

  // ---------------------------------------------------------------------------
  // 文字種
  // ---------------------------------------------------------------------------
  const RE_JA = /[぀-ヿ㐀-鿿豈-﫿ｦ-ﾟ]/;
  const RE_KATA = /[ァ-ヺー]/;
  const RE_LATIN_WORD = /[A-Za-z0-9]/;
  const RE_EMOJI = /\p{Extended_Pictographic}/u;
  const RE_FULLWIDTH_ALNUM = /[０-９Ａ-Ｚａ-ｚ]/;
  const LINE_HEAD_NG = /^[、。，．）」』】〕〉》！？・ーぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ]/;
  const LINE_END_NG = /[（「『【〔〈《]$/;
  const UNIT_HEAD = /^(円|分|秒|時間|日|か月|ヶ月|ヵ月|月|年|%|％|社|件|名|人|回|倍|万|億|km|kg|cm|mm|m|g|歳|台|店|校|拠点|ページ)/;

  // ---------------------------------------------------------------------------
  // 汎用
  // ---------------------------------------------------------------------------
  const cs = (el, pseudo) => getComputedStyle(el, pseudo || null);
  const px = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
  const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
  const trunc = (s, n = 40) => { s = (s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };

  function selectorOf(el) {
    if (!el || el.nodeType !== 1) return '';
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) { parts.unshift(part + '#' + cur.id); break; }
      const cls = Array.from(cur.classList).filter((c) => !/^(is-|has-|js-)/.test(c)).slice(0, 2);
      if (cls.length) part += '.' + cls.join('.');
      parts.unshift(part);
      if (cur.tagName === 'BODY') break;
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  function opacityChain(el) {
    let o = 1;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) o *= px(cs(cur).opacity || 1);
    return o;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = cs(el);
    if (s.visibility === 'hidden' || s.display === 'none' || s.contentVisibility === 'hidden') return false;
    if (s.clip === 'rect(0px, 0px, 0px, 0px)' || s.clipPath === 'inset(50%)') return false;
    if (opacityChain(el) < 0.05) return false;
    return true;
  }

  function ownText(el) {
    let t = '';
    for (const n of el.childNodes) if (n.nodeType === 3) t += n.nodeValue;
    return t.replace(/\s+/g, ' ').trim();
  }

  function fullText(el) { return (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim(); }

  const allElements = Array.from(document.body ? document.body.querySelectorAll('*') : []);
  const visibleElements = allElements.filter((el) => !['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK'].includes(el.tagName) && !el.closest('svg') && isVisible(el));
  const textElements = visibleElements.filter((el) => ownText(el).length > 0);
  const photos = visibleElements.filter((el) => el.tagName === 'IMG' && el.getBoundingClientRect().width >= 200);

  // ---------------------------------------------------------------------------
  // 色（canvas で任意の色表記を sRGB に正規化する）
  // ---------------------------------------------------------------------------
  const colorCanvas = document.createElement('canvas');
  colorCanvas.width = colorCanvas.height = 1;
  const cctx = colorCanvas.getContext('2d', { willReadFrequently: true });
  const colorCache = new Map();
  function parseColor(str) {
    if (!str) return null;
    if (colorCache.has(str)) return colorCache.get(str);
    let out = null;
    if (str === 'transparent') out = { r: 0, g: 0, b: 0, a: 0 };
    else {
      cctx.clearRect(0, 0, 1, 1);
      cctx.fillStyle = '#000';
      cctx.fillStyle = str;
      cctx.fillRect(0, 0, 1, 1);
      const d = cctx.getImageData(0, 0, 1, 1).data;
      const a = d[3] / 255;
      out = a === 0 ? { r: 0, g: 0, b: 0, a: 0 } : { r: d[0] / a, g: d[1] / a, b: d[2] / a, a };
    }
    colorCache.set(str, out);
    return out;
  }
  const blend = (top, bottom) => {
    const a = top.a + bottom.a * (1 - top.a);
    if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
      g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
      b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
      a,
    };
  };
  function luminance(c) {
    const f = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  }
  const contrast = (a, b) => { const l1 = luminance(a), l2 = luminance(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  const hex = (c) => '#' + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  function saturation(c) {
    const r = c.r / 255, g = c.g / 255, b = c.b / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    if (max === min) return 0;
    const l = (max + min) / 2;
    return l > 0.5 ? (max - min) / (2 - max - min) : (max - min) / (max + min);
  }

  /** 要素の背後の実効背景色。画像・グラデーションに当たったら image:true を返す */
  function effectiveBg(el) {
    const layers = [];
    let image = false;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const s = cs(cur);
      const bg = parseColor(s.backgroundColor);
      if (bg && bg.a > 0) layers.push(bg);
      if (s.backgroundImage && s.backgroundImage !== 'none') { image = true; break; }
      if (bg && bg.a >= 0.999) break;
    }
    let c = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) c = blend(layers[i], c);
    // 写真の上に絶対配置された文字（構図Cなど）は背景色だけでは判定できない
    if (!image) {
      for (let cur = el; cur && cur.nodeType === 1 && cur !== document.body; cur = cur.parentElement) {
        const sib = cur.parentElement ? Array.from(cur.parentElement.children) : [];
        if (cs(cur).position === 'absolute' || sib.some((s) => s !== cur && /^(IMG|PICTURE|VIDEO|FIGURE)$/.test(s.tagName) && cs(s).position === 'absolute')) {
          if (sib.some((s) => s !== cur && (s.matches('img,picture,video,figure') || s.querySelector('img,picture,video')))) { image = true; break; }
        }
      }
    }
    return { color: c, image };
  }

  // ---------------------------------------------------------------------------
  // 指摘の蓄積
  // ---------------------------------------------------------------------------
  const AXES = {
    structure: '構造・構図',
    color: '配色・トーン',
    components: '部品・細部',
    typography: '日本語タイポグラフィ',
    linebreak: '改行・レスポンシブ',
    a11y: 'アクセシビリティ',
    interaction: '導線・操作',
    forms: 'フォーム',
    trust: '信頼・表示',
    performance: '表示性能',
  };
  const findings = [];
  function add(axis, id, severity, message, samples, extra) {
    const list = (samples || []).filter(Boolean);
    findings.push(Object.assign({
      axis, id, severity, message,
      count: list.length || (extra && extra.count) || 1,
      samples: list.slice(0, OPT.maxSamples).map((s) => (s.nodeType === 1 ? { selector: selectorOf(s), text: trunc(fullText(s)) } : s)),
    }, extra || {}));
  }
  const metrics = {};

  // ---------------------------------------------------------------------------
  // 0. ページ種別の推定（本文の語から）
  // ---------------------------------------------------------------------------
  const bodyText = (document.body ? document.body.innerText : '').slice(0, 60000);
  const pageType = (() => {
    const has = (re) => re.test(bodyText);
    if (has(/診療|クリニック|医院|歯科|患者/)) return 'medical';
    if (has(/法律事務所|弁護士|税理士|司法書士|行政書士|社会保険労務士|社労士/)) return 'professional';
    if (has(/カートに入れる|カートを見る|購入手続き|今すぐ購入|購入する/)) return 'ec';
    if (has(/無料トライアル|資料請求|導入事例|料金プラン|ダッシュボード|API/)) return 'saas';
    if (has(/予約|営業時間|定休日|アクセス/)) return 'local';
    return 'corporate';
  })();
  metrics.pageType = pageType;

  // ---------------------------------------------------------------------------
  // 1. セクションの抽出と面の温度
  // ---------------------------------------------------------------------------
  function isFullWidth(el) { const r = el.getBoundingClientRect(); return r.width >= DOC_W * 0.9; }
  function sectionList() {
    const out = [];
    const expand = (el, depth) => {
      const kids = Array.from(el.children).filter((k) => isVisible(k) && isFullWidth(k) && k.getBoundingClientRect().height >= 40);
      if (depth < 6 && (kids.length === 1 || el.tagName === 'BODY' || el.tagName === 'MAIN')) {
        if (kids.length === 1 && !/^(SECTION|HEADER|FOOTER|ASIDE)$/.test(kids[0].tagName)) return expand(kids[0], depth + 1);
      }
      for (const k of kids) {
        const grand = Array.from(k.children).filter((g) => isVisible(g) && isFullWidth(g) && g.getBoundingClientRect().height >= 40);
        if ((k.tagName === 'MAIN' || (k.tagName === 'DIV' && grand.length >= 3)) && depth < 6) expand(k, depth + 1);
        else out.push(k);
      }
    };
    if (document.body) expand(document.body, 0);
    return out.filter((el) => el.getBoundingClientRect().height >= 80);
  }
  const sections = sectionList();
  const isFooter = (el) => el.tagName === 'FOOTER' || el.getAttribute('role') === 'contentinfo' || !!el.querySelector(':scope > footer');
  const isSiteHeader = (el, i) => i === 0 && (el.tagName === 'HEADER' || /fixed|sticky/.test(cs(el).position)) && el.getBoundingClientRect().height < 160;

  const sectionInfo = sections.map((el, i) => {
    const bg = effectiveBg(el);
    const L = luminance(bg.color);
    const r = el.getBoundingClientRect();
    const media = Array.from(el.querySelectorAll('img,picture,video,canvas')).filter(isVisible)
      .reduce((a, m) => { const mr = m.getBoundingClientRect(); return a + mr.width * mr.height; }, 0);
    const bigNum = Array.from(el.querySelectorAll('*')).some((n) => /\d/.test(ownText(n)) && px(cs(n).fontSize) >= 40);
    const bigMedia = Array.from(el.querySelectorAll('img,video,canvas')).some((m) => { const mr = m.getBoundingClientRect(); return isVisible(m) && mr.width >= r.width * 0.4 && mr.height >= Math.min(280, VH * 0.3); });
    const mediaShare = media / Math.max(1, r.width * r.height);
    return {
      el, index: i, tag: el.tagName.toLowerCase(), selector: selectorOf(el),
      height: Math.round(r.height), bg: hex(bg.color), bgImage: bg.image, L,
      tone: bg.image || mediaShare > 0.5 ? 'image' : L < 0.12 ? 'ink' : 'light',
      footer: isFooter(el), header: isSiteHeader(el, i),
      showy: bg.image || L < 0.12 || mediaShare > 0.2 || bigMedia || bigNum,
    };
  });
  const bodySections = sectionInfo.filter((s) => !s.footer && !s.header);
  const inkSections = bodySections.filter((s) => s.tone === 'ink');
  metrics.sections = sectionInfo.map(({ el, ...rest }) => ({ ...rest, L: round(rest.L, 3) }));
  metrics.surface = {
    total: bodySections.length,
    ink: inkSections.length,
    inkShare: round(inkSections.reduce((a, s) => a + s.height, 0) / Math.max(1, bodySections.reduce((a, s) => a + s.height, 0)), 2),
    distinctBg: new Set(bodySections.map((s) => s.bg)).size,
  };

  let maxLightRun = 0, run = 0, maxReadRun = 0, readRun = 0;
  for (const s of bodySections) {
    run = s.tone === 'light' ? run + 1 : 0; maxLightRun = Math.max(maxLightRun, run);
    readRun = s.showy ? 0 : readRun + 1; maxReadRun = Math.max(maxReadRun, readRun);
  }
  metrics.surface.maxLightRun = maxLightRun;
  metrics.surface.maxReadRun = maxReadRun;

  // 極小明度差の切り替え（白と #f9f9f9 など）
  const nearSameBg = [];
  for (let i = 1; i < bodySections.length; i++) {
    const a = bodySections[i - 1], b = bodySections[i];
    if (a.tone === 'light' && b.tone === 'light' && a.bg !== b.bg && Math.abs(a.L - b.L) < 0.03) nearSameBg.push({ selector: b.selector, text: `${a.bg} → ${b.bg}` });
  }

  if (bodySections.length >= 4) {
    if (inkSections.length === 0) add('color', 'no-ink-surface', 'warn', '濃色面が0か所。白と淡色だけでページが平坦に見える（フッター以外に1〜2か所）', [], { count: 0 });
    if (inkSections.length >= 4) add('color', 'too-many-ink', 'warn', `濃色面がフッター以外に${inkSections.length}か所。重く見える（原則1〜2か所、写真なし長尺は3か所まで）`, inkSections.map((s) => ({ selector: s.selector, text: s.bg })));
    if (maxLightRun >= 4 && photos.length < 2) add('structure', 'light-run', 'warn', `淡色セクションが${maxLightRun}つ連続している（4つ以上続けない）`, []);
    if (maxReadRun >= 3) add('structure', 'read-run', 'warn', `写真・大きな数値・濃色面のない「読ませる面」が${maxReadRun}回連続している`, []);
    if (nearSameBg.length) add('color', 'near-same-bg', 'info', '明度差3%未満の背景切り替えがある（面の切り替えとして効いていない）', nearSameBg);
  }

  // ---------------------------------------------------------------------------
  // 2. 見出し・テンプレの兆候
  // ---------------------------------------------------------------------------
  const headings = visibleElements.filter((el) => /^H[1-6]$/.test(el.tagName));
  const h2s = headings.filter((h) => h.tagName === 'H2');

  function isCentered(el) {
    const s = cs(el);
    if (s.textAlign === 'center') return true;
    const r = el.getBoundingClientRect();
    const p = el.parentElement ? el.parentElement.getBoundingClientRect() : null;
    return !!p && r.width < p.width * 0.8 && Math.abs((r.left + r.right) / 2 - (p.left + p.right) / 2) < 4 && cs(el.parentElement).textAlign === 'center';
  }
  function eyebrowOf(h) {
    const cands = [];
    let prev = h.previousElementSibling;
    if (prev) cands.push(prev);
    if (h.parentElement && h.parentElement.firstElementChild !== h) cands.push(h.parentElement.firstElementChild);
    for (const c of cands) {
      if (!c || !isVisible(c)) continue;
      const t = fullText(c);
      const s = cs(c);
      if (!t || t.length > 32) continue;
      const small = px(s.fontSize) <= 14;
      const latinUpper = /^[A-Z0-9 &'’.\-—/·•|]+$/.test(t) || s.textTransform === 'uppercase';
      const tracked = px(s.letterSpacing) / Math.max(1, px(s.fontSize)) >= 0.08;
      const pill = px(s.borderTopLeftRadius) >= c.getBoundingClientRect().height / 2 - 1 && (parseColor(s.backgroundColor)?.a > 0 || px(s.borderTopWidth) > 0);
      if (small && (latinUpper || tracked || pill)) return c;
    }
    return null;
  }
  const centeredH2 = h2s.filter(isCentered);
  const eyebrows = h2s.map(eyebrowOf).filter(Boolean);
  // 左揃えの極小インデックス（スキルが推奨する器）は数えず、中央揃えの見出しに付いたラベルだけを型の反復とみなす
  const centeredEyebrows = centeredH2.map(eyebrowOf).filter(Boolean);
  metrics.headings = { h2: h2s.length, centeredH2: centeredH2.length, eyebrows: eyebrows.length, centeredEyebrows: centeredEyebrows.length };

  // カード
  function isCard(el) {
    if (/^(BODY|HTML|MAIN|SECTION|HEADER|FOOTER|NAV|BUTTON|A|INPUT|IMG|LI)$/.test(el.tagName) && el.tagName !== 'LI' && el.tagName !== 'A') return false;
    const r = el.getBoundingClientRect();
    if (r.width > VW * 0.62 || r.width < 140 || r.height < 100) return false;
    const s = cs(el);
    const radius = px(s.borderTopLeftRadius);
    const border = px(s.borderTopWidth) > 0 && (parseColor(s.borderTopColor)?.a || 0) > 0.05;
    const shadow = s.boxShadow && s.boxShadow !== 'none';
    const bg = parseColor(s.backgroundColor);
    const parentBg = el.parentElement ? effectiveBg(el.parentElement).color : { r: 255, g: 255, b: 255, a: 1 };
    const filled = bg && bg.a > 0.5 && Math.abs(luminance(blend(bg, parentBg)) - luminance(parentBg)) > 0.01;
    const padded = px(s.paddingTop) >= 12 && px(s.paddingLeft) >= 12;
    const hasContent = !!el.querySelector('h2,h3,h4,p,strong') && fullText(el).length >= 8;
    return padded && hasContent && (border || shadow || filled) && (radius >= 6 || shadow);
  }
  const cards = visibleElements.filter(isCard).filter((el, _, arr) => !arr.some((o) => o !== el && o.contains(el)));
  metrics.cards = cards.length;

  // 均等カラムの反復（3〜4個の同形の兄弟が1行に並ぶ）
  const equalGrids = [];
  for (const parent of new Set(visibleElements.map((e) => e.parentElement).filter(Boolean))) {
    const kids = Array.from(parent.children).filter(isVisible);
    if (kids.length < 3 || kids.length > 8) continue;
    const rects = kids.map((k) => k.getBoundingClientRect());
    const firstRow = rects.filter((r) => Math.abs(r.top - rects[0].top) < 4);
    if (firstRow.length < 3 || firstRow.length > 4) continue;
    const w0 = firstRow[0].width;
    if (w0 < 160 || !firstRow.every((r) => Math.abs(r.width - w0) < 3)) continue;
    const sig = (k) => k.tagName + ':' + Array.from(k.children).map((c) => c.tagName).join(',');
    if (!kids.every((k) => sig(k) === sig(kids[0]))) continue;
    if (!kids.some((k) => cards.includes(k) || isCard(k))) continue;
    equalGrids.push(parent);
  }
  metrics.equalGrids = equalGrids.length;

  // アイコンボックス
  const iconBoxes = visibleElements.filter((el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 28 || r.width > 80 || Math.abs(r.width - r.height) > 3) return false;
    const s = cs(el);
    const bg = parseColor(s.backgroundColor);
    if (!bg || bg.a < 0.05) return false;
    if (px(s.borderTopLeftRadius) < 6) return false;
    const t = ownText(el);
    return !!el.querySelector('svg,img,i') || (t.length <= 2 && RE_EMOJI.test(t)) || (t.length === 1 && el.closest('li,article,blockquote,figure,div'));
  });
  metrics.iconBoxes = iconBoxes.length;

  // ピル・ドット付きピル
  function hasDot(el) {
    const isDot = (w, h, s) => w > 0 && w <= 12 && Math.abs(w - h) <= 1 && px(s.borderTopLeftRadius) >= w / 2 - 0.5 && (parseColor(s.backgroundColor)?.a || 0) > 0.2;
    for (const p of ['::before', '::after']) {
      const s = cs(el, p);
      if (s.content && s.content !== 'none' && isDot(px(s.width), px(s.height), s)) return true;
    }
    return Array.from(el.children).some((c) => { const r = c.getBoundingClientRect(); return isDot(r.width, r.height, cs(c)); });
  }
  const pills = visibleElements.filter((el) => {
    const r = el.getBoundingClientRect();
    if (r.height > 40 || r.height < 14 || r.width > 360) return false;
    if (el.matches('a,button,input,select')) return false;
    const s = cs(el);
    if (px(s.borderTopLeftRadius) < r.height / 2 - 1) return false;
    const filled = (parseColor(s.backgroundColor)?.a || 0) > 0.05 || px(s.borderTopWidth) > 0;
    const t = fullText(el);
    return filled && t.length > 0 && t.length <= 24;
  });
  const dotPills = pills.filter(hasDot);
  metrics.pills = pills.length;
  metrics.dotPills = dotPills.length;

  // ファーストビュー
  const fvMedia = visibleElements.filter((el) => {
    const r = el.getBoundingClientRect();
    if (r.bottom <= 0 || r.top >= VH) return false;
    if (/^(IMG|VIDEO|CANVAS|PICTURE)$/.test(el.tagName)) return true;
    if (el.tagName === 'svg' && r.width > 200) return true;
    const bi = cs(el).backgroundImage;
    return bi && /url\(/.test(bi) && r.width > 200;
  });
  // 重なりを除いた概算面積（8px グリッドで塗りつぶし）
  const fvShare = (() => {
    const cell = 8, cols = Math.ceil(VW / cell), rows = Math.ceil(VH / cell);
    const grid = new Uint8Array(cols * rows);
    for (const el of fvMedia) {
      const r = el.getBoundingClientRect();
      const x0 = Math.max(0, Math.floor(r.left / cell)), x1 = Math.min(cols, Math.ceil(r.right / cell));
      const y0 = Math.max(0, Math.floor(r.top / cell)), y1 = Math.min(rows, Math.ceil(r.bottom / cell));
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) grid[y * cols + x] = 1;
    }
    return grid.reduce((a, v) => a + v, 0) / grid.length;
  })();
  metrics.firstView = { mediaShare: round(fvShare, 2) };

  const floatCards = visibleElements.filter((el) => {
    const s = cs(el);
    if (s.position !== 'absolute') return false;
    const r = el.getBoundingClientRect();
    if (r.top > VH * 1.2 || r.width > 360 || r.width < 60) return false;
    if (!fullText(el)) return false;
    const filled = (parseColor(s.backgroundColor)?.a || 0) > 0.5;
    if (!filled) return false;
    const host = el.parentElement;
    const img = host && (host.querySelector('img,picture,video') || (host.parentElement && host.parentElement.querySelector('img,picture,video')));
    if (!img) return false;
    const ir = img.getBoundingClientRect();
    const ox = Math.max(0, Math.min(r.right, ir.right) - Math.max(r.left, ir.left));
    const oy = Math.max(0, Math.min(r.bottom, ir.bottom) - Math.max(r.top, ir.top));
    return ox * oy > r.width * r.height * 0.2;
  });
  metrics.floatCards = floatCards.length;

  // 角丸と影
  const radiusSet = new Map();
  let photoRoundCount = 0;
  for (const el of visibleElements) {
    const s = cs(el);
    const rad = px(s.borderTopLeftRadius);
    if (rad <= 0) continue;
    const r = el.getBoundingClientRect();
    const decorated = el.tagName === 'IMG' || (parseColor(s.backgroundColor)?.a || 0) > 0.05 || px(s.borderTopWidth) > 0 || s.boxShadow !== 'none';
    if (!decorated) continue;
    if (rad >= Math.min(r.width, r.height) / 2 - 1) continue; // ピル・円は別扱い
    const key = Math.round(rad);
    radiusSet.set(key, (radiusSet.get(key) || 0) + 1);
  }
  for (const img of photos) {
    let rad = px(cs(img).borderTopLeftRadius);
    for (let p = img.parentElement, i = 0; p && i < 2 && rad === 0; p = p.parentElement, i++) if (cs(p).overflow !== 'visible') rad = px(cs(p).borderTopLeftRadius);
    if (rad >= 12) photoRoundCount++;
  }
  const radiusKinds = Array.from(radiusSet.entries()).filter(([, n]) => n >= 2).map(([k]) => k).sort((a, b) => a - b);
  const shadowed = visibleElements.filter((el) => cs(el).boxShadow !== 'none');
  const glow = shadowed.filter((el) => {
    const m = cs(el).boxShadow.match(/(rgba?\([^)]+\)|oklch\([^)]+\)|#[0-9a-f]{3,8})[^,]*?(-?[\d.]+px)\s+(-?[\d.]+px)\s+([\d.]+px)/i);
    if (!m) return false;
    const c = parseColor(m[1]);
    return c && saturation(c) > 0.35 && px(m[4]) >= 20 && c.a > 0.15;
  });
  metrics.radius = { kinds: radiusKinds, photoRound12plus: photoRoundCount };
  metrics.shadows = { count: shadowed.length, glow: glow.length };

  // グラデーション・ガラス・絵文字
  const gradientText = visibleElements.filter((el) => /text/.test(cs(el).backgroundClip || cs(el).webkitBackgroundClip || '') && /gradient/.test(cs(el).backgroundImage));
  const gradients = visibleElements.filter((el) => /gradient/.test(cs(el).backgroundImage));
  const glass = visibleElements.filter((el) => { const b = cs(el).backdropFilter || cs(el).webkitBackdropFilter; return b && b !== 'none'; });
  const emojiEls = textElements.filter((el) => RE_EMOJI.test(ownText(el).replace(/[©®™]/g, '')));
  metrics.decoration = { gradients: gradients.length, gradientText: gradientText.length, glass: glass.length, emoji: emojiEls.length };

  // 一律のスクロール出現アニメーション
  const revealEls = allElements.filter((el) => el.hasAttribute('data-aos') || el.hasAttribute('data-sal') || el.hasAttribute('data-scroll') || /(^|[\s_-])(fade|reveal|js-inview|inview|scroll-anim|animate__)/i.test(el.className && el.className.baseVal === undefined ? el.className : ''));
  metrics.decoration.reveal = revealEls.length;
  if (revealEls.length >= 6) add('components', 'uniform-reveal', 'info', `スクロールで出現するアニメーションが${revealEls.length}要素（全セクション一律のフェードインは定型。残すなら1種類・0.3〜0.5秒・reduced-motion 対応）`, revealEls);
  // 入れ子カードと左縁ストライプ
  const nestedCards = cards.length ? visibleElements.filter((el) => el !== document.body && isCard(el) && cards.some((c) => c !== el && c.contains(el))) : [];
  if (nestedCards.length) add('components', 'nested-card', 'info', `カードの中にカードがある（${nestedCards.length}個。枠の二重化）`, nestedCards);
  const stripes = visibleElements.filter((el) => { const s = cs(el); const c = parseColor(s.borderLeftColor); return px(s.borderLeftWidth) >= 3 && px(s.borderTopWidth) === 0 && px(s.borderRightWidth) === 0 && c && c.a > 0.5 && saturation(c) > 0.25 && el.getBoundingClientRect().height >= 40; });
  if (stripes.length >= 3) add('components', 'left-stripe', 'info', `色付きの左縁ストライプが${stripes.length}個（強調の定型。見出しサイズや面の切り替えで区別する）`, stripes);

  // 余白の均一さ（セクションの上下 padding）
  const padValues = bodySections.map((s) => Math.round(px(cs(s.el).paddingTop) / 4) * 4).filter((v) => v > 0);
  const padKinds = new Set(padValues).size;
  metrics.spacing = { sectionPaddingKinds: padKinds, sectionPaddings: padValues };

  // 文字の色数（日本語テキストの色）
  const textColorSet = new Set();
  for (const el of textElements) if (RE_JA.test(ownText(el))) { const c = parseColor(cs(el).color); if (c) textColorSet.add(hex(c)); }
  metrics.textColors = textColorSet.size;

  // --- モダン系テンプレの兆候（6項目のうち自動判定できるもの） ---
  const tplSignals = [];
  if (centeredH2.length >= 3 && centeredEyebrows.length >= 3) tplSignals.push({ no: 1, name: 'セクション頭の型の反復', detail: `中央揃えH2 ${centeredH2.length}個、うち英字・ピルのラベル付き ${centeredEyebrows.length}個` });
  if (equalGrids.length >= 2) tplSignals.push({ no: 2, name: '均等カードの反復', detail: `均等カラムのカード群 ${equalGrids.length}か所` });
  if (iconBoxes.length >= 3) tplSignals.push({ no: 3, name: 'アイコンボックスの量産', detail: `${iconBoxes.length}個` });
  const heroTpl = [dotPills.some((p) => p.getBoundingClientRect().top < VH), floatCards.length > 0, photos.some((p) => p.getBoundingClientRect().top < VH && px(cs(p).borderTopLeftRadius) >= 12)].filter(Boolean).length;
  if (heroTpl >= 2) tplSignals.push({ no: 4, name: 'ヒーローのテンプレ構図', detail: `ドット付きピル・浮きカード・角丸写真のうち${heroTpl}つ` });
  const uniformRadius = radiusKinds.length === 1 && radiusKinds[0] >= 12;
  const uniformPad = padKinds <= 1 && bodySections.length >= 4;
  if ((uniformPad && (uniformRadius || (inkSections.length === 0 && fvShare < 0.3))) || (uniformRadius && inkSections.length === 0)) tplSignals.push({ no: 5, name: '均一な余白と角丸', detail: `セクション余白 ${padKinds}種、角丸 ${radiusKinds.join('/') || 'なし'}px` });
  // 兆候6（英語基準の日本語組版）は下のタイポ計測のあとで判定する
  metrics.templateSignals = tplSignals;

  if (centeredH2.length >= 3) add('structure', 'centered-heads', 'warn', `中央揃えのH2が${centeredH2.length}個（中央揃えは1〜2か所に絞る）`, centeredH2);
  if (centeredEyebrows.length >= 3) add('structure', 'eyebrow-labels', 'warn', `中央揃えの見出しの上に英字・ピルのラベルが${centeredEyebrows.length}個（見出しを左揃えにし、ラベルは極小インデックスに揃えるか削除候補）`, centeredEyebrows);
  if (equalGrids.length >= 2) add('structure', 'equal-grid-repeat', 'error', `均等カラムのカード群が${equalGrids.length}か所（ページ内1回まで）`, equalGrids);
  else if (equalGrids.length === 1 && cards.length >= 6) add('structure', 'card-heavy', 'info', `カード状の箱が${cards.length}個`, cards);
  if (iconBoxes.length >= 3) add('components', 'icon-boxes', 'error', `淡色の箱に入れたアイコンが${iconBoxes.length}個（量産型）`, iconBoxes);
  if (dotPills.length) add('components', 'dot-pill', 'error', 'ドット付きピルバッジがある（文言は極小インデックスへ）', dotPills);
  const fvPills = pills.filter((p) => p.getBoundingClientRect().top < VH && p.getBoundingClientRect().bottom > 0);
  if (fvPills.length > 2) add('components', 'pills-fv', 'warn', `ファーストビューにピル型バッジが${fvPills.length}個（2個以内）`, fvPills);
  if (floatCards.length) add('components', 'float-card', 'error', '写真に浮かせた小カードがある（数値は数値帯、説明はキャプションへ）', floatCards);
  if (radiusKinds.length > 2) add('components', 'radius-kinds', 'warn', `角丸が${radiusKinds.length}種類（${radiusKinds.join(', ')}px）。ページ内2種類まで`, []);
  if (photoRoundCount) add('components', 'photo-radius', 'warn', `写真${photoRoundCount}枚に12px以上の角丸（写真は0〜4px）`, photos.filter((p) => px(cs(p).borderTopLeftRadius) >= 12));
  if (glow.length) add('color', 'glow-shadow', 'warn', '色付きで大きくぼかした発光の影がある', glow);
  if (gradientText.length) add('color', 'gradient-text', 'warn', 'グラデーション文字がある（単色に戻す）', gradientText);
  if (glass.length > 1) add('color', 'glass', 'info', `backdrop-filter のガラス効果が${glass.length}か所（意味のある1か所まで）`, glass);
  if (emojiEls.length) add('components', 'emoji', 'warn', `絵文字を含む要素が${emojiEls.length}個（装飾目的なら外す）`, emojiEls);
  if (textColorSet.size === 1 && textElements.length > 20) add('color', 'one-text-color', 'warn', '日本語テキストの色が1種類だけ（主・本文・補助の濃度差がない）', []);
  if (IS_PC && sectionInfo.length && fvShare < 0.3) add('structure', 'fv-media-small', 'warn', `ファーストビューの写真・画面の面積が${Math.round(fvShare * 100)}%（30%未満は「小さな箱」）`, []);
  const footerNode = sectionInfo.find((s) => s.footer)?.el || Array.from(document.querySelectorAll('footer,[role="contentinfo"]')).filter(isVisible).filter((f) => !f.closest('article,blockquote,figure,section > div')).pop();
  const footerEl = footerNode ? { el: footerNode, height: Math.round(footerNode.getBoundingClientRect().height) } : null;
  if (!footerEl) add('components', 'no-footer', 'info', 'フッター（footer / contentinfo）が見つからない', []);
  else if (footerEl.height < 120) add('components', 'thin-footer', 'warn', `フッターの高さが${footerEl.height}px（コピーライト1行だけのフッター）`, [footerEl.el]);

  // ---------------------------------------------------------------------------
  // 3. 日本語タイポグラフィ
  // ---------------------------------------------------------------------------
  const lang = (document.documentElement.getAttribute('lang') || '').toLowerCase();
  metrics.lang = lang;
  if (!lang) add('a11y', 'no-lang', 'error', '<html> に lang 属性がない（読み上げと word-break: auto-phrase が日本語として動かない）', []);
  else if (!lang.startsWith('ja') && RE_JA.test(bodyText.slice(0, 2000))) add('typography', 'lang-mismatch', 'error', `日本語ページなのに lang="${lang}"（日本語の改行・字形・読み上げが崩れる）`, []);

  const jaText = textElements.filter((el) => RE_JA.test(ownText(el)));
  const lhRatio = (el) => { const s = cs(el); const fs = px(s.fontSize); return s.lineHeight === 'normal' ? null : px(s.lineHeight) / fs; };
  const lineCount = (el) => { const s = cs(el); const lh = s.lineHeight === 'normal' ? px(s.fontSize) * 1.3 : px(s.lineHeight); return Math.max(1, Math.round((el.getBoundingClientRect().height - px(s.paddingTop) - px(s.paddingBottom)) / lh)); };
  // 見出し扱い: H1〜H4、または24px以上で短い（60字以下・3行以下）文字列。大きな引用文などの長文は除く
  const isHeadingLike = (el) => /^H[1-4]$/.test(el.tagName) || (px(cs(el).fontSize) >= 24 && fullText(el).length <= 60 && lineCount(el) <= 3);
  const isBodyLike = (el) => /^(P|LI|DD|TD|BLOCKQUOTE|FIGCAPTION|SUMMARY|DT|TH|SPAN|DIV|A|LABEL)$/.test(el.tagName) && px(cs(el).fontSize) < 20 && ownText(el).length >= 30;

  const tightHeadings = [], loose = [], tightBody = [], tightLong = [], negTracking = [], paltLong = [], noPaltHeads = [], normalLH = [];
  for (const el of jaText) {
    const s = cs(el);
    const fs = px(s.fontSize);
    const ratio = lhRatio(el);
    const ls = s.letterSpacing === 'normal' ? 0 : px(s.letterSpacing) / fs;
    const lines = lineCount(el);
    if (isHeadingLike(el)) {
      if (ratio === null) normalLH.push(el);
      else if (ratio < 1.3 && lines >= 2) tightHeadings.push(Object.assign(el, {}));
      else if (ratio > 1.8 && lines >= 2) loose.push(el);
      if (ls < -0.005) negTracking.push(el);
      if (!/palt|halt/.test(s.fontFeatureSettings) && /[、。「」（）]/.test(fullText(el))) noPaltHeads.push(el);
    } else if (isBodyLike(el)) {
      const cplNow = (el.getBoundingClientRect().width - px(s.paddingLeft) - px(s.paddingRight)) / (fs + (s.letterSpacing === 'normal' ? 0 : px(s.letterSpacing)));
      if (ratio !== null && ratio < 1.5 && lines >= 2) tightBody.push(el);
      else if (ratio !== null && ratio < 1.7 && lines >= 2 && cplNow >= 30) tightLong.push(Object.assign(el, {}));
      if (ratio === null && lines >= 2) normalLH.push(el);
      if (ls < -0.01) negTracking.push(el);
      if (IS_PC && /palt/.test(s.fontFeatureSettings) && lines >= 3) paltLong.push(el); // 行数は PC 幅で数える（typography-ja.md 1章）
    }
  }
  if (tightHeadings.length) add('typography', 'heading-line-height', 'error', '2行以上の日本語見出しの行間が1.3未満（目安 H1 1.35〜1.5 / H2 1.4〜1.55）', tightHeadings.map((el) => ({ selector: selectorOf(el), text: trunc(fullText(el)), value: round(lhRatio(el)) })));
  if (tightBody.length) add('typography', 'body-line-height', 'error', '日本語の本文の行間が1.5未満（WCAG 1.4.12 の基準値・デジタル庁デザインシステムの最低値を下回る）', tightBody.map((el) => ({ selector: selectorOf(el), text: trunc(fullText(el)), value: round(lhRatio(el)) })));
  if (tightLong.length) add('typography', 'body-line-height-long', 'warn', '1行30字以上の本文の行間が1.7未満（行長が長いほど行間を広げる。35字超は1.8〜2.0が目安）', tightLong.map((el) => ({ selector: selectorOf(el), text: trunc(fullText(el)), value: round(lhRatio(el)) })));
  if (normalLH.length) add('typography', 'line-height-normal', 'warn', 'line-height が normal のまま（フォント依存で詰まりやすい）', normalLH);
  if (loose.length) add('typography', 'heading-too-loose', 'info', '見出しの行間が1.8超（行同士が離れてまとまりが崩れる）', loose);
  if (negTracking.length) add('typography', 'negative-tracking', 'warn', '日本語に負の字間（英語見出し向けの詰め）が残っている', negTracking.map((el) => ({ selector: selectorOf(el), text: trunc(fullText(el)), value: cs(el).letterSpacing })));
  if (paltLong.length) add('typography', 'palt-long-text', 'warn', '3行以上の文章に palt が掛かっている（長文は字間のリズムが崩れる）', paltLong);

  // 読点・括弧の実幅を測る（palt が書体で効いていないケースも拾う）
  const wideComma = [];
  for (const el of jaText.filter((e) => isHeadingLike(e) && px(cs(e).fontSize) >= 20 && lineCount(e) <= 2)) {
    const fs = px(cs(el).fontSize);
    for (const n of el.childNodes) {
      if (n.nodeType !== 3) continue;
      const v = n.nodeValue;
      for (let i = 0; i < v.length - 1; i++) {
        if (!'、。」）'.includes(v[i])) continue;
        const rg = document.createRange();
        rg.setStart(n, i); rg.setEnd(n, i + 1);
        const rect = rg.getBoundingClientRect();
        rg.setStart(n, i + 1); rg.setEnd(n, i + 2);
        const next = rg.getBoundingClientRect();
        if (rect.width >= fs * 0.85 && Math.abs(next.top - rect.top) < fs * 0.5) { wideComma.push({ selector: selectorOf(el), text: trunc(fullText(el)), value: `「${v[i]}」の幅 ${round(rect.width / fs)}em` }); break; }
      }
    }
  }
  metrics.wideCommaHeadings = wideComma.length;
  if (wideComma.length) add('typography', 'punctuation-gap', 'warn', '見出しの読点・括弧が全角幅のまま（後ろに半角スペースのような空きが見える）', wideComma);
  else if (noPaltHeads.length) add('typography', 'no-palt', 'info', '約物を含む見出しに palt が無い（実幅は許容範囲）', noPaltHeads);

  // 文字サイズ
  const sizeHist = new Map();
  let totalChars = 0;
  for (const el of jaText) {
    const n = ownText(el).length;
    const fs = Math.round(px(cs(el).fontSize));
    sizeHist.set(fs, (sizeHist.get(fs) || 0) + n);
    totalChars += n;
  }
  const sizes = Array.from(sizeHist.keys()).sort((a, b) => a - b);
  const bodySize = Array.from(sizeHist.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] || 16;
  const midShare = Array.from(sizeHist.entries()).filter(([s]) => s >= 18 && s <= 24).reduce((a, [, n]) => a + n, 0) / Math.max(1, totalChars);
  const maxH2 = Math.max(0, ...h2s.map((h) => px(cs(h).fontSize)));
  const tinyJa = jaText.filter((el) => px(cs(el).fontSize) < 12);
  const smallBody = jaText.filter((el) => isBodyLike(el) && px(cs(el).fontSize) < 14 && px(cs(el).fontSize) >= 12 && !el.closest('footer,small,figcaption,[role="contentinfo"]'));
  metrics.typeScale = { bodySize, sizes, distinct: sizes.length, midShare: round(midShare), h2ToBody: round(maxH2 / bodySize) };
  if (tinyJa.length) add('typography', 'tiny-ja', 'error', '12px未満の日本語テキストがある（画数の多い漢字が潰れる）', tinyJa.map((el) => ({ selector: selectorOf(el), text: trunc(fullText(el)), value: cs(el).fontSize })));
  if (smallBody.length) add('typography', 'small-body', 'warn', '30字以上の日本語の文章が14px未満（本文は16px基準、スマホでも15px以上）', smallBody.map((el) => ({ selector: selectorOf(el), text: trunc(fullText(el)), value: cs(el).fontSize })));
  if (sizes.length > 10) add('typography', 'too-many-sizes', 'info', `日本語テキストの文字サイズが${sizes.length}種類（3段スケールに整理する余地）`, [], { value: sizes });
  if (maxH2 && maxH2 / bodySize < 1.6 && IS_PC) add('typography', 'weak-jump', 'warn', `H2と本文のサイズ比が${round(maxH2 / bodySize)}倍（PCは1.75倍以上が目安）`, []);
  if (midShare > 0.5) add('typography', 'mid-size-crowd', 'warn', `日本語の${Math.round(midShare * 100)}%が18〜24pxに集まっている（サイズの階層がない）`, []);

  // 行長（本文1行の文字数）
  const measureLong = [], measureShort = [];
  for (const el of jaText.filter(isBodyLike)) {
    if (lineCount(el) < 2 || el.closest('footer,[role="contentinfo"]')) continue;
    const s = cs(el);
    const fs = px(s.fontSize);
    const ls = s.letterSpacing === 'normal' ? 0 : px(s.letterSpacing);
    const w = el.getBoundingClientRect().width - px(s.paddingLeft) - px(s.paddingRight);
    const cpl = w / (fs + ls);
    if (cpl > 40) measureLong.push({ selector: selectorOf(el), text: trunc(fullText(el)), value: Math.round(cpl) + '字/行' });
    if (IS_PC && cpl < 15) measureShort.push({ selector: selectorOf(el), text: trunc(fullText(el)), value: Math.round(cpl) + '字/行' });
  }
  if (measureLong.length) add('typography', 'measure-long', 'warn', '本文の1行が40字を超える（目安25〜38字、max-width: 36〜38em）', measureLong);
  if (measureShort.length) add('typography', 'measure-short', 'info', 'PC幅で1行15字未満の段落（細すぎる段組み）', measureShort);

  // 中央揃えの長文
  const centeredLong = jaText.filter((el) => isBodyLike(el) && cs(el).textAlign === 'center' && lineCount(el) >= 3);
  if (centeredLong.length) add('typography', 'centered-long-text', 'warn', '3行以上の文章が中央揃え（行頭が揃わず読みにくい）', centeredLong);

  // フォント
  const families = new Set(jaText.map((el) => cs(el).fontFamily));
  const latinFirst = Array.from(families).filter((f) => /^\s*["']?(Inter|Roboto|Helvetica|Arial|Poppins|Montserrat|Open Sans|Lato|system-ui|-apple-system|Segoe UI)/i.test(f) && !/(Noto Sans JP|Noto Serif JP|Hiragino|ヒラギノ|Yu Gothic|YuGothic|游|Meiryo|メイリオ|BIZ UD|M PLUS|Zen |Sawarabi|Shippori|IBM Plex Sans JP|LINE Seed JP|Murecho)/i.test(f));
  metrics.fontFamilies = Array.from(families).slice(0, 6);
  if (latinFirst.length) add('typography', 'no-ja-font', 'warn', '日本語テキストのフォント指定に和文フォントが無い（OS任せで環境ごとに字形と字幅が変わる）', [], { value: latinFirst });
  const fullWidthAlnum = jaText.filter((el) => RE_FULLWIDTH_ALNUM.test(ownText(el)));
  if (fullWidthAlnum.length) add('typography', 'fullwidth-alnum', 'info', '全角英数字がある（半角化はコピー提案としてレポートへ）', fullWidthAlnum);

  // 和欧間のアキ（text-autospace は明示しないと効かない）
  const mixed = jaText.filter((el) => /[A-Za-z0-9]/.test(ownText(el)));
  const manualSpace = jaText.filter((el) => /[\u3040-\u30ff\u4e00-\u9fff] [A-Za-z0-9]|[A-Za-z0-9] [\u3040-\u30ff\u4e00-\u9fff]/.test(ownText(el)));
  const autospaceSupported = typeof CSS !== 'undefined' && CSS.supports && CSS.supports('text-autospace', 'normal');
  const autospaceOn = autospaceSupported && mixed.length && /normal|ideograph/.test(cs(mixed[0]).textAutospace || '');
  metrics.autospace = { supported: autospaceSupported, on: !!autospaceOn, mixedElements: mixed.length, manualSpaces: manualSpace.length };
  if (autospaceSupported && mixed.length >= 5 && !autospaceOn && !manualSpace.length) add('typography', 'no-text-autospace', 'info', '和文と英数字が混ざる要素が多いのに text-autospace が無効（:root に text-autospace: normal を明示すると和欧間に約1/8emのアキが入る）', [], { count: mixed.length });
  if (manualSpace.length >= 3 && manualSpace.length < mixed.length * 0.8) add('typography', 'mixed-manual-space', 'info', '和欧間の半角スペースが入っている箇所と入っていない箇所が混在（表記の統一はコピー提案へ）', manualSpace);

  // 数字揃え
  const numberish = textElements.filter((el) => /(\d{1,3}(,\d{3})+|\d+)\s*(円|%|％)|0\d{1,4}-\d{1,4}-\d{3,4}|\d{1,2}:\d{2}/.test(ownText(el)) && (el.closest('table,dl') || px(cs(el).fontSize) >= 28));
  const notTabular = numberish.filter((el) => !/tabular-nums/.test(cs(el).fontVariantNumeric) && !/tnum/.test(cs(el).fontFeatureSettings));
  if (notTabular.length >= 2) add('typography', 'no-tabular-nums', 'info', '料金・時刻・実績数値に tabular-nums が無い', notTabular);

  // ---------------------------------------------------------------------------
  // 4. 改行（行ボックスを実測する）
  // ---------------------------------------------------------------------------
  let budget = OPT.charBudget;
  function linesOf(el) {
    // 文字単位で矩形を取り、top でグループ化して行を復元する
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode: (n) => (n.nodeType === 1 ? (n.tagName === 'BR' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) : NodeFilter.FILTER_ACCEPT),
    });
    const fs = px(cs(el).fontSize);
    const lines = [];
    let cur = null;
    const rg = document.createRange();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === 1) { if (cur) cur.hard = true; continue; }
      const parentStyle = cs(n.parentElement);
      if (parentStyle.display === 'none' || parentStyle.visibility === 'hidden') continue;
      const v = n.nodeValue;
      for (let i = 0; i < v.length; i++) {
        if (budget-- <= 0) return null;
        const ch = v[i];
        if (/\s/.test(ch)) continue;
        rg.setStart(n, i); rg.setEnd(n, i + 1);
        const r = rg.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (!cur || Math.abs(r.top - cur.top) > fs * 0.6) {
          cur = { top: r.top, left: r.left, right: r.right, text: '', hard: false };
          lines.push(cur);
        }
        cur.text += ch;
        cur.left = Math.min(cur.left, r.left);
        cur.right = Math.max(cur.right, r.right);
      }
    }
    return lines;
  }
  const breakTargets = visibleElements.filter((el) => {
    if (!RE_JA.test(fullText(el))) return false;
    const d = cs(el).display;
    if (!/block|list-item|flex|grid|table-cell/.test(d) && !/^(SUMMARY|BUTTON|A)$/.test(el.tagName)) return false;
    // flex / grid の子が複数あると、子の並びを「行」と誤認するので対象外（テキストだけの flex は残す）
    if (/flex|grid/.test(d) && el.children.length >= 1 && Array.from(el.children).some((c) => /flex|grid|block/.test(cs(c).display) || ownText(el))) return false;
    if (Array.from(el.querySelectorAll('*')).some((c) => /^(block|flex|grid|list-item|table)/.test(cs(c).display) && isVisible(c))) return false;
    const len = fullText(el).length;
    return len >= 6 && len <= 400;
  });
  const orphanHead = [], orphanOther = [], kataSplit = [], latinSplit = [], unitSplit = [], kinsoku = [], earlyBreak = [];
  for (const el of breakTargets) {
    const lines = linesOf(el);
    if (!lines) break;
    if (lines.length < 2) continue;
    const s = cs(el);
    const fs = px(s.fontSize);
    const contentW = el.getBoundingClientRect().width - px(s.paddingLeft) - px(s.paddingRight);
    const head = isHeadingLike(el);
    const last = lines[lines.length - 1];
    const sample = { selector: selectorOf(el), text: trunc(fullText(el), 50), value: lines.map((l) => l.text).join(' / ') };
    if (last.text.length <= 2 && !lines[lines.length - 2].hard) (head ? orphanHead : orphanOther).push(sample);
    for (let i = 0; i < lines.length - 1; i++) {
      const a = lines[i].text, b = lines[i + 1].text;
      if (lines[i].hard) continue;
      // 語の分断は、見出し・ボタン・短い文（40字以下）だけで問う。本文でのカタカナ語の分割は日本語組版として許容される
      const shortText = head || fullText(el).length <= 40;
      if (shortText && RE_KATA.test(a.slice(-1)) && RE_KATA.test(b[0])) kataSplit.push(sample);
      if (shortText && RE_LATIN_WORD.test(a.slice(-1)) && RE_LATIN_WORD.test(b[0]) && !/\d/.test(a.slice(-1) + b[0])) latinSplit.push(sample);
      if (/\d$/.test(a) && UNIT_HEAD.test(b)) unitSplit.push(sample);
      if (/\d$/.test(a) && /^\d/.test(b)) unitSplit.push(sample);
      if (LINE_HEAD_NG.test(b) || LINE_END_NG.test(a)) kinsoku.push(sample);
      // 早すぎる改行: 短いキャッチ（H1/H2）と強制改行は除外
      // 読点・句点の直後、開き括弧の直前での改行は、意味の区切りでの改行として除外する
      const phraseBreak = /[、。，．！？]$/.test(a) || /^[（「『【〔［]/.test(b);
      if (!/^H[12]$/.test(el.tagName) && s.textAlign !== 'center' && contentW > fs * 8 && !phraseBreak) {
        const gap = contentW - (lines[i].right - lines[i].left);
        if (gap > contentW * 0.3 && i < lines.length - 1 && !lines[i].hard) earlyBreak.push(Object.assign({}, sample, { value: `${i + 1}行目の右に${Math.round((gap / contentW) * 100)}%の空き` }));
      }
    }
  }
  const uniq = (arr) => arr.filter((x, i) => arr.findIndex((y) => y.selector === x.selector && y.text === x.text) === i);
  metrics.linebreak = { analysed: breakTargets.length, budgetLeft: Math.max(0, budget) };
  if (orphanHead.length) add('linebreak', 'orphan-heading', 'error', `見出しの最終行が1〜2文字だけ（${VW}px）`, uniq(orphanHead));
  if (orphanOther.length) add('linebreak', 'orphan-text', 'warn', `文章・ボタンの最終行が1〜2文字だけ（${VW}px）`, uniq(orphanOther));
  if (kataSplit.length) add('linebreak', 'katakana-split', 'warn', 'カタカナ語が行をまたいで分断されている可能性', uniq(kataSplit));
  if (latinSplit.length) add('linebreak', 'latin-split', 'warn', '英単語が途中で折り返されている', uniq(latinSplit));
  if (unitSplit.length) add('linebreak', 'number-unit-split', 'warn', '数字と単位（または数字の途中）が泣き別れしている', uniq(unitSplit));
  if (kinsoku.length) add('linebreak', 'kinsoku', 'warn', '行頭に句読点・小書き仮名・長音、行末に開き括弧が来ている（line-break: strict を確認）', uniq(kinsoku));
  if (earlyBreak.length) add('linebreak', 'early-break', 'warn', '最終行以外で右端に3割以上の空きがある「早すぎる改行」', uniq(earlyBreak));

  // 横はみ出し
  const overflowX = document.documentElement.scrollWidth > VW + 1;
  metrics.overflowX = overflowX;
  if (overflowX) {
    const culprits = visibleElements.filter((el) => el.getBoundingClientRect().right > VW + 1 && cs(el).position !== 'fixed')
      .filter((el, _, arr) => !arr.some((o) => o !== el && el.contains(o))).slice(0, 5);
    add('linebreak', 'horizontal-overflow', 'error', `横スクロールが発生している（scrollWidth ${document.documentElement.scrollWidth}px > ${VW}px）`, culprits);
  }

  // 兆候6
  if (tightHeadings.length || negTracking.length || wideComma.length || orphanHead.length) {
    tplSignals.push({ no: 6, name: '英語基準の日本語組版', detail: [tightHeadings.length && '見出しの行間', negTracking.length && '負の字間', wideComma.length && '読点のアキ', orphanHead.length && '孤立文字'].filter(Boolean).join('・') });
  }

  // ---------------------------------------------------------------------------
  // 5. アクセシビリティ
  // ---------------------------------------------------------------------------
  const lowContrast = [], unknownContrast = [];
  for (const el of textElements) {
    const s = cs(el);
    const fg = parseColor(s.color);
    if (!fg) continue;
    const bg = effectiveBg(el);
    if (bg.image) { unknownContrast.push(el); continue; }
    const op = opacityChain(el);
    const fgEff = blend({ ...fg, a: fg.a * op }, bg.color);
    const ratio = contrast(fgEff, bg.color);
    const fs = px(s.fontSize);
    const large = fs >= 24 || (fs >= 18.66 && parseInt(s.fontWeight, 10) >= 700);
    const need = large ? 3 : 4.5;
    if (ratio < need) lowContrast.push({ selector: selectorOf(el), text: trunc(ownText(el)), value: `${round(ratio)}:1（必要 ${need}:1、${hex(fgEff)} / ${hex(bg.color)}）` });
  }
  metrics.contrast = { failing: lowContrast.length, onImage: unknownContrast.length };
  if (lowContrast.length) add('a11y', 'contrast', 'error', `文字のコントラスト不足が${lowContrast.length}件（WCAG 1.4.3）`, lowContrast);
  if (unknownContrast.length) add('a11y', 'contrast-on-image', 'info', `写真・グラデーションの上の文字が${unknownContrast.length}件（自動判定できないため目視で確認）`, unknownContrast);

  const imgs = Array.from(document.images);
  const noAlt = imgs.filter((i) => !i.hasAttribute('alt') && isVisible(i));
  if (noAlt.length) add('a11y', 'img-alt', 'error', `alt 属性のない画像が${noAlt.length}枚（装飾なら alt=""）`, noAlt.map((i) => ({ selector: selectorOf(i), text: (i.currentSrc || i.src).split('/').pop() })));

  const h1s = headings.filter((h) => h.tagName === 'H1');
  if (h1s.length !== 1) add('a11y', 'h1-count', 'warn', `H1 が${h1s.length}個（1個が基本）`, h1s);
  const skips = [];
  let prevLevel = 0;
  for (const h of Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6'))) {
    const lv = +h.tagName[1];
    if (prevLevel && lv > prevLevel + 1) skips.push({ selector: selectorOf(h), text: trunc(fullText(h)), value: `H${prevLevel} → H${lv}` });
    prevLevel = lv;
  }
  if (skips.length) add('a11y', 'heading-skip', 'warn', '見出しレベルが飛んでいる', skips);

  if (!document.querySelector('main,[role="main"]')) add('a11y', 'no-main', 'warn', '<main> ランドマークがない', []);
  if (!document.title.trim()) add('a11y', 'no-title', 'error', '<title> が空', []);

  const vp = document.querySelector('meta[name="viewport"]');
  if (!vp) add('linebreak', 'no-viewport', 'error', 'meta viewport がない（スマホで縮小表示になる）', []);
  else if (/user-scalable\s*=\s*(no|0)|maximum-scale\s*=\s*1(\.0)?\b/.test(vp.content)) add('a11y', 'zoom-disabled', 'error', 'ピンチズームを禁止している（WCAG 1.4.4）', [], { value: vp.content });

  function accName(el) {
    const al = el.getAttribute('aria-label');
    if (al && al.trim()) return al.trim();
    const lb = el.getAttribute('aria-labelledby');
    if (lb) return lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ').trim();
    if (el.labels && el.labels.length) return Array.from(el.labels).map((l) => l.textContent).join(' ').trim();
    if (el.tagName === 'IMG') return (el.getAttribute('alt') || '').trim();
    const t = (el.innerText || el.textContent || '').trim();
    if (t) return t;
    const img = el.querySelector('img[alt]');
    if (img && img.alt.trim()) return img.alt.trim();
    const svgTitle = el.querySelector('svg title');
    if (svgTitle) return svgTitle.textContent.trim();
    return (el.getAttribute('title') || '').trim();
  }
  const interactive = visibleElements.filter((el) => el.matches('a[href],button,input:not([type="hidden"]),select,textarea,summary,[role="button"],[role="link"],[tabindex]:not([tabindex="-1"])'));
  const nameless = interactive.filter((el) => !el.matches('input,select,textarea') && !accName(el));
  if (nameless.length) add('a11y', 'no-accessible-name', 'error', `名前のないリンク・ボタンが${nameless.length}個（アイコンだけのボタンに aria-label）`, nameless);

  const vagueLinks = interactive.filter((el) => el.matches('a') && /^(こちら|ここ|詳しくはこちら|詳細はこちら|もっと見る|続きを読む|click here|read more|more|詳細)$/i.test(accName(el)));
  if (vagueLinks.length >= 2) add('a11y', 'vague-link', 'info', `「こちら」「詳しくはこちら」だけのリンクが${vagueLinks.length}個（行き先が分かる文言をレポートで提案）`, vagueLinks);

  const iframesNoTitle = Array.from(document.querySelectorAll('iframe')).filter((f) => isVisible(f) && !(f.getAttribute('title') || '').trim());
  if (iframesNoTitle.length) add('a11y', 'iframe-title', 'warn', `title の無い iframe が${iframesNoTitle.length}個（地図・動画の埋め込みに名前を付ける）`, iframesNoTitle);
  const fakeHeadings = jaText.filter((el) => !/^H[1-6]$/.test(el.tagName) && !el.closest('h1,h2,h3,h4,h5,h6,button,a,label,summary,th,dt') && px(cs(el).fontSize) >= 22 && parseInt(cs(el).fontWeight, 10) >= 600 && fullText(el).length <= 40 && !el.getAttribute('role'));
  if (fakeHeadings.length >= 2) add('a11y', 'fake-heading', 'info', `見出しの見た目なのに見出しタグでない要素が${fakeHeadings.length}個（読み上げで構造が伝わらない）`, fakeHeadings);
  const stickyHeader = visibleElements.find((el) => /fixed|sticky/.test(cs(el).position) && el.getBoundingClientRect().top <= 1 && el.getBoundingClientRect().height >= 40 && el.getBoundingClientRect().width >= VW * 0.9);
  if (stickyHeader && document.querySelector('a[href^="#"]:not([href="#"])') && px(cs(document.documentElement).scrollPaddingTop) < stickyHeader.getBoundingClientRect().height * 0.8) add('a11y', 'scroll-padding', 'info', '固定ヘッダーがあるのに scroll-padding-top が足りない（ページ内リンク先とフォーカスがヘッダーに隠れる。WCAG 2.4.11）', [stickyHeader]);

  // フォーカス表示とモーション（同一オリジンのスタイルシートを走査）
  let outlineKilled = 0, focusVisibleRules = 0, reducedMotion = false;
  const walkRules = (rules) => {
    for (const r of rules) {
      if (r.cssRules && r.type !== 1) {
        if (r.media && /prefers-reduced-motion/.test(r.media.mediaText)) reducedMotion = true;
        walkRules(r.cssRules);
        continue;
      }
      if (!r.selectorText) continue;
      if (/:focus-visible|:focus-within/.test(r.selectorText) && r.style.outlineStyle !== 'none') focusVisibleRules++;
      if (/:focus(?!-)/.test(r.selectorText) || /^\s*(\*|a|button|input|:focus)/.test(r.selectorText)) {
        const o = r.style.outline || r.style.outlineStyle || r.style.outlineWidth;
        if (/^(none|0|0px)$/.test((o || '').trim()) && !r.style.boxShadow && !r.style.borderColor) outlineKilled++;
      }
    }
  };
  for (const sh of Array.from(document.styleSheets)) { try { walkRules(sh.cssRules); } catch (e) { /* 他オリジンのCSSは読めない */ } }
  if (outlineKilled && !focusVisibleRules) add('a11y', 'focus-hidden', 'error', 'フォーカスの枠を消していて、代わりの :focus-visible のスタイルがない（WCAG 2.4.7）', [], { count: outlineKilled });
  const animated = visibleElements.filter((el) => { const s = cs(el); return (s.animationName && s.animationName !== 'none') || px(s.transitionDuration) > 0.3; });
  if (animated.length && !reducedMotion) add('a11y', 'no-reduced-motion', 'warn', `アニメーションが${animated.length}個あるのに prefers-reduced-motion の配慮がない`, animated);

  // タップ領域
  const smallTargets = [], under44 = [];
  const targetRects = interactive.map((el) => ({ el, r: el.getBoundingClientRect() }));
  const distToRect = (x, y, r) => Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));
  // 2.5.8 の間隔の例外: 24px の円を対象の中心に置き、他の対象（小さい対象はその円）と重ならなければ合格
  const spacedEnough = (el, r) => {
    const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
    return targetRects.every((o) => {
      if (o.el === el || o.el.contains(el) || el.contains(o.el)) return true;
      const oSmall = Math.min(o.r.width, o.r.height) < 24;
      if (oSmall) return Math.hypot(cx - (o.r.left + o.r.right) / 2, cy - (o.r.top + o.r.bottom) / 2) >= 24;
      return distToRect(cx, cy, o.r) >= 12;
    });
  };
  for (const el of interactive) {
    if (el.matches('input[type="hidden"]')) continue;
    const r = el.getBoundingClientRect();
    const inline = el.tagName === 'A' && cs(el).display === 'inline' && el.parentElement && ownText(el.parentElement).length > 0;
    if (inline) continue;
    const small = Math.min(r.width, r.height);
    if (small < 24 && !spacedEnough(el, r)) smallTargets.push({ selector: selectorOf(el), text: trunc(accName(el)), value: `${Math.round(r.width)}×${Math.round(r.height)}px` });
    else if (IS_SP && small < 44) under44.push({ selector: selectorOf(el), text: trunc(accName(el)), value: `${Math.round(r.width)}×${Math.round(r.height)}px` });
  }
  if (smallTargets.length) add('interaction', 'target-24', 'error', `24px未満の押せる要素が${smallTargets.length}個（WCAG 2.5.8）`, smallTargets);
  if (under44.length) add('interaction', 'target-44', 'info', `スマホで44px未満の押せる要素が${under44.length}個（推奨 44px 以上）`, under44);

  // ---------------------------------------------------------------------------
  // 6. 導線
  // ---------------------------------------------------------------------------
  function isFilledButton(el) {
    if (!el.matches('a,button,input[type="submit"],input[type="button"]')) return false;
    const r = el.getBoundingClientRect();
    if (r.height < 30 || r.height > 90 || r.width < 60) return false;
    const s = cs(el);
    const bg = parseColor(s.backgroundColor);
    if (!bg || bg.a < 0.8) return false;
    const parent = el.parentElement ? effectiveBg(el.parentElement).color : { r: 255, g: 255, b: 255, a: 1 };
    return contrast(bg, parent) > 1.6;
  }
  const filled = interactive.filter(isFilledButton);
  const fvFilled = filled.filter((el) => { const r = el.getBoundingClientRect(); return r.top < VH && r.bottom > 0 && cs(el).position !== 'fixed'; });
  metrics.cta = { filledButtons: filled.length, filledInFirstView: fvFilled.length };
  if (fvFilled.length >= 2) add('interaction', 'filled-cta-fv', 'warn', `ファーストビューに塗りボタンが${fvFilled.length}個（主CTAは1画面1個、ヘッダーCTAは枠線かテキストリンク）`, fvFilled);
  if (!fvFilled.length && !filled.filter((el) => cs(el).position === 'fixed').length && sectionInfo.length > 2) add('interaction', 'no-cta-fv', 'warn', 'ファーストビューに主CTA（塗りボタン）が見つからない', []);

  const telText = /0\d{1,4}-\d{1,4}-\d{3,4}|0120-\d{2,3}-\d{3}/;
  const telNodes = textElements.filter((el) => telText.test(ownText(el)) && !el.closest('a[href^="tel:"]'));
  if (telNodes.length && !document.querySelector('a[href^="tel:"]')) add('interaction', 'tel-not-linked', 'warn', '電話番号が tel: リンクになっていない（スマホで発信できない）', telNodes);

  const fixedEls = visibleElements.filter((el) => /fixed|sticky/.test(cs(el).position) && el.getBoundingClientRect().top <= 1);
  const fixedH = fixedEls.reduce((a, el) => Math.max(a, el.getBoundingClientRect().height), 0) + visibleElements.filter((el) => cs(el).position === 'fixed' && el.getBoundingClientRect().bottom >= VH - 1).reduce((a, el) => Math.max(a, el.getBoundingClientRect().height), 0);
  if (fixedH > VH * 0.2) add('interaction', 'fixed-too-tall', 'warn', `固定ヘッダー・追従バーが画面高の${Math.round((fixedH / VH) * 100)}%を占める（15%以内）`, fixedEls);

  // ---------------------------------------------------------------------------
  // 7. フォーム（日本語フォーム）
  // ---------------------------------------------------------------------------
  const fields = Array.from(document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]),select,textarea')).filter(isVisible);
  metrics.forms = { fields: fields.length };
  if (fields.length) {
    const labelText = (el) => [accName(el), el.name, el.id, el.placeholder].join(' ');
    const unlabeled = fields.filter((el) => !(el.labels && el.labels.length) && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby'));
    if (unlabeled.length) add('forms', 'no-label', 'error', `ラベルのない入力欄が${unlabeled.length}個（placeholder はラベルの代わりにならない）`, unlabeled.map((el) => ({ selector: selectorOf(el), text: el.placeholder || el.name })));
    const want = [
      [/メール|e-?mail/i, (el) => el.type === 'email' && /email/.test(el.autocomplete), 'type="email" autocomplete="email"'],
      [/電話|tel|phone/i, (el) => el.type === 'tel' && /tel/.test(el.autocomplete), 'type="tel" autocomplete="tel"'],
      [/郵便|〒|zip|postal/i, (el) => /postal-code/.test(el.autocomplete) && /numeric/.test(el.inputMode || el.getAttribute('inputmode') || ''), 'autocomplete="postal-code" inputmode="numeric"'],
      [/フリガナ|ふりがな|カナ|kana/i, () => true, null],
      [/^(?!.*(会社|法人|社名)).*(氏名|お名前|名前|姓|名)|name/i, (el) => /name/.test(el.autocomplete), 'autocomplete="name"（姓名分割なら family-name / given-name）'],
      [/住所|都道府県|市区町村|番地|address/i, (el) => /address|street/.test(el.autocomplete), 'autocomplete="address-level1/2・address-line1"'],
      [/会社|法人|社名|organization|company/i, (el) => /organization/.test(el.autocomplete), 'autocomplete="organization"'],
    ];
    const missing = [];
    for (const el of fields) {
      const lt = labelText(el);
      for (const [re, ok, hint] of want) {
        if (!re.test(lt)) continue;
        if (hint && !ok(el)) missing.push({ selector: selectorOf(el), text: trunc(accName(el) || el.name), value: hint });
        break;
      }
    }
    if (missing.length) add('forms', 'autocomplete', 'warn', `入力の種類・自動入力の指定が足りない欄が${missing.length}個（type / autocomplete / inputmode）`, missing);
    const borderWeak = fields.filter((el) => {
      const s = cs(el);
      if (px(s.borderBottomWidth) === 0 && px(s.borderTopWidth) === 0) return false;
      const bc = parseColor(px(s.borderBottomWidth) > 0 ? s.borderBottomColor : s.borderTopColor);
      const outer = el.parentElement ? effectiveBg(el.parentElement).color : { r: 255, g: 255, b: 255, a: 1 };
      const inner = blend(parseColor(s.backgroundColor) || { r: 0, g: 0, b: 0, a: 0 }, outer);
      return bc && contrast(blend(bc, outer), outer) < 3 && contrast(inner, outer) < 3;
    });
    if (borderWeak.length) add('forms', 'input-border-contrast', 'warn', `入力欄の枠線が背景に対して3:1未満（${borderWeak.length}個。WCAG 1.4.11）`, borderWeak);
    const pasteBlocked = fields.filter((el) => /preventDefault|return\s+false/.test(el.getAttribute('onpaste') || ''));
    if (pasteBlocked.length) add('forms', 'paste-blocked', 'error', '貼り付けを禁止している入力欄がある（パスワード管理・確認欄の入力を妨げる。WCAG 3.3.8）', pasteBlocked);
    const numberType = fields.filter((el) => el.type === 'number' && /郵便|〒|電話|tel|zip|postal/i.test(labelText(el)));
    if (numberType.length) add('forms', 'number-type-misuse', 'warn', '郵便番号・電話番号に type="number"（先頭の0が消え、スピナーが出る。type="text" か "tel" と inputmode を使う）', numberType);
    const splitGroups = [];
    for (const el of fields) {
      const sib = [];
      for (let n = el; n && n.matches && n.matches('input') && (n.maxLength > 0 && n.maxLength <= 4); n = n.nextElementSibling && n.nextElementSibling.matches('input') ? n.nextElementSibling : (n.nextElementSibling && n.nextElementSibling.nextElementSibling && n.nextElementSibling.nextElementSibling.matches('input') ? n.nextElementSibling.nextElementSibling : null)) sib.push(n);
      if (sib.length >= 2 && !splitGroups.some((g) => g.includes(el))) splitGroups.push(sib);
    }
    if (splitGroups.length) add('forms', 'split-input', 'warn', `郵便番号・電話番号などを複数の欄に分割している（${splitGroups.length}か所。貼り付けと自動入力を妨げる）`, splitGroups.map((g) => g[0]));
    const AC_TOKENS = /^(on|off|name|honorific-prefix|given-name|additional-name|family-name|honorific-suffix|nickname|username|new-password|current-password|one-time-code|organization-title|organization|street-address|address-line[123]|address-level[1-4]|country|country-name|postal-code|cc-[a-z-]+|transaction-[a-z]+|language|bday(-day|-month|-year)?|sex|url|photo|tel(-country-code|-national|-area-code|-local(-prefix|-suffix)?|-extension)?|email|impp|webauthn|shipping|billing|home|work|mobile|fax|pager|section-\S+)$/;
    const badAc = fields.filter((el) => { const v = (el.getAttribute('autocomplete') || '').trim(); return v && v.split(/\s+/).some((t) => !AC_TOKENS.test(t)); });
    if (badAc.length) add('forms', 'nonstandard-autocomplete', 'warn', `autocomplete に標準外の値（${badAc.map((e) => e.getAttribute('autocomplete')).slice(0, 3).join(', ')}）。ブラウザが推定に切り替えられず自動入力が効かない。フリガナ欄も name / family-name / given-name を使う`, badAc);
    const acOff = fields.filter((el) => el.getAttribute('autocomplete') === 'off' && /メール|e-?mail|名前|氏名|電話|住所|郵便/i.test(labelText(el)));
    if (acOff.length) add('forms', 'autocomplete-off', 'warn', '氏名・連絡先の欄で autocomplete="off"（自動入力を妨げる。WCAG 1.3.5）', acOff);
    const requiredMark = fields.filter((el) => /必須|\*|※/.test(accName(el)) && !el.required && el.getAttribute('aria-required') !== 'true');
    if (requiredMark.length) add('forms', 'required-attr', 'warn', '見た目は「必須」なのに required / aria-required が無い', requiredMark);
    if (IS_SP) {
      const smallInput = fields.filter((el) => px(cs(el).fontSize) < 16);
      if (smallInput.length) add('forms', 'ios-zoom', 'info', 'スマホで入力欄の文字が16px未満（iOS Safari がフォーカス時に拡大する）', smallInput);
    }
    const tooMany = document.querySelectorAll('form').length && fields.length > 12;
    if (tooMany) add('forms', 'field-count', 'info', `入力欄が${fields.length}個（問い合わせフォームとしては多い。削れる項目をレポートで提案）`, []);
    if (!/プライバシー|個人情報/.test(bodyText)) add('trust', 'no-privacy-link', 'warn', 'フォームがあるのにプライバシーポリシー・個人情報の扱いへの言及が見つからない', []);
  }

  // ---------------------------------------------------------------------------
  // 8. 信頼・表示（存在確認のみ。法令の適否は判断しない）
  // ---------------------------------------------------------------------------
  const trustChecks = {
    company: /会社概要|運営会社|事業者情報|法人概要|事務所概要|医院概要|クリニック概要|店舗情報/.test(bodyText),
    address: /(東京都|北海道|(?:京都|大阪)府|.{2,3}県).{1,10}[市区町村郡]/.test(bodyText),
    tel: telText.test(bodyText),
    privacy: /プライバシーポリシー|個人情報保護方針|個人情報の取り扱い/.test(bodyText),
    tokushoho: /特定商取引法/.test(bodyText),
    taxIncluded: /税込|消費税込|税抜|税別/.test(bodyText),
  };
  metrics.trust = trustChecks;
  if (!trustChecks.company && !trustChecks.address) add('trust', 'no-entity', 'warn', '運営者の実在を示す情報（会社概要・所在地）が見つからない', []);
  if (pageType === 'ec' && !trustChecks.tokushoho) add('trust', 'tokushoho', 'warn', '通販らしいページに「特定商取引法に基づく表記」が見つからない（要確認）', []);
  if (/\d[\d,]*\s*円/.test(bodyText) && !trustChecks.taxIncluded) add('trust', 'tax-display', 'info', '価格表示に税込・税抜の明示が見つからない（消費者向けは総額表示の確認）', []);
  const claims = bodyText.match(/(No\.?\s?1|ナンバーワン|第1位|業界(初|最安|最大|唯一)|満足度\s*\d{2,3}\s*[%％])/g);
  if (claims) add('trust', 'superlative-claims', 'info', `No.1・満足度などの強調表示が${claims.length}件（根拠・調査概要の表示を確認）`, [], { value: Array.from(new Set(claims)).slice(0, 5) });
  const statSections = sectionInfo.filter((sct) => Array.from(sct.el.querySelectorAll('*')).some((n) => /\d/.test(ownText(n)) && px(cs(n).fontSize) >= 32 && !n.closest('table,[class*="price"],[class*="plan"]')));
  const unsourced = statSections.filter((sct) => !/※|出典|調査|時点|集計|現在|実績\s*（|\d{4}年\d{1,2}月/.test(sct.el.innerText));
  if (unsourced.length) add('trust', 'stat-without-source', 'info', `大きく見せた実績数値の近くに、集計時点・調査主体などの注記が無い（${unsourced.length}か所）`, unsourced.map((x) => x.el));
  const thirdParty = Array.from(document.scripts).map((sc) => { try { return new URL(sc.src).hostname; } catch (e) { return ''; } }).filter((h) => h && h !== location.hostname);
  const trackers = Array.from(new Set(thirdParty.filter((h) => /googletagmanager|google-analytics|analytics|facebook|fbcdn|clarity|hotjar|doubleclick|line-scdn|tiktok|yahoo|ads/i.test(h))));
  metrics.trust.trackers = trackers;
  if (trackers.length && !/外部送信|Cookie|クッキー|cookie/.test(bodyText)) add('trust', 'external-transmission', 'info', `計測・広告タグ（${trackers.slice(0, 3).join(', ')}）があるのに、外部送信・Cookie の説明への導線が見つからない（改正電気通信事業法の外部送信規律の対象か確認）`, []);
  if (pageType === 'medical' && /(患者様の声|お客様の声|体験談|口コミ|ビフォー|before|after)/i.test(bodyText)) add('trust', 'medical-ad', 'info', '医療機関のページに体験談・ビフォーアフターらしき記載がある（医療広告ガイドラインの確認）', []);

  // ---------------------------------------------------------------------------
  // 9. 表示性能
  // ---------------------------------------------------------------------------
  const res = performance.getEntriesByType('resource');
  const fontRes = res.filter((r) => /\.(woff2?|ttf|otf)(\?|$)/i.test(r.name) || r.initiatorType === 'css' && /font/i.test(r.name));
  const kb = (b) => Math.round(b / 1024);
  const fontBytes = fontRes.reduce((a, r) => a + (r.transferSize || r.encodedBodySize || 0), 0);
  const imgBytes = res.filter((r) => r.initiatorType === 'img' || /\.(jpe?g|png|webp|avif|gif)(\?|$)/i.test(r.name)).reduce((a, r) => a + (r.transferSize || r.encodedBodySize || 0), 0);
  metrics.performance = { fontFiles: fontRes.length, fontKB: kb(fontBytes), imageKB: kb(imgBytes) };
  if (fontBytes > 1.5 * 1024 * 1024) add('performance', 'font-weight', 'warn', `Webフォントの転送量が${kb(fontBytes)}KB（日本語フォントはサブセット・unicode-range 分割で絞る）`, []);
  const fullJaFont = fontRes.filter((r) => (r.encodedBodySize || 0) > 800 * 1024);
  if (fullJaFont.length) add('performance', 'unsubset-font', 'warn', '800KB超のフォントファイルを丸ごと読み込んでいる（サブセット化していない日本語フォントの可能性）', fullJaFont.map((r) => ({ selector: r.name.split('/').pop(), text: kb(r.encodedBodySize) + 'KB' })));

  const lazyFv = imgs.filter((i) => isVisible(i) && i.loading === 'lazy' && i.getBoundingClientRect().top < VH);
  if (lazyFv.length) add('performance', 'lazy-fv', 'warn', 'ファーストビューの画像に loading="lazy"（LCP が遅れる）', lazyFv);
  const noDims = imgs.filter((i) => isVisible(i) && !i.getAttribute('width') && !i.getAttribute('height') && cs(i).aspectRatio === 'auto');
  if (noDims.length) add('performance', 'img-dimensions', 'info', `width/height も aspect-ratio も無い画像が${noDims.length}枚（読み込み時のずれ＝CLS の原因）`, noDims);
  const dpr = window.devicePixelRatio || 1;
  const blurry = imgs.filter((i) => isVisible(i) && i.naturalWidth && i.getBoundingClientRect().width > 200 && i.naturalWidth < i.getBoundingClientRect().width * Math.min(dpr, 2) * 0.9);
  if (blurry.length) add('performance', 'img-low-res', 'info', `表示幅に対して解像度が足りない画像が${blurry.length}枚（ぼやける）`, blurry.map((i) => ({ selector: selectorOf(i), text: `${i.naturalWidth}px → 表示 ${Math.round(i.getBoundingClientRect().width)}px` })));
  const oversized = imgs.filter((i) => isVisible(i) && i.naturalWidth > i.getBoundingClientRect().width * Math.max(dpr, 1) * 3 && i.naturalWidth > 1200);
  if (oversized.length) add('performance', 'img-oversized', 'info', `表示幅の3倍を超える解像度の画像が${oversized.length}枚（srcset で出し分け）`, oversized);

  const vitals = await new Promise((resolve) => {
    const out = { lcp: null, cls: 0 };
    try {
      new PerformanceObserver((l) => { const e = l.getEntries().pop(); if (e) out.lcp = Math.round(e.startTime); }).observe({ type: 'largest-contentful-paint', buffered: true });
      // 計測ツールがビューポート幅を後から変えたときのずれを数えないよう、読み込み完了から1秒以内のずれだけを合計する
      const nav = performance.getEntriesByType('navigation')[0];
      const until = nav && nav.loadEventEnd ? nav.loadEventEnd + 1000 : Infinity;
      new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput && e.startTime <= until) out.cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
    } catch (e) { /* 未対応ブラウザ */ }
    setTimeout(() => resolve(out), OPT.waitVitalsMs);
  });
  vitals.cls = round(vitals.cls, 3);
  metrics.performance.lcpMs = vitals.lcp;
  metrics.performance.cls = vitals.cls;
  // ローカル環境の1回計測なので参考値扱い（正式な判定は PageSpeed Insights / CrUX の実ユーザー値で行う）
  if (vitals.cls > 0.1) add('performance', 'cls', 'warn', `読み込み時のレイアウトのずれ CLS ${vitals.cls}（0.1以下が良好。Webフォントの差し替えと画像サイズ未指定を確認。ローカル計測の参考値）`, []);
  if (vitals.lcp && vitals.lcp > 2500) add('performance', 'lcp', 'warn', `LCP ${vitals.lcp}ms（2.5秒以内が良好。ローカル計測の参考値）`, []);

  // ---------------------------------------------------------------------------
  // 10. 平坦さ（ワイヤーフレーム化）の兆候
  // ---------------------------------------------------------------------------
  const wfSignals = [];
  if (IS_PC && fvShare < 0.3) wfSignals.push({ no: 1, name: 'ファーストビューの写真が小さい箱', detail: `${Math.round(fvShare * 100)}%` });
  if (bodySections.length >= 4 && inkSections.length === 0) wfSignals.push({ no: 2, name: '濃色面がない' });
  if (bodySections.length >= 4 && metrics.surface.distinctBg <= 1 + nearSameBg.length) wfSignals.push({ no: 3, name: '区切りが罫線だけ', detail: `背景 ${metrics.surface.distinctBg}種` });
  if (textColorSet.size <= 1) wfSignals.push({ no: 4, name: '文字の濃さが1種類' });
  if ((maxH2 && maxH2 / bodySize < 1.6) || midShare > 0.5) wfSignals.push({ no: 5, name: '文字サイズが中間に集まる', detail: `H2/本文 ${round(maxH2 / bodySize)}倍` });
  const ars = new Set(photos.map((p) => { const r = p.getBoundingClientRect(); return round(r.width / r.height, 1); }));
  if (photos.length >= 2 && ars.size === 1 && photoRoundCount === photos.length) wfSignals.push({ no: 6, name: '写真がすべて同じ扱い' });
  if ((footerEl && footerEl.height < 120) || (filled.length >= 4 && filled.length === interactive.filter((el) => el.matches('a,button') && el.getBoundingClientRect().height >= 30).length)) wfSignals.push({ no: 7, name: '細部が素っ気ない' });
  metrics.wireframeSignals = wfSignals;

  // ---------------------------------------------------------------------------
  // 11. テキスト間隔の上書きテスト（WCAG 1.4.12）: 一時的にスタイルを当てて欠けを調べ、元に戻す
  // ---------------------------------------------------------------------------
  const clipped = () => textElements.filter((el) => {
    let cur = el;
    for (let i = 0; i < 3 && cur; i++, cur = cur.parentElement) {
      const s = cs(cur);
      if (/hidden|clip/.test(s.overflowY + s.overflowX) && (cur.scrollHeight > cur.clientHeight + 2 || cur.scrollWidth > cur.clientWidth + 2)) return true;
    }
    return false;
  });
  const before = new Set(clipped());
  const probe = document.createElement('style');
  probe.textContent = '*:not(svg):not(svg *){line-height:1.5!important;letter-spacing:.12em!important;word-spacing:.16em!important}p{margin-bottom:2em!important}';
  document.head.appendChild(probe);
  const afterClip = clipped().filter((el) => !before.has(el));
  probe.remove();
  metrics.textSpacingClipped = afterClip.length;
  if (afterClip.length) add('a11y', 'text-spacing', 'warn', `行間1.5・字間0.12emに上書きすると文字が欠ける要素が${afterClip.length}個（固定の height・line-clamp・overflow:hidden。WCAG 1.4.12）`, afterClip);

  // ---------------------------------------------------------------------------
  // 採点（自動計測できた範囲のスコア。目視の判断は含まない）
  // ---------------------------------------------------------------------------
  const PENALTY = { error: [12, 3, 24], warn: [5, 1, 10], info: [0, 0, 0] }; // [基本, 追加1件ごと, 上限]
  const scores = {};
  for (const axis of Object.keys(AXES)) {
    const fs = findings.filter((f) => f.axis === axis);
    let s = 100;
    for (const f of fs) { const [base, per, cap] = PENALTY[f.severity]; s -= Math.min(cap, base + per * Math.max(0, Math.min(f.count, 6) - 1)); }
    s = Math.max(0, s);
    scores[axis] = { label: AXES[axis], score: s, grade: s >= 90 ? 'A' : s >= 75 ? 'B' : s >= 60 ? 'C' : s >= 40 ? 'D' : 'E', errors: fs.filter((f) => f.severity === 'error').length, warns: fs.filter((f) => f.severity === 'warn').length };
  }
  const WEIGHT = { structure: 1.2, color: 1, components: 1, typography: 1.2, linebreak: 1, a11y: 1.2, interaction: 1, forms: fields.length ? 0.8 : 0, trust: 0.6, performance: 0.6 };
  const wsum = Object.values(WEIGHT).reduce((a, b) => a + b, 0);
  const total = Math.round(Object.keys(AXES).reduce((a, k) => a + scores[k].score * WEIGHT[k], 0) / wsum);

  const result = {
    tool: 'jp-ui-audit',
    version: '1.1.0', // リリースのタグ（v1.1.0）と CHANGELOG.md の版と同じ番号にする
    url: location.href,
    viewport: { width: VW, height: VH, dpr: window.devicePixelRatio || 1, mode: IS_SP ? 'sp' : IS_PC ? 'pc' : 'tablet' },
    pageType,
    total,
    scores,
    templateSignals: { count: tplSignals.length, of: 6, items: tplSignals.sort((a, b) => a.no - b.no) },
    wireframeSignals: { count: wfSignals.length, of: 7, items: wfSignals },
    findings: findings.sort((a, b) => ({ error: 0, warn: 1, info: 2 }[a.severity] - { error: 0, warn: 1, info: 2 }[b.severity])),
    metrics,
    note: '自動計測で分かる兆候のスコア。構図の良し悪し、写真の質、コピー、ブランド適合は含まない。最終判断は目視と SKILL.md の基準で行う。',
  };

  if (OPT.format !== 'json') {
    const mark = { error: '要修正', warn: '注意', info: '参考' };
    const lines = [];
    lines.push(`## jp-ui-audit（${VW}px / ${result.viewport.mode}）— 総合 ${total}`);
    lines.push('');
    lines.push('| 軸 | スコア | 要修正 | 注意 |');
    lines.push('|---|---|---|---|');
    for (const k of Object.keys(AXES)) if (WEIGHT[k] > 0) lines.push(`| ${AXES[k]} | ${scores[k].score}（${scores[k].grade}） | ${scores[k].errors} | ${scores[k].warns} |`);
    lines.push('');
    lines.push(`- モダン系テンプレの兆候（自動判定分）: ${tplSignals.length}/6 ${tplSignals.map((s) => `#${s.no} ${s.name}`).join('、')}`);
    lines.push(`- ワイヤーフレーム化の兆候（自動判定分）: ${wfSignals.length}/7 ${wfSignals.map((s) => `#${s.no} ${s.name}`).join('、')}`);
    lines.push('');
    for (const f of result.findings) {
      lines.push(`- [${mark[f.severity]}] ${AXES[f.axis]} / ${f.id}: ${f.message}${f.value ? '（' + [].concat(f.value).slice(0, 4).join(' / ') + '）' : ''}`);
      for (const s of f.samples) lines.push(`  - \`${s.selector}\` ${s.text || ''}${s.value ? ' — ' + s.value : ''}`);
    }
    result.markdown = lines.join('\n');
  }
  if (OPT.format === 'markdown') return result.markdown;
  return result;
  } catch (err) {
    return { tool: 'jp-ui-audit', error: String(err && err.message || err), stack: String(err && err.stack || '').split('\n').slice(0, 4).join('\n') };
  }
})();
