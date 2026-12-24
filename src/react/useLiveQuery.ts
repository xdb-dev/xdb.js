/**
 * React 19 bindings for XDB.js (`@xdb-dev/xdb/react`).
 * Built on `useSyncExternalStore` over Store.live() with field-level Footprint tracking.
 */

import { createContext, createElement, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { query, type QueryBuilder } from '../builder/query.js'
import type { WatchEvent } from '../core/event.js'
import { unavailable } from '../core/errors.js'
import { parseURI } from '../core/uri.js'
import type { Store } from '../store/store.js'

const XDBContext = createContext<Store | null>(null)

export interface XDBProviderProps {
  store: Store
  children?: ReactNode
}

export function XDBProvider({ store, children }: XDBProviderProps) {
  return createElement(XDBContext.Provider, { value: store }, children)
}

export function useOptionalStore(): Store | null {
  return useContext(XDBContext)
}

export function useStore(): Store {
  const s = useContext(XDBContext)
  if (!s) throw unavailable('useStore must be called inside <XDBProvider store={db.store}>')
  return s
}

export interface LiveQueryResult<T> {
  readonly data: T[]
}

export function useLiveQuery<T = unknown>(
  build: (q: QueryBuilder) => QueryBuilder,
  deps: readonly unknown[] = [],
  storeOverride?: Store,
): LiveQueryResult<T> {
  const ctxStore = useContext(XDBContext)
  const store = storeOverride ?? ctxStore
  if (!store) throw unavailable('useLiveQuery requires <XDBProvider> or a store argument')

  const buildRef = useRef(build)
  buildRef.current = build

  const live = useMemo(
    () => store.live<T>((cache, fp) => buildRef.current(query()).run(cache, fp) as T[]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, ...deps],
  )

  useEffect(() => () => live.dispose(), [live])

  const data = useSyncExternalStore(
    (onStoreChange) => live.subscribe(onStoreChange),
    () => live.value,
    () => live.value,
  )

  return { data }
}

export function useRecord<T = Record<string, unknown>>(
  uri: string | null | undefined,
  opts?: { expand?: string[]; store?: Store },
): T | undefined {
  const ctxStore = useContext(XDBContext)
  const store = opts?.store ?? ctxStore
  if (!store) throw unavailable('useRecord requires <XDBProvider> or opts.store')

  const expandKey = opts?.expand?.join(',') ?? ''

  const live = useMemo(() => {
    if (!uri) return null
    const parsed = parseURI(uri)
    const expand = expandKey ? expandKey.split(',') : []
    return store.live<T>((cache, fp) => {
      const rec = cache.getRecord(parsed.ns, parsed.schema, parsed.id, fp)
      if (!rec) return []
      if (expand.length > 0) return [cache.expandRecordSync(rec, expand, fp) as T]
      return [
        {
          ...rec.attrs,
          id: rec.uri.id,
          _uri: rec.uri.toString(),
          _version: rec.version,
          _updated: rec.updated,
        } as T,
      ]
    })
  }, [store, uri, expandKey])

  useEffect(() => () => live?.dispose(), [live])

  const rows = useSyncExternalStore(
    (onStoreChange) => (live ? live.subscribe(onStoreChange) : () => {}),
    () => (live ? live.value : []),
    () => (live ? live.value : []),
  )

  return rows[0]
}

export function useWatch(
  scope: string,
  onEvent: (e: WatchEvent) => void,
  storeOverride?: Store,
): void {
  const ctxStore = useContext(XDBContext)
  const store = storeOverride ?? ctxStore
  if (!store) throw unavailable('useWatch requires <XDBProvider> or a store argument')

  const cbRef = useRef(onEvent)
  cbRef.current = onEvent

  useEffect(() => {
    return store.watch(scope, (ev) => cbRef.current(ev))
  }, [store, scope])
}
