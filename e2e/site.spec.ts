import { expect, test } from '@playwright/test';

test.describe('serving', () => {
  for (const path of ['/', '/dispatch', '/demo']) {
    test(`${path} is a static page with the security headers`, async ({ request }) => {
      const res = await request.get(path);
      expect(res.status()).toBe(200);
      const headers = res.headers();
      const csp = headers['content-security-policy'] ?? '';
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("connect-src 'self' wss://mdt.hardenwallace.dev");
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
