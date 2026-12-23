/**
 * Custom LittleWork daemon SyncAdapter (`lwDaemonAdapter`).
 * Bridges XDB v0.2 (`xdb://<ns>/<table>/<id>`) to LittleWork's daemon RPC
 * (`records.list`, `records.batch`) and `/api/sync` SSE stream
 * (`lw://db/<ns>/<table>/<id>`).
 */

import type { EventOp, WatchEvent } from '../core/event.js'
import { parseURI, type URI } from '../core/uri.js'
import type { SyncAdapter } from './adapter.js'

export interface LWDaemonOptions {
  /** Base URL of the LittleWork daemon (e.g. "http://localhost:8080") when using HTTP fetch. */
  url?: string
  /** Optional custom JSON-RPC caller (e.g. LittleWork web app's `rpc(method, params)`). */
  rpc?: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>
  headers?: Record<string, string>
  fetch?: typeof globalThis.fetch
  eventSource?: new (url: string) => EventSource
}

export function xdbURIToLW(uri: URI | string): string {
  const u = typeof uri === 'string' ? parseURI(uri) : uri
  const ns = u.ns || 'main'
  let out = `lw://db/${ns}`
  if (u.schema) {
    out += `/${u.schema}`
    if (u.id) out += `/${u.id}`
  }
  return out
}

export function lwURIToXDB(lwURI: string): URI {
  if (!lwURI.startsWith('lw://db/')) {
    return parseURI(lwURI)
  }
  const rest = lwURI.slice('lw://db/'.length)
  return parseURI(`xdb://${rest}`)
}

export function lwDaemonAdapter(opts: LWDaemonOptions): SyncAdapter {
  const base = opts.url?.replace(/\/+$/, '') ?? ''
  const fetchFn = opts.fetch ?? globalThis.fetch
  const ES = opts.eventSource ?? (typeof globalThis.EventSource !== 'undefined' ? globalThis.EventSource : undefined)

  async function callRPC<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    if (opts.rpc) return opts.rpc<T>(method, params)
    const res = await fetchFn(`${base}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    if (!res.ok) {
      throw new Error(`lw daemon RPC "${method}" failed (${res.status})`)
    }
    const body = (await res.json()) as { result?: T; error?: { message?: string } }
    if (body.error) throw new Error(body.error.message ?? `lw daemon RPC "${method}" error`)
    return body.result as T
  }

  return {
    async pull(scope, cursor) {
      const lwScope = scope ? xdbURIToLW(scope) : 'lw://db/main'
      const res = await callRPC<{ items?: Array<Record<string, unknown>> }>('records.list', {
        uri: lwScope,
        limit: 1000,
      })
      const items = res?.items ?? []
      const now = new Date()
      const events: WatchEvent[] = items
        .filter((item) => typeof item._uri === 'string')
        .map((item, idx) => ({
          cursor: String(idx + 1),
          op: 'put' as EventOp,
          uri: lwURIToXDB(String(item._uri)),
          version: typeof item._version === 'number' ? item._version : 1,
          data: item,
          ts: typeof item._updated === 'string' ? new Date(item._updated) : now,
          origin: 'remote',
        }))
      return { events, cursor: cursor ?? String(events.length) }
    },

    async push(events) {
      if (events.length === 0) return { accepted: [] }
      const ops: Array<Record<string, unknown>> = []
      for (const ev of events) {
        if (ev.op === 'put') {
          ops.push({ op: 'create', uri: xdbURIToLW(ev.uri), data: ev.data ?? {} })
        } else if (ev.op === 'patch') {
          ops.push({ op: 'update', uri: xdbURIToLW(ev.uri), data: ev.data ?? {} })
        } else if (ev.op === 'delete') {
          ops.push({ op: 'delete', uri: xdbURIToLW(ev.uri) })
        } else if (ev.op === 'link' && ev.data?.edge && ev.data?.dst) {
          ops.push({
            op: 'link',
            src: xdbURIToLW(ev.uri),
            edge: String(ev.data.edge),
            dst: xdbURIToLW(String(ev.data.dst)),
            ...(ev.data.props ? { props: ev.data.props } : {}),
          })
        } else if (ev.op === 'unlink' && ev.data?.edge && ev.data?.dst) {
          ops.push({
            op: 'unlink',
            src: xdbURIToLW(ev.uri),
            edge: String(ev.data.edge),
            dst: xdbURIToLW(String(ev.data.dst)),
          })
        }
      }
      if (ops.length > 0) {
        await callRPC('records.batch', { ops })
      }
      return { accepted: events.map((e) => e.cursor) }
    },

    subscribe(scope, _cursor, onEvents) {
      if (!ES || !base) return () => {}
      const es = new ES(`${base}/api/sync`)
      es.onmessage = (msg) => {
        try {
          const payload = JSON.parse(String(msg.data)) as {
            type?: string
            data?: Record<string, unknown>
            seq?: number | string
          }
          const lwURI = typeof payload.data?._uri === 'string' ? payload.data._uri : ''
          if (!lwURI.startsWith('lw://db/')) return
          const xdbURI = lwURIToXDB(lwURI)
          if (scope) {
            const s = parseURI(scope)
            if (xdbURI.ns !== s.ns || (s.schema && xdbURI.schema !== s.schema)) return
          }
          const op: EventOp =
            payload.type === 'record.deleted'
              ? 'delete'
              : payload.type === 'record.updated'
                ? 'patch'
                : 'put'
          const cursor = String(payload.seq ?? Date.now())
          const ev: WatchEvent = Object.freeze({
            cursor,
            op,
            uri: xdbURI,
            version: typeof payload.data?._version === 'number' ? payload.data._version : undefined,
            data: payload.data,
            ts: new Date(),
            origin: 'remote',
          })
          onEvents([ev], cursor)
        } catch {
          // ignore unrelated sync events
        }
      }
      return () => es.close()
    },
  }
}
