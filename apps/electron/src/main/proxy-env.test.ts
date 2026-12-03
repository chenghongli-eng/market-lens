import { describe, expect, it } from 'bun:test';
import {
  applyProxyEnv,
  readEnvProxy,
  resolveProxy,
} from './proxy-env.ts';

/**
 * Proxy discovery for the main process.
 *
 * Node's fetch ignores the desktop system proxy, so provider requests fail on
 * a proxied network unless the proxy is resolved and applied explicitly.
 */
describe('proxy-env', () => {
  it('reads the proxy from the environment', () => {
    const settings = readEnvProxy({
      HTTPS_PROXY: 'http://127.0.0.1:7897',
      NO_PROXY: 'localhost,127.0.0.1',
    });
    expect(settings.source).toBe('env');
    expect(settings.httpsProxy).toBe('http://127.0.0.1:7897');
    expect(settings.httpProxy).toBe('http://127.0.0.1:7897');
    expect(settings.noProxy).toBe('localhost,127.0.0.1');
  });

  it('accepts lowercase env names', () => {
    const settings = readEnvProxy({ https_proxy: 'http://proxy.local:1080' });
    expect(settings.source).toBe('env');
    expect(settings.httpsProxy).toBe('http://proxy.local:1080');
  });

  it('falls back to ALL_PROXY', () => {
    const settings = readEnvProxy({ ALL_PROXY: 'socks5://127.0.0.1:1080' });
    expect(settings.httpProxy).toBe('socks5://127.0.0.1:1080');
    expect(settings.httpsProxy).toBe('socks5://127.0.0.1:1080');
  });

  it('reports "none" without any proxy configuration', () => {
    expect(readEnvProxy({}).source).toBe('none');
  });

  it('prefers the environment over the desktop system proxy', () => {
    const settings = resolveProxy({ HTTPS_PROXY: 'http://127.0.0.1:7897' });
    expect(settings.source).toBe('env');
    expect(settings.httpsProxy).toBe('http://127.0.0.1:7897');
  });

  it('exports the standard env vars so child processes inherit them', () => {
    const env: NodeJS.ProcessEnv = { HTTPS_PROXY: 'http://127.0.0.1:7897' };
    const settings = applyProxyEnv(env, { applyDispatcher: false });
    expect(settings.source).toBe('env');
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7897');
    expect(env.https_proxy).toBe('http://127.0.0.1:7897');
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7897');
  });

  it('leaves the environment untouched when no proxy is configured', () => {
    const env: NodeJS.ProcessEnv = {};
    const settings = applyProxyEnv(env, { applyDispatcher: false });
    if (settings.source === 'none') {
      expect(env.HTTPS_PROXY).toBeUndefined();
      expect(env.HTTP_PROXY).toBeUndefined();
    }
  });
});
