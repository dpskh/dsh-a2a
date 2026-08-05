/**
 * A2A cross-boundary ids. Factories live in this cordis-free module so wire
 * chains (codec, transports, tools) can name the brands without loading the
 * cordis `Context` merge.
 * @module @dpskh/a2a/brand
 */

import type { Branded } from '@deepseek-ai/dsh-brand'

/** A remote agent peer registered with the a2a seam. */
export type A2aPeerId = Branded<'A2aPeerId'>

/** A task (conversation thread) on a remote agent. */
export type A2aTaskId = Branded<'A2aTaskId'>

/** One message within a task. */
export type A2aMessageId = Branded<'A2aMessageId'>

/** An opaque conversation context grouping tasks and messages. */
export type A2aContextId = Branded<'A2aContextId'>

/**
 * Brand a string as an {@link A2aPeerId}.
 * @param value - the peer identifier, stable across the registry lifetime.
 * @returns the branded peer id.
 */
export function A2aPeerId(value: string): A2aPeerId {
  return value as A2aPeerId
}

/**
 * Brand a string as an {@link A2aTaskId}.
 * @param value - the remote task identifier.
 * @returns the branded task id.
 */
export function A2aTaskId(value: string): A2aTaskId {
  return value as A2aTaskId
}

/**
 * Brand a string as an {@link A2aMessageId}.
 * @param value - the message identifier.
 * @returns the branded message id.
 */
export function A2aMessageId(value: string): A2aMessageId {
  return value as A2aMessageId
}

/**
 * Brand a string as an {@link A2aContextId}.
 * @param value - the opaque context identifier.
 * @returns the branded context id.
 */
export function A2aContextId(value: string): A2aContextId {
  return value as A2aContextId
}
