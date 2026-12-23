/**
 * Fluent live-query builder executing directly over RecordCache with
 * field-level Footprint tracking (no datalog tuple engine).
 */

import { parseURI } from '../core/uri.js'
import { compareValues, valueEquals } from '../core/value.js'
import { schemaCacheKey, type RecordCache } from '../store/cache.js'
import type { Footprint } from '../store/footprint.js'
import {
  collectFieldRefs,
  evalAggregate,
  evalExpr,
  fieldProxy,
  isAggregate,
  isExprNode,
  isFieldRef,
  type ExprNode,
  type RowContext,
} from './expr.js'

export interface QuerySource {
  readonly uri: string
  readonly ns: string
  readonly schema: string
}

export type JoinKind = 'from' | 'left' | 'inner' | 'right' | 'full'

interface SourceEntry {
  alias: string
  ns: string
  schema: string
  schemaKey: string
  kind: JoinKind
  on?: ExprNode
}

interface OrderEntry {
  fn: (refs: Record<string, any>) => unknown
  dir: 'asc' | 'desc'
}

function sourceToNS(src: QuerySource): { ns: string; schema: string } {
  if (src.schema) return { ns: src.ns ?? '', schema: src.schema }
  const u = parseURI(src.uri)
  return { ns: u.ns, schema: u.schema }
}

function recordToRow(rec: { uri: { id: string; toString(): string }; version: number; updated: Date; attrs: Readonly<Record<string, unknown>> }): Record<string, unknown> {
  return {
    ...rec.attrs,
    id: rec.uri.id,
    _uri: rec.uri.toString(),
    _version: rec.version,
    _updated: rec.updated,
  }
}

export class QueryBuilder<Aliases extends Record<string, unknown> = Record<string, unknown>> {
  private readonly sources: SourceEntry[] = []
  private readonly whereExprs: ExprNode[] = []
  private selectFn: ((refs: Record<string, any>) => Record<string, unknown>) | null = null
  private readonly orders: OrderEntry[] = []
  private limitVal = Infinity
  private offsetVal = 0
  private groupByFn: ((refs: Record<string, any>) => unknown) | null = null
  private readonly havingExprs: ExprNode[] = []
  private isDistinct = false
  private readonly fnWhereList: Array<(row: any) => boolean> = []
  private fnSelectCb: ((row: any) => unknown) | null = null

  private refs(): Record<string, any> {
    const r: Record<string, any> = {}
    for (const s of this.sources) r[s.alias] = fieldProxy(s.alias)
    return r
  }

  from(sources: Record<string, QuerySource>): this {
    for (const [alias, src] of Object.entries(sources)) {
      const { ns, schema } = sourceToNS(src)
      this.sources.push({ alias, ns, schema, schemaKey: schemaCacheKey(ns, schema), kind: 'from' })
    }
    return this
  }

  join(
    sources: Record<string, QuerySource>,
    on: (refs: any) => ExprNode,
    type: JoinKind = 'left',
  ): this {
    const added: SourceEntry[] = []
    for (const [alias, src] of Object.entries(sources)) {
      const { ns, schema } = sourceToNS(src)
      const entry: SourceEntry = {
        alias,
        ns,
        schema,
        schemaKey: schemaCacheKey(ns, schema),
        kind: type,
      }
      this.sources.push(entry)
      added.push(entry)
    }
    const expr = on(this.refs())
    for (const entry of added) entry.on = expr
    return this
  }

  innerJoin(sources: Record<string, QuerySource>, on: (refs: any) => ExprNode): this {
    return this.join(sources, on, 'inner')
  }

  leftJoin(sources: Record<string, QuerySource>, on: (refs: any) => ExprNode): this {
    return this.join(sources, on, 'left')
  }

  rightJoin(sources: Record<string, QuerySource>, on: (refs: any) => ExprNode): this {
    return this.join(sources, on, 'right')
  }

  fullJoin(sources: Record<string, QuerySource>, on: (refs: any) => ExprNode): this {
    return this.join(sources, on, 'full')
  }

  where(fn: (refs: any) => ExprNode): this {
    this.whereExprs.push(fn(this.refs()))
    return this
  }

  select(fn: (refs: any) => Record<string, unknown>): this {
    this.selectFn = fn
    return this
  }

  orderBy(fn: (refs: any) => unknown, dir: 'asc' | 'desc' = 'asc'): this {
    this.orders.push({ fn, dir })
    return this
  }

  limit(n: number): this {
    this.limitVal = n
    return this
  }

  offset(n: number): this {
    this.offsetVal = n
    return this
  }

  groupBy(fn: (refs: any) => unknown): this {
    this.groupByFn = fn
    return this
  }

  having(fn: (refs: any) => ExprNode): this {
    this.havingExprs.push(fn(this.refs()))
    return this
  }

  distinct(): this {
    this.isDistinct = true
    return this
  }

  readonly fn = {
    where: (pred: (row: any) => boolean): this => {
      this.fnWhereList.push(pred)
      return this
    },
    select: (proj: (row: any) => unknown): this => {
      this.fnSelectCb = proj
      return this
    },
  }

