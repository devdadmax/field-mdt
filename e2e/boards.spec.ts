import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { statusButton } from './helpers';

/** The board a page's frames point at. */
async function demoBoard(page: Page): Promise<string> {
  await page.goto('/demo');
  const src = await page.locator('#board-frame').getAttribute('src');
  const board = new URL(src ?? '', 'http://x').searchParams.get('board');
  if (!board) throw new Error('demo frame has no board');
  return board;
}

const visitor = (context: BrowserContext) => context.newPage();

test.describe('per-visitor boards', () => {
  test('each visitor gets their own board, and keeps it', async ({ browser, page }) => {
    const mine = await demoBoard(page);
    expect(mine).toMatch(/^v-[0-9a-f]{20}$/);
    expect(await demoBoard(page)).toBe(mine);

    const other = await browser.newContext();
    try {
      const theirs = await demoBoard(await visitor(other));
      expect(theirs).toMatch(/^v-[0-9a-f]{20}$/);
      expect(theirs).not.toBe(mine);
    } finally {
      await other.close();
    }
  });

  test('the demo runs on that board: an MDT change shows on the dispatch frame', async ({ page }) => {
    const board = await demoBoard(page);
    const mdt = page.frameLocator('#mdt-frame');
    const dispatch = page.frameLocator('#board-frame');
    await expect(mdt.getByTestId('conn-state')).toHaveText('Synced');
    await expect(mdt.getByText(`Board: ${board}`)).toBeVisible();
    await expect(dispatch.getByText('(your board)')).toBeVisible();

    await mdt.getByRole('button', { name: /^En route/ }).click();
    await expect(dispatch.getByTestId('status-M12')).toHaveText('ENR');
  });

  test('a visitor can reset their own board, but not one shared with them', async ({ browser, page }) => {
    const mine = await demoBoard(page);
    await page.goto(`/?board=${mine}&unit=M12`);
    await statusButton(page, 'En route').click();
    await expect(page.getByTestId('conn-state')).toHaveText('Synced');

    const console_ = await page.context().newPage();
    await console_.goto('/dispatch');
    await expect(console_.getByTestId('status-M12')).toHaveText('ENR');
    console_.on('dialog', (dialog) => void dialog.accept());
    await console_.getByRole('button', { name: 'Reset demo board' }).click();
    await expect(console_.getByTestId('status-M12')).toHaveText('DISP');
    // The MDT notices the board went back in time and pulls the fresh state.
    await expect(page.locator('#unit-label')).toHaveText('Medic 12 · DISP');

    // Someone else opening a link to this board can use it, but gets no reset.
    const other = await browser.newContext();
    try {
      const theirs = await visitor(other);
      await theirs.goto(`/dispatch?board=${mine}`);
      await expect(theirs.getByTestId('status-M12')).toHaveText('DISP');
      await expect(theirs.getByText(`(board ${mine})`)).toBeVisible();
      await expect(theirs.getByRole('button', { name: 'Reset demo board' })).toBeHidden();
      await expect(theirs.getByRole('link', { name: 'Open your own board' })).toHaveAttribute(
        'href',
        '/dispatch',
      );
      const res = await theirs.request.post(`/api/boards/${mine}/reset`, { data: {} });
      expect(res.status()).toBe(403);
    } finally {
      await other.close();
    }
  });
});
