/**
 * Durable a2a hub domain: projects, members, per-recipient streams, inbox
 * messages, the acknowledgment ledger, and session↔register-name bindings.
 * One domain over the routed backend; the domain's single write chain
 * serializes every mutation, which is what makes send-idempotency, ordered
 * ack, and receipt insertion race-free (each ack batch runs as one chain
 * slot).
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

/**
 * One stored member, including the lease token that guards heartbeat/unregister.
 * `lastSeenAt` advances on heartbeat only (liveness); `lastActivityAt` and
 * `lastSendAt` advance on real mesh activity (send/ack), so the UI can
 * distinguish "online but idle" from "actively talking".
 */
export const a2aMemberRecord = z.object({
  cwd: z.string(),
  pid: z.number(),
  sessionId: z.string().optional(),
  caps: z.array(z.string()).default([]),
  displayName: z.string().optional(),
  joinedAt: z.number(),
  lastSeenAt: z.number(),
  lastActivityAt: z.number().optional(),
  lastSendAt: z.number().optional(),
  lastSendTo: z.string().optional(),
  leaseToken: z.string(),
})

/**
 * One persistent session↔register-name binding: the hub remembers which
 * session last registered under each name (including `--as`), so a rejoin
 * without an explicit name can restore it. Bindings survive member
 * unregistration — a session closing leaves the name bound, not forgotten.
 */
export const a2aBindingRecord = z.object({
  lastSessionId: z.string().optional(),
  displayName: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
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
  expectReply: z.boolean().optional(),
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
  expectReply: z.boolean().optional(),
  receiptFor: z.string().optional(),
  acknowledgedAt: z.number(),
})

/** Durable hub state, one domain over the routed backend. */
export const a2aHubDomainSpec = defineDomain({
  name: 'a2a',
  version: 2,
  tables: {
    projects: domainTable<string, z.infer<typeof a2aProjectRecord>>(a2aProjectRecord),
    members: domainTable<string, z.infer<typeof a2aMemberRecord>>(a2aMemberRecord),
    bindings: domainTable<string, z.infer<typeof a2aBindingRecord>>(a2aBindingRecord),
    streams: domainTable<string, z.infer<typeof a2aStreamRecord>>(a2aStreamRecord),
    messages: domainTable<string, z.infer<typeof a2aEnvelopeRecord>>(a2aEnvelopeRecord),
    acks: domainTable<string, z.infer<typeof a2aAckRecord>>(a2aAckRecord),
  },
})

/** Join parts into one composite table key.
 * @param parts - key parts, none containing the separator.
 * @returns the joined key.
 */
export function compositeKey(parts: readonly string[]): string {
  return parts.join(KEY_SEP)
}
