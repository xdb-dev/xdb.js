import { describe, expect, it, vi } from 'vitest'
import { defineSchema } from '../core/schema.js'
import { parseURI } from '../core/uri.js'
import { memory } from '../drivers/memory.js'
import { Store } from '../store/store.js'
import {
  createSyncEngine,
  lwDaemonAdapter,
  lwURIToXDB,
  memorySyncAdapter,
  xdbDaemonAdapter,
  xdbURIToLW,
} from './index.js'

describe('SyncEngine, xdbDaemonAdapter (default), and lwDaemonAdapter (custom)', () => {
  const postsSchema = defineSchema({
    name: 'posts',
    ns: 'app',
    fields: { title: { type: 'string', required: true } },
  })

  it('syncs local mutations out and remote Watch events in without echo loops', async () => {
    const store = await Store.open({ driver: memory(), schemas: [postsSchema] })
    const adapter = memorySyncAdapter()
    const sync = createSyncEngine({ store, adapter, scopes: ['xdb://app'] })
    await sync.start()

    // Local write pushes once to adapter.
    await store.put({ uri: 'xdb://app/posts/p-1', attrs: { title: 'Local' } })
    await new Promise((r) => setTimeout(r, 10))
    expect(adapter.log).toHaveLength(1)
    expect(adapter.log[0]!.uri.toString()).toBe('xdb://app/posts/p-1')

    // Remote event arrives, applies to store, and does NOT echo back to adapter.
    adapter.injectRemote({
      cursor: '2',
      op: 'put',
      uri: parseURI('xdb://app/posts/p-2'),
      version: 1,
      data: { title: 'From Server' },
      ts: new Date(),
    })
    await new Promise((r) => setTimeout(r, 10))
    expect((await store.get('xdb://app/posts/p-2')).attrs.title).toBe('From Server')
    expect(adapter.log).toHaveLength(2) // no echo!

    sync.stop()
    await store.close()
  })

  it('speaks HTTP/SSE to the default xdb daemon via xdbDaemonAdapter', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url)
      if (init?.method === 'GET' && u.includes('/v1/events')) {
        return new Response(
          JSON.stringify({
            cursor: '5',
            events: [
              {
                cursor: '5',
                op: 'put',
                uri: 'xdb://app/posts/p-9',
                version: 1,
                data: { title: 'From xdb daemon' },
                ts: '2026-12-23T12:00:00.000Z',
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ accepted: ['1'] }), { status: 200 })
    })

    const adapter = xdbDaemonAdapter({
      url: 'http://localhost:7777',
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    })
    const pulled = await adapter.pull('xdb://app', null)
    expect(pulled.cursor).toBe('5')
    expect(pulled.events[0]!.uri.toString()).toBe('xdb://app/posts/p-9')
  })

  it('translates URIs and batches writes for the custom LittleWork daemon adapter', async () => {
    expect(xdbURIToLW('xdb://app/posts/p-1')).toBe('lw://db/app/posts/p-1')
    expect(lwURIToXDB('lw://db/app/posts/p-1').toString()).toBe('xdb://app/posts/p-1')

    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const adapter = lwDaemonAdapter({
      rpc: async (method, params = {}) => {
        calls.push({ method, params })
        if (method === 'records.list') {
          return {
            items: [{ _uri: 'lw://db/app/posts/p-1', _version: 1, title: 'From LW' }],
          } as any
        }
        return { results: [] } as any
      },
    })

    const pulled = await adapter.pull('xdb://app/posts', null)
    expect(pulled.events).toHaveLength(1)
    expect(pulled.events[0]!.uri.toString()).toBe('xdb://app/posts/p-1')

    await adapter.push([
      {
        cursor: '1',
        op: 'put',
        uri: parseURI('xdb://app/posts/p-2'),
        data: { title: 'To LW' },
        ts: new Date(),
      },
    ])
    expect(calls[1]!.method).toBe('records.batch')
    expect((calls[1]!.params.ops as any[])[0]).toMatchObject({
      op: 'create',
      uri: 'lw://db/app/posts/p-2',
    })
  })
})
