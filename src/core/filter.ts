/**
 * JSON Filter parser, AST, and SQL three-valued logic (3VL) evaluator.
 * Matches Go xdb v0.2 1:1:
 *   - Shorthand exact match: { status: "published" }
 *   - Ops: eq, ne, gt, gte, lt, lte, in, contains, icontains, starts_with, ends_with, is_null
 *   - Combinators: $and, $or, $not
 *   - Rejects raw null operands (must use { is_null: true|false })
 *   - SQL 3VL: comparing against missing/null yields "unknown"; $not(unknown) is "unknown";
 *     only "true" matches.
 */

import { invalidFilter } from './errors.js'
import { compareValues, isPlainObject, valueEquals } from './value.js'

export type FilterOp =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'contains'
  | 'icontains'
  | 'starts_with'
  | 'ends_with'
  | 'is_null'

export type FilterClause =
  | { kind: 'and'; children: FilterClause[] }
  | { kind: 'or'; children: FilterClause[] }
  | { kind: 'not'; child: FilterClause }
  | { kind: 'cmp'; field: string; op: FilterOp; value: unknown }

export type FieldCondition = {
  eq?: unknown
  ne?: unknown
  gt?: unknown
  gte?: unknown
  lt?: unknown
  lte?: unknown
  in?: unknown[]
  contains?: string
  icontains?: string
  starts_with?: string
  ends_with?: string
  is_null?: boolean
}

export type JSONFilter = {
  $and?: JSONFilter[]
  $or?: JSONFilter[]
  $not?: JSONFilter
  [field: string]: unknown
}

const VALID_OPS = new Set<string>([
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'contains',
  'icontains',
  'starts_with',
  'ends_with',
  'is_null',
])

const STRING_OPS = new Set<string>(['contains', 'icontains', 'starts_with', 'ends_with'])

type Tri = 'true' | 'false' | 'unknown'

export function parseFilter(input: string | JSONFilter | FilterClause): FilterClause {
  if (isFilterClause(input)) return input
  let obj: unknown = input
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) return { kind: 'and', children: [] }
    try {
      obj = JSON.parse(trimmed)
    } catch (err) {
      throw invalidFilter(`invalid JSON: ${(err as Error).message}`)
    }
  }
  if (!isPlainObject(obj)) {
    throw invalidFilter('filter must be a JSON object')
  }
  return parseFilterObject(obj)
}

function isFilterClause(v: unknown): v is FilterClause {
  if (!isPlainObject(v)) return false
  const k = v.kind
  return (
    (k === 'and' && Array.isArray(v.children)) ||
    (k === 'or' && Array.isArray(v.children)) ||
    (k === 'not' && isFilterClause(v.child)) ||
    (k === 'cmp' && typeof v.field === 'string' && typeof v.op === 'string')
  )
}

function parseFilterObject(obj: Record<string, unknown>): FilterClause {
  const parts: FilterClause[] = []

  for (const [key, val] of Object.entries(obj)) {
    if (key === '$and' || key === '$or') {
      if (!Array.isArray(val)) {
        throw invalidFilter(`"${key}" must be an array of filter objects`)
      }
      const children = val.map((item) => {
        if (!isPlainObject(item)) throw invalidFilter(`"${key}" entries must be filter objects`)
        return parseFilterObject(item)
      })
      parts.push({ kind: key === '$and' ? 'and' : 'or', children })
      continue
    }
    if (key === '$not') {
      if (!isPlainObject(val)) throw invalidFilter('"$not" must be a filter object')
      parts.push({ kind: 'not', child: parseFilterObject(val) })
      continue
    }
    if (key.startsWith('$')) {
      throw invalidFilter(`unknown combinator "${key}"`)
    }

    if (val === null) {
      throw invalidFilter(
        `raw null value for "${key}" is not allowed; use {"${key}": {"is_null": true}}`,
        'Use is_null to test nullability.',
      )
    }

    if (isPlainObject(val)) {
      const opEntries = Object.entries(val)
      if (opEntries.length === 0) {
        throw invalidFilter(`empty operator object for "${key}"`)
      }
      for (const [op, operand] of opEntries) {
        if (!VALID_OPS.has(op)) {
          throw invalidFilter(`unknown operator "${op}" on field "${key}"`)
        }
        validateOperand(key, op as FilterOp, operand)
        parts.push({ kind: 'cmp', field: key, op: op as FilterOp, value: operand })
      }
    } else {
      parts.push({ kind: 'cmp', field: key, op: 'eq', value: val })
    }
  }

  if (parts.length === 1) return parts[0]!
  return { kind: 'and', children: parts }
}

function validateOperand(field: string, op: FilterOp, operand: unknown): void {
  if (op === 'is_null') {
    if (typeof operand !== 'boolean') {
      throw invalidFilter(`"is_null" on "${field}" requires a boolean`)
    }
    return
  }
  if (operand === null || operand === undefined) {
    throw invalidFilter(
      `raw null operand for "${op}" on "${field}" is not allowed; use is_null`,
      'Use is_null to test nullability.',
    )
  }
  if (op === 'in') {
    if (!Array.isArray(operand)) {
      throw invalidFilter(`"in" on "${field}" requires an array`)
    }
    for (const item of operand) {
      if (item === null || item === undefined) {
        throw invalidFilter(`"in" on "${field}" cannot contain null`)
      }
    }
    return
  }
  if (STRING_OPS.has(op) && typeof operand !== 'string') {
    throw invalidFilter(`"${op}" on "${field}" requires a string operand`)
  }
}

