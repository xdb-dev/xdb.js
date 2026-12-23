/**
 * Shared Store, Graph, Pagination, LiveQuery, and Driver contract types.
 * Mirrors Go xdb v0.2 Driver + optional capability interfaces.
 */

import type { WatchEvent } from './event.js'
import type { FilterClause, JSONFilter } from './filter.js'
import type { Plan } from './migrate.js'
import type { XDBRecord } from './record.js'
import type { SchemaDef } from './schema.js'
import type { URI } from './uri.js'
import type { XDBValue } from './value.js'

export type Unsubscribe = () => void

export interface Page<T> {
  readonly items: readonly T[]
  readonly total: number
  readonly nextOffset: number
}

export interface Link {
  readonly src: URI
  readonly edge: string
  readonly dst: URI
  readonly props?: Readonly<Record<string, XDBValue>>
  readonly updated: Date
  readonly record?: XDBRecord
}

export interface WalkNode {
  readonly uri: URI
  readonly depth: number
}

export interface GetOptions {
  expand?: string[]
}

export interface WriteOptions {
  ifVersion?: number
}

export interface ListOptions {
  filter?: string | JSONFilter | FilterClause
  orderBy?: string[]
  expand?: string[]
  limit?: number
  offset?: number
}

export interface LinkListOptions {
  filter?: string | JSONFilter | FilterClause
  orderBy?: string[]
  includeRecords?: boolean
  limit?: number
  offset?: number
}

export interface WalkOptions {
  maxDepth?: number
}

export interface WatchOptions {
  since?: string
}

export interface ApplyOptions {
  dryRun?: boolean
  allowDestructive?: boolean
}

/** Required storage-neutral driver contract (mirrors Go xdb.Driver). */
export interface Driver {
  listNamespaces(): Promise<string[]>
  defineSchema(ns: string, def: SchemaDef): Promise<void>
  getSchema(ns: string, name: string): Promise<SchemaDef | null>
  listSchemas(ns: string): Promise<SchemaDef[]>
  deleteSchema(ns: string, name: string): Promise<void>

  getRecord(uri: URI): Promise<XDBRecord | null>
  getField(uri: URI): Promise<XDBValue | null>
  listRecords(uri: URI, opts?: ListOptions): Promise<Page<XDBRecord>>
  putRecord(rec: XDBRecord, opts?: WriteOptions): Promise<XDBRecord>
  patchRecord(rec: XDBRecord, opts?: WriteOptions): Promise<XDBRecord>
  deleteRecord(uri: URI, opts?: WriteOptions): Promise<void>
  deleteField(uri: URI, opts?: WriteOptions): Promise<void>

  link(src: URI, edge: string, dst: URI, props?: Record<string, XDBValue>): Promise<void>
  unlink(src: URI, edge: string, dst: URI): Promise<void>
  neighbors(src: URI, edge: string, opts?: LinkListOptions): Promise<Page<Link>>
  backlinks(dst: URI, edge: string, opts?: LinkListOptions): Promise<Page<Link>>

  close(): Promise<void>

  // ---- Optional driver capabilities (detected by Store) ----
  tx?(ns: string, fn: (driver: Driver) => Promise<void>): Promise<void>
  walk?(src: URI, edge: string, opts?: WalkOptions): Promise<WalkNode[]>
  planSchemas?(ns: string, desired: SchemaDef[]): Promise<Plan>
  applyPlan?(plan: Plan, opts?: ApplyOptions): Promise<void>
  watch?(scope: URI | null, opts?: WatchOptions, onEvent?: (e: WatchEvent) => void): Unsubscribe
  getRecords?(uris: URI[]): Promise<Map<string, XDBRecord>>
  putRecords?(recs: XDBRecord[]): Promise<XDBRecord[]>
  deleteRecords?(uris: URI[]): Promise<void>
}

export interface LiveQuery<T = unknown> {
  readonly value: T[]
  subscribe(cb: (rows: T[]) => void): Unsubscribe
  dispose(): void
}
