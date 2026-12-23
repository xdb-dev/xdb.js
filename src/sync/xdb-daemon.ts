/**
 * Default XDB HTTP + SSE daemon SyncAdapter.
 * Connects to an `xdb` HTTP daemon serving:
 *   - GET  /v1/events?scope=<uri>&since=<cursor>  -> { events: WatchEventWire[], cursor: string }
 *   - POST /v1/events                              -> { accepted: string[], conflicts?: SyncConflict[] }
 *   - GET  /v1/watch?scope=<uri>&since=<cursor>   -> text/event-stream of WatchEventWire JSON lines
 */

import { toWireEvent, type WatchEvent, type WatchEventWire } from '../core/event.js'
import { parseURI } from '../core/uri.js'
import type { SyncAdapter, SyncConflict } from './adapter.js'

export interface XDBDaemonOptions {
  /** Base URL of the xdb daemon, e.g. "http://localhost:7777". */
  url: string
  headers?: Record<string, string>
  fetch?: typeof globalThis.fetch
  eventSource?: new (url: string) => EventSource
}

function fromWireEvent(w: WatchEventWire): WatchEvent {
  return Object.freeze({
    cursor: w.cursor,
    op: w.op,
    uri: parseURI(w.uri),
    ...(w.version !== undefined ? { version: w.version } : {}),
    ...(w.data !== undefined ? { data: w.data } : {}),
    ts: new Date(w.ts),
    origin: 'remote',
  })
}

export function xdbDaemonAdapter(opts: XDBDaemonOptions): SyncAdapter {
  const base = opts.url.replace(/\/+$/, '')
  const fetchFn = opts.fetch ?? globalThis.fetch
  const ES = opts.eventSource ?? (typeof globalThis.EventSource !== 'undefined' ? globalThis.EventSource : undefined)

  return {
    async pull(scope, cursor) {
      const qs = new URLSearchParams()
      if (scope) qs.set('scope', scope)
      if (cursor) qs.set('since', cursor)
      const res = await fetchFn(`${base}/v1/events?${qs.toString()}`, {
        method: 'GET',
        headers: { accept: 'application/json', ...(opts.headers ?? {}) },
      })
      if (!res.ok) {
        throw new Error(`xdb daemon pull failed (${res.status}): ${await res.text()}`)
      }
      const body = (await res.json()) as { events?: WatchEventWire[]; cursor?: string }
      const events = (body.events ?? []).map(fromWireEvent)
      return { events, cursor: body.cursor ?? cursor ?? '' }
    },

    async push(events) {
      const res = await fetchFn(`${base}/v1/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
        body: JSON.stringify({ events: events.map(toWireEvent) }),
      })
      if (!res.ok) {
        throw new Error(`xdb daemon push failed (${res.status}): ${await res.text()}`)
      }
      const body = (await res.json()) as { accepted?: string[]; conflicts?: SyncConflict[] }
      return {
        accepted: body.accepted ?? [],
        ...(body.conflicts ? { conflicts: body.conflicts } : {}),
      }
    },

    subscribe(scope, cursor, onEvents) {
      if (!ES) return () => {}
      const qs = new URLSearchParams()
      if (scope) qs.set('scope', scope)
      if (cursor) qs.set('since', cursor)
      const es = new ES(`${base}/v1/watch?${qs.toString()}`)
      es.onmessage = (msg) => {
        try {
          const wire = JSON.parse(String(msg.data)) as WatchEventWire
          const ev = fromWireEvent(wire)
          onEvents([ev], ev.cursor)
        } catch {
          // ignore malformed keepalive frames
        }
      }
      return () => es.close()
    },
  }
}
