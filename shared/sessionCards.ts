import type { AgentSession, SessionCard } from './types.js';

/**
 * Whether a session owns a card (PM-1088). Ownership covers every card in its queue, not only
 * the focus one (AgentSession.cardId). Server responses always carry `cards`; older shapes
 * without it (fixtures, older snapshots) own exactly their focus card.
 */
export function sessionOwnsCard(session: AgentSession, cardId: number): boolean {
  if (session.cards) return session.cards.some((c: SessionCard) => c.id === cardId);
  return session.cardId === cardId;
}
