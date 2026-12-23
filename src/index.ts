/**
 * @xdb-dev/xdb (xdb.js v0.2):
 * Records, strict/kv schemas, graph edges, JSON filters, and Watch underneath —
 * optimistic collections, fluent joins, React live queries, and SyncAdapter on top.
 */

import { query, QueryBuilder } from './builder/query.js'
import { createCollection, type Collection } from './collection/collection.js'
import type { WatchEvent } from './core/event.js'
import type { SchemaDef } from './core/schema.js'
import type { Driver, LiveQuery, Unsubscribe, WatchOptions } from './core/types.js'
import { memory } from './drivers/memory.js'
import { Store, type Session } from './store/store.js'
import { createSyncEngine, type SyncAdapter, type SyncEngine } from './sync/adapter.js'

// ---- core ----
export {
  XDBError,
  isXDBError,
  notFound,
  alreadyExists,
  conflict,
  uniqueViolation,
  invalidArgument,
  invalidURI,
  invalidFilter,
  schemaViolation,
  crossNamespaceTx,
  destructiveMigration,
  unsupported,
  validation,
  unavailable,
} from './core/errors.js'
export type { ErrorCode, ValidationIssue, XDBErrorOptions } from './core/errors.js'
export { parseURI, newURI, formatURI, inScope, isValidName, isValidID } from './core/uri.js'
export type { URI } from './core/uri.js'
export {
  inferKind,
  coerceForKind,
  cloneValue,
  bytesToBase64,
  base64ToBytes,
  encodeWireValue,
  valueEquals,
  compareValues,
  isBytes,
  isDate,
  isPlainObject,
} from './core/value.js'
export type { Kind, ScalarValue, JSONValue, XDBValue } from './core/value.js'
export { defineSchema, validateSchemaDef, sortSchemasParentFirst, isSystemAttr } from './core/schema.js'
export type { SchemaMode, EdgeCardinality, FieldDef, EdgeDef, SchemaDef, DefineSchemaInput } from './core/schema.js'
export { diffSchemas } from './core/migrate.js'
export type { Plan, PlanOp } from './core/migrate.js'
export { newRecord, toWireRecord, fromWireRecord, normalizeForPut, normalizeForPatch } from './core/record.js'
export type { XDBRecord, WireRecord } from './core/record.js'
export {
  parseFilter,
  evalFilter,
  fEq,
  fNe,
  fGt,
  fGte,
  fLt,
  fLte,
  fIn,
  fContains,
  fIContains,
  fStartsWith,
  fEndsWith,
  fIsNull,
  fAnd,
  fOr,
  fNot,
} from './core/filter.js'
export type { FilterOp, FilterClause, FieldCondition, JSONFilter } from './core/filter.js'
export { toWireEvent } from './core/event.js'
export type { EventOp, EventOrigin, WatchEvent, WatchEventWire } from './core/event.js'
export type {
  Unsubscribe,
  Page,
  Link,
  WalkNode,
  GetOptions,
  WriteOptions,
  ListOptions,
  LinkListOptions,
  WalkOptions,
  WatchOptions,
  ApplyOptions,
  Driver,
  LiveQuery,
} from './core/types.js'

// ---- store ----
export { Store } from './store/store.js'
export type { StoreOptions, Session } from './store/store.js'
export { RecordCache, schemaCacheKey } from './store/cache.js'
export { Footprint } from './store/footprint.js'
export type { ChangeDescriptor } from './store/footprint.js'

// ---- builder ----
export { query, QueryBuilder } from './builder/query.js'
export type { QuerySource, JoinKind } from './builder/query.js'
export {
  eq,
  ne,
  gt,
  gte,
  lt,
  lte,
  and,
  or,
  not,
  inArray,
  contains,
  icontains,
  like,
  ilike,
  startsWith,
  endsWith,
  isNull,
  isUndefined,
  length,
  upper,
  lower,
  concat,
  add,
  subtract,
  multiply,
  divide,
  coalesce,
  caseWhen,
  count,
  sum,
  avg,
  min,
  max,
  isFieldRef,
  isExprNode,
  isAggregate,
  evalExpr,
  evalAggregate,
  fieldProxy,
} from './builder/expr.js'
export type { Expr, ExprNode, FieldRef, AggregateNode, RowContext } from './builder/expr.js'

// ---- collections ----
export { createCollection, createCollection as collection } from './collection/collection.js'
export type {
  Collection,
  CollectionOptions,
  CollectionStatus,
  ChangeMessage,
  Transaction,
  MutationHandler,
} from './collection/collection.js'
export { schemaDefFromZod, parseItem } from './collection/schema.js'

// ---- drivers & sync ----
export { memory } from './drivers/memory.js'
export { createSyncEngine, memorySyncAdapter, xdbDaemonAdapter, lwDaemonAdapter } from './sync/index.js'
export type { SyncAdapter, SyncEngine, SyncConflict, XDBDaemonOptions, LWDaemonOptions } from './sync/index.js'

export function createLiveQuery<T = unknown>(
  store: Store,
  build: (q: QueryBuilder) => QueryBuilder,
): LiveQuery<T> {
  return store.live<T>((cache, fp) => build(query()).run(cache, fp) as T[])
}

export interface CreateDBOptions<C extends Record<string, Collection<any>> = Record<string, Collection<any>>> {
  driver?: Driver
  collections?: C
  schemas?: SchemaDef[]
  sync?: {
    adapter: SyncAdapter
    scopes?: string[]
  }
}

export interface DB<C extends Record<string, Collection<any>> = Record<string, Collection<any>>> {
  readonly store: Store
  readonly collections: C
  readonly sync?: SyncEngine
  live<T = unknown>(build: (q: QueryBuilder) => QueryBuilder): LiveQuery<T>
  watch(scope: string, cb: (e: WatchEvent) => void, opts?: WatchOptions): Unsubscribe
  tx(ns: string, fn: (tx: Session) => Promise<void>): Promise<void>
  close(): Promise<void>
}

export async function createDB<C extends Record<string, Collection<any>> = Record<string, Collection<any>>>(
  opts: CreateDBOptions<C> = {},
): Promise<DB<C>> {
  const driver = opts.driver ?? memory()
  const store = await Store.open({ driver, schemas: opts.schemas })
  const collections = (opts.collections ?? {}) as C

  for (const col of Object.values(collections)) {
    await col.bind(store)
  }

  let syncEngine: SyncEngine | undefined
  if (opts.sync) {
    syncEngine = createSyncEngine({
      store,
      adapter: opts.sync.adapter,
      scopes: opts.sync.scopes,
    })
    await syncEngine.start()
  }

  return {
    store,
    collections,
    ...(syncEngine ? { sync: syncEngine } : {}),
    live: (build) => createLiveQuery(store, build),
    watch: (scope, cb, wOpts) => store.watch(scope, cb, wOpts),
    tx: (ns, fn) => store.tx(ns, fn),
    async close() {
      syncEngine?.stop()
      await store.close()
    },
  }
}
