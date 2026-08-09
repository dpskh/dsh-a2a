/**
 * Mesh message payloads: identity under the plain limit, gzip+base64 above
 * it, and a hard decoded-size cap so a hostile hub never inflates memory.
 * @module @dpskh/a2a/hub/payload
 */

/** Envelopes at or below this many bytes travel verbatim. */
export const TEXT_PLAIN_LIMIT = 32 * 1024

/** Decoded text beyond this many bytes is rejected at the wire boundary. */
export const DECODED_TEXT_LIMIT = 4 * 1024 * 1024

/** Wire payload encoding union. */
export type EncodedTextPayload =
  | { encoding: 'identity'; data: string; uncompressedBytes: number }
  | { encoding: 'gzip+base64'; data: string; uncompressedBytes: number }

/**
 * Encode one message text for the mesh wire.
 * @param text - the message text.
 * @returns the encoded payload; large texts are gzip-compressed.
 */
export function encodeTextPayload(text: string): EncodedTextPayload {
  const bytes = new TextEncoder().encode(text)
  if (bytes.byteLength <= TEXT_PLAIN_LIMIT) {
    return { encoding: 'identity', data: text, uncompressedBytes: bytes.byteLength }
  }
  const gzipped = gzip(bytes)
  return { encoding: 'gzip+base64', data: gzipped, uncompressedBytes: bytes.byteLength }
}

/**
 * Decode one mesh payload back to text.
 * @param payload - the wire payload.
 * @returns the decoded text.
 * @throws {RangeError} when the decoded size exceeds {@link DECODED_TEXT_LIMIT}.
 */
import { gzipSync, gunzipSync } from 'node:zlib'

/** Decode a stored payload back to its text.
 * @param payload - the encoded payload.
 * @returns the decoded text.
 */
export function decodeTextPayload(payload: EncodedTextPayload): string {
  if (payload.encoding === 'identity') return payload.data
  const decoded = gunzip(payload.data)
  if (decoded.byteLength > DECODED_TEXT_LIMIT) {
    throw new RangeError(`decoded mesh message exceeds ${DECODED_TEXT_LIMIT} bytes`)
  }
  return new TextDecoder().decode(decoded)
}

/** gzip one byte buffer, base64-encoded for the JSON wire. */
function gzip(bytes: Uint8Array): string {
  return gzipSync(bytes, { level: 9 }).toString('base64')
}

/** gunzip one base64 gzip payload; malformed input throws. */
function gunzip(data: string): Uint8Array {
  return gunzipSync(Buffer.from(data, 'base64'))
}