/**
 * Evaluates a parsed or raw JSON filter against a record's attribute map
 * (plus optional virtual system fields: id, _version, _updated).
 * Only SQL 3VL `true` returns `true`.
 */
export function evalFilter(
  filter: string | JSONFilter | FilterClause,
  fields: Record<string, unknown>,
): boolean {
  const clause = parseFilter(filter)
  return evalTri(clause, fields) === 'true'
}

function evalTri(clause: FilterClause, fields: Record<string, unknown>): Tri {
  switch (clause.kind) {
    case 'and': {
      let hasUnknown = false
      for (const child of clause.children) {
        const res = evalTri(child, fields)
        if (res === 'false') return 'false'
        if (res === 'unknown') hasUnknown = true
      }
      return hasUnknown ? 'unknown' : 'true'
    }
    case 'or': {
      let hasUnknown = false
      for (const child of clause.children) {
        const res = evalTri(child, fields)
        if (res === 'true') return 'true'
        if (res === 'unknown') hasUnknown = true
      }
      return hasUnknown ? 'unknown' : 'false'
    }
    case 'not': {
      const res = evalTri(clause.child, fields)
      if (res === 'true') return 'false'
      if (res === 'false') return 'true'
      return 'unknown'
    }
    case 'cmp':
      return evalCmp(clause.field, clause.op, clause.value, fields)
  }
}

function evalCmp(field: string, op: FilterOp, operand: unknown, fields: Record<string, unknown>): Tri {
  const actual = fields[field]
  const isMissing = actual === undefined || actual === null

  if (op === 'is_null') {
    const wantNull = operand as boolean
    return isMissing === wantNull ? 'true' : 'false'
  }

  if (isMissing) return 'unknown'

  switch (op) {
    case 'eq':
      return equalWithDateCoercion(actual, operand) ? 'true' : 'false'
    case 'ne':
      return equalWithDateCoercion(actual, operand) ? 'false' : 'true'
    case 'gt': {
      const c = compareValues(actual, operand)
      return c === null ? 'unknown' : c > 0 ? 'true' : 'false'
    }
    case 'gte': {
      const c = compareValues(actual, operand)
      return c === null ? 'unknown' : c >= 0 ? 'true' : 'false'
    }
    case 'lt': {
      const c = compareValues(actual, operand)
      return c === null ? 'unknown' : c < 0 ? 'true' : 'false'
    }
    case 'lte': {
      const c = compareValues(actual, operand)
      return c === null ? 'unknown' : c <= 0 ? 'true' : 'false'
    }
    case 'in': {
      const list = operand as unknown[]
      for (const item of list) {
        if (equalWithDateCoercion(actual, item)) return 'true'
      }
      return 'false'
    }
    case 'contains':
      if (typeof actual !== 'string') return 'unknown'
      return actual.includes(operand as string) ? 'true' : 'false'
    case 'icontains':
      if (typeof actual !== 'string') return 'unknown'
      return actual.toLowerCase().includes((operand as string).toLowerCase()) ? 'true' : 'false'
    case 'starts_with':
      if (typeof actual !== 'string') return 'unknown'
      return actual.startsWith(operand as string) ? 'true' : 'false'
    case 'ends_with':
      if (typeof actual !== 'string') return 'unknown'
      return actual.endsWith(operand as string) ? 'true' : 'false'
  }
}

function equalWithDateCoercion(a: unknown, b: unknown): boolean {
  if (a instanceof Date && typeof b === 'string') {
    const tb = Date.parse(b)
    return !Number.isNaN(tb) && a.getTime() === tb
  }
  if (typeof a === 'string' && b instanceof Date) {
    const ta = Date.parse(a)
    return !Number.isNaN(ta) && ta === b.getTime()
  }
  return valueEquals(a, b)
}

// ---- Typed filter constructors ----
export const fEq = (field: string, value: unknown): FilterClause =>
  parseFilter({ [field]: { eq: value } })
export const fNe = (field: string, value: unknown): FilterClause =>
  parseFilter({ [field]: { ne: value } })
export const fGt = (field: string, value: unknown): FilterClause =>
  parseFilter({ [field]: { gt: value } })
export const fGte = (field: string, value: unknown): FilterClause =>
  parseFilter({ [field]: { gte: value } })
export const fLt = (field: string, value: unknown): FilterClause =>
  parseFilter({ [field]: { lt: value } })
export const fLte = (field: string, value: unknown): FilterClause =>
  parseFilter({ [field]: { lte: value } })
export const fIn = (field: string, values: unknown[]): FilterClause =>
  parseFilter({ [field]: { in: values } })
export const fContains = (field: string, substr: string): FilterClause =>
  parseFilter({ [field]: { contains: substr } })
export const fIContains = (field: string, substr: string): FilterClause =>
  parseFilter({ [field]: { icontains: substr } })
export const fStartsWith = (field: string, prefix: string): FilterClause =>
  parseFilter({ [field]: { starts_with: prefix } })
export const fEndsWith = (field: string, suffix: string): FilterClause =>
  parseFilter({ [field]: { ends_with: suffix } })
export const fIsNull = (field: string, isNull = true): FilterClause =>
  parseFilter({ [field]: { is_null: isNull } })
export const fAnd = (...children: Array<string | JSONFilter | FilterClause>): FilterClause => ({
  kind: 'and',
  children: children.map(parseFilter),
})
export const fOr = (...children: Array<string | JSONFilter | FilterClause>): FilterClause => ({
  kind: 'or',
  children: children.map(parseFilter),
})
export const fNot = (child: string | JSONFilter | FilterClause): FilterClause => ({
  kind: 'not',
  child: parseFilter(child),
})
