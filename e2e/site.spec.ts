import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';

test.describe('serving', () => {
  for (const path of ['/', '/dispatch', '/demo']) {
    test(`${path} is a static page with the security headers`, async ({ request }) => {
      const res = await request.get(path);
      expect(res.status()).toBe(200);
      const headers = res.headers();
      const csp = headers['content-security-policy'] ?? '';
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("connect-src 'self' https://cloudflareinsights.com wss://mdt.hardenwallace.dev");
      expect(csp).toContain("worker-src 'self'");
      expect(csp).toContain("frame-ancestors 'self'");
      expect(csp).toContain("object-src 'none'");
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers['referrer-policy']).toBe('no-referrer');
      expect(headers['x-frame-options']).toBe('SAMEORIGIN');
    });
  }

  test('the service worker is always revalidated, hashed assets are cached for good', async ({
    page,
    request,
  }) => {
    expect((await request.get('/sw.js')).headers()['cache-control']).toBe('no-cache');
    await page.goto('/demo');
    const script = await page.locator('script[type="module"]').first().getAttribute('src');
    expect(script).toMatch(/^\/assets\//);
    expect((await request.get(script ?? '')).headers()['cache-control']).toBe(
      'public, max-age=31536000, immutable',
    );
  });

  test('an unknown page gets the static 404 page', async ({ page }) => {
    const res = await page.goto('/no-such-page');
    expect(res?.status()).toBe(404);
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Side-by-side demo' })).toHaveAttribute('href', '/demo');
  });

  test('API responses are data only', async ({ request }) => {
    const res = await request.get('/api/health');
    expect(res.headers()['x-content-type-options']).toBe('nosniff');
    expect(res.headers()['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
  });
});

test.describe('sharing', () => {
  for (const [path, title] of [
    ['/', 'Field MDT: offline-first mobile data terminal'],
    ['/dispatch', 'Field MDT: dispatch board'],
    ['/demo', 'Field MDT: side-by-side demo'],
  ] as const) {
    test(`${path} has a canonical URL and link preview tags`, async ({ page }) => {
      await page.goto(path);
      const url = `https://mdt.hardenwallace.dev${path}`;
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', url);
      await expect(page.locator('meta[property="og:url"]')).toHaveAttribute('content', url);
      await expect(page.locator('meta[property="og:title"]')).toHaveAttribute('content', title);
      await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
        'content',
        'https://mdt.hardenwallace.dev/icons/icon-512.png',
      );
      const description = await page.locator('meta[name="description"]').getAttribute('content');
      expect(description).toMatch(/synthetic data/);
      await expect(page.locator('meta[property="og:description"]')).toHaveAttribute(
        'content',
        description ?? '',
      );
    });
  }

  test('the demo credits the project once and keeps the safety notice in view', async ({ page }) => {
    await page.goto('/demo');
    const credit = page.locator('body > footer.credit');
    await expect(credit).toBeVisible();
    await expect(credit.getByRole('link', { name: 'About this project' })).toHaveAttribute(
      'href',
      'https://hardenwallace.dev/projects/field-mdt',
    );
    await expect(credit.getByRole('link', { name: 'Source on GitHub' })).toHaveAttribute(
      'href',
      'https://github.com/devdadmax/field-mdt',
    );
    await expect(page.getByText('not for real emergencies', { exact: false }).first()).toBeVisible();
    // The framed MDT and board do not repeat it.
    const mdt = page.frameLocator('#mdt-frame');
    await expect(mdt.getByTestId('conn-state')).toHaveText('Synced');
    await expect(mdt.locator('footer.credit')).toBeHidden();
    await expect(page.frameLocator('#board-frame').locator('footer.credit')).toBeHidden();
  });

  test('the MDT shows the notice and credit on its own', async ({ page }) => {
    await page.goto('/');
    await expect(
      page.getByText('Demo software with synthetic data. Not for real emergencies.'),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Source on GitHub' })).toBeVisible();
  });

  test('the demo page passes axe, frames included', async ({ page }) => {
    await page.goto('/demo');
    await expect(page.frameLocator('#mdt-frame').getByTestId('conn-state')).toHaveText('Synced');
    await expect(page.frameLocator('#board-frame').getByTestId('status-M12')).toHaveText('DISP');
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(
      results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
    ).toEqual([]);
  });

  test('robots.txt is static and keeps crawlers off the API', async ({ request }) => {
    const res = await request.get('/robots.txt');
    expect(res.status()).toBe(200);
    expect(await res.text()).toContain('Disallow: /api/');
  });
});
