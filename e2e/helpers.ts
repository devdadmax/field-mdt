import { type APIRequestContext, expect, type Page, type TestInfo } from '@playwright/test';
import type { BoardView } from '../src/shared/protocol';

/** One board (one Durable Object) per test, so tests can run in parallel. */
export const boardName = (info: TestInfo): string =>
  `e2e-${info.workerIndex}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

export const CHEST = 'demo-chest-pain';
export const MVC = 'demo-mvc';

export async function openMdt(page: Page, board: string, unit = 'M12'): Promise<void> {
  await page.goto(`/?board=${board}&unit=${unit}`);
  await expect(page.getByTestId('conn-state')).toHaveText('Synced');
  // The app shell must be precached and controlling the page before the network goes away.
  await page.waitForFunction(async () => {
    await navigator.serviceWorker.ready;
    return navigator.serviceWorker.controller !== null;
  });
}

export async function boardView(request: APIRequestContext, board: string): Promise<BoardView> {
  const res = await request.get(`/api/boards/${board}/board`);
  expect(res.ok()).toBe(true);
  return res.json();
}

export async function unitOnBoard(request: APIRequestContext, board: string, unit: string) {
  const view = await boardView(request, board);
  const found = view.units.find((u) => u.id === unit);
  if (!found) throw new Error(`no unit ${unit}`);
  return found;
}

/** Sends one dispatcher op straight to the board, as another console would. */
export async function dispatch(request: APIRequestContext, board: string, op: Record<string, unknown>) {
  const res = await request.post(`/api/boards/${board}/dispatch`, {
    data: { protocol: 1, ops: [{ ...op, opId: crypto.randomUUID(), at: new Date().toISOString() }] },
  });
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { results: { outcome: string }[] };
  expect(body.results[0]?.outcome).toBe('applied');
}

export const statusButton = (page: Page, label: string) =>
  page.getByRole('button', { name: new RegExp(`^${label}`) });
