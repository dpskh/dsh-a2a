/**
 * Durable a2a hub domain: projects, members, per-recipient streams, inbox
 * messages, and the acknowledgment ledger. One domain over the routed
 * backend; the domain's single write chain serializes every mutation, which
 * is what makes send-idempotency, ordered ack, and receipt insertion
 * race-free (each ack batch runs as one chain slot).
 * @module @dpskh/a2a/hub/spec
 */

import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'

/** Composite table key separator; none of the parts may contain it. */
export const KEY_SEP = '/'

/** One stored project. */
export const a2aProjectRecord = z.object({
  displayName: z.string().optional(),
  description: z.string().optional(),
  createdAt: z.number(),
})

/** One stored member, including the lease token that guards heartbeat/unregister. */
export const a2aMemberRecord = z.object({
  cwd: z.string(),
  pid: z.number(),
  sessionId: z.string().optional(),
  caps: z.array(z.string()).default([]),
  displayName: z.string().optional(),
  joinedAt: z.number(),
  lastSeenAt: z.number(),
  leaseToken: z.string(),
})

/** Per-(project, recipient) stream counters: next sequence and ack cursor. */
export const a2aStreamRecord = z.object({
  nextSequence: z.number(),
  cursor: z.number(),
})

/**
 * One stored inbox envelope. `msgId` rides in the composite key
 * (project/recipient/msgId); the rest of the wire shape is derived.
 */
export const a2aEnvelopeRecord = z.object({
  kind: z.enum(['message', 'delivery_receipt']),
  from: z.string(),
  text: z.string(),
  encoding: z.enum(['identity', 'gzip+base64']),
  uncompressedBytes: z.number(),
  createdAt: z.number(),
  serverSequence: z.number(),
  replyTo: z.string().optional(),
  replyToRef: z.string().optional(),
  receiptFor: z.string().optional(),
  deliveredAt: z.number().optional(),
})

/**
 * Acknowledgment ledger row: the full envelope copy (so a retried send can
 * return the original envelope after acknowledgment) plus when
 * the recipient acknowledged it. The ledger is retained until project
 * deletion.
 */
export const a2aAckRecord = z.object({
  kind: z.enum(['message', 'delivery_receipt']),
  from: z.string(),
  text: z.string(),
  encoding: z.enum(['identity', 'gzip+base64']),
  uncompressedBytes: z.number(),
  createdAt: z.number(),
  serverSequence: z.number(),
  replyTo: z.string().optional(),
  replyToRef: z.string().optional(),
  receiptFor: z.string().optional(),
  acknowledgedAt: z.number(),
})

/** Durable hub state, one domain over the routed backend. */
export const a2aHubDomainSpec = defineDomain({
  name: 'a2a',
  version: 1,
  tables: {
    projects: domainTable<string, z.infer<typeof a2aProjectRecord>>(a2aProjectRecord),
    members: domainTable<string, z.infer<typeof a2aMemberRecord>>(a2aMemberRecord),
    streams: domainTable<string, z.infer<typeof a2aStreamRecord>>(a2aStreamRecord),
    messages: domainTable<string, z.infer<typeof a2aEnvelopeRecord>>(a2aEnvelopeRecord),
    acks: domainTable<string, z.infer<typeof a2aAckRecord>>(a2aAckRecord),
  },
})

/** Join parts into one composite table key. */
export function compositeKey(parts: readonly string[]): string {
  return parts.join(KEY_SEP)
}
