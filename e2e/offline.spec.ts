import { expect, test } from '@playwright/test';
import { boardName, boardView, CHEST, dispatch, MVC, openMdt, statusButton, unitOnBoard } from './helpers';

test.describe('offline-first MDT', () => {
  test('changes made with no signal survive a reload and reach the board when coverage returns', async ({
    page,
    context,
    request,
  }, info) => {
    const board = boardName(info);
    await openMdt(page, board);

    await context.setOffline(true);
    await statusButton(page, 'En route').click();
    await statusButton(page, 'On scene').click();
    await page.getByLabel('Note text').fill('Pt contact, conscious, 2nd floor');
    await page.getByRole('button', { name: 'Add note' }).click();

    await expect(page.getByTestId('conn-state')).toHaveText('No signal');
    await expect(page.getByTestId('queued')).toHaveText('3 queued');
    await expect(statusButton(page, 'On scene')).toHaveAttribute('aria-pressed', 'true');

    // Reload with no network: the service worker serves the shell, IndexedDB the outbox.
    await page.reload();
    await expect(page.locator('#unit-label')).toHaveText('Medic 12 · ONS');
    await expect(page.getByTestId('queued')).toHaveText('3 queued');
    await expect(page.getByTestId('timeline-entry').filter({ hasText: '2nd floor' })).toContainText('Queued');

    // Nothing has left the device yet.
    expect((await unitOnBoard(request, board, 'M12')).status).toBe('DISP');

    await context.setOffline(false);
    await expect.poll(async () => (await unitOnBoard(request, board, 'M12')).status).toBe('ONS');
    await expect(page.getByTestId('conn-state')).toHaveText('Synced');
    await expect(page.getByTestId('queued')).toHaveCount(0);

    const view = await boardView(request, board);
    const timeline = view.incidents.find((i) => i.id === CHEST)?.timeline ?? [];
    expect(timeline.filter((e) => e.text === 'Pt contact, conscious, 2nd floor')).toHaveLength(1);
    expect(timeline.map((e) => e.text)).toEqual(
      expect.arrayContaining(['Medic 12 En route', 'Medic 12 On scene']),
    );

    // And the dispatcher's screen shows it.
    const consolePage = await context.newPage();
    await consolePage.goto(`/dispatch?board=${board}`);
    await expect(consolePage.getByTestId('status-M12')).toHaveText('ONS');
  });

  test('dispatch reassigns the unit while it is offline: the conflict is shown and acknowledged', async ({
    page,
    context,
    request,
  }, info) => {
    const board = boardName(info);
    await openMdt(page, board);

    await context.setOffline(true);
    await statusButton(page, 'En route').click();
    await dispatch(request, board, { type: 'unit.assign', unitId: 'M12', incidentId: MVC });
    await context.setOffline(false);

    const alert = page.getByTestId('conflict');
    await expect(alert).toContainText('Dispatch changed your assignment');
    await expect(alert).toContainText('INC-0002');
    await expect(page.getByTestId('incident-number')).toHaveText('INC-0002');
    // The board kept the dispatcher's assignment.
    expect(await unitOnBoard(request, board, 'M12')).toMatchObject({ status: 'DISP', incidentId: MVC });
    expect((await boardView(request, board)).conflicts).toHaveLength(1);

    await alert.getByRole('button', { name: 'Got it' }).click();
    await expect(alert).toHaveCount(0);
    await expect.poll(async () => (await boardView(request, board)).conflicts.length).toBe(0);

    const old = (await boardView(request, board)).incidents.find((i) => i.id === CHEST);
    expect(old?.timeline.some((e) => e.kind === 'late-status' && e.late)).toBe(true);
  });

  test('a status disagreement is resolved explicitly from the MDT', async ({
    page,
    context,
    request,
  }, info) => {
    const board = boardName(info);
    await openMdt(page, board);

    await context.setOffline(true);
    await statusButton(page, 'En route').click();
    // Meanwhile dispatch marks the unit on scene from a radio call.
    await dispatch(request, board, {
      type: 'unit.status',
      unitId: 'M12',
      status: 'ONS',
      incidentId: CHEST,
      fromStatus: 'DISP',
      baseSeq: 6,
    });
    await context.setOffline(false);

    const alert = page.getByTestId('conflict');
    await expect(alert).toContainText('Status disagreement');
    expect((await unitOnBoard(request, board, 'M12')).status).toBe('ONS');

    await alert.getByRole('button', { name: 'Mine: En route' }).click();
    await expect(alert).toHaveCount(0);
    await expect.poll(async () => (await unitOnBoard(request, board, 'M12')).status).toBe('ENR');
    await expect(page.locator('#unit-label')).toHaveText('Medic 12 · ENR');
  });

  test('a reply lost mid-sync does not duplicate the note', async ({ page, context, request }, info) => {
    const board = boardName(info);
    await openMdt(page, board);

    let cut = false;
    await context.route(`**/api/boards/${board}/units/M12/sync`, async (route) => {
      const body = route.request().postDataJSON() as { ops: unknown[] };
      if (!cut && body.ops.length > 0) {
        cut = true;
        // The board commits the batch; the device never hears back.
        await route.fetch();
        await route.abort('connectionreset');
        return;
      }
      await route.continue();
    });

    await page.getByRole('button', { name: 'Patient contact' }).click();
    await expect.poll(() => cut).toBe(true);
    await expect(page.getByTestId('conn-state')).toHaveText('Synced', { timeout: 15_000 });

    const view = await boardView(request, board);
    const notes = view.incidents
      .find((i) => i.id === CHEST)
      ?.timeline.filter((e) => e.text === 'Patient contact');
    expect(notes).toHaveLength(1);
  });

  test('the dead-zone switch queues changes without touching the network', async ({
    page,
    request,
  }, info) => {
    const board = boardName(info);
    await openMdt(page, board);

    let syncCalls = 0;
    page.on('request', (r) => {
      if (r.url().includes('/sync')) syncCalls += 1;
    });

    const deadZone = page.getByRole('button', { name: 'Dead zone' });
    await deadZone.click();
    await expect(deadZone).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('conn-state')).toHaveText('Dead zone (simulated)');
    const before = syncCalls;
    await statusButton(page, 'En route').click();
    await expect(page.getByTestId('queued')).toHaveText('1 queued');
    await page.waitForTimeout(6000);
    expect(syncCalls).toBe(before);
    expect((await unitOnBoard(request, board, 'M12')).status).toBe('DISP');

    await deadZone.click();
    await expect(deadZone).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(async () => (await unitOnBoard(request, board, 'M12')).status).toBe('ENR');
    await expect(page.getByTestId('conn-state')).toHaveText('Synced');
  });

  test('clearing a call takes a second tap', async ({ page, request }, info) => {
    const board = boardName(info);
    await openMdt(page, board);

    const avl = statusButton(page, 'Available');
    await avl.click();
    await expect(avl).toContainText('Tap again to clear call');
    expect((await unitOnBoard(request, board, 'M12')).status).toBe('DISP');

    await avl.click();
    await expect(page.getByRole('heading', { name: 'No assigned call' })).toBeVisible();
    await expect.poll(async () => (await unitOnBoard(request, board, 'M12')).incidentId).toBeNull();
    await expect(statusButton(page, 'En route')).toHaveAttribute('aria-disabled', 'true');
  });

  test('a new assignment is pushed to the MDT: no polling while the socket is up', async ({
    page,
    request,
  }, info) => {
    const board = boardName(info);
    await openMdt(page, board, 'L3');
    await expect(page.getByRole('heading', { name: 'No assigned call' })).toBeVisible();

    const apiCalls: string[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).pathname.startsWith('/api/')) apiCalls.push(r.url());
    });
    // Longer than the fallback poll interval: an idle MDT with a live socket makes no requests.
    await page.waitForTimeout(25_000);
    expect(apiCalls).toEqual([]);

    await dispatch(request, board, { type: 'unit.assign', unitId: 'L3', incidentId: MVC });
    await expect(page.getByTestId('incident-number')).toHaveText('INC-0002');
    await expect(page.getByTestId('incident-address')).toHaveText('County Rd 9 at Mill Creek Rd');
    expect(apiCalls).toEqual([]);
  });
});
