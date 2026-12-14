import { test, expect } from '@playwright/test';

const BASE = process.env.WUWATERM_BROWSER_URL ?? '';

const POOL = {
  status: 'available',
  translation_enabled: true,
  terms: { used: 0, limit: 100, remaining: 100 },
  translations: { used: 0, limit: 100, remaining: 100 },
  characters: { used: 0, limit: 10000, remaining: 10000 },
  reviews: { used: 0, limit: 60, remaining: 60 },
  reset_at: '2099-01-01T00:00:00Z',
};

async function openWithCapabilities(page, { capabilities = ['localized-terms-v1'], localizedReply } = {}) {
  const traffic = { terms: [], localized: [] };
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === '/api/capabilities') {
      return route.fulfill({ json: { capabilities, request_id: 'synthetic-caps' } });
    }
    if (path === '/api/pool') return route.fulfill({ json: POOL });
    if (path === '/api/terms') {
      traffic.terms.push(url.searchParams.get('q'));
      return route.fulfill({
        json: {
          query: url.searchParams.get('q') ?? '',
          matches: [{ zh: '今汐', en: 'Jinhsi', category: 'resonator', reason: 'exact', score: 100 }],
          request_id: 'req-bilingual',
        },
      });
    }
    if (path === '/api/terms/localized') {
      const q = url.searchParams.get('q') ?? '';
      const sourceLang = url.searchParams.get('source_lang') ?? '';
      traffic.localized.push({ q, sourceLang });
      if (localizedReply) return localizedReply(route, { q, sourceLang });
      return route.fulfill({
        json: {
          query: q,
          source_lang: sourceLang,
          matches: [
            { zh: '今汐', en: 'Jinhsi', ja: '今汐', ko: '금희', category: 'resonator' },
            { zh: '今汐（衍生）', en: 'Jinhsi Derived', ja: '今汐', ko: null, category: 'item' },
          ],
          request_id: 'req-localized-1',
        },
      });
    }
    throw new Error(`Unexpected API request: ${path}`);
  });
  await page.goto(BASE + '/');
  await expect(page.locator('.pool-strip')).toContainText('100', { timeout: 30_000 });
  return traffic;
}

test('without localized-terms-v1 capability, quick lookup keeps bilingual UI unchanged', async ({ page }) => {
  await openWithCapabilities(page, { capabilities: [] });
  await expect(page.getByTestId('term-lookup-mode')).toHaveCount(0);
  await page.locator('#term-query').fill('今汐');
  await page.locator('.term-lookup').getByRole('button', { name: '查术语', exact: true }).click();
  await expect(page.locator('.terms-results .term-result').first()).toContainText('Jinhsi');
});

test('localized-terms-v1 enables explicit 4-language lookup with null dash display and non-empty copy chips', async ({ page }) => {
  const traffic = await openWithCapabilities(page);
  await expect(page.getByTestId('term-lookup-mode')).toBeVisible();
  await expect(page.getByTestId('term-mode-bilingual')).toHaveAttribute('aria-pressed', 'true');

  // Switch to 4-lang mode and choose Japanese explicitly (no idle fetch on mode/language switch).
  await page.getByTestId('term-mode-localized').click();
  await expect(page.getByTestId('term-localized-lang')).toBeVisible();
  await page.getByTestId('term-lang-ja').click();
  expect(traffic.terms).toEqual([]);
  expect(traffic.localized).toEqual([]);

  await page.locator('#term-query').fill('今汐');
  await page.locator('.term-lookup').getByRole('button', { name: '查术语', exact: true }).click();

  const cards = page.getByTestId('localized-term-result');
  await expect(cards).toHaveCount(2);
  expect(traffic.terms).toEqual([]);
  expect(traffic.localized).toEqual([{ q: '今汐', sourceLang: 'ja' }]);

  // First card: all four languages present, four copy buttons.
  const first = cards.nth(0);
  await expect(first.locator('[data-lang="zh"] dd')).toHaveText('今汐');
  await expect(first.locator('[data-lang="en"] dd')).toHaveText('Jinhsi');
  await expect(first.locator('[data-lang="ja"] dd')).toHaveText('今汐');
  await expect(first.locator('[data-lang="ko"] dd')).toHaveText('금희');
  await expect(first.getByRole('button', { name: '复制中文', exact: true })).toBeVisible();
  await expect(first.getByRole('button', { name: '复制英文', exact: true })).toBeVisible();
  await expect(first.getByRole('button', { name: '复制日文', exact: true })).toBeVisible();
  await expect(first.getByRole('button', { name: '复制韩文', exact: true })).toBeVisible();

  // Second card: queried ja is present while non-queried ko is null, showing "—" and omitting Copy Korean.
  const second = cards.nth(1);
  await expect(second.locator('[data-lang="ja"] dd')).toHaveText('今汐');
  await expect(second.locator('[data-lang="ko"] dd')).toHaveText('—');
  await expect(second.getByRole('button', { name: '复制中文', exact: true })).toBeVisible();
  await expect(second.getByRole('button', { name: '复制英文', exact: true })).toBeVisible();
  await expect(second.getByRole('button', { name: '复制日文', exact: true })).toBeVisible();
  await expect(second.getByRole('button', { name: '复制韩文', exact: true })).toHaveCount(0);
});

