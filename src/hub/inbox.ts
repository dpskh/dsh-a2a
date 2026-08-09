/**
 * The hub inbox: at-least-once delivery with idempotent sends, ordered
 * acknowledgment, and delivery receipts. Every mutation runs on the domain's
 * single write chain, so a send retry, an ack batch, and a receipt insertion
 * never interleave. Reads never advance the cursor — only an ack does, in
 * one chain slot (delete + ledger + cursor + receipt).
 * @module @dpskh/a2a/hub/inbox
 */

import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { A2aError } from '../error.ts'
import { UnknownProjectError } from './registry.ts'
import { formatMessageRef } from './message-ref.ts'
import { decodeTextPayload, encodeTextPayload } from './payload.ts'
import { compositeKey } from './spec.ts'
import type { a2aEnvelopeRecord, a2aHubDomainSpec } from './spec.ts'
import type {
  A2aAckBatch,
  A2aAcknowledgment,
  A2aEnvelope,
  A2aInboxBatch,
  A2aMessageDraft,
} from './types.ts'
import type { EncodedTextPayload } from './payload.ts'

/** Reusing a msgId with different content. */
export class MessageIdConflictError extends A2aError {
  /** @param message - human-readable failure. */
  constructor(message: string) {
    super(message, 'A2A_MESSAGE_ID_CONFLICT')
  }
}

/** The acknowledgment is not the stream's next pending message. */
export class OutOfOrderAcknowledgmentError extends A2aError {
  /** @param message - human-readable failure. */
  constructor(message: string) {
    super(message, 'A2A_OUT_OF_ORDER_ACK')
  }
}

/** No message with this id in the recipient's inbox. */
export class UnknownMessageError extends A2aError {
  /** @param message - human-readable failure. */
  constructor(message: string) {
    super(message, 'A2A_UNKNOWN_MESSAGE')
  }
}

type HubDomain = Domain<typeof a2aHubDomainSpec>

/** Stored envelope row plus its composite key parts. */
interface EnvelopeRow {
  readonly project: string
  readonly recipient: string
  readonly msgId: string
  /** The durable record shape (zod-inferred, so optional fields stay `| undefined`). */
  readonly record: z.infer<typeof a2aEnvelopeRecord>
}

/** The inbox over one opened a2a domain. */
export class A2aHubInbox {
  /** @param domain - the opened a2a hub domain. */
  constructor(private readonly domain: HubDomain) {}

