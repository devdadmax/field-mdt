/**
 * Limits that keep a public demo inside a small, shared Cloudflare budget.
 * Each one is documented in the README ("Limits on the public demo").
 */

/**
 * Ops a board accepts in total, seed included. With notes capped at 1000
 * characters this keeps the projection row and the board views well under
 * a few megabytes. A full board refuses new ops (HTTP 409 `board_full`)
 * until it is reset or cleaned up; retries of ops it already has are still
 * answered, so no device is left with an op it cannot clear.
 */
export const MAX_BOARD_OPS = 1000;

/** A board with no requests and no open sockets for this long deletes itself. */
export const IDLE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The idle alarm is only moved when it would move by more than this, so a
 * busy board does not write its alarm on every request.
 */
export const ALARM_SLACK_MS = 60 * 60 * 1000;

/** Open WebSockets (MDTs and dispatch consoles together) per board. */
export const MAX_SOCKETS_PER_BOARD = 16;
