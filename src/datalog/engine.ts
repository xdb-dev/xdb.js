/**
 * Datalog query evaluator and reactive `liveDatalog` subscription over `KVTripleIndex`.
 *
 * Supports:
 * - Triple patterns `[e, a, v]` with variables (`?x`), wildcards (`_`), concrete URIs
 *   (`'prefs/u-1'` or `'xdb://app/notes/n-1'`), and path templates (`'notes/?id'` or
 *   `'xdb://app/users/?u'`) for joining bare IDs across KV schemas in O(1).
 * - Negation `{ not: [...clauses] }` (anti-join).
 * - Disjunction `{ or: [[...branch1], [...branch2]] }`.
 * - Predicates `(bindings) => boolean`.
 * - Cycle-safe recursive Datalog rules (`rules`).
 * - Attribute-level `Footprint` tracking so unrelated `ModeKV` attribute updates
 *   and all `ModeStrict` mutations never invalidate a `liveDatalog` query.
 */

import { invalidArgument } from '../core/errors.js'
import type { LiveQuery } from '../core/types.js'
import { formatURI, parseURI, type URI } from '../core/uri.js'
import { valueEquals } from '../core/value.js'
import { schemaCacheKey } from '../store/cache.js'
import { Footprint, type ChangeDescriptor } from '../store/footprint.js'
import type { Store } from '../store/store.js'
import { attachKVIndex, scalarValueKey, type Fact, type KVTripleIndex } from './index-kv.js'

export type Var = `?${string}`
export type Bindings = Readonly<Record<string, unknown>>

export type PatternClause = readonly [e: string, a: string, v: unknown]

export type WhereClause =
  | PatternClause
  | { readonly not: readonly WhereClause[] }
  | { readonly or: ReadonlyArray<readonly WhereClause[]> }
  | { readonly rule: readonly [name: string, ...args: unknown[]] }
  | ((bindings: Bindings) => boolean)

export interface DatalogRuleBranch {
  readonly head: readonly Var[]
  readonly where: readonly WhereClause[]
}

export interface DatalogQuery<Row = unknown[]> {
  readonly find: readonly Var[]
  readonly where: readonly WhereClause[]
  readonly rules?: Readonly<Record<string, readonly DatalogRuleBranch[]>>
  readonly scope?: string
  readonly select?: (bindings: Bindings) => Row
}

export function isVar(term: unknown): term is Var {
  return typeof term === 'string' && term.length > 1 && term.startsWith('?')
}

function isWildcard(term: unknown): boolean {
  return term === '_'
}

interface PathTemplate {
  readonly ns: string
  readonly schema: string
  readonly schemaKey: string
  readonly idVar: Var
}

/**
 * Parses an entity path template such as `'notes/?id'` or `'xdb://app/users/?u'`.
 * Returns `null` when `raw` is not a path template.
 */
function parsePathTemplate(raw: string): PathTemplate | null {
  if (isVar(raw) || isWildcard(raw)) return null
  const idx = raw.lastIndexOf('/?')
  if (idx <= 0) return null
  const prefix = raw.slice(0, idx)
  const idVar = raw.slice(idx + 1)
  if (!isVar(idVar) || idVar.includes('/')) return null
  const schemaURI = parseURI(prefix)
  if (schemaURI.depth !== 2) {
    throw invalidArgument(`datalog path template "${raw}" must prefix a schema URI`)
  }
  return {
    ns: schemaURI.ns,
    schema: schemaURI.schema,
    schemaKey: schemaCacheKey(schemaURI.ns, schemaURI.schema),
    idVar,
  }
}

/** Normalizes a concrete entity string or bound value into a canonical depth-3 record URI, or null. */
function tryNormalizeEntityURI(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || isVar(raw) || isWildcard(raw)) return null
  try {
    const u = parseURI(raw)
    return u.depth === 3 ? u.toString() : null
  } catch {
    return null
  }
}

