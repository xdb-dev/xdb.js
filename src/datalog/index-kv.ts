/**
 * Lazy, incremental EAV / AEV / scalar-only VAE triple index for `ModeKV` schemas.
 *
 * `ModeStrict` schemas are ignored completely so structured tables pay zero
 * memory or indexing cost. Attached per `Store` via a `WeakMap` so unused
 * stores pay nothing and garbage-collected stores leak nothing.
 */

import type { XDBRecord } from '../core/record.js'
import { inScope, parseURI, type URI } from '../core/uri.js'
import type { XDBValue } from '../core/value.js'
import { schemaCacheKey } from '../store/cache.js'
import type { ChangeDescriptor } from '../store/footprint.js'
import type { Store } from '../store/store.js'

/** Maximum string byte/char length indexed in `VAE` to prevent blob amplification. */
export const MAX_VAE_STRING_LENGTH = 256

export interface Fact {
  readonly e: string // canonical record URI (`xdb://[ns]/schema/id`)
  readonly a: string // attribute or edge name
  readonly v: XDBValue
  readonly schemaKey: string // `${ns}/${schema}`
  readonly isEdge: boolean
}

/**
 * Encodes a scalar value into a collision-free `VAE` map key, or returns `null`
 * for non-scalars (`json` arrays/objects, `bytes`) and strings over 256 chars.
 */
export function scalarValueKey(v: unknown): string | null {
  if (typeof v === 'string') {
    return v.length <= MAX_VAE_STRING_LENGTH ? `s:${v}` : null
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null
    return `n:${Object.is(v, -0) ? 0 : v}`
  }
  if (typeof v === 'boolean') {
    return v ? 'b:1' : 'b:0'
  }
  if (v instanceof Date) {
    const t = v.getTime()
    return Number.isNaN(t) ? null : `t:${t}`
  }
  return null
}

export class KVTripleIndex {
  /** entityURI -> attr -> Fact[] */
  readonly eav = new Map<string, Map<string, Fact[]>>()
  /** attr -> entityURI -> Fact[] */
  readonly aev = new Map<string, Map<string, Fact[]>>()
  /** scalarKey -> attr -> Set<entityURI> */
  readonly vae = new Map<string, Map<string, Set<string>>>()
  /** schemaKey (`${ns}/${schema}`) -> Set<entityURI> */
  readonly bySchema = new Map<string, Set<string>>()
  /** entityURI -> schemaKey */
  readonly entitySchema = new Map<string, string>()
  /** Known `ModeKV` schemaKeys currently active in the cache. */
  readonly kvSchemas = new Set<string>()

  private readonly store: Store

  constructor(store: Store) {
    this.store = store
    this.rebuildAll()
  }

  /** Total number of indexed facts across all `ModeKV` schemas. */
  get factCount(): number {
    let n = 0
    for (const attrs of this.eav.values()) {
      for (const facts of attrs.values()) n += facts.length
    }
    return n
  }

  isKVSchemaKey(sk: string): boolean {
    const def = this.store.cache.schemas.get(sk)
    return def?.mode === 'kv'
  }

  kvSchemasInScope(scopeURI: URI | null): string[] {
    const out: string[] = []
    for (const sk of this.kvSchemas) {
      if (!scopeURI) {
        out.push(sk)
        continue
      }
      const slash = sk.indexOf('/')
      const ns = sk.slice(0, slash)
      const schema = sk.slice(slash + 1)
      if (ns !== scopeURI.ns) continue
      if (scopeURI.schema && schema !== scopeURI.schema) continue
      out.push(sk)
    }
    return out
  }

  /** Full initial scan of `ModeKV` schemas currently hydrated in `store.cache`. */
  rebuildAll(): void {
    this.eav.clear()
    this.aev.clear()
    this.vae.clear()
    this.bySchema.clear()
    this.entitySchema.clear()
    this.kvSchemas.clear()

    for (const [sk, def] of this.store.cache.schemas) {
      if (def.mode !== 'kv') continue
      this.kvSchemas.add(sk)
      this.syncSchema(sk)
    }
  }

  /** Incrementally applies `Store.onChange` descriptors for `ModeKV` schemas only. */
  applyChanges(changes: readonly ChangeDescriptor[]): boolean {
    let touchedKV = false
    for (const c of changes) {
      const isCurrentlyKV = this.isKVSchemaKey(c.schemaKey)
      const wasIndexedKV = this.kvSchemas.has(c.schemaKey)

      if (!isCurrentlyKV && !wasIndexedKV) {
        // ModeStrict table — ignore completely.
        continue
      }
      touchedKV = true

      if (c.kind === 'schema') {
        if (isCurrentlyKV) {
          this.kvSchemas.add(c.schemaKey)
          this.syncSchema(c.schemaKey)
        } else {
          this.evictSchema(c.schemaKey)
        }
        continue
      }

      if (!isCurrentlyKV) {
        this.evictSchema(c.schemaKey)
        continue
      }

      this.kvSchemas.add(c.schemaKey)

      if (c.kind === 'delete') {
        this.evictEntity(c.recordURI)
        continue
      }

      if (c.kind === 'insert' || c.kind === 'update' || c.kind === 'link' || c.kind === 'unlink') {
        const u = parseURI(c.recordURI)
        const rec = this.store.cache.getRecord(u.ns, u.schema, u.id)
        if (rec) {
          this.indexEntity(c.schemaKey, rec)
        } else {
          this.evictEntity(c.recordURI)
        }
      }
    }
    return touchedKV
  }

