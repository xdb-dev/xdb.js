/**
 * React 19 hook for reactive Datalog queries over `ModeKV` schemas.
 * Kept in its own module so bundlers tree-shake `@xdb-dev/xdb/datalog` out of
 * strict-only apps that do not import `useDatalogQuery`.
 */

import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { unavailable } from '../core/errors.js'
import { liveDatalog, type DatalogQuery } from '../datalog/index.js'
import type { Store } from '../store/store.js'
import { useOptionalStore, type LiveQueryResult } from './useLiveQuery.js'

export function useDatalogQuery<Row = unknown[]>(
  queryOrFactory: DatalogQuery<Row> | (() => DatalogQuery<Row>),
  deps: readonly unknown[] = [],
  storeOverride?: Store,
): LiveQueryResult<Row> {
  const ctxStore = useOptionalStore()
  const store = storeOverride ?? ctxStore
  if (!store) throw unavailable('useDatalogQuery requires <XDBProvider> or a store argument')

  const factoryRef = useRef(queryOrFactory)
  factoryRef.current = queryOrFactory

  const live = useMemo(() => {
    const q = typeof factoryRef.current === 'function' ? factoryRef.current() : factoryRef.current
    return liveDatalog<Row>(store, q)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, ...deps])

  useEffect(() => () => live.dispose(), [live])

  const data = useSyncExternalStore(
    (onStoreChange) => live.subscribe(onStoreChange),
    () => live.value,
    () => live.value,
  )

  return { data }
}