  /**
   * Send one message draft. Idempotent by msgId: a retry of the same body
   * returns the original envelope (including after acknowledgment); reusing
   * the id for different content throws {@link MessageIdConflictError}.
   * @param draft - the message draft.
   * @returns the stored envelope.
   */
  async send(draft: A2aMessageDraft): Promise<A2aEnvelope> {
    if (this.domain.table('projects').get(draft.project) === undefined) {
      throw new UnknownProjectError(`unknown project: ${draft.project}`)
    }
    const messages = this.domain.table('messages')
    const acks = this.domain.table('acks')
    const key = compositeKey([draft.project, draft.to, draft.msgId])
    const existing = messages.get(key)
    const ledger = acks.get(key)
    const ledgerRecord = ledger === undefined
      ? undefined
      : {
        kind: ledger.kind,
        from: ledger.from,
        text: ledger.text,
        encoding: ledger.encoding,
        uncompressedBytes: ledger.uncompressedBytes,
        createdAt: ledger.createdAt,
        serverSequence: ledger.serverSequence,
        ...(ledger.replyTo === undefined ? {} : { replyTo: ledger.replyTo }),
        ...(ledger.replyToRef === undefined ? {} : { replyToRef: ledger.replyToRef }),
        ...(ledger.expectReply === undefined ? {} : { expectReply: ledger.expectReply }),
        /* v8 ignore next 2 -- defensive: receipts are never re-sent, so the ledger restore branch is unreachable */
        ...(ledger.receiptFor === undefined ? {} : { receiptFor: ledger.receiptFor }),
      }
    const prior = existing ?? ledgerRecord
    if (prior !== undefined) {
      if (prior.from !== draft.from || prior.text !== draft.text) {
        throw new MessageIdConflictError(
          `message id "${draft.msgId}" was already used with different content`,
        )
      }
      return this.toEnvelope({
        project: draft.project,
        recipient: draft.to,
        msgId: draft.msgId,
        record: prior,
      })
    }
    const streams = this.domain.table('streams')
    const streamKey = compositeKey([draft.project, draft.to])
    const stream = streams.get(streamKey) ?? { nextSequence: 1, cursor: 0 }
    const payload = encodeTextPayload(draft.text)
    const createdAt = Date.now()
    const record = {
      kind: 'message' as const,
      from: draft.from,
      text: payload.data,
      encoding: payload.encoding,
      uncompressedBytes: payload.uncompressedBytes,
      createdAt,
      serverSequence: stream.nextSequence,
      ...(draft.replyTo === undefined ? {} : { replyTo: draft.replyTo }),
      ...(draft.replyToRef === undefined ? {} : { replyToRef: draft.replyToRef }),
      ...(draft.expectReply === undefined ? {} : { expectReply: draft.expectReply }),
    }
    await messages.put(key, record)
    await streams.put(streamKey, { nextSequence: stream.nextSequence + 1, cursor: stream.cursor })
    // Real outbound activity: the sender's member row records the send so
    // the UI can animate delivery and distinguish busy from heartbeating.
    // lastSendTo lets the UI fly a delivery dot toward the recipient.
    const senderKey = compositeKey([draft.project, draft.from])
    const sender = this.domain.table('members').get(senderKey)
    if (sender !== undefined) {
      await this.domain.table('members').update(senderKey, current => ({
        ...current,
        lastActivityAt: createdAt,
        lastSendAt: createdAt,
        lastSendTo: draft.to,
      }))
    }
    return this.toEnvelope({ project: draft.project, recipient: draft.to, msgId: draft.msgId, record })
  }

