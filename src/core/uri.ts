/**
 * Immutable XDB URI parser and formatter matching Go xdb v0.2:
 *   Full form:       xdb://[NS]/SCHEMA[/ID][#ATTR]
 *   Default-ns path: SCHEMA[/ID][#ATTR]
 *
 * Empty NS selects the default namespace ("").
 * NS, Schema, and Attr allow only [a-zA-Z0-9._-] (never empty, ".", or "..").
 * ID also allows "/" between segments for hierarchical IDs (e.g. files/a/b).
 */

import { invalidURI } from './errors.js'

const SCHEME = 'xdb://'
const NAME_RE = /^[a-zA-Z0-9._-]+$/

export function isValidName(s: string): boolean {
  if (!s || s === '.' || s === '..') return false
  return NAME_RE.test(s)
}

export function isValidID(s: string): boolean {
  if (!s) return false
  const parts = s.split('/')
  for (const part of parts) {
    if (!isValidName(part)) return false
  }
  return true
}

export interface URI {
  /** Namespace component, or "" for the default namespace. */
  readonly ns: string
  /** Schema component, or "" if namespace-only. */
  readonly schema: string
  /** Record ID (may contain "/" segments), or "" if schema-only or namespace-only. */
  readonly id: string
  /** Attribute fragment after "#", or "" if absent. */
  readonly attr: string
  /** 1 = namespace, 2 = schema, 3 = record, 4 = attribute. */
  readonly depth: 1 | 2 | 3 | 4
  /** Canonical full URI string (always starts with xdb://). */
  toString(): string
  /** Returns the schema-level URI (xdb://[ns]/schema) if schema is present. */
  schemaURI(): string
  /** Returns the record-level URI (xdb://[ns]/schema/id) if id is present. */
  recordURI(): string
}

export function formatURI(ns: string, schema: string, id = '', attr = ''): string {
  let out = `${SCHEME}${ns}`
  if (schema) {
    out += `/${schema}`
    if (id) out += `/${id}`
  }
  if (attr) out += `#${attr}`
  return out
}

function makeURI(ns: string, schema: string, id: string, attr: string): URI {
  const depth: 1 | 2 | 3 | 4 = attr ? 4 : id ? 3 : schema ? 2 : 1
  const canonical = formatURI(ns, schema, id, attr)
  const schemaStr = schema ? formatURI(ns, schema) : ''
  const recordStr = schema && id ? formatURI(ns, schema, id) : ''

  return Object.freeze({
    ns,
    schema,
    id,
    attr,
    depth,
    toString: () => canonical,
    schemaURI: () => schemaStr,
    recordURI: () => recordStr,
  })
}

export function newURI(ns: string, schema: string, id = '', attr = ''): URI {
  const raw = formatURI(ns, schema, id, attr)
  if (!ns && !schema) throw invalidURI('missing namespace and schema', raw)
  if (id && !schema) throw invalidURI('id needs a schema', raw)
  if (attr && !schema) throw invalidURI('attribute needs a schema', raw)
  if (ns && !isValidName(ns)) throw invalidURI(`bad namespace "${ns}"`, raw)
  if (schema && !isValidName(schema)) throw invalidURI(`bad schema "${schema}"`, raw)
  if (id && !isValidID(id)) throw invalidURI(`bad id "${id}"`, raw)
  if (attr && !isValidName(attr)) throw invalidURI(`bad attribute "${attr}"`, raw)
  return makeURI(ns, schema, id, attr)
}

export function parseURI(raw: string): URI {
  if (typeof raw !== 'string' || !raw) {
    throw invalidURI('empty URI', String(raw))
  }

  const hashIdx = raw.indexOf('#')
  const hasAttr = hashIdx !== -1
  const rest = hasAttr ? raw.slice(0, hashIdx) : raw
  const attr = hasAttr ? raw.slice(hashIdx + 1) : ''

  if (hasAttr && !attr) {
    throw invalidURI('empty attribute after #', raw)
  }

  let ns = ''
  let path = rest
  const isFull = rest.startsWith(SCHEME)

  if (isFull) {
    const afterScheme = rest.slice(SCHEME.length)
    const slashIdx = afterScheme.indexOf('/')
    const hasPath = slashIdx !== -1
    const host = hasPath ? afterScheme.slice(0, slashIdx) : afterScheme
    const after = hasPath ? afterScheme.slice(slashIdx + 1) : ''

    if (!hasPath && !host) {
      throw invalidURI('missing namespace and schema', raw)
    }

    ns = host
    if (!hasPath) {
      path = ''
    } else if (!after) {
      throw invalidURI('empty schema', raw)
    } else {
      path = after
    }
  } else if (rest.includes('://')) {
    throw invalidURI(`scheme must be "${SCHEME}"`, raw)
  }

  const firstSlash = path.indexOf('/')
  const hasID = firstSlash !== -1
  const schema = hasID ? path.slice(0, firstSlash) : path
  const id = hasID ? path.slice(firstSlash + 1) : ''

  if (hasID && !id) {
    throw invalidURI('empty id', raw)
  }
  if (!isFull && !schema) {
    throw invalidURI('empty schema', raw)
  }

  return newURI(ns, schema, id, attr)
}

/**
 * Reports whether `target` falls within `scope`.
 * Empty scope matches everything; namespace scope matches that namespace;
 * schema scope matches that schema; record scope matches that exact record.
 */
export function inScope(target: URI | string, scope: URI | string): boolean {
  if (!scope) return true
  const t = typeof target === 'string' ? parseURI(target) : target
  const s = typeof scope === 'string' ? parseURI(scope) : scope
  if (t.ns !== s.ns) return false
  if (s.schema && t.schema !== s.schema) return false
  if (s.id && t.id !== s.id) return false
  if (s.attr && t.attr !== s.attr) return false
  return true
}
