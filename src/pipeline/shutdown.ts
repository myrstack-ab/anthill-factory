// The deterministic confirmation of a factory shutdown (FAC-29): plain string comparison, no model, no router.

const MENTION = /<@[A-Z0-9]+(?:\|[^>]*)?>/gi;

/** True when the text holds at least one Slack mention and, with the mentions removed and trimmed, is "yes" in any letter case. */
export function isShutdownConfirmation(text: string): boolean {
  if (!new RegExp(MENTION.source, 'i').test(text)) return false;
  return text.replace(MENTION, '').trim().toLowerCase() === 'yes';
}

export const SHUTDOWN_MESSAGE = 'Shutting down the factory watch. Queued mentions and tasks are saved and resume when it starts again.';
export const SHUTDOWN_CANCELLED_MESSAGE = 'Shutdown cancelled: the reply was not "yes" with a mention of me.';
