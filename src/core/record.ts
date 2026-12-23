/**
 * Immutable XDB records and schema-driven validation / wire encoding.
 * Wire shape matches Go xdb v0.2: flat object with _uri, _version, _updated,
 * attributes, and single-edge target IDs.
 */

import { invalidArgument, schemaViolation } from './errors.js'
import { isSystemAttr, type SchemaDef } from './schema.js'
import { isValidID, isValidName, parseURI, type URI } from './uri.js'
import { cloneValue, coerceForKind, encodeWireValue, inferKind, type XDBValue } from './value.js'

export interface XDBRecord {
  readonly uri: URI
  readonly version: number
  readonly updated: Date
  readonly attrs: Readonly<Record<string, XDBValue>>
}

export interface WireRecord {
  _uri: string
  _version: number
  _updated: string
  [attr: string]: unknown
}

export function newRecord(
  rawURI: string | URI,
  attrs: Record<string, unknown> = {},
  meta: { version?: number; updated?: Date } = {},
): XDBRecord {
  const uri = typeof rawURI === 'string' ? parseURI(rawURI) : rawURI
  if (uri.depth !== 3) {
    throw invalidArgument(`record URI must have depth 3 (schema/id), got "${uri.toString()}"`, {
      uri: uri.toString(),
    })
  }
  const clean: Record<string, XDBValue> = {}
  for (const [k, v] of Object.entries(attrs)) {
    if (isSystemAttr(k) || v === undefined) continue
    clean[k] = cloneValue(v as XDBValue)
  }
  return Object.freeze({
    uri,
    version: meta.version ?? 0,
    updated: meta.updated ? new Date(meta.updated.getTime()) : new Date(0),
    attrs: Object.freeze(clean),
  })
}

export function toWireRecord(rec: XDBRecord, schema?: SchemaDef): WireRecord {
  const out: WireRecord = {
    _uri: rec.uri.toString(),
    _version: rec.version,
    _updated: rec.updated.toISOString(),
  }
  for (const [k, v] of Object.entries(rec.attrs)) {
    const kind = schema?.fields[k]?.type
    out[k] = encodeWireValue(v, kind)
  }
  return out
}

export function fromWireRecord(wire: WireRecord, schema?: SchemaDef): XDBRecord {
  if (!wire || typeof wire._uri !== 'string') {
    throw invalidArgument('wire record missing "_uri"')
  }
  const uri = parseURI(wire._uri)
  const attrs: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(wire)) {
    if (isSystemAttr(k) || v === undefined || v === null) continue
    const f = schema?.fields[k]
    attrs[k] = f ? coerceForKind(f.type, v, k) : v
  }
  const updated = wire._updated ? new Date(wire._updated) : new Date(0)
  return newRecord(uri, attrs, { version: wire._version ?? 0, updated })
}

/**
 * Validates and normalizes `rawAttrs` for a full `Put` against `schema`,
 * applying schema defaults and enforcing required fields/edges and types.
 */
export function normalizeForPut(
  uri: URI,
  rawAttrs: Record<string, unknown>,
  schema: SchemaDef,
): Record<string, XDBValue> {
  const out: Record<string, XDBValue> = {}

  if (schema.mode === 'kv') {
    for (const [k, v] of Object.entries(rawAttrs)) {
      if (isSystemAttr(k) || v === undefined || v === null) continue
      if (!isValidName(k)) {
        throw schemaViolation(`invalid attribute name "${k}"`, { uri: uri.toString() })
      }
      inferKind(v) // ensure supported value type
      out[k] = cloneValue(v as XDBValue)
    }
    return out
  }

  // Strict schema: reject undeclared attributes, coerce declared fields & single edges.
  for (const [k, v] of Object.entries(rawAttrs)) {
    if (isSystemAttr(k) || v === undefined || v === null) continue
    const f = schema.fields[k]
    if (f) {
      out[k] = coerceForKind(f.type, v, k)
      continue
    }
    const e = schema.edges[k]
    if (e && (e.cardinality ?? 'many') === 'single') {
      if (typeof v !== 'string' || !isValidID(v)) {
        throw schemaViolation(`single edge "${k}" must be a valid target record ID string`, {
          uri: uri.toString(),
        })
      }
      out[k] = v
      continue
    }
    throw schemaViolation(`attribute "${k}" is not declared on strict schema "${schema.name}"`, {
      uri: uri.toString(),
    })
  }

  // Apply defaults and verify required fields.
  for (const [fname, f] of Object.entries(schema.fields)) {
    if (out[fname] === undefined) {
      if (f.default !== undefined) {
        out[fname] = cloneValue(f.default)
      } else if (f.required) {
        throw schemaViolation(`missing required field "${fname}" on schema "${schema.name}"`, {
          uri: uri.toString(),
        })
      }
    }
  }

  // Verify required single edges.
  for (const [ename, e] of Object.entries(schema.edges)) {
    if ((e.cardinality ?? 'many') === 'single' && e.required && out[ename] === undefined) {
      throw schemaViolation(`missing required single edge "${ename}" on schema "${schema.name}"`, {
        uri: uri.toString(),
      })
    }
  }

  return out
}

/**
 * Applies a partial `Patch` onto `existing` attributes against `schema`.
 * Explicit `null` unsets optional fields and optional single edges.
 */
export function normalizeForPatch(
  uri: URI,
  existing: Readonly<Record<string, XDBValue>>,
  patchAttrs: Record<string, unknown>,
  schema: SchemaDef,
): Record<string, XDBValue> {
  const out: Record<string, XDBValue> = {}
  for (const [k, v] of Object.entries(existing)) {
    out[k] = cloneValue(v)
  }

  if (schema.mode === 'kv') {
    for (const [k, v] of Object.entries(patchAttrs)) {
      if (isSystemAttr(k) || v === undefined) continue
      if (!isValidName(k)) {
        throw schemaViolation(`invalid attribute name "${k}"`, { uri: uri.toString() })
      }
      if (v === null) {
        delete out[k]
      } else {
        inferKind(v)
        out[k] = cloneValue(v as XDBValue)
      }
    }
    return out
  }

  for (const [k, v] of Object.entries(patchAttrs)) {
    if (isSystemAttr(k) || v === undefined) continue
    const f = schema.fields[k]
    if (f) {
      if (v === null) {
        if (f.required) {
          throw schemaViolation(`cannot unset required field "${k}" on schema "${schema.name}"`, {
            uri: uri.toString(),
          })
        }
        delete out[k]
      } else {
        out[k] = coerceForKind(f.type, v, k)
      }
      continue
    }
    const e = schema.edges[k]
    if (e && (e.cardinality ?? 'many') === 'single') {
      if (v === null) {
        if (e.required) {
          throw schemaViolation(`cannot unset required single edge "${k}" on schema "${schema.name}"`, {
            uri: uri.toString(),
          })
        }
        delete out[k]
      } else {
        if (typeof v !== 'string' || !isValidID(v)) {
          throw schemaViolation(`single edge "${k}" must be a valid target record ID string`, {
            uri: uri.toString(),
          })
        }
        out[k] = v
      }
      continue
    }
    throw schemaViolation(`attribute "${k}" is not declared on strict schema "${schema.name}"`, {
      uri: uri.toString(),
    })
  }

  return out
}
