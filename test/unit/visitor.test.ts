import { describe, expect, it } from 'vitest';
import {
  BOARD_NAME,
  boardForOwner,
  isVisitorBoard,
  newOwnerSecret,
  OWNER_SECRET,
  ownsBoard,
} from '../../src/shared/visitor';

describe('per-visitor boards', () => {
  it('derives a stable, valid board name from the owner secret', async () => {
    const secret = newOwnerSecret();
    expect(secret).toMatch(OWNER_SECRET);
    const board = await boardForOwner(secret);
    expect(board).toMatch(BOARD_NAME);
    expect(isVisitorBoard(board)).toBe(true);
    expect(await boardForOwner(secret)).toBe(board);
    expect(await boardForOwner(newOwnerSecret())).not.toBe(board);
  });

  it('proves ownership only with the right secret, and only for visitor boards', async () => {
    const secret = newOwnerSecret();
    const board = await boardForOwner(secret);
    expect(await ownsBoard(board, secret)).toBe(true);
    expect(await ownsBoard(board, newOwnerSecret())).toBe(false);
    expect(await ownsBoard(board, null)).toBe(false);
    expect(await ownsBoard(board, secret.toUpperCase())).toBe(false);
    expect(await ownsBoard('demo', secret)).toBe(false);
  });
});