  /** Executes the query directly against `cache` and records field-level reads into `fp`. */
  run(cache: RecordCache, fp?: Footprint): unknown[] {
    if (this.sources.length === 0) return []

    const aliasToSchemaKey = new Map<string, string>()
    for (const s of this.sources) aliasToSchemaKey.set(s.alias, s.schemaKey)

    const refs = this.refs()
    const selectSpec = this.selectFn ? this.selectFn(refs) : null
    const orderExprs = this.orders.map((o) => ({ expr: o.fn(refs), dir: o.dir }))
    const groupExpr = this.groupByFn ? this.groupByFn(refs) : null

    // Record field-level Footprint so unrelated field edits do not invalidate this query.
    if (fp) {
      for (const s of this.sources) fp.recordSchemaScan(s.schemaKey)
      const needsWildcard =
        !selectSpec || this.fnWhereList.length > 0 || this.fnSelectCb !== null
      if (needsWildcard) {
        for (const s of this.sources) fp.recordAllFields(s.schemaKey)
      } else {
        const touchedRefs = [
          ...this.sources.flatMap((s) => (s.on ? collectFieldRefs(s.on) : [])),
          ...this.whereExprs.flatMap((e) => collectFieldRefs(e)),
          ...collectFieldRefs(selectSpec),
          ...orderExprs.flatMap((o) => collectFieldRefs(o.expr)),
          ...collectFieldRefs(groupExpr),
          ...this.havingExprs.flatMap((e) => collectFieldRefs(e)),
        ]
        for (const ref of touchedRefs) {
          const sk = aliasToSchemaKey.get(ref.alias)
          if (sk) fp.recordField(sk, ref.field)
        }
      }
    }

    // 1. Build joined row contexts directly from RecordCache.
    let contexts: RowContext[] = [{}]
    for (const src of this.sources) {
      const rightRows = cache.listRecords(src.ns, src.schema, fp).map(recordToRow)
      if (src.kind === 'from') {
        const next: RowContext[] = []
        for (const left of contexts) {
          for (const r of rightRows) next.push({ ...left, [src.alias]: r })
        }
        contexts = next
        continue
      }

      const next: RowContext[] = []
      const matchedRight = new Set<number>()
      for (const left of contexts) {
        let matched = false
        for (let i = 0; i < rightRows.length; i++) {
          const candidate: RowContext = { ...left, [src.alias]: rightRows[i] }
          if (!src.on || Boolean(evalExpr(src.on, candidate))) {
            next.push(candidate)
            matched = true
            matchedRight.add(i)
          }
        }
        if (!matched && (src.kind === 'left' || src.kind === 'full')) {
          next.push({ ...left, [src.alias]: undefined })
        }
      }
      if (src.kind === 'right' || src.kind === 'full') {
        for (let i = 0; i < rightRows.length; i++) {
          if (!matchedRight.has(i)) {
            next.push({ [src.alias]: rightRows[i] })
          }
        }
      }
      contexts = next
    }

    // 2. Apply WHERE predicates.
    if (this.whereExprs.length > 0) {
      contexts = contexts.filter((ctx) => this.whereExprs.every((e) => Boolean(evalExpr(e, ctx))))
    }
    if (this.fnWhereList.length > 0) {
      contexts = contexts.filter((ctx) => this.fnWhereList.every((pred) => pred(ctx)))
    }

    // 3. Grouping / Aggregates or Projection.
    const hasAgg = selectSpec ? Object.values(selectSpec).some(isAggregate) : false
    let rows: unknown[]

    if (groupExpr !== null || hasAgg) {
      const groups = new Map<string, RowContext[]>()
      for (const ctx of contexts) {
        const keyVal = groupExpr !== null ? evalExpr(groupExpr, ctx) : '__all__'
        const k = JSON.stringify(keyVal)
        const list = groups.get(k) ?? []
        list.push(ctx)
        groups.set(k, list)
      }
      const groupList = [...groups.values()].filter((grp) =>
        this.havingExprs.every((e) => Boolean(evalGroupExpr(e, grp))),
      )
      rows = groupList.map((grp) => {
        if (!selectSpec) return grp[0]
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(selectSpec)) {
          out[k] = isAggregate(v) ? evalAggregate(v, grp) : evalExpr(v, grp[0]!)
        }
        return out
      })
    } else {
      // Order before projecting so orderBy can reference non-selected fields.
      if (orderExprs.length > 0) {
        contexts = [...contexts].sort((a, b) => {
          for (const { expr, dir } of orderExprs) {
            const va = evalExpr(expr, a)
            const vb = evalExpr(expr, b)
            const cmp = compareValues(va, vb) ?? 0
            if (cmp !== 0) return dir === 'desc' ? -cmp : cmp
          }
          return 0
        })
      }

      rows = contexts.map((ctx) => {
        if (this.fnSelectCb) return this.fnSelectCb(ctx)
        if (selectSpec) {
          const out: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(selectSpec)) {
            out[k] = isFieldRef(v) || isExprNode(v) ? evalExpr(v, ctx) : v
          }
          return out
        }
        if (this.sources.length === 1) return ctx[this.sources[0]!.alias]
        return ctx
      })
    }

    if (this.isDistinct) {
      const unique: unknown[] = []
      for (const r of rows) {
        if (!unique.some((u) => valueEquals(u, r))) unique.push(r)
      }
      rows = unique
    }

    const start = Math.max(0, this.offsetVal)
    const end = Number.isFinite(this.limitVal) ? start + this.limitVal : undefined
    return rows.slice(start, end)
  }
}

function evalGroupExpr(expr: unknown, grp: RowContext[]): unknown {
  if (isAggregate(expr)) return evalAggregate(expr, grp)
  if (isExprNode(expr)) {
    const resolvedArgs = expr.args.map((a) => evalGroupExpr(a, grp))
    return evalExpr({ __kind: 'expr', op: expr.op, args: resolvedArgs }, grp[0] ?? {})
  }
  return evalExpr(expr, grp[0] ?? {})
}

export function query(): QueryBuilder {
  return new QueryBuilder()
}
