/**
 * Expression AST and evaluator for the fluent QueryBuilder.
 * Supports TanStack DB-style predicates, transforms, aggregates, and `icontains`.
 */

import { compareValues, valueEquals } from '../core/value.js'

export interface FieldRef {
  readonly __kind: 'field'
  readonly alias: string
  readonly field: string
}

export interface ExprNode {
  readonly __kind: 'expr'
  readonly op: string
  readonly args: unknown[]
}

export interface AggregateNode {
  readonly __kind: 'agg'
  readonly fn: 'count' | 'sum' | 'avg' | 'min' | 'max'
  readonly arg: unknown
}

export type Expr = FieldRef | ExprNode | AggregateNode | unknown

export function isFieldRef(v: unknown): v is FieldRef {
  return typeof v === 'object' && v !== null && (v as FieldRef).__kind === 'field'
}

export function isExprNode(v: unknown): v is ExprNode {
  return typeof v === 'object' && v !== null && (v as ExprNode).__kind === 'expr'
}

export function isAggregate(v: unknown): v is AggregateNode {
  return typeof v === 'object' && v !== null && (v as AggregateNode).__kind === 'agg'
}

export function fieldProxy(alias: string): Record<string, FieldRef> {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== 'string') return undefined
        return Object.freeze({ __kind: 'field', alias, field: prop } satisfies FieldRef)
      },
    },
  ) as Record<string, FieldRef>
}

const node = (op: string, ...args: unknown[]): ExprNode =>
  Object.freeze({ __kind: 'expr', op, args })

// ---- Comparison & logic ----
export const eq = (a: Expr, b: Expr) => node('eq', a, b)
export const ne = (a: Expr, b: Expr) => node('ne', a, b)
export const gt = (a: Expr, b: Expr) => node('gt', a, b)
export const gte = (a: Expr, b: Expr) => node('gte', a, b)
export const lt = (a: Expr, b: Expr) => node('lt', a, b)
export const lte = (a: Expr, b: Expr) => node('lte', a, b)
export const and = (...args: Expr[]) => node('and', ...args)
export const or = (...args: Expr[]) => node('or', ...args)
export const not = (a: Expr) => node('not', a)
export const inArray = (a: Expr, list: unknown[]) => node('in', a, list)
export const contains = (a: Expr, sub: Expr) => node('contains', a, sub)
export const icontains = (a: Expr, sub: Expr) => node('icontains', a, sub)
export const like = (a: Expr, pattern: Expr) => node('like', a, pattern)
export const ilike = (a: Expr, pattern: Expr) => node('ilike', a, pattern)
export const startsWith = (a: Expr, prefix: Expr) => node('startsWith', a, prefix)
export const endsWith = (a: Expr, suffix: Expr) => node('endsWith', a, suffix)
export const isNull = (a: Expr) => node('isNull', a)
export const isUndefined = (a: Expr) => node('isUndefined', a)

// ---- Scalar helpers ----
export const length = (a: Expr) => node('length', a)
export const upper = (a: Expr) => node('upper', a)
export const lower = (a: Expr) => node('lower', a)
export const concat = (...args: Expr[]) => node('concat', ...args)
export const add = (a: Expr, b: Expr) => node('add', a, b)
export const subtract = (a: Expr, b: Expr) => node('subtract', a, b)
export const multiply = (a: Expr, b: Expr) => node('multiply', a, b)
export const divide = (a: Expr, b: Expr) => node('divide', a, b)
export const coalesce = (...args: Expr[]) => node('coalesce', ...args)
export const caseWhen = (cond: Expr, thenVal: Expr, elseVal: Expr) =>
  node('caseWhen', cond, thenVal, elseVal)

// ---- Aggregates ----
export const count = (arg?: Expr): AggregateNode =>
  Object.freeze({ __kind: 'agg', fn: 'count', arg })
export const sum = (arg: Expr): AggregateNode =>
  Object.freeze({ __kind: 'agg', fn: 'sum', arg })
export const avg = (arg: Expr): AggregateNode =>
  Object.freeze({ __kind: 'agg', fn: 'avg', arg })
export const min = (arg: Expr): AggregateNode =>
  Object.freeze({ __kind: 'agg', fn: 'min', arg })
export const max = (arg: Expr): AggregateNode =>
  Object.freeze({ __kind: 'agg', fn: 'max', arg })

/** Collects all FieldRefs mentioned anywhere inside an expression tree. */
export function collectFieldRefs(expr: unknown, out: FieldRef[] = []): FieldRef[] {
  if (isFieldRef(expr)) {
    out.push(expr)
  } else if (isExprNode(expr)) {
    for (const arg of expr.args) collectFieldRefs(arg, out)
  } else if (isAggregate(expr)) {
    collectFieldRefs(expr.arg, out)
  } else if (Array.isArray(expr)) {
    for (const item of expr) collectFieldRefs(item, out)
  } else if (typeof expr === 'object' && expr !== null) {
    for (const v of Object.values(expr)) collectFieldRefs(v, out)
  }
  return out
}

