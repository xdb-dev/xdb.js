/**
 * In-memory reference driver implementing the full XDB v0.2 Driver contract
 * plus all optional capabilities (tx, walk, planSchemas, applyPlan, watch,
 * getRecords, putRecords, deleteRecords).
 */

import {
  conflict,
  destructiveMigration,
  invalidArgument,
  notFound,
  schemaViolation,
  uniqueViolation,
} from '../core/errors.js'
import type { EventOp, WatchEvent } from '../core/event.js'
import { evalFilter, parseFilter } from '../core/filter.js'
import { diffSchemas, type Plan } from '../core/migrate.js'
import {
  newRecord,
  normalizeForPatch,
  normalizeForPut,
  toWireRecord,
  type XDBRecord,
} from '../core/record.js'
import { sortSchemasParentFirst, validateSchemaDef, type SchemaDef } from '../core/schema.js'
import { inScope, newURI, parseURI, type URI } from '../core/uri.js'
import { cloneValue, compareValues, valueEquals, type XDBValue } from '../core/value.js'
import type {
  ApplyOptions,
  Driver,
  Link,
  LinkListOptions,
  ListOptions,
  Page,
  Unsubscribe,
  WalkNode,
  WalkOptions,
  WatchOptions,
  WriteOptions,
} from '../core/types.js'

interface StoredEdge {
  src: URI
  edge: string
  dst: URI
  props?: Record<string, XDBValue>
  updated: Date
}

interface NamespaceState {
  schemas: Map<string, SchemaDef>
  /** schema -> (id -> XDBRecord) */
  records: Map<string, Map<string, XDBRecord>>
  /** `${srcURI}\0${edge}\0${dstURI}` -> StoredEdge */
  edges: Map<string, StoredEdge>
  events: WatchEvent[]
  seq: number
}

interface WatchSub {
  scope: URI | null
  cb: (e: WatchEvent) => void
}

function emptyNS(): NamespaceState {
  return {
    schemas: new Map(),
    records: new Map(),
    edges: new Map(),
    events: [],
    seq: 0,
  }
}

function cloneNS(ns: NamespaceState): NamespaceState {
  const out = emptyNS()
  out.seq = ns.seq
  for (const [k, v] of ns.schemas) out.schemas.set(k, v)
  for (const [s, m] of ns.records) {
    out.records.set(s, new Map(m))
  }
  for (const [k, e] of ns.edges) {
    out.edges.set(k, {
      ...e,
      ...(e.props ? { props: cloneValue(e.props) } : {}),
      updated: new Date(e.updated.getTime()),
    })
  }
  out.events = [...ns.events]
  return out
}

function edgeKey(src: URI, edge: string, dst: URI): string {
  return `${src.toString()}\0${edge}\0${dst.toString()}`
}

export function sortRecords(recs: XDBRecord[], orderBy?: string[]): XDBRecord[] {
  const keys = orderBy && orderBy.length > 0 ? orderBy : ['id']
  return [...recs].sort((a, b) => {
    for (const raw of keys) {
      const desc = raw.startsWith('-')
      const field = desc ? raw.slice(1) : raw
      const va = readSortField(a, field)
      const vb = readSortField(b, field)
      const cmp = compareNullable(va, vb)
      if (cmp !== 0) return desc ? -cmp : cmp
    }
    return a.uri.id < b.uri.id ? -1 : a.uri.id > b.uri.id ? 1 : 0
  })
}

function readSortField(rec: XDBRecord, field: string): unknown {
  if (field === 'id' || field === '_id') return rec.uri.id
  if (field === '_version') return rec.version
  if (field === '_updated') return rec.updated
  return rec.attrs[field]
}

function compareNullable(a: unknown, b: unknown): number {
  const aNull = a === undefined || a === null
  const bNull = b === undefined || b === null
  if (aNull && bNull) return 0
  if (aNull) return 1
  if (bNull) return -1
  return compareValues(a, b) ?? 0
}

