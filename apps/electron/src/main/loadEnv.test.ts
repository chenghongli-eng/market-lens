import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'bun:test';
import { loadMarketLensEnv } from './loadEnv.ts';

const touchedKeys = new Set<string>();

afterEach(() => {
  for (const key of touchedKeys) {
    delete process.env[key];
  }
  touchedKeys.clear();
});

describe('loadMarketLensEnv', () => {
  it('loads .env.local values without overriding shell-provided env', () => {
    const dir = mkdtempSync(join(tmpdir(), 'marketlens-env-'));
    touchedKeys.add('MARKETLENS_TEST_ENV_KEY');
    touchedKeys.add('MARKETLENS_TEST_SHELL_KEY');

    process.env.MARKETLENS_TEST_SHELL_KEY = 'shell';
    writeFileSync(join(dir, '.env'), [
      'MARKETLENS_TEST_ENV_KEY=base',
      'MARKETLENS_TEST_SHELL_KEY=file',
    ].join('\n'));
    writeFileSync(join(dir, '.env.local'), 'MARKETLENS_TEST_ENV_KEY="local"\n');

    try {
      loadMarketLensEnv({ roots: [dir] });
      expect(process.env.MARKETLENS_TEST_ENV_KEY).toBe('local');
      expect(process.env.MARKETLENS_TEST_SHELL_KEY).toBe('shell');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not walk into parent directories implicitly', () => {
    const parent = mkdtempSync(join(tmpdir(), 'marketlens-env-parent-'));
    const child = join(parent, 'child');
    touchedKeys.add('MARKETLENS_TEST_PARENT_KEY');

    writeFileSync(join(parent, '.env'), 'MARKETLENS_TEST_PARENT_KEY=parent\n');

    try {
      loadMarketLensEnv({ cwd: child });
      expect(process.env.MARKETLENS_TEST_PARENT_KEY).toBeUndefined();
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