export type RowContext = Record<string, Record<string, unknown> | undefined>

export function evalExpr(expr: unknown, row: RowContext): unknown {
  if (isFieldRef(expr)) {
    return row[expr.alias]?.[expr.field]
  }
  if (!isExprNode(expr)) return expr

  const a = () => evalExpr(expr.args[0], row)
  const b = () => evalExpr(expr.args[1], row)

  switch (expr.op) {
    case 'eq': {
      const va = a()
      const vb = b()
      if (va === undefined || va === null || vb === undefined || vb === null) return false
      return valueEquals(va, vb)
    }
    case 'ne': {
      const va = a()
      const vb = b()
      if (va === undefined || va === null || vb === undefined || vb === null) return false
      return !valueEquals(va, vb)
    }
    case 'gt': {
      const c = compareValues(a(), b())
      return c !== null && c > 0
    }
    case 'gte': {
      const c = compareValues(a(), b())
      return c !== null && c >= 0
    }
    case 'lt': {
      const c = compareValues(a(), b())
      return c !== null && c < 0
    }
    case 'lte': {
      const c = compareValues(a(), b())
      return c !== null && c <= 0
    }
    case 'and':
      return expr.args.every((arg) => Boolean(evalExpr(arg, row)))
    case 'or':
      return expr.args.some((arg) => Boolean(evalExpr(arg, row)))
    case 'not':
      return !evalExpr(expr.args[0], row)
    case 'in': {
      const va = a()
      const list = b()
      if (!Array.isArray(list)) return false
      return list.some((item) => valueEquals(va, item))
    }
    case 'contains': {
      const va = a()
      const vb = b()
      return typeof va === 'string' && typeof vb === 'string' && va.includes(vb)
    }
    case 'icontains': {
      const va = a()
      const vb = b()
      return (
        typeof va === 'string' &&
        typeof vb === 'string' &&
        va.toLowerCase().includes(vb.toLowerCase())
      )
    }
    case 'like':
    case 'ilike': {
      const va = a()
      const vb = b()
      if (typeof va !== 'string' || typeof vb !== 'string') return false
      const escaped = vb.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.')
      const re = new RegExp(`^${escaped}$`, expr.op === 'ilike' ? 'i' : '')
      return re.test(va)
    }
    case 'startsWith': {
      const va = a()
      const vb = b()
      return typeof va === 'string' && typeof vb === 'string' && va.startsWith(vb)
    }
    case 'endsWith': {
      const va = a()
      const vb = b()
      return typeof va === 'string' && typeof vb === 'string' && va.endsWith(vb)
    }
    case 'isNull': {
      const va = a()
      return va === null || va === undefined
    }
    case 'isUndefined':
      return a() === undefined
    case 'length': {
      const va = a()
      return typeof va === 'string' || Array.isArray(va) ? va.length : 0
    }
    case 'upper': {
      const va = a()
      return typeof va === 'string' ? va.toUpperCase() : va
    }
    case 'lower': {
      const va = a()
      return typeof va === 'string' ? va.toLowerCase() : va
    }
    case 'concat':
      return expr.args.map((arg) => String(evalExpr(arg, row) ?? '')).join('')
    case 'add':
      return Number(a()) + Number(b())
    case 'subtract':
      return Number(a()) - Number(b())
    case 'multiply':
      return Number(a()) * Number(b())
    case 'divide': {
      const denom = Number(b())
      return denom === 0 ? null : Number(a()) / denom
    }
    case 'coalesce': {
      for (const arg of expr.args) {
        const v = evalExpr(arg, row)
        if (v !== null && v !== undefined) return v
      }
      return null
    }
    case 'caseWhen':
      return evalExpr(expr.args[0], row) ? evalExpr(expr.args[1], row) : evalExpr(expr.args[2], row)
    default:
      return undefined
  }
}

export function evalAggregate(agg: AggregateNode, rows: RowContext[]): unknown {
  if (agg.fn === 'count') {
    if (agg.arg === undefined) return rows.length
    let n = 0
    for (const r of rows) {
      const v = evalExpr(agg.arg, r)
      if (v !== undefined && v !== null) n += 1
    }
    return n
  }
  const vals: unknown[] = []
  for (const r of rows) {
    const v = evalExpr(agg.arg, r)
    if (v !== undefined && v !== null) vals.push(v)
  }
  if (vals.length === 0) return agg.fn === 'sum' ? 0 : null
  if (agg.fn === 'sum') return vals.reduce<number>((acc, v) => acc + Number(v), 0)
  if (agg.fn === 'avg') return vals.reduce<number>((acc, v) => acc + Number(v), 0) / vals.length
  if (agg.fn === 'min') {
    return vals.reduce((best, v) => ((compareValues(v, best) ?? 0) < 0 ? v : best))
  }
  if (agg.fn === 'max') {
    return vals.reduce((best, v) => ((compareValues(v, best) ?? 0) > 0 ? v : best))
  }
  return null
}
