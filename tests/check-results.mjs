#!/usr/bin/env node
// jp-ui-audit.js の出力（JSON）を tests/expected.json と照合する。
// 使い方: node tests/check-results.mjs <結果JSONのフォルダ>
//   フォルダには "<fixture名>-<幅>.json"（例: problems-1280.json）を置く。
//   結果JSONの作り方は tests/README.md を参照。
import { readFileSync, existsSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2];
if (!dir) {
  console.error('使い方: node tests/check-results.mjs <結果JSONのフォルダ>');
  process.exit(2);
}
const expected = JSON.parse(readFileSync(join(here, 'expected.json'), 'utf8'));
let failed = 0;

for (const c of expected.cases) {
  const name = `${basename(c.fixture, '.html')}-${c.width}.json`;
  const file = join(dir, name);
  const label = `${c.fixture} @${c.width}px`;
  if (!existsSync(file)) { console.log(`SKIP ${label}（${name} が無い）`); continue; }
  const r = JSON.parse(readFileSync(file, 'utf8'));
  if (r.error) { console.log(`FAIL ${label}: スクリプトが例外で停止 ${r.error}`); failed++; continue; }
  const ids = new Set(r.findings.map((f) => f.id));
  const criticals = r.findings.filter((f) => f.severity === 'critical');
  const errors = r.findings.filter((f) => f.severity === 'error');
  const problems = [];
  for (const id of c.mustDetect || []) if (!ids.has(id)) problems.push(`未検出: ${id}`);
  for (const id of c.mustNotDetect || []) if (ids.has(id)) problems.push(`誤検出: ${id}`);
  if (c.maxCriticals !== undefined && criticals.length > c.maxCriticals) problems.push(`重大が${criticals.length}件（上限${c.maxCriticals}）: ${criticals.map((f) => f.id).join(', ')}`);
  if (c.minCriticals !== undefined && criticals.length < c.minCriticals) problems.push(`重大が${criticals.length}件（下限${c.minCriticals}）`);
  // 重大があれば総合から引かれている（測定不可の軸の指摘を除く）
  if (criticals.some((f) => r.scores[f.axis] && r.scores[f.axis].score !== null) && !(r.criticalDeduction > 0 && r.total < r.subtotal)) problems.push(`重大があるのに総合が下がっていない（軸の平均 ${r.subtotal}、総合 ${r.total}、重大の減点 ${r.criticalDeduction}）`);
  if (c.maxErrors !== undefined && errors.length > c.maxErrors) problems.push(`要修正が${errors.length}件（上限${c.maxErrors}）: ${errors.map((f) => f.id).join(', ')}`);
  if (c.minTotal !== undefined && r.total < c.minTotal) problems.push(`総合${r.total}（下限${c.minTotal}）`);
  if (c.maxTotal !== undefined && r.total > c.maxTotal) problems.push(`総合${r.total}（上限${c.maxTotal}）`);
  if (c.minTemplateSignals !== undefined && r.templateSignals.count < c.minTemplateSignals) problems.push(`テンプレ兆候${r.templateSignals.count}（下限${c.minTemplateSignals}）`);
  if (c.maxTemplateSignals !== undefined && r.templateSignals.count > c.maxTemplateSignals) problems.push(`テンプレ兆候${r.templateSignals.count}（上限${c.maxTemplateSignals}）`);
  for (const [axis, want] of Object.entries(c.coverage || {})) {
    const sc = r.scores[axis];
    if (!sc || sc.coverage !== want) problems.push(`${axis} の測定範囲が ${sc && sc.coverage}（期待 ${want}）`);
    else if (want === 'unmeasured' && sc.score !== null) problems.push(`${axis} が測定不可なのに点が付いている（${sc.score}）`);
  }
  if (problems.length) { failed++; console.log(`FAIL ${label}\n  - ${problems.join('\n  - ')}`); }
  else console.log(`PASS ${label}（総合 ${r.total}${r.criticalDeduction ? `＝軸の平均 ${r.subtotal} − 重大 ${r.criticalDeduction}` : ''}、指摘 ${r.findings.length}件）`);
}
process.exit(failed ? 1 : 0);
