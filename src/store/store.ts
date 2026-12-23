/**
 * Storage-neutral Store & Tx implementing the Go xdb v0.2 contract, plus a
 * synchronous in-memory RecordCache and Footprint-driven live query engine.
 */

import { crossNamespaceTx, invalidArgument, notFound, unsupported } from '../core/errors.js'
import type { WatchEvent } from '../core/event.js'
import { diffSchemas, type Plan } from '../core/migrate.js'
import { fromWireRecord, newRecord, type WireRecord, type XDBRecord } from '../core/record.js'
import type { SchemaDef } from '../core/schema.js'
import { newURI, parseURI, type URI } from '../core/uri.js'
import { valueEquals, type XDBValue } from '../core/value.js'
import type {
  ApplyOptions,
  Driver,
  GetOptions,
  Link,
  LinkListOptions,
  ListOptions,
  LiveQuery,
  Page,
  Unsubscribe,
  WalkNode,
  WalkOptions,
  WatchOptions,
  WriteOptions,
} from '../core/types.js'
import { RecordCache, schemaCacheKey } from './cache.js'
import { Footprint, type ChangeDescriptor } from './footprint.js'

export interface StoreOptions {
  driver: Driver
  schemas?: SchemaDef[]
}

export interface Session {
  get(uri: string, opts?: GetOptions): Promise<XDBRecord>
  getMany(uris: string[], opts?: GetOptions): Promise<Map<string, XDBRecord>>
  getField(uri: string): Promise<XDBValue>
  list(uri: string, opts?: ListOptions): Promise<Page<XDBRecord>>
  put(rec: XDBRecord | { uri: string; attrs: Record<string, unknown> }, opts?: WriteOptions): Promise<XDBRecord>
  putMany(recs: Array<XDBRecord | { uri: string; attrs: Record<string, unknown> }>): Promise<XDBRecord[]>
  patch(rec: XDBRecord | { uri: string; attrs: Record<string, unknown> }, opts?: WriteOptions): Promise<XDBRecord>
  delete(uri: string, opts?: WriteOptions): Promise<void>
  deleteMany(uris: string[]): Promise<void>
  deleteField(uri: string, opts?: WriteOptions): Promise<void>
  link(src: string, edge: string, dst: string, props?: Record<string, XDBValue>): Promise<void>
  unlink(src: string, edge: string, dst: string): Promise<void>
  neighbors(src: string, edge: string, opts?: LinkListOptions): Promise<Page<Link>>
  backlinks(dst: string, edge: string, opts?: LinkListOptions): Promise<Page<Link>>
  walk(src: string, edge: string, opts?: WalkOptions): Promise<WalkNode[]>
}

type ChangeListener = (changes: readonly ChangeDescriptor[]) => void

function toRecord(input: XDBRecord | { uri: string; attrs: Record<string, unknown> }): XDBRecord {
  if ('version' in input && 'updated' in input && typeof input.uri !== 'string') {
    return input
  }
  const obj = input as { uri: string; attrs: Record<string, unknown> }
  return newRecord(obj.uri, obj.attrs)
}

function diffRecordFields(prev: XDBRecord | undefined, next: XDBRecord): Set<string> {
  const changed = new Set<string>()
  const keys = new Set([...Object.keys(prev?.attrs ?? {}), ...Object.keys(next.attrs)])
  for (const k of keys) {
    if (!valueEquals(prev?.attrs[k], next.attrs[k])) changed.add(k)
  }
  return changed
}

export class Store implements Session {
  readonly driver: Driver
  readonly cache = new RecordCache()
  private readonly listeners = new Set<ChangeListener>()
  private readonly watchSubs = new Set<{ scope: URI | null; cb: (e: WatchEvent) => void }>()
  private unsubDriverWatch: Unsubscribe | null = null

  private constructor(driver: Driver) {
    this.driver = driver
    if (driver.watch) {
      this.unsubDriverWatch = driver.watch(null, {}, (ev) => {
        for (const sub of this.watchSubs) {
          if (!sub.scope || ev.uri.ns === sub.scope.ns) {
            if (!sub.scope || matchesScope(ev.uri, sub.scope)) sub.cb(ev)
          }
        }
      })
    }
  }

  static async open(opts: StoreOptions): Promise<Store> {
    const store = new Store(opts.driver)
    if (opts.schemas && opts.schemas.length > 0) {
      for (const def of opts.schemas) {
        await store.define(def)
      }
    }
    return store
  }

