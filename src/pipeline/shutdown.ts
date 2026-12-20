// The deterministic confirmation of a factory shutdown (FAC-29): plain string comparison, no model, no controller.

const MENTION = /<@[A-Z0-9]+(?:\|[^>]*)?>/gi;

/** True when the text holds at least one Slack mention and, with the mentions removed and trimmed, is "yes" in any letter case. */
export function isShutdownConfirmation(text: string): boolean {
  if (!new RegExp(MENTION.source, 'i').test(text)) return false;
  return text.replace(MENTION, '').trim().toLowerCase() === 'yes';
}

export const SHUTDOWN_MESSAGE = 'Shutting down the factory watch. Queued mentions and tasks are saved and resume when it starts again.';
export const SHUTDOWN_CANCELLED_MESSAGE = 'Shutdown cancelled: the reply was not "yes" with a mention of me.';

/**
 * Whether a reply answers a pending shutdown question with a confirmation: the same person who
 * asked, "yes" with a mention, and a shutdown that can be carried out (FAC-29).
 */
export function confirmsShutdown(
  pending: { requestedBy: string },
  reply: { user: string; text: string } | undefined,
  canShutdown: boolean,
): boolean {
  return reply !== undefined && reply.user === pending.requestedBy && isShutdownConfirmation(reply.text) && canShutdown;
}
