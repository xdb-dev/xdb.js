/**
 * The 7 XDB value kinds and canonical comparison, cloning, and JSON wire codecs.
 * Matches Go xdb v0.2: string, int, float, bool, bytes, time, json.
 */

import { invalidArgument } from './errors.js'

export type Kind = 'string' | 'int' | 'float' | 'bool' | 'bytes' | 'time' | 'json'

export type ScalarValue = string | number | boolean | Uint8Array | Date
export type JSONValue =
  | null
  | boolean
  | number
  | string
  | JSONValue[]
  | { [key: string]: JSONValue }
export type XDBValue = ScalarValue | JSONValue

export function isBytes(v: unknown): v is Uint8Array {
  return v instanceof Uint8Array
}

export function isDate(v: unknown): v is Date {
  return v instanceof Date && !Number.isNaN(v.getTime())
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

export function inferKind(v: unknown): Kind {
  if (typeof v === 'string') return 'string'
  if (typeof v === 'boolean') return 'bool'
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw invalidArgument(`non-finite number: ${v}`)
    return Number.isInteger(v) ? 'int' : 'float'
  }
  if (isBytes(v)) return 'bytes'
  if (isDate(v)) return 'time'
  if (Array.isArray(v) || isPlainObject(v)) return 'json'
  throw invalidArgument(`unsupported value type: ${typeof v}`)
}

export function coerceForKind(kind: Kind, v: unknown, attrName?: string): XDBValue {
  const label = attrName ? `attribute "${attrName}"` : 'value'
  switch (kind) {
    case 'string':
      if (typeof v !== 'string') throw invalidArgument(`${label}: expected string, got ${typeof v}`)
      return v
    case 'int':
      if (typeof v !== 'number' || !Number.isInteger(v) || !Number.isSafeInteger(v)) {
        throw invalidArgument(`${label}: expected safe integer, got ${String(v)}`)
      }
      return v
    case 'float':
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw invalidArgument(`${label}: expected finite float, got ${String(v)}`)
      }
      return v
    case 'bool':
      if (typeof v !== 'boolean') throw invalidArgument(`${label}: expected bool, got ${typeof v}`)
      return v
    case 'bytes':
      if (isBytes(v)) return new Uint8Array(v)
      if (typeof v === 'string') return base64ToBytes(v)
      throw invalidArgument(`${label}: expected Uint8Array or base64 string, got ${typeof v}`)
    case 'time':
      if (isDate(v)) return new Date(v.getTime())
      if (typeof v === 'string') {
        const d = new Date(v)
        if (Number.isNaN(d.getTime())) throw invalidArgument(`${label}: invalid RFC 3339 time "${v}"`)
        return d
      }
      throw invalidArgument(`${label}: expected Date or RFC 3339 string, got ${typeof v}`)
    case 'json':
      if (v === undefined) throw invalidArgument(`${label}: json value cannot be undefined`)
      return cloneValue(v as XDBValue)
  }
}

export function cloneValue<T>(v: T): T {
  if (v === null || typeof v !== 'object') return v
  if (v instanceof Date) return new Date(v.getTime()) as T
  if (v instanceof Uint8Array) return new Uint8Array(v) as T
  if (Array.isArray(v)) return v.map((item) => cloneValue(item)) as T
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    out[k] = cloneValue(val)
  }
  return out as T
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!)
  return btoa(bin)
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function encodeWireValue(v: unknown, kind?: Kind): unknown {
  if (v === null || v === undefined) return v
  if (v instanceof Date) return v.toISOString()
  if (v instanceof Uint8Array) return bytesToBase64(v)
  if (kind === 'bytes' && typeof v === 'string') return v
  if (Array.isArray(v)) return v.map((item) => encodeWireValue(item))
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v)) out[k] = encodeWireValue(val)
    return out
  }
  return v
}

export function valueEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false
  }
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false
    }
    return true
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!valueEquals(a[i], b[i])) return false
    }
    return true
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false
      if (!valueEquals(a[k], b[k])) return false
    }
    return true
  }
  return false
}

/**
 * Total-ish comparison for ordering and filter range checks (`lt`, `lte`, `gt`, `gte`).
 * Returns `null` when values are of incompatible types.
 */
export function compareValues(a: unknown, b: unknown): number | null {
  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : a > b ? 1 : 0
  }
  if (typeof a === 'string' && typeof b === 'string') {
    return a < b ? -1 : a > b ? 1 : 0
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return a === b ? 0 : a ? 1 : -1
  }
  if (a instanceof Date && b instanceof Date) {
    const ta = a.getTime()
    const tb = b.getTime()
    return ta < tb ? -1 : ta > tb ? 1 : 0
  }
  if (a instanceof Date && typeof b === 'string') {
    const tb = Date.parse(b)
    if (Number.isNaN(tb)) return null
    const ta = a.getTime()
    return ta < tb ? -1 : ta > tb ? 1 : 0
  }
  if (typeof a === 'string' && b instanceof Date) {
    const ta = Date.parse(a)
    if (Number.isNaN(ta)) return null
    const tb = b.getTime()
    return ta < tb ? -1 : ta > tb ? 1 : 0
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    const n = Math.min(a.length, b.length)
    for (let i = 0; i < n; i++) {
      if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1
    }
    return a.length < b.length ? -1 : a.length > b.length ? 1 : 0
  }
  return null
}
