/**
 * Immutable Watch events matching Go xdb v0.2.
 */

import type { URI } from './uri.js'

export type EventOp = 'put' | 'patch' | 'delete' | 'link' | 'unlink'
export type EventOrigin = 'local' | 'remote'

export interface WatchEvent {
  readonly cursor: string
  readonly op: EventOp
  readonly uri: URI
  readonly version?: number
  readonly data?: Record<string, unknown>
  readonly ts: Date
  readonly origin?: EventOrigin
}

export interface WatchEventWire {
  cursor: string
  op: EventOp
  uri: string
  version?: number
  data?: Record<string, unknown>
  ts: string
}

export function toWireEvent(e: WatchEvent): WatchEventWire {
  return {
    cursor: e.cursor,
    op: e.op,
    uri: e.uri.toString(),
    ...(e.version ? { version: e.version } : {}),
    ...(e.data ? { data: e.data } : {}),
    ts: e.ts.toISOString(),
  }
}
