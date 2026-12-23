/**
 * IndexedDB driver for XDB v0.2 (`@xdb-dev/xdb/idb`).
 *
 * Uses 4 object stores inside one IndexedDB database:
 *   - `schemas` (keyPath: `key` = `${ns}\0${name}`, index `by_ns`)
 *   - `records` (keyPath: `uri`, index `by_ns_schema` on `[ns, schema]`)
 *   - `edges`   (keyPath: `key` = `${src}\0${edge}\0${dst}`, indexes `by_src_edge`, `by_dst`)
 *   - `events`  (keyPath: `seq`, autoIncrement: true, index `by_ns`)
 *
 * Every mutation writes its record/edge changes and Watch event inside a single
 * atomic IndexedDB transaction.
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
  fromWireRecord,
  newRecord,
  normalizeForPatch,
  normalizeForPut,
  toWireRecord,
  type WireRecord,
  type XDBRecord,
} from '../core/record.js'
import { sortSchemasParentFirst, validateSchemaDef, type SchemaDef } from '../core/schema.js'
import { inScope, newURI, parseURI, type URI } from '../core/uri.js'
import { cloneValue, valueEquals, type XDBValue } from '../core/value.js'
import type {
  ApplyOptions,
  Driver,
  Link,
  Unsubscribe,
  WalkNode,
  WriteOptions,
} from '../core/types.js'
import { filterAndPageLinks, filterFieldsOf, sortRecords } from './memory.js'

const DB_VERSION = 2
const STORE_SCHEMAS = 'schemas'
const STORE_RECORDS = 'records'
const STORE_EDGES = 'edges'
const STORE_EVENTS = 'events'

export interface IDBOptions {
  name?: string
  factory?: IDBFactory
}

interface StoredSchemaRow {
  key: string
  ns: string
  name: string
  def: SchemaDef
}

interface StoredRecordRow {
  uri: string
  ns: string
  schema: string
  id: string
  wire: WireRecord
}

interface StoredEdgeRow {
  key: string
  ns: string
  src: string
  srcSchema: string
  edge: string
  dst: string
  props?: Record<string, XDBValue>
  updated: string
}

interface StoredEventRow {
  seq?: number
  ns: string
  op: EventOp
  uri: string
  version?: number
  data?: Record<string, unknown>
  ts: string
}

function schemaKey(ns: string, name: string): string {
  return `${ns}\0${name}`
}

function edgeKey(src: string, edge: string, dst: string): string {
  return `${src}\0${edge}\0${dst}`
}

function reqP<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

export function idb(name = 'xdb', opts: IDBOptions = {}): Driver {
  const dbName = opts.name ?? name
  let dbPromise: Promise<IDBDatabase> | null = null
  const subs = new Set<{ scope: URI | null; cb: (e: WatchEvent) => void }>()

  function openDB(): Promise<IDBDatabase> {
    if (dbPromise) return dbPromise
    const factory = opts.factory ?? globalThis.indexedDB
    if (!factory) {
      return Promise.reject(new Error('IndexedDB is not available in this environment'))
    }
    dbPromise = new Promise((resolve, reject) => {
      const req = factory.open(dbName, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE_SCHEMAS)) {
          const s = db.createObjectStore(STORE_SCHEMAS, { keyPath: 'key' })
          s.createIndex('by_ns', 'ns', { unique: false })
        }
        if (!db.objectStoreNames.contains(STORE_RECORDS)) {
          const s = db.createObjectStore(STORE_RECORDS, { keyPath: 'uri' })
          s.createIndex('by_ns_schema', ['ns', 'schema'], { unique: false })
        }
        if (!db.objectStoreNames.contains(STORE_EDGES)) {
          const s = db.createObjectStore(STORE_EDGES, { keyPath: 'key' })
          s.createIndex('by_src_edge', ['src', 'edge'], { unique: false })
          s.createIndex('by_dst', 'dst', { unique: false })
        }
        if (!db.objectStoreNames.contains(STORE_EVENTS)) {
          const s = db.createObjectStore(STORE_EVENTS, { keyPath: 'seq', autoIncrement: true })
          s.createIndex('by_ns', 'ns', { unique: false })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    return dbPromise
  }

  function dispatch(events: WatchEvent[]) {
    for (const ev of events) {
      for (const sub of subs) {
        if (!sub.scope || inScope(ev.uri, sub.scope)) {
          sub.cb(ev)
        }
      }
    }
  }

  async function appendEvent(
    evStore: IDBObjectStore,
    op: EventOp,
    uri: URI,
    version?: number,
    data?: Record<string, unknown>,
  ): Promise<WatchEvent> {
    const ts = new Date()
    const row: StoredEventRow = {
      ns: uri.ns,
      op,
      uri: uri.toString(),
      ...(version !== undefined ? { version } : {}),
      ...(data !== undefined ? { data } : {}),
      ts: ts.toISOString(),
    }
    const seq = (await reqP(evStore.add(row))) as number
    return Object.freeze({
      cursor: String(seq),
      op,
      uri,
      ...(version !== undefined ? { version } : {}),
      ...(data !== undefined ? { data } : {}),
      ts,
      origin: 'local',
    })
  }

  async function readSchemaInTx(store: IDBObjectStore, ns: string, name: string): Promise<SchemaDef | null> {
    const row = (await reqP(store.get(schemaKey(ns, name)))) as StoredSchemaRow | undefined
    return row ? row.def : null
  }

  async function listSchemasInTx(store: IDBObjectStore, ns: string): Promise<SchemaDef[]> {
    const rows = (await reqP(store.index('by_ns').getAll(ns))) as StoredSchemaRow[]
    return rows.map((r) => r.def).sort((a, b) => (a.name < b.name ? -1 : 1))
  }

  async function checkUniqueAndFKInTx(
    recStore: IDBObjectStore,
    schema: SchemaDef,
    ns: string,
    id: string,
    attrs: Readonly<Record<string, XDBValue>>,
    uri: URI,
  ) {
    if (schema.mode !== 'strict') return

    const uniqueFields = Object.entries(schema.fields).filter(([, f]) => f.unique)
    if (uniqueFields.length > 0) {
      const rows = (await reqP(recStore.index('by_ns_schema').getAll([ns, schema.name]))) as StoredRecordRow[]
      for (const row of rows) {
        if (row.id === id) continue
        const other = fromWireRecord(row.wire, schema)
        for (const [fname] of uniqueFields) {
          const val = attrs[fname]
          if (val !== undefined && valueEquals(other.attrs[fname], val)) {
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
      const targetURI = newURI(ns, e.target, String(targetID)).toString()
      const targetRow = (await reqP(recStore.get(targetURI))) as StoredRecordRow | undefined
      if (!targetRow) {
        throw schemaViolation(
          `foreign key constraint failed: edge "${schema.name}.${ename}" references missing "${e.target}/${String(targetID)}"`,
          { uri: uri.toString() },
        )
      }
    }
  }

  async function checkNoInboundSingleEdgeInTx(
    schemaStore: IDBObjectStore,
    recStore: IDBObjectStore,
    ns: string,
    schemaName: string,
    id: string,
    uri: URI,
  ) {
    const allSchemas = await listSchemasInTx(schemaStore, ns)
    for (const s of allSchemas) {
      if (s.mode !== 'strict') continue
      const singleEdges = Object.entries(s.edges).filter(
        ([, e]) => (e.cardinality ?? 'many') === 'single' && e.target === schemaName,
      )
      if (singleEdges.length === 0) continue
      const rows = (await reqP(recStore.index('by_ns_schema').getAll([ns, s.name]))) as StoredRecordRow[]
      for (const row of rows) {
        for (const [ename] of singleEdges) {
          if (row.wire[ename] === id) {
            throw schemaViolation(
              `foreign key constraint failed: "${row.uri}" references "${uri.toString()}" via "${ename}"`,
              { uri: uri.toString() },
            )
          }
        }
      }
    }
  }

  const drv: Driver = {
    async listNamespaces() {
      const db = await openDB()
      const tx = db.transaction([STORE_SCHEMAS], 'readonly')
      const rows = (await reqP(tx.objectStore(STORE_SCHEMAS).getAll())) as StoredSchemaRow[]
      const set = new Set<string>()
      for (const r of rows) set.add(r.ns)
      return [...set].sort()
    },

    async defineSchema(ns, def) {
      validateSchemaDef(def)
      const db = await openDB()
      const tx = db.transaction([STORE_SCHEMAS], 'readwrite')
      const sStore = tx.objectStore(STORE_SCHEMAS)
      const existing = await readSchemaInTx(sStore, ns, def.name)
      const stored: SchemaDef = Object.freeze({ ...def, ns, revision: (existing?.revision ?? 0) + 1 })
      await reqP(sStore.put({ key: schemaKey(ns, def.name), ns, name: def.name, def: stored } satisfies StoredSchemaRow))
      await txDone(tx)
    },

    async getSchema(ns, name) {
      const db = await openDB()
      const tx = db.transaction([STORE_SCHEMAS], 'readonly')
      return readSchemaInTx(tx.objectStore(STORE_SCHEMAS), ns, name)
    },

    async listSchemas(ns) {
      const db = await openDB()
      const tx = db.transaction([STORE_SCHEMAS], 'readonly')
      return listSchemasInTx(tx.objectStore(STORE_SCHEMAS), ns)
    },

    async deleteSchema(ns, name) {
      const db = await openDB()
      const tx = db.transaction([STORE_SCHEMAS, STORE_RECORDS, STORE_EDGES], 'readwrite')
      const sStore = tx.objectStore(STORE_SCHEMAS)
      const existing = await readSchemaInTx(sStore, ns, name)
      if (!existing) {
        tx.abort()
        throw notFound(`schema "${name}" not found`, { uri: newURI(ns, name).toString() })
      }
      await reqP(sStore.delete(schemaKey(ns, name)))
      const rStore = tx.objectStore(STORE_RECORDS)
      const rows = (await reqP(rStore.index('by_ns_schema').getAll([ns, name]))) as StoredRecordRow[]
      for (const r of rows) await reqP(rStore.delete(r.uri))
      const eStore = tx.objectStore(STORE_EDGES)
      const allEdges = (await reqP(eStore.getAll())) as StoredEdgeRow[]
      for (const e of allEdges) {
        const dstURI = parseURI(e.dst)
        if ((e.ns === ns && e.srcSchema === name) || (dstURI.ns === ns && dstURI.schema === name)) {
          await reqP(eStore.delete(e.key))
        }
      }
      await txDone(tx)
    },

    async getRecord(uri) {
      const db = await openDB()
      const tx = db.transaction([STORE_SCHEMAS, STORE_RECORDS], 'readonly')
      const row = (await reqP(tx.objectStore(STORE_RECORDS).get(uri.toString()))) as StoredRecordRow | undefined
      if (!row) return null
      const schema = await readSchemaInTx(tx.objectStore(STORE_SCHEMAS), uri.ns, uri.schema)
      return fromWireRecord(row.wire, schema ?? undefined)
    },

    async getField(uri) {
      const rec = await drv.getRecord(parseURI(uri.recordURI()))
      if (!rec) return null
      const val = rec.attrs[uri.attr]
      return val === undefined ? null : cloneValue(val)
    },

    async listRecords(uri, opts = {}) {
      const db = await openDB()
      const tx = db.transaction([STORE_SCHEMAS, STORE_RECORDS], 'readonly')
      const schema = await readSchemaInTx(tx.objectStore(STORE_SCHEMAS), uri.ns, uri.schema)
      if (!schema) return { items: [], total: 0, nextOffset: 0 }
      const rows = (await reqP(
        tx.objectStore(STORE_RECORDS).index('by_ns_schema').getAll([uri.ns, uri.schema]),
      )) as StoredRecordRow[]
      const clause = opts.filter ? parseFilter(opts.filter) : null
      let recs: XDBRecord[] = []
      for (const row of rows) {
        const rec = fromWireRecord(row.wire, schema)
        if (!clause || evalFilter(clause, filterFieldsOf(rec))) {
          recs.push(rec)
        }
      }
      recs = sortRecords(recs, opts.orderBy)
      const total = recs.length
      const offset = Math.max(0, opts.offset ?? 0)
      const limit = opts.limit && opts.limit > 0 ? opts.limit : total
      const items = recs.slice(offset, offset + limit)
      return { items, total, nextOffset: offset + items.length }
    },

    async putRecord(rec, opts) {
      const db = await openDB()
      const tx = db.transaction([STORE_SCHEMAS, STORE_RECORDS, STORE_EVENTS], 'readwrite')
      const sStore = tx.objectStore(STORE_SCHEMAS)
      const rStore = tx.objectStore(STORE_RECORDS)
      const evStore = tx.objectStore(STORE_EVENTS)

      const schema = await readSchemaInTx(sStore, rec.uri.ns, rec.uri.schema)
      if (!schema) {
        tx.abort()
        throw notFound(`schema "${rec.uri.schema}" not found`, { uri: rec.uri.toString() })
      }
      const existingRow = (await reqP(rStore.get(rec.uri.toString()))) as StoredRecordRow | undefined
      const curVer = existingRow?.wire._version ?? 0
      if (opts?.ifVersion !== undefined && curVer !== opts.ifVersion) {
        tx.abort()
        throw conflict(`version mismatch: expected ${opts.ifVersion}, got ${curVer}`, {
          uri: rec.uri.toString(),
        })
      }
      const attrs = normalizeForPut(rec.uri, rec.attrs as Record<string, unknown>, schema)
      await checkUniqueAndFKInTx(rStore, schema, rec.uri.ns, rec.uri.id, attrs, rec.uri)
      const stored = newRecord(rec.uri, attrs, { version: curVer + 1, updated: new Date() })
      const wire = toWireRecord(stored, schema)
      await reqP(
        rStore.put({
          uri: stored.uri.toString(),
          ns: stored.uri.ns,
          schema: stored.uri.schema,
          id: stored.uri.id,
          wire,
        } satisfies StoredRecordRow),
      )
      const ev = await appendEvent(evStore, 'put', stored.uri, stored.version, wire)
      await txDone(tx)
      dispatch([ev])
      return stored
    },

    async patchRecord(rec, opts) {
      const db = await openDB()
      const tx = db.transaction([STORE_SCHEMAS, STORE_RECORDS, STORE_EVENTS], 'readwrite')
      const sStore = tx.objectStore(STORE_SCHEMAS)
      const rStore = tx.objectStore(STORE_RECORDS)
      const evStore = tx.objectStore(STORE_EVENTS)

      const schema = await readSchemaInTx(sStore, rec.uri.ns, rec.uri.schema)
      if (!schema) {
        tx.abort()
        throw notFound(`schema "${rec.uri.schema}" not found`, { uri: rec.uri.toString() })
      }
      const existingRow = (await reqP(rStore.get(rec.uri.toString()))) as StoredRecordRow | undefined
      if (!existingRow && schema.mode !== 'kv') {
        tx.abort()
        throw notFound(`record "${rec.uri.toString()}" not found`, { uri: rec.uri.toString() })
      }
      const existing = existingRow ? fromWireRecord(existingRow.wire, schema) : null
      const curVer = existing?.version ?? 0
      if (opts?.ifVersion !== undefined && curVer !== opts.ifVersion) {
        tx.abort()
        throw conflict(`version mismatch: expected ${opts.ifVersion}, got ${curVer}`, {
          uri: rec.uri.toString(),
        })
      }
      const merged = normalizeForPatch(
        rec.uri,
        existing?.attrs ?? {},
        rec.attrs as Record<string, unknown>,
        schema,
      )
      await checkUniqueAndFKInTx(rStore, schema, rec.uri.ns, rec.uri.id, merged, rec.uri)
      const stored = newRecord(rec.uri, merged, { version: curVer + 1, updated: new Date() })
      const wire = toWireRecord(stored, schema)
      await reqP(
        rStore.put({
          uri: stored.uri.toString(),
          ns: stored.uri.ns,
          schema: stored.uri.schema,
          id: stored.uri.id,
          wire,
        } satisfies StoredRecordRow),
      )
      const ev = await appendEvent(evStore, 'patch', stored.uri, stored.version, wire)
      await txDone(tx)
      dispatch([ev])
      return stored
    },

    async deleteRecord(uri, opts) {
      const db = await openDB()
      const tx = db.transaction([STORE_SCHEMAS, STORE_RECORDS, STORE_EDGES, STORE_EVENTS], 'readwrite')
      const sStore = tx.objectStore(STORE_SCHEMAS)
      const rStore = tx.objectStore(STORE_RECORDS)
      const eStore = tx.objectStore(STORE_EDGES)
      const evStore = tx.objectStore(STORE_EVENTS)

      const existingRow = (await reqP(rStore.get(uri.toString()))) as StoredRecordRow | undefined
      if (!existingRow) {
        tx.abort()
        throw notFound(`record "${uri.toString()}" not found`, { uri: uri.toString() })
      }
      if (opts?.ifVersion !== undefined && existingRow.wire._version !== opts.ifVersion) {
        tx.abort()
        throw conflict(
          `version mismatch: expected ${opts.ifVersion}, got ${existingRow.wire._version}`,
          { uri: uri.toString() },
        )
      }
      await checkNoInboundSingleEdgeInTx(sStore, rStore, uri.ns, uri.schema, uri.id, uri)
      await reqP(rStore.delete(uri.toString()))

      const allEdges = (await reqP(eStore.getAll())) as StoredEdgeRow[]
      const targetStr = uri.toString()
      for (const e of allEdges) {
        if (e.src === targetStr || e.dst === targetStr) {
          await reqP(eStore.delete(e.key))
        }
      }
      const ev = await appendEvent(evStore, 'delete', uri, existingRow.wire._version)
      await txDone(tx)
      dispatch([ev])
    },

    async deleteField(uri, opts) {
      await drv.patchRecord(newRecord(parseURI(uri.recordURI()), { [uri.attr]: null }), opts)
    },

    async link(src, edge, dst, props) {
      const db = await openDB()
      const schema = await drv.getSchema(src.ns, src.schema)
      if (!schema) throw notFound(`schema "${src.schema}" not found`, { uri: src.toString() })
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
        throw schemaViolation(`edge "${edge}" requires target in "${src.ns}/${eDef.target}"`, {
          uri: src.toString(),
        })
      }
      const tx = db.transaction([STORE_EDGES, STORE_EVENTS], 'readwrite')
      const eStore = tx.objectStore(STORE_EDGES)
      const evStore = tx.objectStore(STORE_EVENTS)
      await reqP(
        eStore.put({
          key: edgeKey(src.toString(), edge, dst.toString()),
          ns: src.ns,
          src: src.toString(),
          srcSchema: src.schema,
          edge,
          dst: dst.toString(),
          ...(props ? { props: cloneValue(props) } : {}),
          updated: new Date().toISOString(),
        } satisfies StoredEdgeRow),
      )
      const ev = await appendEvent(evStore, 'link', src, undefined, {
        edge,
        dst: dst.toString(),
        ...(props ? { props } : {}),
      })
      await txDone(tx)
      dispatch([ev])
    },

    async unlink(src, edge, dst) {
      const schema = await drv.getSchema(src.ns, src.schema)
      if (!schema) return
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
      const db = await openDB()
      const tx = db.transaction([STORE_EDGES, STORE_EVENTS], 'readwrite')
      const eStore = tx.objectStore(STORE_EDGES)
      const k = edgeKey(src.toString(), edge, dst.toString())
      const exists = await reqP(eStore.get(k))
      let ev: WatchEvent | null = null
      if (exists) {
        await reqP(eStore.delete(k))
        ev = await appendEvent(tx.objectStore(STORE_EVENTS), 'unlink', src, undefined, {
          edge,
          dst: dst.toString(),
        })
      }
      await txDone(tx)
      if (ev) dispatch([ev])
    },

    async neighbors(src, edge, opts = {}) {
      const db = await openDB()
      const tx = db.transaction([STORE_EDGES, STORE_RECORDS, STORE_SCHEMAS], 'readonly')
      const rows = (await reqP(
        tx.objectStore(STORE_EDGES).index('by_src_edge').getAll([src.toString(), edge]),
      )) as StoredEdgeRow[]
      const links: Link[] = []
      for (const r of rows) {
        const dstURI = parseURI(r.dst)
        let record: XDBRecord | undefined
        if (opts.includeRecords) {
          const recRow = (await reqP(tx.objectStore(STORE_RECORDS).get(r.dst))) as StoredRecordRow | undefined
          if (recRow) {
            const s = await readSchemaInTx(tx.objectStore(STORE_SCHEMAS), dstURI.ns, dstURI.schema)
            record = fromWireRecord(recRow.wire, s ?? undefined)
          }
        }
        links.push({
          src,
          edge: r.edge,
          dst: dstURI,
          ...(r.props ? { props: cloneValue(r.props) } : {}),
          updated: new Date(r.updated),
          ...(record ? { record } : {}),
        })
      }
      return filterAndPageLinks(links, opts)
    },

    async backlinks(dst, qualifiedEdge, opts = {}) {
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

      const db = await openDB()
      const tx = db.transaction([STORE_EDGES, STORE_RECORDS, STORE_SCHEMAS], 'readonly')
      const rows = (await reqP(
        tx.objectStore(STORE_EDGES).index('by_dst').getAll(dst.toString()),
      )) as StoredEdgeRow[]
      const links: Link[] = []
      for (const r of rows) {
        if (r.ns !== srcNS || r.srcSchema !== srcSchema || r.edge !== edgeName) continue
        const srcURI = parseURI(r.src)
        let record: XDBRecord | undefined
        if (opts.includeRecords) {
          const recRow = (await reqP(tx.objectStore(STORE_RECORDS).get(r.src))) as StoredRecordRow | undefined
          if (recRow) {
            const s = await readSchemaInTx(tx.objectStore(STORE_SCHEMAS), srcURI.ns, srcURI.schema)
            record = fromWireRecord(recRow.wire, s ?? undefined)
          }
        }
        links.push({
          src: srcURI,
          edge: r.edge,
          dst,
          ...(r.props ? { props: cloneValue(r.props) } : {}),
          updated: new Date(r.updated),
          ...(record ? { record } : {}),
        })
      }
      return filterAndPageLinks(links, opts)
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
        const page = await drv.neighbors(cur.uri, edge)
        for (const link of page.items) {
          const dstStr = link.dst.toString()
          if (!visited.has(dstStr)) {
            visited.add(dstStr)
            const nextDepth = cur.depth + 1
            results.push({ uri: link.dst, depth: nextDepth })
            queue.push({ uri: link.dst, depth: nextDepth })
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
      const db = await openDB()
      const tx = db.transaction([STORE_SCHEMAS, STORE_RECORDS], 'readwrite')
      const sStore = tx.objectStore(STORE_SCHEMAS)
      const rStore = tx.objectStore(STORE_RECORDS)
      const existingList = await listSchemasInTx(sStore, plan.ns)
      const curByName = new Map(existingList.map((s) => [s.name, s]))

      for (const op of plan.ops) {
        if (op.kind === 'drop_schema') {
          await reqP(sStore.delete(schemaKey(plan.ns, op.schema)))
          const rows = (await reqP(rStore.index('by_ns_schema').getAll([plan.ns, op.schema]))) as StoredRecordRow[]
          for (const r of rows) await reqP(rStore.delete(r.uri))
        } else if (op.kind === 'rename_field') {
          const rows = (await reqP(rStore.index('by_ns_schema').getAll([plan.ns, op.schema]))) as StoredRecordRow[]
          for (const r of rows) {
            if (Object.prototype.hasOwnProperty.call(r.wire, op.from)) {
              r.wire[op.to] = r.wire[op.from]
              delete r.wire[op.from]
              await reqP(rStore.put(r))
            }
          }
        } else if (op.kind === 'drop_field') {
          const rows = (await reqP(rStore.index('by_ns_schema').getAll([plan.ns, op.schema]))) as StoredRecordRow[]
          for (const r of rows) {
            if (Object.prototype.hasOwnProperty.call(r.wire, op.field)) {
              delete r.wire[op.field]
              await reqP(rStore.put(r))
            }
          }
        }
      }

      for (const des of plan.desired) {
        const prev = curByName.get(des.name)
        const stored: SchemaDef = Object.freeze({
          ...des,
          ns: plan.ns,
          revision: (prev?.revision ?? 0) + 1,
        })
        await reqP(sStore.put({ key: schemaKey(plan.ns, des.name), ns: plan.ns, name: des.name, def: stored } satisfies StoredSchemaRow))
      }
      await txDone(tx)
    },

    async getRecords(uris) {
      const out = new Map<string, XDBRecord>()
      if (uris.length === 0) return out
      const db = await openDB()
      const tx = db.transaction([STORE_SCHEMAS, STORE_RECORDS], 'readonly')
      const sStore = tx.objectStore(STORE_SCHEMAS)
      const rStore = tx.objectStore(STORE_RECORDS)
      const schemaCache = new Map<string, SchemaDef | null>()

      for (const u of uris) {
        const row = (await reqP(rStore.get(u.toString()))) as StoredRecordRow | undefined
        if (!row) continue
        const sk = schemaKey(u.ns, u.schema)
        let s = schemaCache.get(sk)
        if (s === undefined) {
          s = await readSchemaInTx(sStore, u.ns, u.schema)
          schemaCache.set(sk, s)
        }
        out.set(u.toString(), fromWireRecord(row.wire, s ?? undefined))
      }
      return out
    },

    async putRecords(recs) {
      if (recs.length === 0) return []
      const db = await openDB()
      const byNS = new Map<string, XDBRecord[]>()
      for (const r of recs) {
        const list = byNS.get(r.uri.ns) ?? []
        list.push(r)
        byNS.set(r.uri.ns, list)
      }
      const results = new Map<string, XDBRecord>()
      const events: WatchEvent[] = []

      for (const [ns, group] of byNS) {
        const tx = db.transaction([STORE_SCHEMAS, STORE_RECORDS, STORE_EVENTS], 'readwrite')
        const sStore = tx.objectStore(STORE_SCHEMAS)
        const rStore = tx.objectStore(STORE_RECORDS)
        const evStore = tx.objectStore(STORE_EVENTS)

        const allSchemas = await listSchemasInTx(sStore, ns)
        const schemaMap = new Map(allSchemas.map((s) => [s.name, s]))
        const order = new Map<string, number>()
        sortSchemasParentFirst(allSchemas).forEach((s, i) => order.set(s.name, i))
        const sorted = [...group].sort(
          (a, b) => (order.get(a.uri.schema) ?? 999) - (order.get(b.uri.schema) ?? 999),
        )

        for (const rec of sorted) {
          const schema = schemaMap.get(rec.uri.schema)
          if (!schema) {
            tx.abort()
            throw notFound(`schema "${rec.uri.schema}" not found`, { uri: rec.uri.toString() })
          }
          const existingRow = (await reqP(rStore.get(rec.uri.toString()))) as StoredRecordRow | undefined
          const curVer = existingRow?.wire._version ?? 0
          const attrs = normalizeForPut(rec.uri, rec.attrs as Record<string, unknown>, schema)
          await checkUniqueAndFKInTx(rStore, schema, ns, rec.uri.id, attrs, rec.uri)
          const stored = newRecord(rec.uri, attrs, { version: curVer + 1, updated: new Date() })
          const wire = toWireRecord(stored, schema)
          await reqP(
            rStore.put({
              uri: stored.uri.toString(),
              ns: stored.uri.ns,
              schema: stored.uri.schema,
              id: stored.uri.id,
              wire,
            } satisfies StoredRecordRow),
          )
          events.push(await appendEvent(evStore, 'put', stored.uri, stored.version, wire))
          results.set(rec.uri.toString(), stored)
        }
        await txDone(tx)
      }
      dispatch(events)
      return recs.map((r) => results.get(r.uri.toString())!)
    },

    async deleteRecords(uris) {
      if (uris.length === 0) return
      const db = await openDB()
      const byNS = new Map<string, URI[]>()
      for (const u of uris) {
        const list = byNS.get(u.ns) ?? []
        list.push(u)
        byNS.set(u.ns, list)
      }
      const events: WatchEvent[] = []
      for (const [ns, group] of byNS) {
        const tx = db.transaction([STORE_SCHEMAS, STORE_RECORDS, STORE_EDGES, STORE_EVENTS], 'readwrite')
        const sStore = tx.objectStore(STORE_SCHEMAS)
        const rStore = tx.objectStore(STORE_RECORDS)
        const eStore = tx.objectStore(STORE_EDGES)
        const evStore = tx.objectStore(STORE_EVENTS)

        const allSchemas = await listSchemasInTx(sStore, ns)
        const order = new Map<string, number>()
        sortSchemasParentFirst(allSchemas)
          .reverse()
          .forEach((s, i) => order.set(s.name, i))
        const sorted = [...group].sort(
          (a, b) => (order.get(a.schema) ?? 999) - (order.get(b.schema) ?? 999),
        )

        for (const u of sorted) {
          const existingRow = (await reqP(rStore.get(u.toString()))) as StoredRecordRow | undefined
          if (!existingRow) continue
          await checkNoInboundSingleEdgeInTx(sStore, rStore, ns, u.schema, u.id, u)
          await reqP(rStore.delete(u.toString()))
          const allEdges = (await reqP(eStore.getAll())) as StoredEdgeRow[]
          const targetStr = u.toString()
          for (const e of allEdges) {
            if (e.src === targetStr || e.dst === targetStr) await reqP(eStore.delete(e.key))
          }
          events.push(await appendEvent(evStore, 'delete', u, existingRow.wire._version))
        }
        await txDone(tx)
      }
      dispatch(events)
    },

    watch(scope, opts = {}, onEvent) {
      const cb = onEvent ?? (() => {})
      if (opts.since !== undefined) {
        const sinceSeq = opts.since === '' ? 0 : Number(opts.since)
        void openDB().then(async (db) => {
          const tx = db.transaction([STORE_EVENTS], 'readonly')
          const rows = (await reqP(tx.objectStore(STORE_EVENTS).getAll())) as StoredEventRow[]
          for (const row of rows) {
            if ((row.seq ?? 0) <= sinceSeq) continue
            const u = parseURI(row.uri)
            if (scope && !inScope(u, scope)) continue
            cb(
              Object.freeze({
                cursor: String(row.seq),
                op: row.op,
                uri: u,
                ...(row.version !== undefined ? { version: row.version } : {}),
                ...(row.data !== undefined ? { data: row.data } : {}),
                ts: new Date(row.ts),
                origin: 'local',
              }),
            )
          }
        })
      }
      const sub = { scope, cb }
      subs.add(sub)
      return () => {
        subs.delete(sub)
      }
    },

    async close() {
      subs.clear()
      if (dbPromise) {
        const db = await dbPromise
        db.close()
        dbPromise = null
      }
    },
  }

  return drv
}