  private syncSchema(sk: string): void {
    this.evictSchemaEntitiesOnly(sk)
    const table = this.store.cache.records.get(sk)
    if (!table) return
    for (const rec of table.values()) {
      this.indexEntity(sk, rec)
    }
  }

  private evictSchema(sk: string): void {
    this.kvSchemas.delete(sk)
    this.evictSchemaEntitiesOnly(sk)
    this.bySchema.delete(sk)
  }

  private evictSchemaEntitiesOnly(sk: string): void {
    const entities = this.bySchema.get(sk)
    if (!entities) return
    for (const e of [...entities]) {
      this.evictEntity(e)
    }
  }

  private evictEntity(entityURI: string): void {
    const attrMap = this.eav.get(entityURI)
    if (attrMap) {
      for (const [attr, facts] of attrMap) {
        const aevEntities = this.aev.get(attr)
        if (aevEntities) {
          aevEntities.delete(entityURI)
          if (aevEntities.size === 0) this.aev.delete(attr)
        }
        for (const f of facts) {
          const vk = scalarValueKey(f.v)
          if (vk !== null) {
            const vaeAttrs = this.vae.get(vk)
            const vaeSet = vaeAttrs?.get(attr)
            if (vaeSet) {
              vaeSet.delete(entityURI)
              if (vaeSet.size === 0) vaeAttrs!.delete(attr)
              if (vaeAttrs!.size === 0) this.vae.delete(vk)
            }
          }
        }
      }
      this.eav.delete(entityURI)
    }
    const sk = this.entitySchema.get(entityURI)
    if (sk) {
      this.entitySchema.delete(entityURI)
      const set = this.bySchema.get(sk)
      if (set) {
        set.delete(entityURI)
        if (set.size === 0) this.bySchema.delete(sk)
      }
    }
  }

  private indexEntity(sk: string, rec: XDBRecord): void {
    const entityURI = rec.uri.toString()
    this.evictEntity(entityURI)

    const factsToAdd: Fact[] = []
    for (const [attr, val] of Object.entries(rec.attrs)) {
      if (val === undefined || val === null) continue
      factsToAdd.push(Object.freeze({ e: entityURI, a: attr, v: val, schemaKey: sk, isEdge: false }))
    }

    // Index outgoing `many` / `*` edges from this KV entity as `[srcURI, edge, dstURI]`.
    for (const link of this.store.cache.edges.values()) {
      if (link.src.toString() === entityURI) {
        factsToAdd.push(
          Object.freeze({
            e: entityURI,
            a: link.edge,
            v: link.dst.toString(),
            schemaKey: sk,
            isEdge: true,
          }),
        )
      }
    }

    this.entitySchema.set(entityURI, sk)
    let schemaSet = this.bySchema.get(sk)
    if (!schemaSet) {
      schemaSet = new Set()
      this.bySchema.set(sk, schemaSet)
    }
    schemaSet.add(entityURI)

    if (factsToAdd.length === 0) return

    const entityMap = new Map<string, Fact[]>()
    this.eav.set(entityURI, entityMap)

    for (const fact of factsToAdd) {
      let list = entityMap.get(fact.a)
      if (!list) {
        list = []
        entityMap.set(fact.a, list)
      }
      list.push(fact)

      let aevEntities = this.aev.get(fact.a)
      if (!aevEntities) {
        aevEntities = new Map()
        this.aev.set(fact.a, aevEntities)
      }
      let aevList = aevEntities.get(entityURI)
      if (!aevList) {
        aevList = []
        aevEntities.set(entityURI, aevList)
      }
      aevList.push(fact)

      const vk = scalarValueKey(fact.v)
      if (vk !== null) {
        let vaeAttrs = this.vae.get(vk)
        if (!vaeAttrs) {
          vaeAttrs = new Map()
          this.vae.set(vk, vaeAttrs)
        }
        let vaeSet = vaeAttrs.get(fact.a)
        if (!vaeSet) {
          vaeSet = new Set()
          vaeAttrs.set(fact.a, vaeSet)
        }
        vaeSet.add(entityURI)
      }
    }
  }

  entityMatchesScope(entityURI: string, scope: URI | null): boolean {
    if (!scope) return true
    return inScope(entityURI, scope)
  }
}

const attachedIndexes = new WeakMap<Store, KVTripleIndex>()

/**
 * Lazily attaches (or retrieves) the `KVTripleIndex` for `store`.
 * Subsequent mutations on `ModeKV` schemas update the index incrementally.
 */
export function attachKVIndex(store: Store): KVTripleIndex {
  let idx = attachedIndexes.get(store)
  if (!idx) {
    idx = new KVTripleIndex(store)
    attachedIndexes.set(store, idx)
    store.onChange((changes) => {
      idx!.applyChanges(changes)
    })
  }
  return idx
}