interface EvalState {
  readonly index: KVTripleIndex
  readonly scope: URI | null
  readonly fp?: Footprint
  /** Derived rule relation tables: ruleName -> deduplicated tuple rows. */
  readonly ruleFacts: Map<string, unknown[][]>
  /** True when any pattern scanned unbound entities without a fixed schema. */
  scannedOpenSchemas: boolean
}

export function evaluateDatalog<Row = unknown[]>(
  index: KVTripleIndex,
  query: DatalogQuery<Row>,
  fp?: Footprint,
): { rows: Row[]; scannedOpenSchemas: boolean } {
  if (!Array.isArray(query.find) || query.find.length === 0) {
    throw invalidArgument('datalog query requires a non-empty "find" list of ?variables')
  }
  for (const v of query.find) {
    if (!isVar(v)) {
      throw invalidArgument(`datalog "find" entries must be ?variables, got "${String(v)}"`)
    }
  }

  const scope = query.scope ? parseURI(query.scope) : null
  const state: EvalState = {
    index,
    scope,
    fp,
    ruleFacts: new Map(),
    scannedOpenSchemas: false,
  }

  if (query.rules && Object.keys(query.rules).length > 0) {
    materializeRules(state, query.rules)
  }

  const contexts = evalClauses(state, query.where, [{}])

  // Project and deduplicate (Datalog set semantics on `find` tuple).
  const uniqueTuples: unknown[][] = []
  const projectedBindings: Bindings[] = []

  for (const ctx of contexts) {
    const tuple = query.find.map((v) => ctx[v])
    if (tuple.some((val) => val === undefined)) continue
    if (!uniqueTuples.some((prev) => tupleEquals(prev, tuple))) {
      uniqueTuples.push(tuple)
      projectedBindings.push(ctx)
    }
  }

  if (query.select) {
    return {
      rows: projectedBindings.map((b) => query.select!(b)),
      scannedOpenSchemas: state.scannedOpenSchemas,
    }
  }
  return {
    rows: uniqueTuples as unknown as Row[],
    scannedOpenSchemas: state.scannedOpenSchemas,
  }
}

function tupleEquals(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!valueEquals(a[i], b[i])) return false
  }
  return true
}

/** Evaluates recursive/derived rules to fixed point (cycle-safe least fixed point). */
function materializeRules(
  state: EvalState,
  rules: Readonly<Record<string, readonly DatalogRuleBranch[]>>,
): void {
  const names = Object.keys(rules)
  for (const name of names) state.ruleFacts.set(name, [])

  let changed = true
  let iterations = 0
  const maxIterations = 10_000

  while (changed) {
    if (++iterations > maxIterations) {
      throw invalidArgument('datalog rules exceeded maximum fixed-point iterations (10000)')
    }
    changed = false
    for (const name of names) {
      const branches = rules[name]!
      const table = state.ruleFacts.get(name)!
      for (const branch of branches) {
        const results = evalClauses(state, branch.where, [{}])
        for (const ctx of results) {
          const tuple = branch.head.map((v) => ctx[v])
          if (tuple.some((val) => val === undefined)) continue
          if (!table.some((existing) => tupleEquals(existing, tuple))) {
            table.push(tuple)
            changed = true
          }
        }
      }
    }
  }
}

function evalClauses(
  state: EvalState,
  clauses: readonly WhereClause[],
  initial: Bindings[],
): Bindings[] {
  let contexts = initial
  for (const clause of clauses) {
    if (contexts.length === 0) return []
    contexts = evalOneClause(state, clause, contexts)
  }
  return contexts
}

