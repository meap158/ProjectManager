import type { AgentSession } from './types.js';

export const DRAFT_HOLD_MS = 120_000;
export const DRAFT_REFUSAL =
  "You have unsent text in the chat's input box. Send or clear it first, or type in the box below the chat.";

/** Whether the last unsent editing key still reserves the CLI input for its owner. */
export function ownerDrafting(
  session: Pick<AgentSession, 'lastKeyAt'> | null | undefined,
  now = Date.now(),
): boolean {
  const at = session?.lastKeyAt ? Date.parse(session.lastKeyAt) : NaN;
  return Number.isFinite(at) && now - at < DRAFT_HOLD_MS;
}
