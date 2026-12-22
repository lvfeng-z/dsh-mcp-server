import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveDshPackage } from '../src/runtime.js';

test('missing DSH has a diagnostic', () => {
  const root = mkdtempSync(join(tmpdir(), 'missing-dsh-'));
  try { assert.throws(() => resolveDshPackage(root), /DSH is unavailable/); }
  finally { rmSync(root, { recursive: true }); }
});

test('resolve current DSH manifest with spaces and Chinese in path', () => {
  const root = mkdtempSync(join(tmpdir(), '中文 工作区-'));
  try {
    const pkg = join(root, '@deepseek-ai', 'dsh');
    mkdirSync(join(pkg, 'lib'), { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.4', bin: { dsh: 'lib/bin.js' } }));
    writeFileSync(join(pkg, 'lib', 'bin.js'), '');
    const result = resolveDshPackage(root);
    assert.equal(result.dshVersion, '0.3.0-rc.4');
    assert(result.dshBin.endsWith(join('lib', 'bin.js')));
  } finally { rmSync(root, { recursive: true }); }
});
