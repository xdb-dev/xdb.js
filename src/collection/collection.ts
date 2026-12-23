/**
 * Optimistic, synchronous typed Collection over an XDB v0.2 Store.
 *
 * Keeps the TanStack DB-style synchronous `insert`/`update`/`delete` DX:
 * mutations apply to `Store.cache` immediately (updating live queries and React
 * UI synchronously), persist asynchronously via `Store.driver` (or custom
 * `onInsert`/`onUpdate`/`onDelete`), and roll back cleanly if persistence fails.
 * Also exposes first-class XDB v0.2 edge helpers (`link`, `unlink`, `neighbors`,
 * `backlinks`, `walk`) and inline `expand` on `get`.
 */

import type { QuerySource } from '../builder/query.js'
import { alreadyExists, notFound, unavailable } from '../core/errors.js'
import { newRecord, type XDBRecord } from '../core/record.js'
import type { EdgeDef, FieldDef, SchemaDef, SchemaMode } from '../core/schema.js'
import type { Link, LinkListOptions, Page, Unsubscribe, WalkNode, WalkOptions } from '../core/types.js'
import { newURI, parseURI } from '../core/uri.js'
import { cloneValue, valueEquals, type XDBValue } from '../core/value.js'
import { schemaCacheKey } from '../store/cache.js'
import type { ChangeDescriptor } from '../store/footprint.js'
import type { Store } from '../store/store.js'
import { parseItem, schemaDefFromZod } from './schema.js'

export type CollectionStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface ChangeMessage<T = unknown> {
  type: 'insert' | 'update' | 'delete'
  key: string
  value: T
  previousValue?: T
}

export interface Transaction<T = unknown> {
  readonly isPersisted: { readonly promise: Promise<void> }
  readonly mutations: ReadonlyArray<{ type: 'insert' | 'update' | 'delete'; key: string; value?: T }>
}

export type MutationHandler<T> = (params: {
  collection: Collection<T>
  mutations: ReadonlyArray<{ type: 'insert' | 'update' | 'delete'; key: string; value?: T }>
}) => Promise<void> | void

export interface CollectionOptions<T> {
  id?: string
  uri?: string
  schema?: unknown
  fields?: Record<string, FieldDef>
  edges?: Record<string, EdgeDef>
  mode?: SchemaMode
  getKey?: (item: T) => string
  onInsert?: MutationHandler<T>
  onUpdate?: MutationHandler<T>
  onDelete?: MutationHandler<T>
  initialData?: T[]
  utils?: Record<string, (...args: any[]) => any>
}

export interface Collection<T = Record<string, unknown>> extends QuerySource {
  readonly id: string
  readonly uri: string
  readonly ns: string
  readonly schema: string
  readonly def: SchemaDef
  readonly status: CollectionStatus
  readonly size: number
  readonly state: ReadonlyMap<string, T>
  readonly utils: Record<string, (...args: any[]) => any>

  bind(store: Store): Promise<void>
  get(key: string, opts?: { expand?: string[] }): T | undefined
  has(key: string): boolean
  keys(): IterableIterator<string>
  values(): IterableIterator<T>
  entries(): IterableIterator<[string, T]>
  toArray(): T[]

  insert(item: T | T[]): Transaction<T>
  update(key: string | string[], fn: (draft: T) => void): Transaction<T>
  delete(key: string | string[]): Transaction<T>

  // First-class XDB v0.2 edge helpers
  link(srcKey: string, edge: string, dstURI: string, props?: Record<string, XDBValue>): Promise<void>
  unlink(srcKey: string, edge: string, dstURI: string): Promise<void>
  neighbors(srcKey: string, edge: string, opts?: LinkListOptions): Promise<Page<Link>>
  backlinks(dstKey: string, qualifiedEdge: string, opts?: LinkListOptions): Promise<Page<Link>>
  walk(srcKey: string, edge: string, opts?: WalkOptions): Promise<WalkNode[]>

  subscribeChanges(
    cb: (changes: ChangeMessage<T>[]) => void,
    opts?: { includeInitialState?: boolean },
  ): Unsubscribe
}

