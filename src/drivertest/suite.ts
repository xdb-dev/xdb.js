/**
 * Shared XDB v0.2 Driver conformance suite (`@xdb-dev/xdb/drivertest`).
 * Mirrors Go `driver/drivertest`: every Driver implementation (memory, idb,
 * or future SQLite/Postgres drivers) must pass this suite.
 */

import { describe, expect, it } from 'vitest'
import { isXDBError } from '../core/errors.js'
import type { WatchEvent } from '../core/event.js'
import { defineSchema } from '../core/schema.js'
import type { Driver } from '../core/types.js'
import { Store } from '../store/store.js'

export function runDriverSuite(name: string, openDriver: () => Driver | Promise<Driver>) {
  describe(`${name} driver conformance`, () => {
    async function openStore() {
      const drv = await openDriver()
      return Store.open({ driver: drv })
    }

    const usersSchema = defineSchema({
      name: 'users',
      fields: {
        email: { type: 'string', required: true, unique: true },
        name: { type: 'string', required: true },
      },
    })

    const postsSchema = defineSchema({
      name: 'posts',
      fields: {
        title: { type: 'string', required: true },
        views: { type: 'int', default: 0 },
        summary: { type: 'string' },
      },
      edges: {
        author: { target: 'users', cardinality: 'single', required: true },
        tags: { target: 'tags', cardinality: 'many' },
        mentions: { target: '*' },
      },
    })

    const tagsSchema = defineSchema({
      name: 'tags',
      fields: {
        label: { type: 'string', required: true },
      },
    })

    const prefsSchema = defineSchema({
      name: 'prefs',
      mode: 'kv',
    })

    it('supports strict CRUD, defaults, null unset, IfVersion, and unique constraints', async () => {
      const st = await openStore()
      try {
        await st.define(usersSchema)
        await st.define(postsSchema)

        const u1 = await st.put({ uri: 'users/u-1', attrs: { email: 'ada@xdb.dev', name: 'Ada' } })
        expect(u1.version).toBe(1)

        // Unique violation
        await expect(
          st.put({ uri: 'users/u-2', attrs: { email: 'ada@xdb.dev', name: 'Clone' } }),
        ).rejects.toSatisfy((e: unknown) => isXDBError(e, 'UNIQUE_VIOLATION'))

        // Put with default + single edge
        const p1 = await st.put({
          uri: 'posts/p-1',
          attrs: { title: 'Hello', author: 'u-1', summary: 'draft' },
        })
        expect(p1.attrs.views).toBe(0)
        expect(p1.version).toBe(1)

        // Stale IfVersion rejected
        await expect(
          st.patch({ uri: 'posts/p-1', attrs: { views: 5 } }, { ifVersion: 99 }),
        ).rejects.toSatisfy((e: unknown) => isXDBError(e, 'CONFLICT'))

        // Patch updates views & unsets optional summary with null
        const p2 = await st.patch(
          { uri: 'posts/p-1', attrs: { views: 5, summary: null } },
          { ifVersion: 1 },
        )
        expect(p2.version).toBe(2)
        expect(p2.attrs.views).toBe(5)
        expect(p2.attrs.summary).toBeUndefined()

        // GetField
        expect(await st.getField('posts/p-1#title')).toBe('Hello')

        // Parent delete blocked by single-edge FK
        await expect(st.delete('users/u-1')).rejects.toSatisfy((e: unknown) =>
          isXDBError(e, 'SCHEMA_VIOLATION'),
        )

        // Delete child then parent succeeds
        await st.delete('posts/p-1')
        await st.delete('users/u-1')
        await expect(st.get('posts/p-1')).rejects.toSatisfy((e: unknown) =>
          isXDBError(e, 'NOT_FOUND'),
        )
      } finally {
        await st.close()
      }
    })

    it('supports ModeKV schemas and rejects Expand on KV', async () => {
      const st = await openStore()
      try {
        await st.define(prefsSchema)
        const p = await st.patch({ uri: 'prefs/u-1', attrs: { theme: 'dark', fontSize: 14 } })
        expect(p.version).toBe(1)
        expect(p.attrs.theme).toBe('dark')

        await st.deleteField('prefs/u-1#fontSize')
        const after = await st.get('prefs/u-1')
        expect(after.attrs.fontSize).toBeUndefined()
        expect(after.attrs.theme).toBe('dark')

        await expect(st.list('prefs', { expand: ['x'] })).rejects.toSatisfy((e: unknown) =>
          isXDBError(e, 'INVALID_ARGUMENT'),
        )
      } finally {
        await st.close()
      }
    })

    it('supports JSON filter (with icontains & 3VL), ordering, pagination, and batched Expand', async () => {
      const st = await openStore()
      try {
        await st.define(usersSchema)
        await st.define(postsSchema)
        await st.put({ uri: 'users/u-1', attrs: { email: 'a@x.dev', name: 'Ada' } })
        await st.put({ uri: 'users/u-2', attrs: { email: 'b@x.dev', name: 'Bob' } })

        // PutMany with child before parent succeeds via topological FK ordering
        const batchRes = await st.putMany([
          { uri: 'posts/p-1', attrs: { title: 'First XDB Post', author: 'u-1', views: 50 } },
          { uri: 'posts/p-2', attrs: { title: 'Second xdb post', author: 'u-2', views: 200 } },
          { uri: 'posts/p-3', attrs: { title: 'Unrelated', author: 'u-1', views: 10 } },
        ])
        expect(batchRes).toHaveLength(3)

        const page = await st.list('posts', {
          filter: { title: { icontains: 'xdb' } },
          expand: ['author'],
          orderBy: ['-views'],
        })
        expect(page.total).toBe(2)
        expect(page.items.map((r) => r.uri.id)).toEqual(['p-2', 'p-1'])
        expect(page.items[0]!.attrs.author).toEqual({ id: 'u-2', email: 'b@x.dev', name: 'Bob' })

        const many = await st.getMany(['posts/p-1', 'posts/p-2', 'posts/missing'], {
          expand: ['author'],
        })
        expect(many.size).toBe(2)
        expect(many.get('xdb:///posts/p-1')?.attrs.author).toEqual({
          id: 'u-1',
          email: 'a@x.dev',
          name: 'Ada',
        })

        // DeleteMany with parent before child succeeds via child-first ordering
        await st.deleteMany(['users/u-1', 'posts/p-1', 'posts/p-3', 'posts/nonexistent'])
        expect((await st.list('posts')).total).toBe(1)
      } finally {
        await st.close()
      }
    })

    it('supports many & polymorphic edges, neighbors, backlinks, cascade delete, and cycle-safe walk', async () => {
      const st = await openStore()
      try {
        await st.define(usersSchema)
        await st.define(tagsSchema)
        await st.define(postsSchema)
        const tasksSchema = defineSchema({
          name: 'tasks',
          fields: { title: { type: 'string', required: true } },
          edges: { blocks: { target: 'tasks', cardinality: 'many' } },
        })
        await st.define(tasksSchema)

        await st.put({ uri: 'users/u-1', attrs: { email: 'a@x.dev', name: 'Ada' } })
        await st.put({ uri: 'tags/go', attrs: { label: 'Go' } })
        await st.put({ uri: 'posts/p-1', attrs: { title: 'Graph', author: 'u-1' } })
        await st.link('posts/p-1', 'tags', 'tags/go', { pinned: true })

        const out = await st.neighbors('posts/p-1', 'tags', { includeRecords: true })
        expect(out.total).toBe(1)
        expect(out.items[0]!.props).toEqual({ pinned: true })
        expect(out.items[0]!.record?.attrs.label).toBe('Go')

        const back = await st.backlinks('tags/go', 'posts.tags', { includeRecords: true })
        expect(back.total).toBe(1)
        expect(back.items[0]!.src.toString()).toBe('xdb:///posts/p-1')

        // Cycle-safe walk: t-1 -> t-2 -> t-3 -> t-1
        await st.putMany([
          { uri: 'tasks/t-1', attrs: { title: 'A' } },
          { uri: 'tasks/t-2', attrs: { title: 'B' } },
          { uri: 'tasks/t-3', attrs: { title: 'C' } },
        ])
        await st.link('tasks/t-1', 'blocks', 'tasks/t-2')
        await st.link('tasks/t-2', 'blocks', 'tasks/t-3')
        await st.link('tasks/t-3', 'blocks', 'tasks/t-1')

        const walked = await st.walk('tasks/t-1', 'blocks', { maxDepth: 5 })
        expect(walked.map((n) => [n.uri.id, n.depth])).toEqual([
          ['t-2', 1],
          ['t-3', 2],
        ])

        // Cascade delete cleans up incoming edges
        await st.delete('tags/go')
        expect((await st.neighbors('posts/p-1', 'tags')).total).toBe(0)
      } finally {
        await st.close()
      }
    })

    it('supports declarative Plan/Apply migrations and Watch events', async () => {
      const st = await openStore()
      try {
        const plan1 = await st.plan('', [postsSchema, usersSchema])
        expect(plan1.destructive).toBe(false)
        await st.apply(plan1)

        const seen: WatchEvent[] = []
        const stop = st.watch('posts', (e) => seen.push(e))

        await st.put({ uri: 'users/u-1', attrs: { email: 'a@x.dev', name: 'Ada' } })
        await st.put({ uri: 'posts/p-1', attrs: { title: 'Watch me', author: 'u-1' } })
        stop()

        expect(seen.length).toBe(1)
        expect(seen[0]!.op).toBe('put')
        expect(seen[0]!.uri.toString()).toBe('xdb:///posts/p-1')

        // Destructive drop rejected without allowDestructive
        const dropPlan = await st.plan('', [usersSchema])
        expect(dropPlan.destructive).toBe(true)
        await expect(st.apply(dropPlan)).rejects.toSatisfy((e: unknown) =>
          isXDBError(e, 'DESTRUCTIVE_MIGRATION'),
        )
        await st.apply(dropPlan, { allowDestructive: true })
        expect(await st.getSchema('posts')).toBeNull()
      } finally {
        await st.close()
      }
    })
  })
}
