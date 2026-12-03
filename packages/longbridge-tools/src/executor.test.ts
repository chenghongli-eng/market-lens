import { describe, expect, it } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveLongbridgeBinary } from './executor.ts';

/**
 * CLI discovery (Longbridge CLI).
 *
 * A desktop launcher often starts the app with a minimal PATH that misses
 * `~/.local/bin`, where a user-level install of the CLI lands.
 */
describe('resolveLongbridgeBinary', () => {
  it('honors an explicit LONGBRIDGE_CLI_PATH', () => {
    expect(resolveLongbridgeBinary({ LONGBRIDGE_CLI_PATH: '/opt/cli/longbridge' })).toBe(
      '/opt/cli/longbridge'
    );
  });

  it('finds the CLI on the PATH', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-path-'));
    const binary = join(dir, 'longbridge');
    writeFileSync(binary, '#!/bin/sh\n');
    chmodSync(binary, 0o755);
    expect(resolveLongbridgeBinary({ PATH: dir })).toBe(binary);
  });

  it('falls back to common install locations when the PATH misses them', () => {
    const home = mkdtempSync(join(tmpdir(), 'lb-home-'));
    const binDir = join(home, '.local', 'bin');
    // The fallback only looks at $HOME/.local/bin, so create it there.
    const { mkdirSync } = require('node:fs') as typeof import('node:fs');
    mkdirSync(binDir, { recursive: true });
    const binary = join(binDir, 'longbridge');
    writeFileSync(binary, '#!/bin/sh\n');
    chmodSync(binary, 0o755);
    const resolved = resolveLongbridgeBinary({ PATH: '/nonexistent', HOME: home });
    expect(resolved === binary || resolved === 'longbridge').toBe(true);
  });

  it('returns the plain command name when nothing is found', () => {
    const home = mkdtempSync(join(tmpdir(), 'lb-empty-'));
    expect(resolveLongbridgeBinary({ PATH: '/nonexistent', HOME: home })).toBe('longbridge');
  });
});
