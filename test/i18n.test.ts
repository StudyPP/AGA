import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { DICTS } from '../web/src/i18n.ts';

const { zh, en } = DICTS;
// 文案里的 {n} 之类占位符
const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('i18n', () => {
  it('zh and en have the same keys', () => {
    const zk = Object.keys(zh).sort();
    const ek = Object.keys(en).sort();
    assert.deepEqual(zk.filter((k) => !(k in en)), [], 'keys missing in en');
    assert.deepEqual(ek.filter((k) => !(k in zh)), [], 'keys missing in zh');
    assert.equal(zk.length, ek.length);
  });

  it('zh and en use the same placeholders', () => {
    const bad = Object.keys(zh).filter((k) => vars(zh[k as keyof typeof zh]).join() !== vars(en[k as keyof typeof en]).join());
    assert.deepEqual(bad, []);
  });

  it('every literal t() key in web/src exists', () => {
    const dir = fileURLToPath(new URL('../web/src/', import.meta.url));
    const missing: string[] = [];
    for (const f of readdirSync(dir)) {
      if (!/\.tsx?$/.test(f) || f === 'i18n.ts') continue;
      const src = readFileSync(join(dir, f), 'utf8');
      for (const m of src.matchAll(/\bt\(\s*'([^'$]+)'/g)) if (!(m[1] in zh)) missing.push(`${f}: ${m[1]}`);
    }
    assert.deepEqual(missing, []);
  });
});
