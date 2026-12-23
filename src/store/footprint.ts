/**
 * Fine-grained reactivity footprint (borrowed from DatalogJS):
 * tracks which schemas, specific records, specific `(schema, field)` pairs,
 * and `(schema, edge)` relationships a live query read.
 *
 * When a mutation changes only `post.views`, a live query that only read
 * `post.title` and `post.author` is NOT invalidated.
 */

import type { URI } from '../core/uri.js'

export interface ChangeDescriptor {
  readonly schemaKey: string // `${ns}/${schema}`
  readonly recordURI: string
  readonly kind: 'insert' | 'update' | 'delete' | 'link' | 'unlink' | 'schema'
  /** Changed field names (for `update`). Empty/undefined means whole record changed. */
  readonly changedFields?: ReadonlySet<string>
  /** Edge name (for `link`/`unlink`). */
  readonly edge?: string
}

export class Footprint {
  /** Schemas whose membership (insert/delete) was scanned. */
  readonly schemas = new Set<string>()
  /** Specific record URIs read directly. */
  readonly records = new Set<string>()
  /** Specific `${ns}/${schema}#${field}` pairs read. */
  readonly fields = new Map<string, Set<string>>()
  /** Specific `${ns}/${schema}` -> set of edge names traversed. */
  readonly edges = new Map<string, Set<string>>()
  /** True if a query read all attributes of a schema (e.g. SELECT *). */
  readonly wildcardSchemas = new Set<string>()

  recordSchemaScan(schemaKey: string): void {
    this.schemas.add(schemaKey)
  }

  recordGet(uri: URI | string): void {
    this.records.add(typeof uri === 'string' ? uri : uri.toString())
  }

  recordField(schemaKey: string, field: string): void {
    let set = this.fields.get(schemaKey)
    if (!set) {
      set = new Set()
      this.fields.set(schemaKey, set)
    }
    set.add(field)
  }

  recordAllFields(schemaKey: string): void {
    this.schemas.add(schemaKey)
    this.wildcardSchemas.add(schemaKey)
  }

  recordEdge(schemaKey: string, edge: string): void {
    let set = this.edges.get(schemaKey)
    if (!set) {
      set = new Set()
      this.edges.set(schemaKey, set)
    }
    set.add(edge)
  }

  /** Reports whether any change in `changes` could affect this footprint. */
  matches(changes: readonly ChangeDescriptor[]): boolean {
    for (const c of changes) {
      if (c.kind === 'schema') {
        if (this.schemas.has(c.schemaKey) || this.fields.has(c.schemaKey) || this.edges.has(c.schemaKey)) {
          return true
        }
        continue
      }
      if (c.kind === 'link' || c.kind === 'unlink') {
        if (c.edge && this.edges.get(c.schemaKey)?.has(c.edge)) return true
        continue
      }
      if (c.kind === 'insert' || c.kind === 'delete') {
        if (this.schemas.has(c.schemaKey) || this.records.has(c.recordURI)) return true
        continue
      }
      // `update`: only invalidate if the record/schema was read AND either
      // wildcard fields were read or one of the changed fields was read.
      const touched = this.schemas.has(c.schemaKey) || this.records.has(c.recordURI)
      if (!touched) continue
      if (this.wildcardSchemas.has(c.schemaKey) || !c.changedFields || c.changedFields.size === 0) {
        return true
      }
      const watchedFields = this.fields.get(c.schemaKey)
      if (!watchedFields || watchedFields.size === 0) return true
      for (const f of c.changedFields) {
        if (watchedFields.has(f)) return true
      }
    }
    return false
  }
}
