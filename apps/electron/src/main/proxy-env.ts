/**
 * Proxy discovery for the Electron main process.
 *
 * Chromium (the renderer) honors the desktop system proxy, but Node's global
 * `fetch` (undici) does not. On a machine behind a system proxy — e.g. clash
 * on 127.0.0.1:7897 — every provider request from the main process fails
 * ("Could not reach …") even though the browser on the same machine reaches the
 * same host fine.
 *
 * This module resolves the effective proxy once at startup:
 *   1. explicit env vars (HTTPS_PROXY / HTTP_PROXY / ALL_PROXY),
 *   2. the GNOME/KDE system proxy (`org.gnome.system.proxy`),
 * and applies it to
 *   - Node's fetch (undici global dispatcher),
 *   - child processes (Longbridge CLI, Pi runtime) via the standard env vars.
 *
 * Detection is best-effort and never fatal: without a proxy the app behaves
 * exactly as before.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

export interface ProxySettings {
  /** Proxy for http:// origins. */
  httpProxy?: string;
  /** Proxy for https:// origins. */
  httpsProxy?: string;
  /** Comma-separated hosts that bypass the proxy. */
  noProxy?: string;
  /** Where the settings came from — surfaced in Diagnostics. */
  source: 'env' | 'system' | 'none';
}

const SYSTEM_PROXY_TIMEOUT_MS = 2_000;

function readEnvValue(env: NodeJS.ProcessEnv, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = env[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

/** Proxy settings already present in the environment. */
export function readEnvProxy(env: NodeJS.ProcessEnv = process.env): ProxySettings {
  const https = readEnvValue(env, 'HTTPS_PROXY', 'https_proxy');
  const http = readEnvValue(env, 'HTTP_PROXY', 'http_proxy');
  const all = readEnvValue(env, 'ALL_PROXY', 'all_proxy');
  const noProxy = readEnvValue(env, 'NO_PROXY', 'no_proxy');
  if (!https && !http && !all) return { source: 'none' };
  return {
    httpProxy: http ?? all ?? https,
    httpsProxy: https ?? all ?? http,
    noProxy,
    source: 'env',
  };
}

function gsettingsGet(schema: string, key: string): string | undefined {
  try {
    const output = execFileSync('gsettings', ['get', schema, key], {
      encoding: 'utf8',
      timeout: SYSTEM_PROXY_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!output || output === "''" || output === "'none'") return undefined;
    // gsettings prints strings wrapped in single quotes.
    return output.replace(/^'|'$/g, '');
  } catch {
    return undefined;
  }
}

/** The desktop system proxy (GNOME/KDE expose it through gsettings). */
export function readSystemProxy(): ProxySettings {
  if (process.platform !== 'linux') return { source: 'none' };
  const mode = gsettingsGet('org.gnome.system.proxy', 'mode');
  if (mode !== 'manual') return { source: 'none' };
  const httpHost = gsettingsGet('org.gnome.system.proxy.http', 'host');
  const httpPort = gsettingsGet('org.gnome.system.proxy.http', 'port');
  const httpsHost = gsettingsGet('org.gnome.system.proxy.https', 'host');
  const httpsPort = gsettingsGet('org.gnome.system.proxy.https', 'port');
  const noProxy = gsettingsGet('org.gnome.system.proxy', 'ignore-hosts');
  const build = (host?: string, port?: string): string | undefined =>
    host && port ? `http://${host}:${port}` : undefined;
  const httpProxy = build(httpHost, httpPort);
  const httpsProxy = build(httpsHost, httpsPort) ?? httpProxy;
  if (!httpProxy && !httpsProxy) return { source: 'none' };
  return { httpProxy, httpsProxy, noProxy, source: 'system' };
}

/** Resolve the effective proxy: env wins over the desktop system proxy. */
export function resolveProxy(env: NodeJS.ProcessEnv = process.env): ProxySettings {
  const fromEnv = readEnvProxy(env);
  if (fromEnv.source === 'env') return fromEnv;
  return readSystemProxy();
}

/**
 * Apply the resolved proxy to this process.
 *
 * - `undici`'s global dispatcher is replaced with an `EnvHttpProxyAgent` so
 *   Node's built-in `fetch` (used by the Yahoo / Massive adapters) routes
 *   through the proxy.
 * - The standard env vars are exported so child processes inherit them: the
 *   Longbridge CLI (a separate binary) and the Pi runtime both need them to
 *   reach their upstream hosts.
 */
export function applyProxyEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: { applyDispatcher?: boolean } = {}
): ProxySettings {
  const settings = resolveProxy(env);
  if (settings.source === 'none') return settings;

  if (settings.httpProxy) {
    env.HTTP_PROXY = settings.httpProxy;
    env.http_proxy = settings.httpProxy;
  }
  if (settings.httpsProxy) {
    env.HTTPS_PROXY = settings.httpsProxy;
    env.https_proxy = settings.httpsProxy;
  }
  if (settings.noProxy) {
    env.NO_PROXY = settings.noProxy;
    env.no_proxy = settings.noProxy;
  }

  if (options.applyDispatcher === false) return settings;

  try {
    const require = createRequire(import.meta.url);
    const undici = require('undici') as {
      EnvHttpProxyAgent?: new (options: {
        httpProxy?: string;
        httpsProxy?: string;
        noProxy?: string;
      }) => unknown;
      setGlobalDispatcher?: (dispatcher: unknown) => void;
    };
    if (typeof undici.EnvHttpProxyAgent === 'function' && undici.setGlobalDispatcher) {
      undici.setGlobalDispatcher(
        new undici.EnvHttpProxyAgent({
          httpProxy: settings.httpProxy,
          httpsProxy: settings.httpsProxy,
          noProxy: settings.noProxy,
        })
      );
    }
  } catch {
    // undici is optional: without it the app still works, it just cannot use
    // the system proxy for Node's fetch.
  }

  return settings;
}
