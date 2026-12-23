import { describe, expect, it } from 'vitest'
import {
  base64ToBytes,
  bytesToBase64,
  coerceForKind,
  compareValues,
  encodeWireValue,
  inferKind,
  valueEquals,
} from './value.js'

describe('Value', () => {
  it('infers all 7 kinds', () => {
    expect(inferKind('hi')).toBe('string')
    expect(inferKind(42)).toBe('int')
    expect(inferKind(3.14)).toBe('float')
    expect(inferKind(true)).toBe('bool')
    expect(inferKind(new Uint8Array([1, 2]))).toBe('bytes')
    expect(inferKind(new Date('2026-12-23T00:00:00Z'))).toBe('time')
    expect(inferKind({ a: [1, 2] })).toBe('json')
  })

  it('coerces and round-trips bytes and time', () => {
    const raw = new Uint8Array([10, 20, 30])
    const b64 = bytesToBase64(raw)
    expect(valueEquals(base64ToBytes(b64), raw)).toBe(true)
    expect(valueEquals(coerceForKind('bytes', b64), raw)).toBe(true)
    expect(encodeWireValue(raw, 'bytes')).toBe(b64)

    const d = coerceForKind('time', '2026-12-23T10:00:00.000Z') as Date
    expect(d).toBeInstanceOf(Date)
    expect(encodeWireValue(d, 'time')).toBe('2026-12-23T10:00:00.000Z')
  })

  it('compares compatible values and returns null on mismatched types', () => {
    expect(compareValues(1, 2)).toBe(-1)
    expect(compareValues('b', 'a')).toBe(1)
    expect(compareValues(new Date('2026-01-01T00:00:00Z'), '2026-01-02T00:00:00Z')).toBe(-1)
    expect(compareValues('1', 1)).toBeNull()
  })
})
