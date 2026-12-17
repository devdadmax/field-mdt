import { test as base } from '@playwright/test';

/**
 * Every test is its own client as far as the per-client rate limits are
 * concerned, the way separate visitors are. Locally `wrangler dev` keeps a
 * CF-Connecting-IP header the client sends; in production Cloudflare sets
 * it, so this cannot be used to dodge the limits there.
 */
export const test = base.extend({
  extraHTTPHeaders: async ({ extraHTTPHeaders }, use, info) => {
    await use({ ...extraHTTPHeaders, 'cf-connecting-ip': `e2e-${info.workerIndex}-${info.testId}` });
  },
});

export { expect } from '@playwright/test';
