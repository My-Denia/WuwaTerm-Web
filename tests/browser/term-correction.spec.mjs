import { expect, test } from '@playwright/test';
import { expectEditorValue, fillEditor, setEditorSelection } from '../helpers/editor.mjs';
import { fillPair, openWorkbench } from '../helpers/semantic-routes.mjs';

for (const [name, width, height] of [['desktop', 1440, 900], ['mobile', 390, 844]]) {
  test(`selection to term preview, selective apply and undo · ${name}`, async ({ page }) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.setViewportSize({ width, height });
    const rec = await openWorkbench(page, { capabilities: ['localized-terms-v1', 'localized-terms-candidates-v1'] });
    await page.route('**/api/terms/localized?*', route => {
      const url = new URL(route.request().url());
      const query = url.searchParams.get('q');
      return route.fulfill({ json: {
        query, source_lang: url.searchParams.get('source_lang'), request_id: 'synthetic-lookup',
        matches: [{ zh: '秧秧的信', en: 'A Letter from Yangyang', ja: null, ko: null, category: 'item', match_kind: 'prefix' }],
      } });
    });
    const source = Array.from({ length: 13 }, (_, i) => `秧秧：第${i + 1}句。`).join('\n\n');
    const target = [...Array.from({ length: 12 }, (_, i) => `Yanyang: Line ${i + 1}.`), 'No speaker here.'].join('\n\n');
    await fillPair(page, source, target);
    const capture = async (stage, locator) => {
      await locator.evaluate(el => el.scrollIntoView({ block: 'center' }));
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (process.env.TERM_LOOP_SHOTS) {
        await page.screenshot({ path: `${process.env.TERM_LOOP_SHOTS}/${name}-${stage}.png`, fullPage: false });
      }
    };
    await setEditorSelection(page, '#review-source', 0, 2);
    await page.getByTestId('lookup-selection').press('Enter');
    await expect(page.locator('#term-query')).toHaveValue('秧秧');
    const choose = page.getByTestId('use-term-pair');
    await expect(choose).toBeVisible();
    await capture('lookup', page.getByTestId('localized-terms-results'));
    await choose.press('Enter');
    await expect(page.locator('#my-terms-source')).toHaveValue('秧秧的信');
    await expect(page.locator('#my-terms-target')).toHaveValue('A Letter from Yangyang');
    await page.locator('#my-terms-source').fill('秧秧');
    await page.locator('#my-terms-target').fill('Yangyang');
    await page.getByRole('button', { name: '保存并预览全稿' }).press('Enter');
    const preview = page.getByTestId('term-preview');
    await expect(preview.getByRole('checkbox')).toHaveCount(12);
    await expect(preview).toContainText('未定位到旧译 × 1 · 未单独记录忽略状态。');
    await capture('preview', preview);
    await fillEditor(page, '#review-target', target + '!');
    await expect(preview.getByRole('button', { name: /应用所选/ })).toBeDisabled();
    await fillEditor(page, '#review-target', target);
    await preview.getByRole('button', { name: '重新检查' }).click();
    await expect(preview.getByRole('checkbox')).toHaveCount(12);
    await preview.getByRole('checkbox').first().press('Space');
    await preview.getByRole('button', { name: '应用所选（11）' }).press('Enter');
    const done = page.getByTestId('term-applied');
    await expect(done).toContainText('剩余');
    await expect(done).toContainText('复核全稿');
    await expectEditorValue(page, '#review-target', target.replaceAll('Yanyang', 'Yangyang').replace('Yangyang', 'Yanyang'));
    expect(rec.reviews).toHaveLength(0);
    await capture('applied', done);
    await done.getByRole('button', { name: '复核全稿' }).press('Enter');
    await expect.poll(() => rec.reviews.length).toBe(1);
    await done.getByRole('button', { name: '撤回本批改动' }).press('Enter');
    await expectEditorValue(page, '#review-target', target);
    await page.locator('#inspector-tab-terms').click();
    await expect(page.locator('[aria-labelledby="my-terms-title"]')).toContainText('Yangyang');
    await page.route('**/api/terms/localized?*', route => route.fulfill({ json: {
      query: '秧秧', source_lang: 'zh', request_id: 'synthetic-exact',
      matches: [{ zh: '秧秧', en: 'Yangyang', ja: null, ko: null, category: 'resonator', match_kind: 'exact' }],
    } }));
    await page.locator('#term-query').press('Enter');
    await expect(page.getByTestId('localized-conclusion')).toHaveAttribute('data-outcome', 'exact');
    await choose.click();
    await page.locator('.term-lookup .clear-input').click();
    await page.getByRole('button', { name: '保存并预览全稿' }).click();
    const collision = preview.locator('[data-skip-reason="official_collision"]');
    await expect(collision).toContainText('官方同源词');
    await expect(collision).not.toContainText('official_collision');
    await expect(preview.getByRole('button', { name: /应用所选/ })).toBeDisabled();
    await expectEditorValue(page, '#review-target', target);
    expect(errors).toEqual([]);
  });
}
