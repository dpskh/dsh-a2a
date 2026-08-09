/**
 * Mesh wire vocabulary: members, projects, envelopes, and the read/ack
 * protocol shapes. Field names mirror the JSON wire; enums are lowercase
 * like the hub routes they ride.
 * @module @dpskh/a2a/hub/types
 */

/** Member liveness, derived from lastSeenAt (hub-assigned, not client-claimed). */
export type A2aMemberStatus = 'online' | 'stale' | 'offline'

/** One registered mesh member. */
export interface A2aMember {
  readonly agentId: string
  readonly project: string
  readonly cwd: string
  readonly pid: number
  readonly sessionId?: string
  readonly caps: readonly string[]
  readonly displayName?: string
  readonly joinedAt: number
  readonly lastSeenAt: number
  /** Last real mesh activity (send/ack) — distinguishes busy from merely heartbeating. */
  readonly lastActivityAt?: number
  /** Last outbound send, for the UI's delivery animation. */
  readonly lastSendAt?: number
  /** Recipient of the last send, for the UI's delivery animation. */
  readonly lastSendTo?: string
  /** Derived liveness, assigned by the hub at read time. */
  readonly status: A2aMemberStatus
}

/**
 * One persistent session↔register-name binding. Keyed by the hub-registered
 * name; the bound session is the one that last registered under it.
 */
export interface A2aBinding {
  readonly hubAgentId: string
  readonly project: string
  readonly lastSessionId?: string
  readonly displayName?: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** One mesh project. */
export interface A2aProject {
  readonly name: string
  readonly displayName?: string
  readonly description?: string
  readonly createdAt: number
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    a2a: A2aMessageSource
  }
}

/** Producer provenance of an injected mesh envelope. */
export interface A2aMessageSource {
  kind: 'a2a'
  /** The envelope's msgId, used by consumers for idempotent delivery. */
  msgId: string
}

/** Envelope kind: a message or a delivery receipt. */
export type A2aEnvelopeKind = 'message' | 'delivery_receipt'

/** One mesh envelope as stored and served by the hub. */
export interface A2aEnvelope {
  readonly msgId: string
  readonly kind: A2aEnvelopeKind
  readonly project: string
  readonly from: string
  readonly to: string
  readonly text: string
  readonly createdAt: number
  /** Monotonic per (project, recipient) stream, assigned by the hub. */
  readonly serverSequence: number
  /** Friendly reference "<recipient>:<serverSequence>". */
  readonly messageRef: string
  /** Raw message id this envelope replies to, when any. */
  readonly replyTo?: string
  /** Friendly reference of the replied-to envelope, when any. */
  readonly replyToRef?: string
  /** Whether the sender expects a reply; absent means the same as true. */
  readonly expectReply?: boolean
  /** For receipts: the msgId of the acknowledged message. */
  readonly receiptFor?: string
  /** For receipts: when the acknowledgment landed. */
  readonly deliveredAt?: number
}

/** Client-authored message draft. */
export interface A2aMessageDraft {
  readonly msgId: string
  readonly project: string
  readonly from: string
  readonly to: string
  readonly text: string
  readonly replyTo?: string
  readonly replyToRef?: string
  /** Whether the sender expects a reply; the recipient's mesh reminds its agent when unanswered. */
  readonly expectReply?: boolean
}

/** One pending-read batch: envelopes after the client's cursor. */
export interface A2aInboxBatch {
  readonly envelopes: readonly A2aEnvelope[]
  readonly cursor: number
}

/** One acknowledged message's outcome. */
export interface A2aAcknowledgment {
  readonly messageId: string
  readonly serverSequence: number
  readonly status: 'acknowledged' | 'already_acknowledged'
}

/** Result of one ack batch. */
export interface A2aAckBatch {
  readonly acknowledgments: readonly A2aAcknowledgment[]
}

/** Registration input. */
export interface A2aRegistration {
  readonly project: string
  readonly agentId: string
  readonly cwd: string
  readonly pid: number
  readonly sessionId?: string
  readonly caps?: readonly string[]
  readonly displayName?: string
}