function recordToItem<T>(rec: XDBRecord): T {
  return {
    ...cloneValue(rec.attrs),
    id: rec.uri.id,
    _uri: rec.uri.toString(),
    _version: rec.version,
    _updated: rec.updated,
  } as unknown as T
}

export function createCollection<T extends Record<string, any> = Record<string, any>>(
  opts: CollectionOptions<T>,
): Collection<T> {
  const rawURI = opts.uri ?? `xdb://_local/${opts.id ?? 'items'}`
  const parsed = parseURI(rawURI)
  const ns = parsed.ns
  const schemaName = parsed.schema
  const id = opts.id ?? schemaName
  const schemaKey = schemaCacheKey(ns, schemaName)
  const getKey = opts.getKey ?? ((item: T) => String((item as Record<string, unknown>).id ?? ''))

  const def = schemaDefFromZod({
    name: schemaName,
    ns,
    mode: opts.mode,
    schema: opts.schema,
    edges: opts.edges,
    fields: opts.fields,
  })

  let store: Store | null = null
  let status: CollectionStatus = 'idle'
  const changeListeners = new Set<(changes: ChangeMessage<T>[]) => void>()

  function requireStore(): Store {
    if (!store) throw unavailable(`collection "${id}" is not bound to a Store`)
    return store
  }

  function emitChanges(msgs: ChangeMessage<T>[]) {
    if (msgs.length === 0) return
    for (const cb of changeListeners) cb(msgs)
  }

  const col: Collection<T> = {
    id,
    uri: parsed.toString(),
    ns,
    schema: schemaName,
    def,
    get status() {
      return status
    },
    get size() {
      return store?.cache.records.get(schemaKey)?.size ?? 0
    },
    get state() {
      const m = new Map<string, T>()
      const table = store?.cache.records.get(schemaKey)
      if (table) {
        for (const [k, rec] of table) m.set(k, recordToItem<T>(rec))
      }
      return m
    },
    utils: opts.utils ?? {},

    async bind(s: Store) {
      store = s
      status = 'loading'
      try {
        const existing = await s.driver.getSchema(ns, schemaName)
        if (!existing) {
          await s.define(def, ns)
        } else {
          s.cache.setSchema(ns, existing)
        }
        await s.hydrate(parsed.toString())
        if (opts.initialData && opts.initialData.length > 0) {
          const toSeed = opts.initialData.filter((item) => !col.has(getKey(item)))
          if (toSeed.length > 0) {
            await col.insert(toSeed).isPersisted.promise
          }
        }
        status = 'ready'
      } catch (err) {
        status = 'error'
        throw err
      }
    },

    get(key, getOpts) {
      const s = requireStore()
      const rec = s.cache.getRecord(ns, schemaName, key)
      if (!rec) return undefined
      if (getOpts?.expand && getOpts.expand.length > 0) {
        return s.cache.expandRecordSync(rec, getOpts.expand) as T
      }
      return recordToItem<T>(rec)
    },

    has(key) {
      return requireStore().cache.getRecord(ns, schemaName, key) !== undefined
    },

    *keys() {
      const table = requireStore().cache.records.get(schemaKey)
      if (table) yield* table.keys()
    },

    *values() {
      const table = requireStore().cache.records.get(schemaKey)
      if (table) {
        for (const rec of table.values()) yield recordToItem<T>(rec)
      }
    },

    *entries() {
      const table = requireStore().cache.records.get(schemaKey)
      if (table) {
        for (const [k, rec] of table) yield [k, recordToItem<T>(rec)]
      }
    },

    toArray() {
      return [...col.values()]
    },

    insert(input) {
      const s = requireStore()
      const items = Array.isArray(input) ? input : [input]
      const parsedItems = items.map((raw) => parseItem<T>(opts.schema, raw))
      const records: XDBRecord[] = []
      const mutations: Array<{ type: 'insert'; key: string; value: T }> = []
      const descriptors: ChangeDescriptor[] = []
      const msgs: ChangeMessage<T>[] = []

      for (const item of parsedItems) {
        const key = getKey(item)
        if (!key) throw unavailable(`insert item is missing a key in collection "${id}"`)
        if (s.cache.getRecord(ns, schemaName, key)) {
          throw alreadyExists(`record "${key}" already exists in "${schemaName}"`, {
            uri: newURI(ns, schemaName, key).toString(),
          })
        }
        const uri = newURI(ns, schemaName, key)
        const rec = newRecord(uri, item, { version: 1, updated: new Date() })
        records.push(rec)
        mutations.push({ type: 'insert', key, value: item })
        descriptors.push({ schemaKey, recordURI: uri.toString(), kind: 'insert' })
        msgs.push({ type: 'insert', key, value: recordToItem<T>(rec) })
      }

      // 1. Optimistically apply to memory cache immediately.
      for (const rec of records) s.cache.setRecord(rec)
      s.notify(descriptors)
      emitChanges(msgs)

      // 2. Persist asynchronously; roll back on error.
      const promise = (async () => {
        try {
          if (opts.onInsert) {
            await opts.onInsert({ collection: col, mutations })
          }
          const stored = records.length === 1
            ? [await s.driver.putRecord(records[0]!)]
            : s.driver.putRecords
              ? await s.driver.putRecords(records)
              : await Promise.all(records.map((r) => s.driver.putRecord(r)))
          for (const rec of stored) s.cache.setRecord(rec)
        } catch (err) {
          const rollbackDesc: ChangeDescriptor[] = []
          const rollbackMsgs: ChangeMessage<T>[] = []
          for (const rec of records) {
            s.cache.deleteRecord(rec.uri)
            rollbackDesc.push({ schemaKey, recordURI: rec.uri.toString(), kind: 'delete' })
            rollbackMsgs.push({ type: 'delete', key: rec.uri.id, value: recordToItem<T>(rec) })
          }
          s.notify(rollbackDesc)
          emitChanges(rollbackMsgs)
          throw err
        }
      })()

      // Prevent unhandled rejection when caller does not await isPersisted.promise.
      promise.catch(() => {})
      return { isPersisted: { promise }, mutations }
    },

    update(keyInput, fn) {
      const s = requireStore()
      const keys = Array.isArray(keyInput) ? keyInput : [keyInput]
      const rollbacks: Array<{ uri: ReturnType<typeof newURI>; prev: XDBRecord }> = []
      const patches: Array<{ uri: ReturnType<typeof newURI>; patchAttrs: Record<string, unknown>; nextRec: XDBRecord }> = []
      const mutations: Array<{ type: 'update'; key: string; value: T }> = []
      const descriptors: ChangeDescriptor[] = []
      const msgs: ChangeMessage<T>[] = []

      for (const key of keys) {
        const prev = s.cache.getRecord(ns, schemaName, key)
        if (!prev) {
          throw notFound(`record "${key}" not found in "${schemaName}"`, {
            uri: newURI(ns, schemaName, key).toString(),
          })
        }
        const prevItem = recordToItem<T>(prev)
        const draft = cloneValue(prevItem)
        fn(draft)
        const validated = parseItem<T>(opts.schema, draft)

        const changedFields = new Set<string>()
        const patchAttrs: Record<string, unknown> = {}
        const allKeys = new Set([...Object.keys(prev.attrs), ...Object.keys(validated)])
        for (const k of allKeys) {
          if (k === 'id' || k === '_uri' || k === '_version' || k === '_updated') continue
          const oldVal = prev.attrs[k]
          const newVal = (validated as Record<string, unknown>)[k]
          if (!valueEquals(oldVal, newVal)) {
            changedFields.add(k)
            patchAttrs[k] = newVal === undefined ? null : newVal
          }
        }

        const nextAttrs = { ...prev.attrs }
        for (const [k, v] of Object.entries(patchAttrs)) {
          if (v === null) delete nextAttrs[k]
          else nextAttrs[k] = v as XDBValue
        }
        const nextRec = newRecord(prev.uri, nextAttrs, {
          version: prev.version + 1,
          updated: new Date(),
        })
        rollbacks.push({ uri: prev.uri, prev })
        patches.push({ uri: prev.uri, patchAttrs, nextRec })
        mutations.push({ type: 'update', key, value: validated })
        descriptors.push({
          schemaKey,
          recordURI: prev.uri.toString(),
          kind: 'update',
          changedFields,
        })
        msgs.push({ type: 'update', key, value: recordToItem<T>(nextRec), previousValue: prevItem })
      }

      // 1. Apply optimistically.
      for (const p of patches) s.cache.setRecord(p.nextRec)
      s.notify(descriptors)
      emitChanges(msgs)

      // 2. Persist asynchronously; roll back on error.
      const promise = (async () => {
        try {
          if (opts.onUpdate) {
            await opts.onUpdate({ collection: col, mutations })
          }
          for (const p of patches) {
            if (Object.keys(p.patchAttrs).length === 0) continue
            const stored = await s.driver.patchRecord(newRecord(p.uri, p.patchAttrs))
            s.cache.setRecord(stored)
          }
        } catch (err) {
          const rbDesc: ChangeDescriptor[] = []
          for (const rb of rollbacks) {
            s.cache.setRecord(rb.prev)
            rbDesc.push({ schemaKey, recordURI: rb.uri.toString(), kind: 'update' })
          }
          s.notify(rbDesc)
          throw err
        }
      })()

      promise.catch(() => {})
      return { isPersisted: { promise }, mutations }
    },

    delete(keyInput) {
      const s = requireStore()
      const keys = Array.isArray(keyInput) ? keyInput : [keyInput]
      const rollbacks: XDBRecord[] = []
      const uris = keys.map((key) => {
        const prev = s.cache.getRecord(ns, schemaName, key)
        if (!prev) {
          throw notFound(`record "${key}" not found in "${schemaName}"`, {
            uri: newURI(ns, schemaName, key).toString(),
          })
        }
        rollbacks.push(prev)
        return prev.uri
      })

      const mutations = keys.map((key) => ({ type: 'delete' as const, key }))
      const descriptors: ChangeDescriptor[] = uris.map((u) => ({
        schemaKey,
        recordURI: u.toString(),
        kind: 'delete',
      }))
      const msgs: ChangeMessage<T>[] = rollbacks.map((r) => ({
        type: 'delete',
        key: r.uri.id,
        value: recordToItem<T>(r),
      }))

      // 1. Apply optimistically.
      for (const u of uris) s.cache.deleteRecord(u)
      s.notify(descriptors)
      emitChanges(msgs)

      // 2. Persist asynchronously; roll back on error.
      const promise = (async () => {
        try {
          if (opts.onDelete) {
            await opts.onDelete({ collection: col, mutations })
          }
          if (uris.length === 1) {
            await s.driver.deleteRecord(uris[0]!)
          } else if (s.driver.deleteRecords) {
            await s.driver.deleteRecords(uris)
          } else {
            for (const u of uris) await s.driver.deleteRecord(u)
          }
        } catch (err) {
          const rbDesc: ChangeDescriptor[] = []
          for (const prev of rollbacks) {
            s.cache.setRecord(prev)
            rbDesc.push({ schemaKey, recordURI: prev.uri.toString(), kind: 'insert' })
          }
          s.notify(rbDesc)
          throw err
        }
      })()

      promise.catch(() => {})
      return { isPersisted: { promise }, mutations }
    },

    link(srcKey, edge, dstURI, props) {
      return requireStore().link(newURI(ns, schemaName, srcKey).toString(), edge, dstURI, props)
    },

    unlink(srcKey, edge, dstURI) {
      return requireStore().unlink(newURI(ns, schemaName, srcKey).toString(), edge, dstURI)
    },

    neighbors(srcKey, edge, linkOpts) {
      return requireStore().neighbors(newURI(ns, schemaName, srcKey).toString(), edge, linkOpts)
    },

    backlinks(dstKey, qualifiedEdge, linkOpts) {
      return requireStore().backlinks(newURI(ns, schemaName, dstKey).toString(), qualifiedEdge, linkOpts)
    },

    walk(srcKey, edge, walkOpts) {
      return requireStore().walk(newURI(ns, schemaName, srcKey).toString(), edge, walkOpts)
    },

    subscribeChanges(cb, subOpts) {
      changeListeners.add(cb)
      if (subOpts?.includeInitialState && store) {
        const initial: ChangeMessage<T>[] = col.toArray().map((val) => ({
          type: 'insert',
          key: getKey(val),
          value: val,
        }))
        if (initial.length > 0) cb(initial)
      }
      return () => {
        changeListeners.delete(cb)
      }
    },
  }

  return col
}
