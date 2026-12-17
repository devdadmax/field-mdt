/**
 * Per-visitor boards. A browser keeps a random owner secret; its board name
 * is derived from that secret with SHA-256. Anyone can open a board by name
 * (that is how a board is shared), but only the holder of the secret can
 * prove the board is theirs, which is what resetting one requires. The
 * board needs no account and stores nothing about its owner.
 */

/** Board names, as used in /api/boards/:board. */
export const BOARD_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const OWNER_SECRET = /^[0-9a-f]{32}$/;

const VISITOR_BOARD = /^v-[0-9a-f]{20}$/;

export const isVisitorBoard = (board: string): boolean => VISITOR_BOARD.test(board);

const hex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');

export function newOwnerSecret(): string {
  return hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
}

export async function boardForOwner(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`field-mdt board ${secret}`));
  return `v-${hex(digest).slice(0, 20)}`;
}

/** True when `secret` is the owner secret behind visitor board `board`. */
export async function ownsBoard(board: string, secret: string | null): Promise<boolean> {
  if (!secret || !OWNER_SECRET.test(secret) || !isVisitorBoard(board)) return false;
  return (await boardForOwner(secret)) === board;
}