function evalOneClause(state: EvalState, clause: WhereClause, contexts: Bindings[]): Bindings[] {
  if (typeof clause === 'function') {
    return contexts.filter((ctx) => Boolean(clause(ctx)))
  }
  if (Array.isArray(clause)) {
    const out: Bindings[] = []
    for (const ctx of contexts) {
      matchPattern(state, clause as PatternClause, ctx, out)
    }
    return out
  }
  if ('not' in clause) {
    return contexts.filter((ctx) => evalClauses(state, clause.not, [ctx]).length === 0)
  }
  if ('or' in clause) {
    const out: Bindings[] = []
    for (const ctx of contexts) {
      for (const branch of clause.or) {
        out.push(...evalClauses(state, branch, [ctx]))
      }
    }
    return out
  }
  if ('rule' in clause) {
    const [ruleName, ...args] = clause.rule
    const table = state.ruleFacts.get(ruleName)
    if (!table) {
      throw invalidArgument(`unknown datalog rule "${ruleName}"`)
    }
    const out: Bindings[] = []
    for (const ctx of contexts) {
      for (const row of table) {
        if (row.length !== args.length) continue
        const next = unifyTuple(ctx, args, row)
        if (next) out.push(next)
      }
    }
    return out
  }
  throw invalidArgument('invalid datalog where clause')
}

function unifyTuple(ctx: Bindings, terms: readonly unknown[], values: readonly unknown[]): Bindings | null {
  let next: Record<string, unknown> | null = null
  for (let i = 0; i < terms.length; i++) {
    const term = terms[i]
    const val = values[i]
    if (isWildcard(term)) continue
    if (isVar(term)) {
      const cur = (next ?? ctx)[term]
      if (cur !== undefined) {
        if (!entityAwareEquals(cur, val)) return null
      } else {
        if (!next) next = { ...ctx }
        next[term] = val
      }
    } else if (!entityAwareEquals(term, val)) {
      return null
    }
  }
  return next ?? ctx
}

function recordAttrFootprint(fp: Footprint | undefined, sk: string, attr: string): void {
  if (!fp) return
  fp.recordField(sk, attr)
  fp.recordEdge(sk, attr)
}

