import { afterAll, beforeAll, expect, it } from 'bun:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { ApiResult, AppPreferencesSnapshot } from '@marketlens/core';
import type { LocalePreference } from '@marketlens/i18n';
import { installHappyDom } from '../test/setupHappyDom';
import { MarketLensClientProvider, fallbackClient, type MarketLensClient } from '../client';
import { I18nProvider, useI18n } from './I18nProvider';

/**
 * Locale switching (V8 spec §14–20, §89–90).
 *
 * The renderer owns a single i18next instance wired to the main-owned locale
 * preference. These tests cover the two transports:
 *   - the browser fallback client (no Electron preload / no IPC),
 *   - an Electron-style client that answers over IPC.
 */

let restore: () => void;
beforeAll(() => {
  restore = installHappyDom().restore;
});
afterAll(() => restore());

function Probe() {
  const { locale, preference, ready, changeLanguage, t } = useI18n();
  return (
    <div>
      <span data-testid="locale">{locale}</span>
      <span data-testid="pref">{preference}</span>
      <span data-testid="ready">{String(ready)}</span>
      <span data-testid="label">{t('navigation.today')}</span>
      <button onClick={() => void changeLanguage('zh-CN')}>switch</button>
    </div>
  );
}

async function render(container: HTMLElement, client: MarketLensClient) {
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <MarketLensClientProvider client={client}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </MarketLensClientProvider>
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  return root;
}

const text = (container: HTMLElement, testId: string) =>
  container.querySelector(`[data-testid="${testId}"]`)?.textContent ?? '';

it('applies a zh-CN switch in the browser fallback (no Electron IPC)', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  await render(container, fallbackClient);

  expect(text(container, 'locale')).toBe('en-US');

  const button = container.querySelector('button') as HTMLButtonElement;
  await act(async () => {
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

  expect(text(container, 'locale')).toBe('zh-CN');
  expect(text(container, 'pref')).toBe('zh-CN');
  expect(text(container, 'label')).toBe('今日');
});

it('keeps the fallback preference across a reload', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  await render(container, fallbackClient);

  const button = container.querySelector('button') as HTMLButtonElement;
  await act(async () => {
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

  const second = document.createElement('div');
  document.body.appendChild(second);
  await render(second, fallbackClient);
  expect(text(second, 'locale')).toBe('zh-CN');
  expect(text(second, 'label')).toBe('今日');
});

it('boots in the locale the main process reports', async () => {
  const snapshot: AppPreferencesSnapshot = {
    preference: 'zh-CN',
    systemLocale: 'zh-CN',
    effectiveLocale: 'zh-CN',
  };
  const electronClient: MarketLensClient = {
    ...fallbackClient,
    prefs: {
      get: async (): Promise<ApiResult<AppPreferencesSnapshot>> => ({ ok: true, data: snapshot }),
      update: async (locale: LocalePreference): Promise<ApiResult<AppPreferencesSnapshot>> => ({
        ok: true,
        data: {
          preference: locale,
          systemLocale: 'zh-CN',
          effectiveLocale: locale === 'zh-CN' ? 'zh-CN' : 'en-US',
        },
      }),
    },
  };

  const container = document.createElement('div');
  document.body.appendChild(container);
  await render(container, electronClient);

  expect(text(container, 'locale')).toBe('zh-CN');
  expect(text(container, 'label')).toBe('今日');
});
