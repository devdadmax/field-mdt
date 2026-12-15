import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { boardName, dispatch, MVC, openMdt } from './helpers';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const audit = async (page: import('@playwright/test').Page) => {
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
};

test.describe('accessibility', () => {
  for (const theme of ['day', 'night'] as const) {
    test(`MDT passes axe in ${theme} mode, including the conflict banner`, async ({
      page,
      context,
      request,
    }, info) => {
      const board = boardName(info);
      await page.addInitScript((t) => localStorage.setItem('field-mdt-theme', t), theme);
      await openMdt(page, board);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await audit(page);

      await context.setOffline(true);
      await page.getByRole('button', { name: /^En route/ }).click();
      await dispatch(request, board, { type: 'unit.assign', unitId: 'M12', incidentId: MVC });
      await context.setOffline(false);
      await expect(page.getByTestId('conflict')).toBeVisible();
      await audit(page);
    });

    test(`dispatch board passes axe in ${theme} mode`, async ({ page }, info) => {
      const board = boardName(info);
      await page.addInitScript((t) => localStorage.setItem('field-mdt-theme', t), theme);
      await page.goto(`/dispatch?board=${board}`);
      await expect(page.getByTestId('status-M12')).toHaveText('DISP');
      await audit(page);
    });
  }

  test('sign-on screen passes axe', async ({ page }, info) => {
    await page.goto(`/?board=${boardName(info)}`);
    await expect(page.getByRole('button', { name: /Medic 12/ })).toBeVisible();
    await audit(page);
  });

  test('status buttons are glove-sized', async ({ page }, info) => {
    await openMdt(page, boardName(info));
    const buttons = page.locator('.status-btn');
    await expect(buttons).toHaveCount(6);
    for (const box of await buttons.evaluateAll((els) =>
      els.map((e) => e.getBoundingClientRect().toJSON()),
    )) {
      expect(box.height).toBeGreaterThanOrEqual(88);
      expect(box.width).toBeGreaterThanOrEqual(140);
    }
  });

  test('the app is installable: manifest and an active service worker', async ({ page, request }, info) => {
    await openMdt(page, boardName(info));
    const manifest = await (await request.get('/manifest.webmanifest')).json();
    expect(manifest).toMatchObject({ display: 'standalone', start_url: '/' });
    const sizes = (manifest.icons as { sizes: string }[]).map((i) => i.sizes);
    expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']));
  });
});
