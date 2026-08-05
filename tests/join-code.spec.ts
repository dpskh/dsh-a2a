import { describe, expect, it } from 'vitest'
import { crc32, deflateRawSync } from 'node:zlib'
import { decodeJoinCode, encodeJoinCode, type A2aJoinCodePayload } from '../src/join-code.ts'
import { isJoinError } from '../src/commands.ts'

const PAYLOAD: A2aJoinCodePayload = {
  agentId: 'main',
  host: '127.0.0.1',
  port: 4123,
}

/** Bitcoin base58 alphabet, mirroring the implementation for test fixtures. */
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

/** Encode a byte string as base58 (test-side copy of the codec's encoder). */
function base58Encode(bytes: Uint8Array): string {
  const digits: number[] = []
  for (const byte of bytes) {
    let carry = byte
    for (let i = 0; i < digits.length; i += 1) {
      const digit = digits[i] as number
      carry += digit * 256
      digits[i] = carry % 58
      carry = Math.floor(carry / 58)
    }
    while (carry > 0) {
      digits.push(carry % 58)
      carry = Math.floor(carry / 58)
    }
  }
  return [...digits].reverse().map(digit => BASE58_ALPHABET[digit]).join('')
}

/** Build a code whose deflate payload is the given bytes, with a fresh checksum. */
function codeWithPayload(payload: Uint8Array): string {
  const checksum = crc32(payload)
  const out = new Uint8Array(payload.length + 4)
  out.set(payload)
  out[payload.length] = (checksum >>> 24) & 0xff
  out[payload.length + 1] = (checksum >>> 16) & 0xff
  out[payload.length + 2] = (checksum >>> 8) & 0xff
  out[payload.length + 3] = checksum & 0xff
  return base58Encode(out)
}

describe('join code codec', () => {
  it('round-trips a payload with all optional fields', () => {
    const payload: A2aJoinCodePayload = {
      agentId: 'backend',
      host: '10.0.0.8',
      port: 5231,
      apiKey: 'secret-token',
      workspace: 'frontend',
    }
    const code = encodeJoinCode(payload)
    // Codes look opaque: no JSON structure, no plain host text.
    expect(code).not.toContain('backend')
    expect(code).not.toContain('10.0.0.8')
    expect(decodeJoinCode(code)).toEqual(payload)
  })

  it('round-trips a minimal payload', () => {
    const code = encodeJoinCode(PAYLOAD)
    expect(decodeJoinCode(code)).toEqual(PAYLOAD)
  })

  it('produces distinct codes for different endpoints', () => {
    const a = encodeJoinCode({ ...PAYLOAD, port: 4123 })
    const b = encodeJoinCode({ ...PAYLOAD, port: 4124 })
    expect(a).not.toBe(b)
  })

  it('handles unicode workspace labels', () => {
    const code = encodeJoinCode({ ...PAYLOAD, workspace: '前端工作区' })
    expect(decodeJoinCode(code).workspace).toBe('前端工作区')
  })

  it('rejects a tampered code via the checksum', () => {
    const code = encodeJoinCode(PAYLOAD)
    const mid = Math.floor(code.length / 2)
    const replacement = code[mid] === 'A' ? 'B' : 'A'
    const tampered = code.slice(0, mid) + replacement + code.slice(mid + 1)
    expect(() => decodeJoinCode(tampered)).toThrow(/checksum|unexpected character/)
  })

  it('rejects characters outside the base58 alphabet', () => {
    expect(() => decodeJoinCode('0OIl')).toThrow(/unexpected character/)
  })

  it('rejects an empty code', () => {
    expect(() => decodeJoinCode('')).toThrow(/unexpected character|too short/)
  })

  it('rejects codes that are too short to carry a checksum', () => {
    expect(() => decodeJoinCode('1')).toThrow(/too short/)
  })

  it('rejects a payload with a missing required field', () => {
    expect(() => encodeJoinCode({ ...PAYLOAD, agentId: '' })).toThrow(/empty agentId/)
    expect(() => encodeJoinCode({ ...PAYLOAD, host: '' })).toThrow(/empty host/)
    expect(() => encodeJoinCode({ ...PAYLOAD, port: -1 })).toThrow(/bad port/)
  })

  it('maps decode failures to the A2A_CLIENT_JOIN error code', () => {
    try {
      decodeJoinCode('###')
    } catch (error) {
      expect(isJoinError(error)).toBe(true)
      return
    }
    throw new Error('expected a join-code error')
  })

  it('rejects a payload that is not valid deflate data', () => {
    // All-zero bytes decode as a reserved block type, which zlib rejects.
    const garbage = new Uint8Array(32).fill(0xff)
    expect(() => decodeJoinCode(codeWithPayload(garbage))).toThrow(/corrupt payload/)
  })

  it('rejects a payload that inflates to non-JSON text', () => {
    const code = codeWithPayload(new Uint8Array(deflateRawSync(Buffer.from('this is not json'))))
    expect(() => decodeJoinCode(code)).toThrow(/corrupt json/)
  })

  it('rejects payloads with the wrong JSON shape', () => {
    for (const json of ['123', 'null', '"agent"', '{"agentId":7,"host":"h","port":1}']) {
      const code = codeWithPayload(new Uint8Array(deflateRawSync(Buffer.from(json))))
      expect(() => decodeJoinCode(code)).toThrow(/missing fields/)
    }
  })

  it('validates required fields after decoding', () => {
    const json = JSON.stringify({ agentId: '', host: 'h', port: 1 })
    const code = codeWithPayload(new Uint8Array(deflateRawSync(Buffer.from(json))))
    expect(() => decodeJoinCode(code)).toThrow(/empty agentId/)
  })
})