  /** Loads a schema and all of its records and outgoing edges into the sync cache. */
  async hydrate(schemaURI: string): Promise<void> {
    const u = parseURI(schemaURI)
    if (u.depth !== 2) throw invalidArgument(`hydrate expects a schema URI, got "${schemaURI}"`)
    const schema = await this.driver.getSchema(u.ns, u.schema)
    if (!schema) return
    this.cache.setSchema(u.ns, schema)
    const page = await this.driver.listRecords(u, { limit: 0 })
    for (const rec of page.items) {
      this.cache.setRecord(rec)
      for (const [ename, eDef] of Object.entries(schema.edges)) {
        if ((eDef.cardinality ?? 'many') === 'many') {
          const links = await this.driver.neighbors(rec.uri, ename)
          for (const link of links.items) this.cache.setLink(link)
        }
      }
    }
    this.notify([{ schemaKey: schemaCacheKey(u.ns, u.schema), recordURI: u.toString(), kind: 'schema' }])
  }

  /** Subscribes to low-level cache change descriptors (used by collections & live queries). */
  onChange(cb: ChangeListener): Unsubscribe {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  /** Emits change descriptors to all listeners and live queries. */
  notify(changes: readonly ChangeDescriptor[]): void {
    if (changes.length === 0) return
    for (const l of this.listeners) l(changes)
  }

  /** Applies a remote WatchEvent (from SyncEngine) into the store & cache without re-pushing. */
  async applyRemoteEvent(ev: WatchEvent): Promise<void> {
    const uri = ev.uri
    const sk = schemaCacheKey(uri.ns, uri.schema)
    if (ev.op === 'put' || ev.op === 'patch') {
      if (!ev.data) return
      const schema = await this.driver.getSchema(uri.ns, uri.schema)
      const rec = fromWireRecord(
        {
          _uri: uri.toString(),
          _version: ev.version ?? 0,
          _updated: ev.ts.toISOString(),
          ...ev.data,
        } as WireRecord,
        schema ?? undefined,
      )
      const prev = this.cache.getRecord(uri.ns, uri.schema, uri.id)
      const stored = ev.op === 'put'
        ? await this.driver.putRecord(rec)
        : await this.driver.patchRecord(rec)
      this.cache.setRecord(stored)
      this.notify([
        {
          schemaKey: sk,
          recordURI: uri.toString(),
          kind: prev ? 'update' : 'insert',
          changedFields: diffRecordFields(prev, stored),
        },
      ])
    } else if (ev.op === 'delete') {
      try {
        await this.driver.deleteRecord(uri)
      } catch {
        // already deleted
      }
      this.cache.deleteRecord(uri)
      this.notify([{ schemaKey: sk, recordURI: uri.toString(), kind: 'delete' }])
    } else if (ev.op === 'link' && ev.data?.edge && ev.data?.dst) {
      const dst = parseURI(String(ev.data.dst))
      const edge = String(ev.data.edge)
      await this.driver.link(uri, edge, dst, ev.data.props as Record<string, XDBValue> | undefined)
      this.cache.setLink({
        src: uri,
        edge,
        dst,
        ...(ev.data.props ? { props: ev.data.props as Record<string, XDBValue> } : {}),
        updated: ev.ts,
      })
      this.notify([{ schemaKey: sk, recordURI: uri.toString(), kind: 'link', edge }])
    } else if (ev.op === 'unlink' && ev.data?.edge && ev.data?.dst) {
      const dst = parseURI(String(ev.data.dst))
      const edge = String(ev.data.edge)
      await this.driver.unlink(uri, edge, dst)
      this.cache.deleteLink(uri, edge, dst)
      this.notify([{ schemaKey: sk, recordURI: uri.toString(), kind: 'unlink', edge }])
    }
  }

  /** Creates a reactive LiveQuery tracked by a field-level Footprint. */
  live<T>(compute: (cache: RecordCache, fp: Footprint) => T[]): LiveQuery<T> {
    let fp = new Footprint()
    let current = compute(this.cache, fp)
    const subs = new Set<(rows: T[]) => void>()

    const unsub = this.onChange((changes) => {
      if (!fp.matches(changes)) return
      const nextFp = new Footprint()
      const next = compute(this.cache, nextFp)
      fp = nextFp
      current = next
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

  // ---- Namespaces & Schemas ----

  listNamespaces(): Promise<string[]> {
    return this.driver.listNamespaces()
  }

  async define(def: SchemaDef, ns?: string): Promise<void> {
    const targetNS = ns ?? def.ns ?? ''
    await this.driver.defineSchema(targetNS, def)
    const stored = await this.driver.getSchema(targetNS, def.name)
    if (stored) this.cache.setSchema(targetNS, stored)
    this.notify([
      { schemaKey: schemaCacheKey(targetNS, def.name), recordURI: newURI(targetNS, def.name).toString(), kind: 'schema' },
    ])
  }

  getSchema(uri: string): Promise<SchemaDef | null> {
    const u = parseURI(uri)
    if (u.depth !== 2) throw invalidArgument(`getSchema expects a schema URI, got "${uri}"`)
    return this.driver.getSchema(u.ns, u.schema)
  }

  listSchemas(ns = ''): Promise<SchemaDef[]> {
    return this.driver.listSchemas(ns)
  }

  async deleteSchema(uri: string): Promise<void> {
    const u = parseURI(uri)
    if (u.depth !== 2) throw invalidArgument(`deleteSchema expects a schema URI, got "${uri}"`)
    await this.driver.deleteSchema(u.ns, u.schema)
    this.cache.deleteSchema(u.ns, u.schema)
    this.notify([{ schemaKey: schemaCacheKey(u.ns, u.schema), recordURI: u.toString(), kind: 'schema' }])
  }

  async plan(ns: string, desired: SchemaDef[]): Promise<Plan> {
    if (this.driver.planSchemas) return this.driver.planSchemas(ns, desired)
    const current = await this.driver.listSchemas(ns)
    return diffSchemas(ns, current, desired)
  }

  async apply(plan: Plan, opts?: ApplyOptions): Promise<void> {
    if (this.driver.applyPlan) {
      await this.driver.applyPlan(plan, opts)
    } else {
      if (opts?.dryRun) return
      for (const s of plan.desired) await this.driver.defineSchema(plan.ns, s)
    }
    if (!opts?.dryRun) {
      for (const s of plan.desired) {
        const stored = await this.driver.getSchema(plan.ns, s.name)
        if (stored) this.cache.setSchema(plan.ns, stored)
      }
      this.notify(
        plan.desired.map((s) => ({
          schemaKey: schemaCacheKey(plan.ns, s.name),
          recordURI: newURI(plan.ns, s.name).toString(),
          kind: 'schema' as const,
        })),
      )
    }
  }

  // ---- Records ----

  async get(uri: string, opts?: GetOptions): Promise<XDBRecord> {
    const u = parseURI(uri)
    if (u.depth !== 3) throw invalidArgument(`get expects a record URI, got "${uri}"`)
    const rec = await this.driver.getRecord(u)
    if (!rec) throw notFound(`record "${u.toString()}" not found`, { uri: u.toString() })
    this.cache.setRecord(rec)
    if (opts?.expand && opts.expand.length > 0) {
      const expanded = await this.expandRecords([rec], opts.expand)
      return expanded[0]!
    }
    return rec
  }

  async getMany(uris: string[], opts?: GetOptions): Promise<Map<string, XDBRecord>> {
    if (uris.length === 0) return new Map()
    const parsed = uris.map((raw) => {
      const u = parseURI(raw)
      if (u.depth !== 3) throw invalidArgument(`getMany expects record URIs, got "${raw}"`)
      return u
    })
    let found: Map<string, XDBRecord>
    if (this.driver.getRecords) {
      found = await this.driver.getRecords(parsed)
    } else {
      found = new Map()
      for (const u of parsed) {
        const rec = await this.driver.getRecord(u)
        if (rec) found.set(u.toString(), rec)
      }
    }
    for (const rec of found.values()) this.cache.setRecord(rec)
    if (opts?.expand && opts.expand.length > 0 && found.size > 0) {
      const expanded = await this.expandRecords([...found.values()], opts.expand)
      const out = new Map<string, XDBRecord>()
      for (const r of expanded) out.set(r.uri.toString(), r)
      return out
    }
    return found
  }

  async getField(uri: string): Promise<XDBValue> {
    const u = parseURI(uri)
    if (u.depth !== 4) throw invalidArgument(`getField expects an attribute URI, got "${uri}"`)
    const val = await this.driver.getField(u)
    if (val === null) throw notFound(`attribute "${u.toString()}" not found`, { uri: u.toString() })
    return val
  }

  async list(uri: string, opts?: ListOptions): Promise<Page<XDBRecord>> {
    const u = parseURI(uri)
    if (u.depth !== 2) throw invalidArgument(`list expects a schema URI, got "${uri}"`)
    if (opts?.expand && opts.expand.length > 0) {
      const schema = await this.driver.getSchema(u.ns, u.schema)
      if (schema) this.validateExpandEdges(schema, opts.expand)
    }
    const page = await this.driver.listRecords(u, opts)
    for (const rec of page.items) this.cache.setRecord(rec)
    if (opts?.expand && opts.expand.length > 0 && page.items.length > 0) {
      const expanded = await this.expandRecords(page.items, opts.expand)
      return { items: expanded, total: page.total, nextOffset: page.nextOffset }
    }
    return page
  }

  async put(
    input: XDBRecord | { uri: string; attrs: Record<string, unknown> },
    opts?: WriteOptions,
  ): Promise<XDBRecord> {
    const rec = toRecord(input)
    const prev = this.cache.getRecord(rec.uri.ns, rec.uri.schema, rec.uri.id)
    const stored = await this.driver.putRecord(rec, opts)
    this.cache.setRecord(stored)
    this.notify([
      {
        schemaKey: schemaCacheKey(stored.uri.ns, stored.uri.schema),
        recordURI: stored.uri.toString(),
        kind: prev ? 'update' : 'insert',
        changedFields: diffRecordFields(prev, stored),
      },
    ])
    return stored
  }

  async putMany(
    inputs: Array<XDBRecord | { uri: string; attrs: Record<string, unknown> }>,
  ): Promise<XDBRecord[]> {
    if (inputs.length === 0) return []
    const recs = inputs.map(toRecord)
    const prevs = recs.map((r) => this.cache.getRecord(r.uri.ns, r.uri.schema, r.uri.id))
    let stored: XDBRecord[]
    if (this.driver.putRecords) {
      stored = await this.driver.putRecords(recs)
    } else {
      stored = []
      for (const r of recs) stored.push(await this.driver.putRecord(r))
    }
    const changes: ChangeDescriptor[] = []
    stored.forEach((s, i) => {
      this.cache.setRecord(s)
      changes.push({
        schemaKey: schemaCacheKey(s.uri.ns, s.uri.schema),
        recordURI: s.uri.toString(),
        kind: prevs[i] ? 'update' : 'insert',
        changedFields: diffRecordFields(prevs[i], s),
      })
    })
    this.notify(changes)
    return stored
  }

  async patch(
    input: XDBRecord | { uri: string; attrs: Record<string, unknown> },
    opts?: WriteOptions,
  ): Promise<XDBRecord> {
    const rec = toRecord(input)
    const prev = this.cache.getRecord(rec.uri.ns, rec.uri.schema, rec.uri.id)
    const stored = await this.driver.patchRecord(rec, opts)
    this.cache.setRecord(stored)
    this.notify([
      {
        schemaKey: schemaCacheKey(stored.uri.ns, stored.uri.schema),
        recordURI: stored.uri.toString(),
        kind: prev ? 'update' : 'insert',
        changedFields: diffRecordFields(prev, stored),
      },
    ])
    return stored
  }

  async delete(uri: string, opts?: WriteOptions): Promise<void> {
    const u = parseURI(uri)
    if (u.depth !== 3) throw invalidArgument(`delete expects a record URI, got "${uri}"`)
    await this.driver.deleteRecord(u, opts)
    this.cache.deleteRecord(u)
    this.notify([
      { schemaKey: schemaCacheKey(u.ns, u.schema), recordURI: u.toString(), kind: 'delete' },
    ])
  }

  async deleteMany(uris: string[]): Promise<void> {
    if (uris.length === 0) return
    const parsed = uris.map((raw) => {
      const u = parseURI(raw)
      if (u.depth !== 3) throw invalidArgument(`deleteMany expects record URIs, got "${raw}"`)
      return u
    })
    if (this.driver.deleteRecords) {
      await this.driver.deleteRecords(parsed)
    } else {
      for (const u of parsed) {
        try {
          await this.driver.deleteRecord(u)
        } catch {
          // ignore missing
        }
      }
    }
    const changes: ChangeDescriptor[] = []
    for (const u of parsed) {
      this.cache.deleteRecord(u)
      changes.push({ schemaKey: schemaCacheKey(u.ns, u.schema), recordURI: u.toString(), kind: 'delete' })
    }
    this.notify(changes)
  }

  async deleteField(uri: string, opts?: WriteOptions): Promise<void> {
    const u = parseURI(uri)
    if (u.depth !== 4) throw invalidArgument(`deleteField expects an attribute URI, got "${uri}"`)
    await this.driver.deleteField(u, opts)
    const recURI = parseURI(u.recordURI())
    const refreshed = await this.driver.getRecord(recURI)
    if (refreshed) this.cache.setRecord(refreshed)
    this.notify([
      {
        schemaKey: schemaCacheKey(u.ns, u.schema),
        recordURI: recURI.toString(),
        kind: 'update',
        changedFields: new Set([u.attr]),
      },
    ])
  }

  // ---- Graph Edges ----

  async link(src: string, edge: string, dst: string, props?: Record<string, XDBValue>): Promise<void> {
    const s = parseURI(src)
    const d = parseURI(dst)
    await this.driver.link(s, edge, d, props)
    this.cache.setLink({ src: s, edge, dst: d, ...(props ? { props } : {}), updated: new Date() })
    this.notify([
      { schemaKey: schemaCacheKey(s.ns, s.schema), recordURI: s.toString(), kind: 'link', edge },
    ])
  }

  async unlink(src: string, edge: string, dst: string): Promise<void> {
    const s = parseURI(src)
    const d = parseURI(dst)
    await this.driver.unlink(s, edge, d)
    this.cache.deleteLink(s, edge, d)
    this.notify([
      { schemaKey: schemaCacheKey(s.ns, s.schema), recordURI: s.toString(), kind: 'unlink', edge },
    ])
  }

  neighbors(src: string, edge: string, opts?: LinkListOptions): Promise<Page<Link>> {
    return this.driver.neighbors(parseURI(src), edge, opts)
  }

  backlinks(dst: string, edge: string, opts?: LinkListOptions): Promise<Page<Link>> {
    return this.driver.backlinks(parseURI(dst), edge, opts)
  }

  async walk(src: string, edge: string, opts?: WalkOptions): Promise<WalkNode[]> {
    const start = parseURI(src)
    if (this.driver.walk) return this.driver.walk(start, edge, opts)
    // Driver-agnostic cycle-safe BFS fallback.
    const maxDepth = opts?.maxDepth ?? 16
    if (maxDepth <= 0) return []
    const visited = new Set<string>([start.toString()])
    const queue: Array<{ uri: URI; depth: number }> = [{ uri: start, depth: 0 }]
    const results: WalkNode[] = []
    while (queue.length > 0) {
      const cur = queue.shift()!
      if (cur.depth >= maxDepth) continue
      const page = await this.driver.neighbors(cur.uri, edge)
      for (const link of page.items) {
        const dstStr = link.dst.toString()
        if (!visited.has(dstStr)) {
          visited.add(dstStr)
          const d = cur.depth + 1
          results.push({ uri: link.dst, depth: d })
          queue.push({ uri: link.dst, depth: d })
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
  }

  // ---- Transactions & Watch ----

  async tx(ns: string, fn: (tx: Session) => Promise<void>): Promise<void> {
    if (!this.driver.tx) {
      throw unsupported('driver does not support transactions')
    }
    const checkNS = (u: URI) => {
      if (u.ns !== ns) {
        throw crossNamespaceTx(
          `URI "${u.toString()}" is outside transaction namespace "${ns}"`,
          { uri: u.toString() },
        )
      }
    }
    const pendingChanges: ChangeDescriptor[] = []
    await this.driver.tx(ns, async (txDrv) => {
      const txSession: Session = {
        get: async (uri, opts) => {
          const u = parseURI(uri)
          checkNS(u)
          const rec = await txDrv.getRecord(u)
          if (!rec) throw notFound(`record "${u.toString()}" not found`, { uri: u.toString() })
          if (opts?.expand?.length) {
            return (await this.expandRecordsWithDriver(txDrv, [rec], opts.expand))[0]!
          }
          return rec
        },
        getMany: async (uris, opts) => {
          const parsed = uris.map((r) => {
            const u = parseURI(r)
            checkNS(u)
            return u
          })
          const found = txDrv.getRecords
            ? await txDrv.getRecords(parsed)
            : new Map(
                (
                  await Promise.all(parsed.map(async (u) => [u.toString(), await txDrv.getRecord(u)] as const))
                ).filter((e): e is [string, XDBRecord] => e[1] !== null),
              )
          if (opts?.expand?.length && found.size > 0) {
            const expanded = await this.expandRecordsWithDriver(txDrv, [...found.values()], opts.expand)
            return new Map(expanded.map((r) => [r.uri.toString(), r]))
          }
          return found
        },
        getField: async (uri) => {
          const u = parseURI(uri)
          checkNS(u)
          const val = await txDrv.getField(u)
          if (val === null) throw notFound(`attribute "${u.toString()}" not found`, { uri: u.toString() })
          return val
        },
        list: async (uri, opts) => {
          const u = parseURI(uri)
          checkNS(u)
          return txDrv.listRecords(u, opts)
        },
        put: async (input, opts) => {
          const rec = toRecord(input)
          checkNS(rec.uri)
          const stored = await txDrv.putRecord(rec, opts)
          pendingChanges.push({
            schemaKey: schemaCacheKey(stored.uri.ns, stored.uri.schema),
            recordURI: stored.uri.toString(),
            kind: 'update',
          })
          return stored
        },
        putMany: async (inputs) => {
          const recs = inputs.map((i) => {
            const r = toRecord(i)
            checkNS(r.uri)
            return r
          })
          const stored = txDrv.putRecords
            ? await txDrv.putRecords(recs)
            : await Promise.all(recs.map((r) => txDrv.putRecord(r)))
          for (const s of stored) {
            pendingChanges.push({
              schemaKey: schemaCacheKey(s.uri.ns, s.uri.schema),
              recordURI: s.uri.toString(),
              kind: 'update',
            })
          }
          return stored
        },
        patch: async (input, opts) => {
          const rec = toRecord(input)
          checkNS(rec.uri)
          const stored = await txDrv.patchRecord(rec, opts)
          pendingChanges.push({
            schemaKey: schemaCacheKey(stored.uri.ns, stored.uri.schema),
            recordURI: stored.uri.toString(),
            kind: 'update',
          })
          return stored
        },
        delete: async (uri, opts) => {
          const u = parseURI(uri)
          checkNS(u)
          await txDrv.deleteRecord(u, opts)
          pendingChanges.push({
            schemaKey: schemaCacheKey(u.ns, u.schema),
            recordURI: u.toString(),
            kind: 'delete',
          })
        },
        deleteMany: async (uris) => {
          const parsed = uris.map((r) => {
            const u = parseURI(r)
            checkNS(u)
            return u
          })
          if (txDrv.deleteRecords) await txDrv.deleteRecords(parsed)
          else for (const u of parsed) await txDrv.deleteRecord(u)
          for (const u of parsed) {
            pendingChanges.push({
              schemaKey: schemaCacheKey(u.ns, u.schema),
              recordURI: u.toString(),
              kind: 'delete',
            })
          }
        },
        deleteField: async (uri, opts) => {
          const u = parseURI(uri)
          checkNS(u)
          await txDrv.deleteField(u, opts)
        },
        link: async (src, edge, dst, props) => {
          const s = parseURI(src)
          checkNS(s)
          await txDrv.link(s, edge, parseURI(dst), props)
          pendingChanges.push({
            schemaKey: schemaCacheKey(s.ns, s.schema),
            recordURI: s.toString(),
            kind: 'link',
            edge,
          })
        },
        unlink: async (src, edge, dst) => {
          const s = parseURI(src)
          checkNS(s)
          await txDrv.unlink(s, edge, parseURI(dst))
          pendingChanges.push({
            schemaKey: schemaCacheKey(s.ns, s.schema),
            recordURI: s.toString(),
            kind: 'unlink',
            edge,
          })
        },
        neighbors: (src, edge, opts) => {
          const s = parseURI(src)
          checkNS(s)
          return txDrv.neighbors(s, edge, opts)
        },
        backlinks: (dst, edge, opts) => txDrv.backlinks(parseURI(dst), edge, opts),
        walk: (src, edge, opts) => this.walk(src, edge, opts),
      }
      await fn(txSession)
    })

    // Refresh touched schemas in cache after tx commits.
    const touchedSchemas = new Set(pendingChanges.map((c) => c.schemaKey))
    for (const sk of touchedSchemas) {
      const [sNS, sName] = sk.split('/') as [string, string]
      if (this.cache.schemas.has(sk)) {
        const page = await this.driver.listRecords(newURI(sNS, sName))
        const table = new Map<string, XDBRecord>()
        for (const r of page.items) table.set(r.uri.id, r)
        this.cache.records.set(sk, table)
      }
    }
    this.notify(pendingChanges)
  }

  watch(scope: string, cb: (e: WatchEvent) => void, opts?: WatchOptions): Unsubscribe {
    const parsed = scope ? parseURI(scope) : null
    if (this.driver.watch) {
      return this.driver.watch(parsed, opts, cb)
    }
    const sub = { scope: parsed, cb }
    this.watchSubs.add(sub)
    return () => {
      this.watchSubs.delete(sub)
    }
  }

  async close(): Promise<void> {
    if (this.unsubDriverWatch) {
      this.unsubDriverWatch()
      this.unsubDriverWatch = null
    }
    this.listeners.clear()
    this.watchSubs.clear()
    await this.driver.close()
  }

  // ---- Batched Expand helpers ----

  private validateExpandEdges(schema: SchemaDef, expand: string[]): void {
    if (schema.mode === 'kv') {
      throw invalidArgument(`cannot expand edges on kv schema "${schema.name}"`)
    }
    for (const edgeName of expand) {
      const eDef = schema.edges[edgeName]
      if (!eDef || (eDef.cardinality ?? 'many') !== 'single') {
        throw invalidArgument(`"${edgeName}" is not a single edge on schema "${schema.name}"`)
      }
    }
  }

  private expandRecords(recs: readonly XDBRecord[], expand: string[]): Promise<XDBRecord[]> {
    return this.expandRecordsWithDriver(this.driver, recs, expand)
  }

  private async expandRecordsWithDriver(
    drv: Driver,
    recs: readonly XDBRecord[],
    expand: string[],
  ): Promise<XDBRecord[]> {
    const schemas = new Map<string, SchemaDef>()
    const targetURIs = new Map<string, URI>()

    for (const rec of recs) {
      const sk = schemaCacheKey(rec.uri.ns, rec.uri.schema)
      let s = schemas.get(sk)
      if (!s) {
        const fetched = await drv.getSchema(rec.uri.ns, rec.uri.schema)
        if (!fetched) continue
        this.validateExpandEdges(fetched, expand)
        schemas.set(sk, fetched)
        s = fetched
      }
      for (const edgeName of expand) {
        const eDef = s.edges[edgeName]
        if (!eDef) continue
        const targetID = rec.attrs[edgeName]
        if (typeof targetID === 'string') {
          const tu = newURI(rec.uri.ns, eDef.target, targetID)
          targetURIs.set(tu.toString(), tu)
        }
      }
    }

    if (targetURIs.size === 0) return [...recs]

    const targetList = [...targetURIs.values()]
    const fetchedTargets = drv.getRecords
      ? await drv.getRecords(targetList)
      : new Map(
          (
            await Promise.all(targetList.map(async (u) => [u.toString(), await drv.getRecord(u)] as const))
          ).filter((e): e is [string, XDBRecord] => e[1] !== null),
        )

    return recs.map((rec) => {
      const s = schemas.get(schemaCacheKey(rec.uri.ns, rec.uri.schema))
      if (!s) return rec
      const nextAttrs: Record<string, unknown> = { ...rec.attrs }
      let changed = false
      for (const edgeName of expand) {
        const eDef = s.edges[edgeName]
        if (!eDef) continue
        const targetID = rec.attrs[edgeName]
        if (typeof targetID !== 'string') continue
        const tu = newURI(rec.uri.ns, eDef.target, targetID).toString()
        const targetRec = fetchedTargets.get(tu)
        if (targetRec) {
          nextAttrs[edgeName] = { id: targetRec.uri.id, ...targetRec.attrs }
          changed = true
        }
      }
      return changed
        ? newRecord(rec.uri, nextAttrs, { version: rec.version, updated: rec.updated })
        : rec
    })
  }
}

function matchesScope(target: URI, scope: URI): boolean {
  if (target.ns !== scope.ns) return false
  if (scope.schema && target.schema !== scope.schema) return false
  if (scope.id && target.id !== scope.id) return false
  return true
}
