/**
 * Ticket codes, in the one form the app compares, stores and indexes them:
 * trimmed and upper case.
 *
 * Ticket verification is simulated (see the README), so this rule is about
 * shape only. It is shared by the fan app and the API, so a code the app
 * accepts is a code the server will take an order for.
 */

export const TICKET_CODE_MAX_LENGTH = 32;

/** Letters and digits in any script, plus spaces, dots, underscores and hyphens. */
const TICKET_CODE_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,31}$/u;

export const TICKET_CODE_RULE = `Ticket codes are up to ${TICKET_CODE_MAX_LENGTH} letters, digits, spaces, dots or hyphens`;

export function normaliseTicketCode(ticketCode: string): string {
  return ticketCode.trim().toUpperCase();
}

/** True for a code that is already normalised and has an acceptable shape. */
export function isValidTicketCode(ticketCode: string): boolean {
  return TICKET_CODE_PATTERN.test(ticketCode);
}
