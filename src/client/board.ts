/**
 * Which board a page works on. By default every browser gets its own board,
 * so visitors to the public demo never see or reset each other's changes.
 * `?board=<name>` opens another board deliberately, for example one someone
 * shared; that board is used but never reset from here.
 */
import { BOARD_NAME, boardForOwner, newOwnerSecret, OWNER_SECRET } from '../shared/visitor';

const SECRET_KEY = 'field-mdt-owner';

export interface BoardChoice {
  board: string;
  /** This browser's own board: it may reset it. */
  own: boolean;
  /** The owner secret, sent only with a reset of the own board. */
  secret: string | null;
}

function ownerSecret(): string {
  try {
    const saved = localStorage.getItem(SECRET_KEY);
    if (saved && OWNER_SECRET.test(saved)) return saved;
    const fresh = newOwnerSecret();
    localStorage.setItem(SECRET_KEY, fresh);
    return fresh;
  } catch {
    // Storage blocked: a board for this page load only.
    return newOwnerSecret();
  }
}

export async function chooseBoard(search: string = location.search): Promise<BoardChoice> {
  const secret = ownerSecret();
  const mine = await boardForOwner(secret);
  const asked = new URLSearchParams(search).get('board');
  if (asked && asked !== mine && BOARD_NAME.test(asked)) return { board: asked, own: false, secret: null };
  return { board: mine, own: true, secret };
}

/** Path to a page on the given board. */
export const boardPath = (page: string, board: string, extra: Record<string, string> = {}): string =>
  `${page}?${new URLSearchParams({ board, ...extra })}`;