test('copy feedback resets on new query and surfaces a visible notice when clipboard write fails', async ({ page }) => {
  await page.addInitScript(() => {
    window.__clipboardMode = 'ok';
    window.__copiedTexts = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          if (window.__clipboardMode === 'fail') throw new Error('denied');
          window.__copiedTexts.push(text);
        },
      },
    });
  });

  await openWithCapabilities(page, {
    localizedReply: (route, { q, sourceLang }) => route.fulfill({
      json: {
        query: q,
        source_lang: sourceLang,
        matches: q === '今汐'
          ? [{ zh: '今汐', en: 'Jinhsi', ja: '今汐', ko: '금희', category: 'resonator' }]
          : [{ zh: '声骸', en: 'Echo', ja: '音骸', ko: '에코', category: 'item' }],
        request_id: `req-${q}`,
      },
    }),
  });

  await page.getByTestId('term-mode-localized').click();
  await page.getByTestId('term-lang-ja').click();
  await page.locator('#term-query').fill('今汐');
  await page.locator('.term-lookup').getByRole('button', { name: '查术语', exact: true }).click();
  const card = page.getByTestId('localized-term-result').first();
  await expect(card.locator('[data-lang="ja"] dd')).toHaveText('今汐');

  // Copy Japanese surface, then immediately submit a new query within the 2s feedback window.
  await card.getByRole('button', { name: '复制日文', exact: true }).click();
  await expect(card.getByRole('button', { name: '已复制', exact: true })).toHaveCount(1);

  await page.locator('#term-query').fill('音骸');
  await page.locator('.term-lookup').getByRole('button', { name: '查术语', exact: true }).click();
  await expect(card.locator('[data-lang="ja"] dd')).toHaveText('音骸');
  // Immediate (non-retrying) assertion: prior "Copied" state must clear the instant the new result renders.
  expect(await card.getByRole('button', { name: '已复制', exact: true }).count()).toBe(0);
  await expect(card.getByRole('button', { name: '复制日文', exact: true })).toBeVisible();

  // Clipboard failure shows a visible manual-copy notice instead of silently doing nothing.
  await page.evaluate(() => { window.__clipboardMode = 'fail'; });
  await card.getByRole('button', { name: '复制日文', exact: true }).click();
  await expect(page.getByTestId('copy-failed-notice')).toContainText('剪贴板');
});

test('503 localized_terms_unavailable degrades cleanly and never falls back to bilingual /api/terms', async ({ page }) => {
  const traffic = await openWithCapabilities(page, {
    localizedReply: route => route.fulfill({
      status: 503,
      json: { status: 'unavailable', reason: 'localized_terms_unavailable', request_id: 'req-503-loc' },
    }),
  });
  await page.getByTestId('term-mode-localized').click();
  await page.getByTestId('term-lang-ko').click();
  await page.locator('#term-query').fill('금희');
  await page.locator('.term-lookup').getByRole('button', { name: '查术语', exact: true }).click();

  await expect(page.locator('.term-lookup .error-panel')).toContainText('四语官方词表');
  await expect(page.locator('.term-lookup .request-id code')).toHaveText('req-503-loc');
  expect(traffic.terms).toEqual([]);
  expect(traffic.localized).toEqual([{ q: '금희', sourceLang: 'ko' }]);
});

for (const viewport of [{ width: 1440, height: 900, label: '1440px' }, { width: 390, height: 844, label: '390px' }]) {
  test(`localized 4-lang cards have no horizontal overflow at ${viewport.label}`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await openWithCapabilities(page, {
      localizedReply: (route, { q, sourceLang }) => route.fulfill({
        json: {
          query: q,
          source_lang: sourceLang,
          matches: [{
            zh: '超长官方术语名称示例（共鸣解放形态）',
            en: 'SupercalifragilisticOfficialResonatorLiberationTermName',
            ja: 'とても長い公式日本語ゲーム用語テスト文字列',
            ko: '매우긴공식한국어게임용어테스트문자열입니다',
            category: 'resonator',
          }],
          request_id: 'req-layout',
        },
      }),
    });
    await page.getByTestId('term-mode-localized').click();
    await page.getByTestId('term-lang-ja').click();
    await page.locator('#term-query').fill('音骸');
    await page.locator('.term-lookup').getByRole('button', { name: '查术语', exact: true }).click();
    await expect(page.getByTestId('localized-term-result')).toHaveCount(1);

    const geometry = await page.evaluate(() => {
      const box = document.querySelector('.term-lookup').getBoundingClientRect();
      const root = document.documentElement;
      return { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth, left: box.left, right: box.right };
    });
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);
    expect(geometry.left).toBeGreaterThanOrEqual(0);
    expect(geometry.right).toBeLessThanOrEqual(geometry.clientWidth);
  });
}