export function filterFieldsOf(rec: XDBRecord): Record<string, unknown> {
  return {
    ...rec.attrs,
    id: rec.uri.id,
    _uri: rec.uri.toString(),
    _version: rec.version,
    _updated: rec.updated,
  }
}

export function memory(): Driver {
  const namespaces = new Map<string, NamespaceState>()
  const subs = new Set<WatchSub>()

  function getNS(ns: string): NamespaceState | undefined {
    return namespaces.get(ns)
  }

  function ensureNS(ns: string): NamespaceState {
    let state = namespaces.get(ns)
    if (!state) {
      state = emptyNS()
      namespaces.set(ns, state)
    }
    return state
  }

  function emit(
    state: NamespaceState,
    op: EventOp,
    uri: URI,
    version?: number,
    data?: Record<string, unknown>,
    pending?: WatchEvent[],
  ): WatchEvent {
    state.seq += 1
    const ev: WatchEvent = Object.freeze({
      cursor: String(state.seq),
      op,
      uri,
      ...(version !== undefined ? { version } : {}),
      ...(data !== undefined ? { data } : {}),
      ts: new Date(),
      origin: 'local',
    })
    state.events.push(ev)
    if (pending) {
      pending.push(ev)
    } else {
      dispatchEvent(ev)
    }
    return ev
  }

  function dispatchEvent(ev: WatchEvent) {
    for (const sub of subs) {
      if (!sub.scope || inScope(ev.uri, sub.scope)) {
        sub.cb(ev)
      }
    }
  }

  function checkUniqueAndFK(
    state: NamespaceState,
    schema: SchemaDef,
    id: string,
    attrs: Readonly<Record<string, XDBValue>>,
    uri: URI,
  ) {
    if (schema.mode !== 'strict') return
    const table = state.records.get(schema.name)
    if (table) {
      for (const [fname, f] of Object.entries(schema.fields)) {
        if (!f.unique) continue
        const val = attrs[fname]
        if (val === undefined) continue
        for (const [otherID, other] of table) {
          if (otherID === id) continue
          if (valueEquals(other.attrs[fname], val)) {
            throw uniqueViolation(`duplicate value for unique field "${schema.name}.${fname}"`, {
              uri: uri.toString(),
            })
          }
        }
      }
    }

    for (const [ename, e] of Object.entries(schema.edges)) {
      if ((e.cardinality ?? 'many') !== 'single') continue
      const targetID = attrs[ename]
      if (targetID === undefined) continue
      const targetTable = state.records.get(e.target)
      if (!targetTable || !targetTable.has(String(targetID))) {
        throw schemaViolation(
          `foreign key constraint failed: edge "${schema.name}.${ename}" references missing "${e.target}/${String(targetID)}"`,
          { uri: uri.toString() },
        )
      }
    }
  }

  function checkNoInboundSingleEdge(state: NamespaceState, schemaName: string, id: string, uri: URI) {
    for (const s of state.schemas.values()) {
      if (s.mode !== 'strict') continue
      const table = state.records.get(s.name)
      if (!table) continue
      for (const [ename, e] of Object.entries(s.edges)) {
        if ((e.cardinality ?? 'many') === 'single' && e.target === schemaName) {
          for (const rec of table.values()) {
            if (rec.attrs[ename] === id) {
              throw schemaViolation(
                `foreign key constraint failed: "${rec.uri.toString()}" references "${uri.toString()}" via "${ename}"`,
                { uri: uri.toString() },
              )
            }
          }
        }
      }
    }
  }

  function putOne(
    state: NamespaceState,
    rec: XDBRecord,
    opts?: WriteOptions,
    pending?: WatchEvent[],
  ): XDBRecord {
    const schema = state.schemas.get(rec.uri.schema)
    if (!schema) {
      throw notFound(`schema "${rec.uri.schema}" not found`, { uri: rec.uri.toString() })
    }
    const table = state.records.get(schema.name) ?? new Map<string, XDBRecord>()
    state.records.set(schema.name, table)
    const existing = table.get(rec.uri.id)
    if (opts?.ifVersion !== undefined) {
      const curVer = existing?.version ?? 0
      if (curVer !== opts.ifVersion) {
        throw conflict(`version mismatch: expected ${opts.ifVersion}, got ${curVer}`, {
          uri: rec.uri.toString(),
        })
      }
    }
    const attrs = normalizeForPut(rec.uri, rec.attrs as Record<string, unknown>, schema)
    checkUniqueAndFK(state, schema, rec.uri.id, attrs, rec.uri)
    const nextVer = (existing?.version ?? 0) + 1
    const stored = newRecord(rec.uri, attrs, { version: nextVer, updated: new Date() })
    table.set(rec.uri.id, stored)
    emit(state, 'put', stored.uri, stored.version, toWireRecord(stored, schema), pending)
    return stored
  }

  function deleteOne(
    state: NamespaceState,
    uri: URI,
    opts?: WriteOptions,
    ignoreMissing = false,
    pending?: WatchEvent[],
  ) {
    const table = state.records.get(uri.schema)
    const existing = table?.get(uri.id)
    if (!existing) {
      if (ignoreMissing) return
      throw notFound(`record "${uri.toString()}" not found`, { uri: uri.toString() })
    }
    if (opts?.ifVersion !== undefined && existing.version !== opts.ifVersion) {
      throw conflict(`version mismatch: expected ${opts.ifVersion}, got ${existing.version}`, {
        uri: uri.toString(),
      })
    }
    checkNoInboundSingleEdge(state, uri.schema, uri.id, uri)
    table!.delete(uri.id)
    // Cascade delete outgoing and same-namespace incoming many edges.
    const targetStr = uri.toString()
    for (const [k, e] of state.edges) {
      if (e.src.toString() === targetStr || e.dst.toString() === targetStr) {
        state.edges.delete(k)
      }
    }
    emit(state, 'delete', uri, existing.version, undefined, pending)
  }

  function makeDriverView(pendingEvents?: WatchEvent[]): Driver {
    const drv: Driver = {
      async listNamespaces() {
        return [...namespaces.keys()].sort()
      },

      async defineSchema(ns, def) {
        validateSchemaDef(def)
        const state = ensureNS(ns)
        const existing = state.schemas.get(def.name)
        const rev = (existing?.revision ?? 0) + 1
        const stored: SchemaDef = Object.freeze({ ...def, ns, revision: rev })
        state.schemas.set(def.name, stored)
        if (!state.records.has(def.name)) state.records.set(def.name, new Map())
      },

      async getSchema(ns, name) {
        return getNS(ns)?.schemas.get(name) ?? null
      },

      async listSchemas(ns) {
        const state = getNS(ns)
        if (!state) return []
        return [...state.schemas.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
      },

      async deleteSchema(ns, name) {
        const state = getNS(ns)
        if (!state || !state.schemas.has(name)) {
          throw notFound(`schema "${name}" not found`, { uri: newURI(ns, name).toString() })
        }
        state.schemas.delete(name)
        state.records.delete(name)
        for (const [k, e] of state.edges) {
          if (e.src.schema === name || (e.dst.ns === ns && e.dst.schema === name)) {
            state.edges.delete(k)
          }
        }
      },

      async getRecord(uri) {
        return getNS(uri.ns)?.records.get(uri.schema)?.get(uri.id) ?? null
      },

      async getField(uri) {
        const rec = getNS(uri.ns)?.records.get(uri.schema)?.get(uri.id)
        if (!rec) return null
        const val = rec.attrs[uri.attr]
        return val === undefined ? null : cloneValue(val)
      },

      async listRecords(uri, opts = {}) {
        const state = getNS(uri.ns)
        if (!state) return { items: [], total: 0, nextOffset: 0 }
        const table = state.records.get(uri.schema)
        if (!table) return { items: [], total: 0, nextOffset: 0 }

        const clause = opts.filter ? parseFilter(opts.filter) : null
        let rows: XDBRecord[] = []
        for (const rec of table.values()) {
          if (!clause || evalFilter(clause, filterFieldsOf(rec))) {
            rows.push(rec)
          }
        }
        rows = sortRecords(rows, opts.orderBy)
        const total = rows.length
        const offset = Math.max(0, opts.offset ?? 0)
        const limit = opts.limit && opts.limit > 0 ? opts.limit : total
        const items = rows.slice(offset, offset + limit)
        const nextOffset = offset + items.length
        return { items, total, nextOffset }
      },

      async putRecord(rec, opts) {
        const state = getNS(rec.uri.ns)
        if (!state) throw notFound(`schema "${rec.uri.schema}" not found`, { uri: rec.uri.toString() })
        return putOne(state, rec, opts, pendingEvents)
      },

      async patchRecord(rec, opts) {
        const state = getNS(rec.uri.ns)
        const schema = state?.schemas.get(rec.uri.schema)
        if (!state || !schema) {
          throw notFound(`schema "${rec.uri.schema}" not found`, { uri: rec.uri.toString() })
        }
        const table = state.records.get(schema.name) ?? new Map<string, XDBRecord>()
        state.records.set(schema.name, table)
        const existing = table.get(rec.uri.id)
        if (!existing && schema.mode !== 'kv') {
          throw notFound(`record "${rec.uri.toString()}" not found`, { uri: rec.uri.toString() })
        }
        if (opts?.ifVersion !== undefined) {
          const curVer = existing?.version ?? 0
          if (curVer !== opts.ifVersion) {
            throw conflict(`version mismatch: expected ${opts.ifVersion}, got ${curVer}`, {
              uri: rec.uri.toString(),
            })
          }
        }
        const merged = normalizeForPatch(
          rec.uri,
          existing?.attrs ?? {},
          rec.attrs as Record<string, unknown>,
          schema,
        )
        checkUniqueAndFK(state, schema, rec.uri.id, merged, rec.uri)
        const nextVer = (existing?.version ?? 0) + 1
        const stored = newRecord(rec.uri, merged, { version: nextVer, updated: new Date() })
        table.set(rec.uri.id, stored)
        emit(state, 'patch', stored.uri, stored.version, toWireRecord(stored, schema), pendingEvents)
        return stored
      },

      async deleteRecord(uri, opts) {
        const state = getNS(uri.ns)
        if (!state) throw notFound(`record "${uri.toString()}" not found`, { uri: uri.toString() })
        deleteOne(state, uri, opts, false, pendingEvents)
      },

      async deleteField(uri, opts) {
        const state = getNS(uri.ns)
        const schema = state?.schemas.get(uri.schema)
        const table = state?.records.get(uri.schema)
        const existing = table?.get(uri.id)
        if (!state || !schema || !existing) {
          throw notFound(`record "${uri.recordURI()}" not found`, { uri: uri.toString() })
        }
        if (opts?.ifVersion !== undefined && existing.version !== opts.ifVersion) {
          throw conflict(`version mismatch: expected ${opts.ifVersion}, got ${existing.version}`, {
            uri: uri.toString(),
          })
        }
        const recURI = parseURI(uri.recordURI())
        const merged = normalizeForPatch(recURI, existing.attrs, { [uri.attr]: null }, schema)
        const stored = newRecord(recURI, merged, {
          version: existing.version + 1,
          updated: new Date(),
        })
        table!.set(uri.id, stored)
        emit(state, 'patch', stored.uri, stored.version, toWireRecord(stored, schema), pendingEvents)
      },

      async link(src, edge, dst, props) {
        const state = getNS(src.ns)
        const schema = state?.schemas.get(src.schema)
        if (!state || !schema) {
          throw notFound(`schema "${src.schema}" not found`, { uri: src.toString() })
        }
        const eDef = schema.edges[edge]
        if (!eDef) {
          throw schemaViolation(`edge "${edge}" is not declared on "${schema.name}"`, {
            uri: src.toString(),
          })
        }
        if ((eDef.cardinality ?? 'many') === 'single') {
          if (dst.ns !== src.ns || dst.schema !== eDef.target) {
            throw schemaViolation(
              `single edge "${edge}" requires target in "${src.ns}/${eDef.target}"`,
              { uri: src.toString() },
            )
          }
          await drv.patchRecord(newRecord(src, { [edge]: dst.id }))
          return
        }
        if (eDef.target !== '*' && (dst.ns !== src.ns || dst.schema !== eDef.target)) {
          throw schemaViolation(
            `edge "${edge}" requires target in "${src.ns}/${eDef.target}"`,
            { uri: src.toString() },
          )
        }
        const stored: StoredEdge = {
          src,
          edge,
          dst,
          ...(props ? { props: cloneValue(props) } : {}),
          updated: new Date(),
        }
        state.edges.set(edgeKey(src, edge, dst), stored)
        emit(
          state,
          'link',
          src,
          undefined,
          { edge, dst: dst.toString(), ...(props ? { props } : {}) },
          pendingEvents,
        )
      },

      async unlink(src, edge, dst) {
        const state = getNS(src.ns)
        const schema = state?.schemas.get(src.schema)
        if (!state || !schema) return
        const eDef = schema.edges[edge]
        if (!eDef) {
          throw schemaViolation(`edge "${edge}" is not declared on "${schema.name}"`, {
            uri: src.toString(),
          })
        }
        if ((eDef.cardinality ?? 'many') === 'single') {
          await drv.deleteField(newURI(src.ns, src.schema, src.id, edge))
          return
        }
        if (state.edges.delete(edgeKey(src, edge, dst))) {
          emit(state, 'unlink', src, undefined, { edge, dst: dst.toString() }, pendingEvents)
        }
      },

      async neighbors(src, edge, opts = {}) {
        const state = getNS(src.ns)
        if (!state) return { items: [], total: 0, nextOffset: 0 }
        const srcStr = src.toString()
        const raw: Link[] = []
        for (const e of state.edges.values()) {
          if (e.src.toString() === srcStr && e.edge === edge) {
            const rec = opts.includeRecords
              ? getNS(e.dst.ns)?.records.get(e.dst.schema)?.get(e.dst.id)
              : undefined
            raw.push({
              src: e.src,
              edge: e.edge,
              dst: e.dst,
              ...(e.props ? { props: cloneValue(e.props) } : {}),
              updated: new Date(e.updated.getTime()),
              ...(rec ? { record: rec } : {}),
            })
          }
        }
        return filterAndPageLinks(raw, opts)
      },

      async backlinks(dst, qualifiedEdge, opts = {}) {
        // qualifiedEdge: "<schema>.<edge>" or "<ns>/<schema>.<edge>" or "/<schema>.<edge>"
        let srcNS = dst.ns
        let rest = qualifiedEdge
        const slashIdx = qualifiedEdge.indexOf('/')
        if (slashIdx !== -1) {
          srcNS = qualifiedEdge.slice(0, slashIdx)
          rest = qualifiedEdge.slice(slashIdx + 1)
        }
        const dotIdx = rest.indexOf('.')
        if (dotIdx <= 0 || dotIdx === rest.length - 1) {
          throw invalidArgument(`backlinks edge must be "<schema>.<edge>", got "${qualifiedEdge}"`)
        }
        const srcSchema = rest.slice(0, dotIdx)
        const edgeName = rest.slice(dotIdx + 1)

        const state = getNS(srcNS)
        if (!state) return { items: [], total: 0, nextOffset: 0 }
        const dstStr = dst.toString()
        const raw: Link[] = []
        for (const e of state.edges.values()) {
          if (e.src.schema === srcSchema && e.edge === edgeName && e.dst.toString() === dstStr) {
            const rec = opts.includeRecords
              ? state.records.get(e.src.schema)?.get(e.src.id)
              : undefined
            raw.push({
              src: e.src,
              edge: e.edge,
              dst: e.dst,
              ...(e.props ? { props: cloneValue(e.props) } : {}),
              updated: new Date(e.updated.getTime()),
              ...(rec ? { record: rec } : {}),
            })
          }
        }
        return filterAndPageLinks(raw, opts)
      },

      async walk(src, edge, opts = {}) {
        const maxDepth = opts.maxDepth ?? 16
        if (maxDepth <= 0) return []
        const visited = new Set<string>([src.toString()])
        const queue: Array<{ uri: URI; depth: number }> = [{ uri: src, depth: 0 }]
        const results: WalkNode[] = []

        while (queue.length > 0) {
          const cur = queue.shift()!
          if (cur.depth >= maxDepth) continue
          const state = getNS(cur.uri.ns)
          if (!state) continue
          const curStr = cur.uri.toString()
          for (const e of state.edges.values()) {
            if (e.src.toString() === curStr && e.edge === edge) {
              const dstStr = e.dst.toString()
              if (!visited.has(dstStr)) {
                visited.add(dstStr)
                const nextDepth = cur.depth + 1
                results.push({ uri: e.dst, depth: nextDepth })
                queue.push({ uri: e.dst, depth: nextDepth })
              }
            }
          }
        }

        results.sort((a, b) =>
          a.depth !== b.depth
            ? a.depth - b.depth
            : a.uri.toString() < b.uri.toString()
              ? -1
              : a.uri.toString() > b.uri.toString()
                ? 1
                : 0,
        )
        return results
      },

      async planSchemas(ns, desired) {
        const current = await drv.listSchemas(ns)
        return diffSchemas(ns, current, desired)
      },

      async applyPlan(plan: Plan, opts: ApplyOptions = {}) {
        if (plan.destructive && !opts.allowDestructive) {
          throw destructiveMigration(
            `migration plan for namespace "${plan.ns}" contains destructive changes; pass allowDestructive: true`,
          )
        }
        if (opts.dryRun) return
        const state = ensureNS(plan.ns)
        const curByName = new Map(state.schemas)

        for (const op of plan.ops) {
          if (op.kind === 'drop_schema') {
            state.schemas.delete(op.schema)
            state.records.delete(op.schema)
          } else if (op.kind === 'rename_field') {
            const table = state.records.get(op.schema)
            if (table) {
              for (const [id, rec] of table) {
                if (Object.prototype.hasOwnProperty.call(rec.attrs, op.from)) {
                  const nextAttrs = { ...rec.attrs }
                  nextAttrs[op.to] = nextAttrs[op.from]!
                  delete nextAttrs[op.from]
                  table.set(id, newRecord(rec.uri, nextAttrs, { version: rec.version, updated: rec.updated }))
                }
              }
            }
          } else if (op.kind === 'drop_field') {
            const table = state.records.get(op.schema)
            if (table) {
              for (const [id, rec] of table) {
                if (Object.prototype.hasOwnProperty.call(rec.attrs, op.field)) {
                  const nextAttrs = { ...rec.attrs }
                  delete nextAttrs[op.field]
                  table.set(id, newRecord(rec.uri, nextAttrs, { version: rec.version, updated: rec.updated }))
                }
              }
            }
          }
        }

        for (const des of plan.desired) {
          const prev = curByName.get(des.name)
          const rev = (prev?.revision ?? 0) + 1
          state.schemas.set(des.name, Object.freeze({ ...des, ns: plan.ns, revision: rev }))
          if (!state.records.has(des.name)) state.records.set(des.name, new Map())
        }
      },

      async tx(ns, fn) {
        const hadNS = namespaces.has(ns)
        const snapshot = hadNS ? cloneNS(namespaces.get(ns)!) : null
        const pending: WatchEvent[] = []
        try {
          await fn(makeDriverView(pending))
        } catch (err) {
          if (hadNS && snapshot) namespaces.set(ns, snapshot)
          else namespaces.delete(ns)
          throw err
        }
        for (const ev of pending) dispatchEvent(ev)
      },

      async getRecords(uris) {
        const out = new Map<string, XDBRecord>()
        for (const u of uris) {
          const rec = getNS(u.ns)?.records.get(u.schema)?.get(u.id)
          if (rec) out.set(u.toString(), rec)
        }
        return out
      },

      async putRecords(recs) {
        if (recs.length === 0) return []
        const byNS = new Map<string, XDBRecord[]>()
        for (const r of recs) {
          const list = byNS.get(r.uri.ns) ?? []
          list.push(r)
          byNS.set(r.uri.ns, list)
        }
        const results = new Map<string, XDBRecord>()
        for (const [ns, group] of byNS) {
          await drv.tx!(ns, async () => {
            const state = getNS(ns)
            if (!state) {
              throw notFound(`schema "${group[0]!.uri.schema}" not found`, {
                uri: group[0]!.uri.toString(),
              })
            }
            const order = new Map<string, number>()
            sortSchemasParentFirst([...state.schemas.values()]).forEach((s, i) => order.set(s.name, i))
            const sorted = [...group].sort(
              (a, b) => (order.get(a.uri.schema) ?? 999) - (order.get(b.uri.schema) ?? 999),
            )
            for (const rec of sorted) {
              const stored = putOne(state, rec, undefined, pendingEvents)
              results.set(rec.uri.toString(), stored)
            }
          })
        }
        return recs.map((r) => results.get(r.uri.toString())!)
      },

      async deleteRecords(uris) {
        if (uris.length === 0) return
        const byNS = new Map<string, URI[]>()
        for (const u of uris) {
          const list = byNS.get(u.ns) ?? []
          list.push(u)
          byNS.set(u.ns, list)
        }
        for (const [ns, group] of byNS) {
          const state = getNS(ns)
          if (!state) continue
          await drv.tx!(ns, async () => {
            const curState = getNS(ns)!
            const order = new Map<string, number>()
            sortSchemasParentFirst([...curState.schemas.values()])
              .reverse()
              .forEach((s, i) => order.set(s.name, i))
            const sorted = [...group].sort(
              (a, b) => (order.get(a.schema) ?? 999) - (order.get(b.schema) ?? 999),
            )
            for (const u of sorted) {
              deleteOne(curState, u, undefined, true, pendingEvents)
            }
          })
        }
      },

      watch(scope, opts = {}, onEvent) {
        const cb = onEvent ?? (() => {})
        if (opts.since !== undefined) {
          const sinceSeq = opts.since === '' ? 0 : Number(opts.since)
          const targetNSList = scope ? [getNS(scope.ns)].filter(Boolean) : [...namespaces.values()]
          for (const state of targetNSList as NamespaceState[]) {
            for (const ev of state.events) {
              if (Number(ev.cursor) > sinceSeq && (!scope || inScope(ev.uri, scope))) {
                cb(ev)
              }
            }
          }
        }
        const sub: WatchSub = { scope, cb }
        subs.add(sub)
        return () => {
          subs.delete(sub)
        }
      },

      async close() {
        subs.clear()
      },
    }
    return drv
  }

  return makeDriverView()
}

export function filterAndPageLinks(links: Link[], opts: LinkListOptions): Page<Link> {
  const clause = opts.filter ? parseFilter(opts.filter) : null
  let filtered = links.filter((link) => {
    if (!clause) return true
    const fields = opts.includeRecords && link.record
      ? filterFieldsOf(link.record)
      : { ...(link.props ?? {}), src: link.src.toString(), dst: link.dst.toString() }
    return evalFilter(clause, fields)
  })
  filtered = [...filtered].sort((a, b) =>
    a.dst.toString() < b.dst.toString() ? -1 : a.dst.toString() > b.dst.toString() ? 1 : 0,
  )
  const total = filtered.length
  const offset = Math.max(0, opts.offset ?? 0)
  const limit = opts.limit && opts.limit > 0 ? opts.limit : total
  const items = filtered.slice(offset, offset + limit)
  return { items, total, nextOffset: offset + items.length }
}