function matchPattern(
  state: EvalState,
  pattern: PatternClause,
  ctx: Bindings,
  out: Bindings[],
): void {
  const [eTerm, aTerm, vTerm] = pattern
  const { index, scope, fp } = state

  const template = parsePathTemplate(eTerm)

  // Resolve entity term if bound or concrete.
  let resolvedEntityURI: string | null = null
  let entityBindVar: Var | null = null
  let templateUnboundVar: Var | null = null

  if (template) {
    const boundID = ctx[template.idVar]
    if (boundID !== undefined) {
      if (typeof boundID !== 'string') return
      try {
        resolvedEntityURI = formatURI(template.ns, template.schema, boundID)
      } catch {
        return
      }
    } else {
      templateUnboundVar = template.idVar
    }
  } else if (isVar(eTerm)) {
    const boundE = ctx[eTerm]
    if (boundE !== undefined) {
      resolvedEntityURI = tryNormalizeEntityURI(boundE)
      if (!resolvedEntityURI) return
    } else {
      entityBindVar = eTerm
    }
  } else if (!isWildcard(eTerm)) {
    resolvedEntityURI = tryNormalizeEntityURI(eTerm)
    if (!resolvedEntityURI) {
      throw invalidArgument(`datalog pattern entity "${eTerm}" is not a valid record URI or ?variable`)
    }
  }

  // Resolve attribute term.
  let resolvedAttr: string | null = null
  let attrBindVar: Var | null = null
  if (isVar(aTerm)) {
    const boundA = ctx[aTerm]
    if (boundA !== undefined) {
      if (typeof boundA !== 'string') return
      resolvedAttr = boundA
    } else {
      attrBindVar = aTerm
    }
  } else if (!isWildcard(aTerm)) {
    resolvedAttr = aTerm
  }

  // Resolve value term.
  let hasBoundVal = false
  let resolvedVal: unknown = undefined
  let valBindVar: Var | null = null
  if (isVar(vTerm)) {
    if (ctx[vTerm] !== undefined) {
      hasBoundVal = true
      resolvedVal = ctx[vTerm]
    } else {
      valBindVar = vTerm
    }
  } else if (!isWildcard(vTerm)) {
    hasBoundVal = true
    resolvedVal = vTerm
  }

  const acceptFact = (fact: Fact) => {
    if (!index.entityMatchesScope(fact.e, scope)) return
    if (template && fact.schemaKey !== template.schemaKey) return
    if (resolvedAttr !== null && fact.a !== resolvedAttr) return
    if (hasBoundVal && !entityAwareEquals(fact.v, resolvedVal)) return

    let next: Record<string, unknown> | null = null
    const bind = (v: Var, val: unknown): boolean => {
      const cur = (next ?? ctx)[v]
      if (cur !== undefined) {
        return entityAwareEquals(cur, val)
      }
      if (!next) next = { ...ctx }
      next[v] = val
      return true
    }

    if (entityBindVar && !bind(entityBindVar, fact.e)) return
    if (templateUnboundVar) {
      const id = parseURI(fact.e).id
      if (!bind(templateUnboundVar, id)) return
    }
    if (attrBindVar && !bind(attrBindVar, fact.a)) return
    if (valBindVar && !bind(valBindVar, fact.v)) return

    out.push(next ?? ctx)
  }

  // ---- Access Path 1: Entity is known -> O(1) EAV lookup ----
  if (resolvedEntityURI !== null) {
    if (!index.entityMatchesScope(resolvedEntityURI, scope)) return
    const u = parseURI(resolvedEntityURI)
    const sk = schemaCacheKey(u.ns, u.schema)
    if (fp) {
      fp.recordGet(resolvedEntityURI)
      if (resolvedAttr !== null) recordAttrFootprint(fp, sk, resolvedAttr)
      else fp.recordAllFields(sk)
    }
    const attrMap = index.eav.get(resolvedEntityURI)
    if (!attrMap) return
    if (resolvedAttr !== null) {
      const facts = attrMap.get(resolvedAttr)
      if (facts) for (const f of facts) acceptFact(f)
    } else {
      for (const facts of attrMap.values()) {
        for (const f of facts) acceptFact(f)
      }
    }
    return
  }

  // ---- Record schema-level Footprints for unbound-entity scans ----
  const targetSchemas = template ? [template.schemaKey] : index.kvSchemasInScope(scope)
  if (!template && (!scope || !scope.schema)) {
    state.scannedOpenSchemas = true
  }
  if (fp) {
    for (const sk of targetSchemas) {
      fp.recordSchemaScan(sk)
      if (resolvedAttr !== null) recordAttrFootprint(fp, sk, resolvedAttr)
      else fp.recordAllFields(sk)
    }
  }

  // ---- Access Path 2: Value is bound scalar -> O(matches) VAE lookup ----
  const vk = hasBoundVal ? scalarValueKey(resolvedVal) : null
  if (vk !== null) {
    const vaeAttrs = index.vae.get(vk)
    if (!vaeAttrs) return
    if (resolvedAttr !== null) {
      const entities = vaeAttrs.get(resolvedAttr)
      if (!entities) return
      for (const e of entities) {
        const facts = index.eav.get(e)?.get(resolvedAttr)
        if (facts) for (const f of facts) acceptFact(f)
      }
    } else {
      for (const [attr, entities] of vaeAttrs) {
        for (const e of entities) {
          const facts = index.eav.get(e)?.get(attr)
          if (facts) for (const f of facts) acceptFact(f)
        }
      }
    }
    return
  }

  // ---- Access Path 3: Attr is known -> AEV lookup ----
  if (resolvedAttr !== null) {
    const aevEntities = index.aev.get(resolvedAttr)
    if (!aevEntities) return
    if (template) {
      const schemaEntities = index.bySchema.get(template.schemaKey)
      if (!schemaEntities) return
      // Iterate the smaller set.
      if (schemaEntities.size < aevEntities.size) {
        for (const e of schemaEntities) {
          const facts = aevEntities.get(e)
          if (facts) for (const f of facts) acceptFact(f)
        }
        return
      }
    }
    for (const facts of aevEntities.values()) {
      for (const f of facts) acceptFact(f)
    }
    return
  }

  // ---- Access Path 4: Full KV scan within targetSchemas ----
  for (const sk of targetSchemas) {
    const entities = index.bySchema.get(sk)
    if (!entities) continue
    for (const e of entities) {
      const attrMap = index.eav.get(e)
      if (!attrMap) continue
      for (const facts of attrMap.values()) {
        for (const f of facts) acceptFact(f)
      }
    }
  }
}