  /**
   * Read pending envelopes after the client's cursor. Does not advance the
   * cursor; only an ack does.
   * @param project - project name.
   * @param recipient - the receiving member.
   * @param cursor - the client's last acknowledged sequence (default 0).
   * @returns the ordered batch and the current cursor.
   */
  read(project: string, recipient: string, cursor: number = 0): A2aInboxBatch {
    const messages = this.domain.table('messages')
    const prefix = compositeKey([project, recipient]) + '/'
    const rows: EnvelopeRow[] = []
    for (const [key, record] of messages.entries()) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (record.serverSequence > cursor) {
        rows.push({
          project,
          recipient,
          msgId: rest,
          record,
        })
      }
    }
    rows.sort((left, right) => left.record.serverSequence - right.record.serverSequence)
    return {
      envelopes: rows.map(row => this.toEnvelope(row)),
      cursor: this.domain.table('streams').get(compositeKey([project, recipient]))?.cursor ?? 0,
    }
  }

  /**
   * Acknowledge a batch of delivered messages, in stream order. One chain
   * slot performs each acknowledgment: ledger insert + inbox delete +
   * cursor advance + delivery-receipt insertion into the sender's stream.
   * @param project - project name.
   * @param recipient - the acknowledging member.
   * @param messageIds - the delivered message ids, in stream order.
   * @returns per-message outcomes.
   */
  async ack(project: string, recipient: string, messageIds: readonly string[]): Promise<A2aAckBatch> {
    const messages = this.domain.table('messages')
    const acks = this.domain.table('acks')
    const streams = this.domain.table('streams')
    const streamKey = compositeKey([project, recipient])
    /* v8 ignore next 2 -- defensive: non-empty batches imply the stream exists */
    let cursor = streams.get(streamKey)?.cursor ?? 0
    const acknowledgments: A2aAcknowledgment[] = []
    for (const messageId of messageIds) {
      const key = compositeKey([project, recipient, messageId])
      const row = messages.get(key)
      if (row === undefined) {
        const ledger = acks.get(key)
        if (ledger === undefined) throw new UnknownMessageError(`unknown message: ${messageId}`)
        acknowledgments.push({
          messageId,
          serverSequence: ledger.serverSequence,
          status: 'already_acknowledged',
        })
        continue
      }
      if (row.serverSequence !== cursor + 1) {
        throw new OutOfOrderAcknowledgmentError(
          `out-of-order acknowledgment: ${messageId}; next message is ${cursor + 1}`,
        )
      }
      const acknowledgedAt = Date.now()
      const ledgerRecord = {
        kind: row.kind,
        from: row.from,
        text: row.text,
        encoding: row.encoding,
        uncompressedBytes: row.uncompressedBytes,
        createdAt: row.createdAt,
        serverSequence: row.serverSequence,
        ...(row.replyTo === undefined ? {} : { replyTo: row.replyTo }),
        ...(row.replyToRef === undefined ? {} : { replyToRef: row.replyToRef }),
        ...(row.expectReply === undefined ? {} : { expectReply: row.expectReply }),
        ...(row.receiptFor === undefined ? {} : { receiptFor: row.receiptFor }),
        acknowledgedAt,
      }
      await acks.put(key, ledgerRecord)
      await messages.delete(key)
      await streams.update(streamKey, current => ({ ...current, cursor: row.serverSequence }))
      cursor = row.serverSequence
      if (row.kind === 'message') {
        // Delivery receipt into the sender's stream; receipts are never
        // receipted themselves.
        const senderStreamKey = compositeKey([project, row.from])
        const senderStream = streams.get(senderStreamKey) ?? { nextSequence: 1, cursor: 0 }
        const receipt: EnvelopeRow = {
          project,
          recipient: row.from,
          msgId: randomUUID(),
          record: {
            kind: 'delivery_receipt',
            from: recipient,
            text: `Delivered msg=${messageId} to=${recipient}`,
            encoding: 'identity',
            uncompressedBytes: 0,
            createdAt: acknowledgedAt,
            serverSequence: senderStream.nextSequence,
            receiptFor: messageId,
            deliveredAt: acknowledgedAt,
          },
        }
        await messages.put(
          compositeKey([project, receipt.recipient, receipt.msgId]),
          receipt.record,
        )
        await streams.put(senderStreamKey, {
          nextSequence: senderStream.nextSequence + 1,
          cursor: senderStream.cursor,
        })
      }
      acknowledgments.push({ messageId, serverSequence: row.serverSequence, status: 'acknowledged' })
    }
    // Acknowledging is real inbound activity for the recipient: record it
    // so the UI can show busy-ness that heartbeats alone cannot.
    const recipientKey = compositeKey([project, recipient])
    if (this.domain.table('members').get(recipientKey) !== undefined) {
      await this.domain.table('members').update(recipientKey, current => ({
        ...current,
        lastActivityAt: Date.now(),
      }))
    }
    return { acknowledgments }
  }

  /** Project one stored row into its wire envelope (decoded text). */
  private toEnvelope(row: EnvelopeRow): A2aEnvelope {
    const payload = {
      encoding: row.record.encoding,
      data: row.record.text,
      uncompressedBytes: row.record.uncompressedBytes,
    } satisfies EncodedTextPayload
    return {
      msgId: row.msgId,
      kind: row.record.kind,
      project: row.project,
      from: row.record.from,
      to: row.recipient,
      text: decodeTextPayload(payload),
      createdAt: row.record.createdAt,
      serverSequence: row.record.serverSequence,
      messageRef: formatMessageRef(row.recipient, row.record.serverSequence),
      ...(row.record.replyTo === undefined ? {} : { replyTo: row.record.replyTo }),
      ...(row.record.replyToRef === undefined ? {} : { replyToRef: row.record.replyToRef }),
      ...(row.record.expectReply === undefined ? {} : { expectReply: row.record.expectReply }),
      ...(row.record.receiptFor === undefined ? {} : { receiptFor: row.record.receiptFor }),
      ...(row.record.deliveredAt === undefined ? {} : { deliveredAt: row.record.deliveredAt }),
    }
  }
}
