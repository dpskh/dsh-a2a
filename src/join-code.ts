/**
 * A2A join codes: a compact, shareable endpoint descriptor. The payload JSON
 * (agent id, bind address, optional apiKey) is deflate-compressed, appended
 * with a CRC32 checksum, and encoded in base58 so a code looks like an opaque
 * token yet decodes back to the structured endpoint. Codes are not encrypted:
 * an embedded apiKey is visible to anyone who decodes it, so codes carrying a
 * secret are only for trusted environments.
 * @module @dpskh/a2a/join-code
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { A2aError } from './error.ts'

/** Endpoint descriptor carried by one join code. */
export interface A2aJoinCodePayload {
  /** Agent id that receives A2A tasks on the peer server. */
  readonly agentId: string
  /** Bind host of the A2A server. */
  readonly host: string
  /** Bound TCP port of the A2A server. */
  readonly port: number
  /** Bearer apiKey required by the server, when configured. */
  readonly apiKey?: string
  /** Optional human-readable workspace label for display. */
  readonly workspace?: string
}

/** Bitcoin base58 alphabet: no `0OIl` so codes survive human transcription. */
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

const BASE58_INDEX = new Map<string, number>(
  Array.from(BASE58_ALPHABET, (char, index) => [char, index]),
)

/** Encode a byte string as base58 (leading zero bytes become leading `1`s). */
function base58Encode(bytes: Uint8Array): string {
  /* v8 ignore start -- defensive: deflate output never starts with a zero byte */
  let zeros = 0
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1
  /* v8 ignore stop */
  const digits: number[] = []
  for (let i = zeros; i < bytes.length; i += 1) {
    let carry = bytes[i] as number
    for (let j = 0; j < digits.length; j += 1) {
      const digit = digits[j] as number
      carry += digit * 256
      digits[j] = carry % 58
      carry = Math.floor(carry / 58)
    }
    while (carry > 0) {
      digits.push(carry % 58)
      carry = Math.floor(carry / 58)
    }
  }
  return '1'.repeat(zeros) + [...digits].reverse().map(digit => BASE58_ALPHABET[digit]).join('')
}

/** Decode a base58 string to bytes; throws on any character outside the alphabet. */
function base58Decode(code: string): Uint8Array {
  const digits: number[] = []
  for (const char of code) {
    const value = BASE58_INDEX.get(char)
    if (value === undefined) {
      throw new A2aError(`invalid a2a join code: unexpected character "${char}"`, 'A2A_CLIENT_JOIN')
    }
    let carry = value
    for (let i = 0; i < digits.length; i += 1) {
      const digit = digits[i] as number
      carry += digit * 58
      digits[i] = carry % 256
      carry = Math.floor(carry / 256)
    }
    while (carry > 0) {
      digits.push(carry % 256)
      carry = Math.floor(carry / 256)
    }
  }
  let zeros = 0
  while (zeros < code.length && code[zeros] === '1') zeros += 1
  const bytes = new Uint8Array(zeros + digits.length)
  bytes.set([...digits].reverse(), zeros)
  return bytes
}

/** CRC32 (IEEE 802.3) over a byte string; used as the join-code checksum. */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** Append the CRC32 checksum to a byte string (big-endian, 4 bytes). */
function appendChecksum(bytes: Uint8Array): Uint8Array {
  const checksum = crc32(bytes)
  const out = new Uint8Array(bytes.length + 4)
  out.set(bytes)
  out[bytes.length] = (checksum >>> 24) & 0xff
  out[bytes.length + 1] = (checksum >>> 16) & 0xff
  out[bytes.length + 2] = (checksum >>> 8) & 0xff
  out[bytes.length + 3] = checksum & 0xff
  return out
}

/** Strip and verify the trailing CRC32; returns the payload bytes. */
function verifyChecksum(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4) {
    throw new A2aError('invalid a2a join code: too short', 'A2A_CLIENT_JOIN')
  }
  const payload = bytes.subarray(0, bytes.length - 4)
  const expected = ((bytes[bytes.length - 4] as number) << 24)
    | ((bytes[bytes.length - 3] as number) << 16)
    | ((bytes[bytes.length - 2] as number) << 8)
    | (bytes[bytes.length - 1] as number)
  if (crc32(payload) !== (expected >>> 0)) {
    throw new A2aError('invalid a2a join code: checksum mismatch', 'A2A_CLIENT_JOIN')
  }
  return payload
}

/** Validate one payload's required fields before encoding or registration. */
function validatePayload(payload: A2aJoinCodePayload): void {
  if (payload.agentId.length === 0) {
    throw new A2aError('invalid a2a join code: empty agentId', 'A2A_CLIENT_JOIN')
  }
  if (payload.host.length === 0) {
    throw new A2aError('invalid a2a join code: empty host', 'A2A_CLIENT_JOIN')
  }
  if (!Number.isInteger(payload.port) || payload.port < 0 || payload.port > 65535) {
    throw new A2aError(`invalid a2a join code: bad port ${payload.port}`, 'A2A_CLIENT_JOIN')
  }
}

/**
 * Encode an endpoint descriptor as a join code: JSON, deflate, CRC32, base58.
 * @param payload - the endpoint descriptor.
 * @returns the opaque-looking join code string.
 */
export function encodeJoinCode(payload: A2aJoinCodePayload): string {
  validatePayload(payload)
  const json = JSON.stringify(payload)
  const compressed = deflateRawSync(Buffer.from(json, 'utf8'))
  return base58Encode(appendChecksum(new Uint8Array(compressed)))
}

/**
 * Decode a join code back to its endpoint descriptor, verifying the checksum.
 * @param code - the join code from `/a2a start`.
 * @returns the endpoint descriptor.
 * @throws {@link A2aError} `A2A_CLIENT_JOIN` on malformed input or checksum mismatch.
 */
export function decodeJoinCode(code: string): A2aJoinCodePayload {
  const withChecksum = base58Decode(code)
  const payload = verifyChecksum(withChecksum)
  let json: string
  try {
    json = inflateRawSync(payload).toString('utf8')
  } catch (cause) {
    throw new A2aError('invalid a2a join code: corrupt payload', 'A2A_CLIENT_JOIN', { cause })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(json) as unknown
  } catch (cause) {
    throw new A2aError('invalid a2a join code: corrupt json', 'A2A_CLIENT_JOIN', { cause })
  }
  if (!isPayload(parsed)) {
    throw new A2aError('invalid a2a join code: missing fields', 'A2A_CLIENT_JOIN')
  }
  validatePayload(parsed)
  return parsed
}

/** Shape-check a decoded value against the join-code payload contract. */
function isPayload(value: unknown): value is A2aJoinCodePayload {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.agentId === 'string'
    && typeof record.host === 'string'
    && typeof record.port === 'number'
    && (record.apiKey === undefined || typeof record.apiKey === 'string')
    && (record.workspace === undefined || typeof record.workspace === 'string')
}