/**
 * Compares two values, treating shorthand and canonical record URIs as equal
 * when one side is an `xdb://` URI (e.g. `'xdb:///tags/go'` == `'tags/go'`).
 */
function entityAwareEquals(a: unknown, b: unknown): boolean {
  if (valueEquals(a, b)) return true
  if (typeof a === 'string' && typeof b === 'string' && (a.startsWith('xdb://') || b.startsWith('xdb://'))) {
    const na = tryNormalizeEntityURI(a)
    const nb = tryNormalizeEntityURI(b)
    if (na !== null && nb !== null) return na === nb
  }
  return false
}

/** Executes a one-shot Datalog query over `ModeKV` schemas in `store`. */
export function datalog<Row = unknown[]>(store: Store, query: DatalogQuery<Row>): Row[] {
  const index = attachKVIndex(store)
  return evaluateDatalog(index, query).rows
}

/**
 * Creates a reactive `LiveQuery` running a Datalog query over `ModeKV` schemas.
 * Only re-evaluates when a `ModeKV` attribute/edge read by the query changes;
 * `ModeStrict` mutations and unrelated `ModeKV` attribute updates are ignored.
 */
export function liveDatalog<Row = unknown[]>(store: Store, query: DatalogQuery<Row>): LiveQuery<Row> {
  const index = attachKVIndex(store)
  const scopeURI = query.scope ? parseURI(query.scope) : null

  let fp = new Footprint()
  let { rows: current, scannedOpenSchemas } = evaluateDatalog(index, query, fp)
  const subs = new Set<(rows: Row[]) => void>()

  const unsub = store.onChange((changes: readonly ChangeDescriptor[]) => {
    // Filter strictly to ModeKV changes (currently KV, still in index, or tracked in our KV-only Footprint).
    const kvChanges = changes.filter(
      (c) =>
        index.isKVSchemaKey(c.schemaKey) ||
        index.kvSchemas.has(c.schemaKey) ||
        fp.schemas.has(c.schemaKey) ||
        fp.fields.has(c.schemaKey) ||
        fp.edges.has(c.schemaKey),
    )
    if (kvChanges.length === 0) return

    // Ensure index has applied these changes even if our listener fires in arbitrary Set order.
    index.applyChanges(kvChanges)

    const newKVSchemaInScope =
      scannedOpenSchemas &&
      kvChanges.some((c) => {
        if (fp.schemas.has(c.schemaKey)) return false
        if (!scopeURI) return true
        const slash = c.schemaKey.indexOf('/')
        const ns = c.schemaKey.slice(0, slash)
        const schema = c.schemaKey.slice(slash + 1)
        return ns === scopeURI.ns && (!scopeURI.schema || schema === scopeURI.schema)
      })

    if (!newKVSchemaInScope && !fp.matches(kvChanges)) return

    const nextFp = new Footprint()
    const res = evaluateDatalog(index, query, nextFp)
    fp = nextFp
    scannedOpenSchemas = res.scannedOpenSchemas
    current = res.rows
    for (const cb of subs) cb(current)
  })

  return {
    get value() {
      return current
    },
    subscribe(cb) {
      subs.add(cb)
      return () => {
        subs.delete(cb)
      }
    },
    dispose() {
      subs.clear()
      unsub()
    },
  }
}
