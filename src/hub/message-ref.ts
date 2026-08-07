/**
 * Friendly message references: `<recipient>:<serverSequence>` points at one
 * envelope in a (project, recipient) stream without exposing raw msgIds.
 * @module @dpskh/a2a/hub/message-ref
 */

/**
 * Format the friendly reference of one envelope.
 * @param recipient - the recipient agent id.
 * @param serverSequence - the envelope's stream sequence.
 * @returns the reference, e.g. `api:42`.
 */
export function formatMessageRef(recipient: string, serverSequence: number): string {
  return `${recipient}:${serverSequence}`
}

/**
 * Parse a friendly reference.
 * @param ref - the reference to parse.
 * @returns the recipient and sequence, or `null` when malformed.
 */
export function parseMessageRef(ref: string): { recipient: string; sequence: number } | null {
  const colon = ref.lastIndexOf(':')
  if (colon <= 0 || colon === ref.length - 1) return null
  const sequence = Number(ref.slice(colon + 1))
  if (!Number.isSafeInteger(sequence) || sequence < 1) return null
  return { recipient: ref.slice(0, colon), sequence }
}
