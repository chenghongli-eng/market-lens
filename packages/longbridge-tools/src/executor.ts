import { execa } from 'execa';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { LongBridgeError, isLongBridgeError } from './errors.ts';

export interface ExecutorOptions {
  timeout?: number;
}

/**
 * Locate the Longbridge CLI.
 *
 * `execa('longbridge', …)` only finds the binary when it is on the PATH of
 * the Electron main process — desktop launchers often start with a minimal
 * PATH that misses `~/.local/bin`, where a user-level install lands. Resolve
 * the binary explicitly so the CLI is found regardless of how the app was
 * started.
 */
export function resolveLongbridgeBinary(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.LONGBRIDGE_CLI_PATH;
  if (explicit && explicit.trim() !== '') return explicit.trim();

  const names = process.platform === 'win32' ? ['longbridge.exe', 'longbridge.cmd'] : ['longbridge'];
  const dirs = (env.PATH ?? '').split(delimiter).filter((dir) => dir !== '');
  const home = env.HOME ?? homedir();
  const extraDirs = [join(home, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin'];

  for (const dir of [...dirs, ...extraDirs]) {
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Not executable (or missing) — try the next candidate.
      }
    }
  }

  // Not found: let execa report ENOENT with the usual "not installed" error.
  return 'longbridge';
}

export async function executeLongBridge(
  args: string[],
  options: ExecutorOptions = {}
): Promise<string> {
  const { timeout = 30000 } = options;

  try {
    const { stdout } = await execa(resolveLongbridgeBinary(), args, {
      timeout,
    });
    return stdout;
  } catch (error) {
    throw normalizeLongBridgeError(error);
  }
}

interface ExecaLikeError extends Error {
  code?: string;
  timedOut?: boolean;
  stderr?: string;
  stdout?: string;
}

export function normalizeLongBridgeError(error: unknown): LongBridgeError {
  if (isLongBridgeError(error)) {
    return error;
  }

  if (error instanceof Error) {
    const execaError = error as ExecaLikeError;
    const details = `${error.message}\n${execaError.stderr ?? ''}\n${execaError.stdout ?? ''}`.toLowerCase();

    if (execaError.code === 'ENOENT' || details.includes('enoent')) {
      return new LongBridgeError('LongBridge CLI is not installed or not on PATH', 'LONGBRIDGE_NOT_INSTALLED');
    }
    if (execaError.timedOut || details.includes('timed out') || details.includes('timeout')) {
      return new LongBridgeError('LongBridge command timed out', 'LONGBRIDGE_TIMEOUT');
    }
    if (
      details.includes('429002') ||
      details.includes('rate limited') ||
      details.includes('request is limited') ||
      details.includes('slow down request frequency')
    ) {
      return new LongBridgeError(
        'LongBridge API rate limit reached. Wait a moment and retry.',
        'LONGBRIDGE_RATE_LIMITED'
      );
    }
    if (
      details.includes('not authenticated') ||
      details.includes('authentication failed') ||
      details.includes('auth required') ||
      details.includes('unauthorized') ||
      details.includes('oauth failed') ||
      details.includes('please login') ||
      details.includes('please log in')
    ) {
      return new LongBridgeError('LongBridge authentication is required', 'LONGBRIDGE_NOT_AUTHED');
    }

    return new LongBridgeError(error.message, 'LONGBRIDGE_UNKNOWN');
  }

  return new LongBridgeError('Unknown LongBridge failure', 'LONGBRIDGE_UNKNOWN');
}
