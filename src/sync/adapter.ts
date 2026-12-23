/**
 * Transport-agnostic SyncAdapter and SyncEngine over XDB v0.2 Watch events.
 */

import type { WatchEvent } from '../core/event.js'
import type { Unsubscribe } from '../core/types.js'
import type { Store } from '../store/store.js'

export interface SyncConflict {
  readonly uri: string
  readonly expectedVersion?: number
  readonly actualVersion?: number
  readonly message: string
}

export interface PullResult {
  readonly events: readonly WatchEvent[]
  readonly cursor: string
}

export interface PushResult {
  readonly accepted: readonly string[]
  readonly conflicts?: readonly SyncConflict[]
}

export interface SyncAdapter {
  pull(scope: string, cursor: string | null): Promise<PullResult>
  push(events: readonly WatchEvent[]): Promise<PushResult>
  subscribe?(
    scope: string,
    cursor: string | null,
    onEvents: (events: readonly WatchEvent[], cursor: string) => void,
  ): Unsubscribe
}

export interface SyncEngineOptions {
  store: Store
  adapter: SyncAdapter
  scopes?: string[]
  onConflict?: (conflicts: readonly SyncConflict[]) => void
  onError?: (err: unknown) => void
}

export interface SyncEngine {
  readonly cursors: ReadonlyMap<string, string>
  start(): Promise<void>
  syncNow(): Promise<void>
  stop(): void
}

export function createSyncEngine(opts: SyncEngineOptions): SyncEngine {
  const scopes = opts.scopes && opts.scopes.length > 0 ? opts.scopes : ['']
  const cursors = new Map<string, string>()
  const unsubs: Unsubscribe[] = []
  let applyingRemote = false
  let started = false

  async function applyRemoteBatch(scope: string, events: readonly WatchEvent[], cursor: string) {
    applyingRemote = true
    try {
      for (const ev of events) {
        await opts.store.applyRemoteEvent({ ...ev, origin: 'remote' })
      }
      if (cursor) cursors.set(scope, cursor)
    } finally {
      applyingRemote = false
    }
  }

  async function pullScope(scope: string) {
    const res = await opts.adapter.pull(scope, cursors.get(scope) ?? null)
    await applyRemoteBatch(scope, res.events, res.cursor)
  }

  return {
    get cursors() {
      return cursors
    },

    async start() {
      if (started) return
      started = true

      // 1. Initial pull for each scope.
      for (const scope of scopes) {
        await pullScope(scope)
      }

      // 2. Subscribe to remote push channels (SSE / WebSocket / BroadcastChannel).
      if (opts.adapter.subscribe) {
        for (const scope of scopes) {
          const unsub = opts.adapter.subscribe(scope, cursors.get(scope) ?? null, (events, cursor) => {
            void applyRemoteBatch(scope, events, cursor).catch((err) => opts.onError?.(err))
          })
          unsubs.push(unsub)
        }
      }

      // 3. Watch local mutations and push them to the adapter (skipping remote echoes).
      for (const scope of scopes) {
        const unsub = opts.store.watch(scope, (ev) => {
          if (applyingRemote || ev.origin === 'remote') return
          void opts.adapter
            .push([ev])
            .then((res) => {
              if (res.conflicts && res.conflicts.length > 0) {
                opts.onConflict?.(res.conflicts)
              }
            })
            .catch((err) => opts.onError?.(err))
        })
        unsubs.push(unsub)
      }
    },

    async syncNow() {
      for (const scope of scopes) {
        await pullScope(scope)
      }
    },

    stop() {
      started = false
      while (unsubs.length > 0) {
        unsubs.pop()!()
      }
    },
  }
}

/** In-memory SyncAdapter useful for tests and multi-store local replication. */
export function memorySyncAdapter(): SyncAdapter & {
  readonly log: WatchEvent[]
  injectRemote(ev: WatchEvent): void
} {
  const log: WatchEvent[] = []
  const subscribers = new Set<(events: readonly WatchEvent[], cursor: string) => void>()

  return {
    log,
    injectRemote(ev: WatchEvent) {
      const next: WatchEvent = { ...ev, cursor: String(log.length + 1), origin: 'remote' }
      log.push(next)
      for (const cb of subscribers) cb([next], next.cursor)
    },
    async pull(_scope, cursor) {
      const since = cursor ? Number(cursor) : 0
      const events = log.filter((e) => Number(e.cursor) > since)
      const nextCursor = log.length > 0 ? log[log.length - 1]!.cursor : cursor ?? '0'
      return { events, cursor: nextCursor }
    },
    async push(events) {
      const accepted: string[] = []
      for (const ev of events) {
        const next: WatchEvent = { ...ev, cursor: String(log.length + 1) }
        log.push(next)
        accepted.push(ev.cursor)
      }
      return { accepted }
    },
    subscribe(_scope, _cursor, onEvents) {
      subscribers.add(onEvents)
      return () => {
        subscribers.delete(onEvents)
      }
    },
  }
}
