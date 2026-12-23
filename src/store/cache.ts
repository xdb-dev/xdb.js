/**
 * Synchronous in-memory record and edge cache backing optimistic collections,
 * fluent joins, and live queries.
 */

import type { Link } from '../core/types.js'
import type { XDBRecord } from '../core/record.js'
import type { SchemaDef } from '../core/schema.js'
import { newURI, type URI } from '../core/uri.js'
import type { Footprint } from './footprint.js'

export function schemaCacheKey(ns: string, schema: string): string {
  return `${ns}/${schema}`
}

export class RecordCache {
  /** `${ns}/${schema}` -> SchemaDef */
  readonly schemas = new Map<string, SchemaDef>()
  /** `${ns}/${schema}` -> (id -> XDBRecord) */
  readonly records = new Map<string, Map<string, XDBRecord>>()
  /** `${srcURI}\0${edge}\0${dstURI}` -> Link */
  readonly edges = new Map<string, Link>()

  setSchema(ns: string, def: SchemaDef): void {
    const key = schemaCacheKey(ns, def.name)
    this.schemas.set(key, def)
    if (!this.records.has(key)) this.records.set(key, new Map())
  }

  getSchema(ns: string, schema: string): SchemaDef | undefined {
    return this.schemas.get(schemaCacheKey(ns, schema))
  }

  deleteSchema(ns: string, schema: string): void {
    const key = schemaCacheKey(ns, schema)
    this.schemas.delete(key)
    this.records.delete(key)
    for (const [ek, link] of this.edges) {
      if (
        (link.src.ns === ns && link.src.schema === schema) ||
        (link.dst.ns === ns && link.dst.schema === schema)
      ) {
        this.edges.delete(ek)
      }
    }
  }

  setRecord(rec: XDBRecord): void {
    const key = schemaCacheKey(rec.uri.ns, rec.uri.schema)
    let table = this.records.get(key)
    if (!table) {
      table = new Map()
      this.records.set(key, table)
    }
    table.set(rec.uri.id, rec)
  }

  deleteRecord(uri: URI): XDBRecord | undefined {
    const key = schemaCacheKey(uri.ns, uri.schema)
    const table = this.records.get(key)
    const prev = table?.get(uri.id)
    table?.delete(uri.id)
    const targetStr = uri.toString()
    for (const [ek, link] of this.edges) {
      if (link.src.toString() === targetStr || link.dst.toString() === targetStr) {
        this.edges.delete(ek)
      }
    }
    return prev
  }

  getRecord(ns: string, schema: string, id: string, fp?: Footprint): XDBRecord | undefined {
    const key = schemaCacheKey(ns, schema)
    if (fp) fp.recordGet(newURI(ns, schema, id))
    return this.records.get(key)?.get(id)
  }

  listRecords(ns: string, schema: string, fp?: Footprint): XDBRecord[] {
    const key = schemaCacheKey(ns, schema)
    if (fp) fp.recordSchemaScan(key)
    const table = this.records.get(key)
    return table ? [...table.values()] : []
  }

  setLink(link: Link): void {
    this.edges.set(`${link.src.toString()}\0${link.edge}\0${link.dst.toString()}`, link)
  }

  deleteLink(src: URI, edge: string, dst: URI): void {
    this.edges.delete(`${src.toString()}\0${edge}\0${dst.toString()}`)
  }

  neighbors(src: URI, edge: string, fp?: Footprint): Link[] {
    if (fp) fp.recordEdge(schemaCacheKey(src.ns, src.schema), edge)
    const srcStr = src.toString()
    const out: Link[] = []
    for (const link of this.edges.values()) {
      if (link.src.toString() === srcStr && link.edge === edge) out.push(link)
    }
    return out
  }

  /** Expands named single edges inline from cached records. */
  expandRecordSync(rec: XDBRecord, expand: string[], fp?: Footprint): Record<string, unknown> {
    const schema = this.getSchema(rec.uri.ns, rec.uri.schema)
    const out: Record<string, unknown> = {
      _uri: rec.uri.toString(),
      _version: rec.version,
      _updated: rec.updated,
      id: rec.uri.id,
      ...rec.attrs,
    }
    if (!schema || schema.mode !== 'strict') return out
    for (const edgeName of expand) {
      const eDef = schema.edges[edgeName]
      if (!eDef || (eDef.cardinality ?? 'many') !== 'single') continue
      const targetID = rec.attrs[edgeName]
      if (typeof targetID !== 'string') continue
      const targetRec = this.getRecord(rec.uri.ns, eDef.target, targetID, fp)
      if (targetRec) {
        out[edgeName] = { id: targetRec.uri.id, ...targetRec.attrs }
      }
    }
    return out
  }
}
