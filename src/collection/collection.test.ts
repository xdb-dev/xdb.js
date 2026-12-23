import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { isXDBError } from '../core/errors.js'
import { memory } from '../drivers/memory.js'
import { createDB } from '../index.js'
import { createCollection } from './collection.js'

describe('Optimistic Collection with Zod, single/many edges, and rollback', () => {
  const User = z.object({
    id: z.string(),
    name: z.string(),
    active: z.boolean().default(true),
  })

  const Post = z.object({
    id: z.string(),
    title: z.string(),
    author: z.string(),
    views: z.number().int().default(0),
  })

  const Tag = z.object({
    id: z.string(),
    label: z.string(),
  })

  it('inserts, updates, expands single edges, links many edges, and rolls back failed writes', async () => {
    const users = createCollection({ uri: 'xdb://app/users', schema: User })
    const tags = createCollection({ uri: 'xdb://app/tags', schema: Tag })
    const posts = createCollection({
      uri: 'xdb://app/posts',
      schema: Post,
      edges: {
        author: { target: 'users', cardinality: 'single', required: true },
        tags: { target: 'tags', cardinality: 'many' },
      },
    })

    const db = await createDB({ driver: memory(), collections: { users, tags, posts } })

    // Synchronous optimistic insert
    const uTx = users.insert({ id: 'u-1', name: 'Ada', active: true })
    expect(users.get('u-1')?.name).toBe('Ada')
    await uTx.isPersisted.promise

    await tags.insert({ id: 'ts', label: 'TypeScript' }).isPersisted.promise

    const pTx = posts.insert({ id: 'p-1', title: 'Hello XDB', author: 'u-1', views: 0 })
    expect(posts.size).toBe(1)
    await pTx.isPersisted.promise

    // Inline expand on sync get
    const expanded = posts.get('p-1', { expand: ['author'] }) as any
    expect(expanded.author).toEqual({ id: 'u-1', name: 'Ada', active: true })

    // Optimistic update
    const upTx = posts.update('p-1', (d) => {
      d.views += 5
    })
    expect(posts.get('p-1')?.views).toBe(5)
    await upTx.isPersisted.promise

    // Many edge link & neighbors
    await posts.link('p-1', 'tags', 'xdb://app/tags/ts', { pinned: true })
    const nb = await posts.neighbors('p-1', 'tags', { includeRecords: true })
    expect(nb.total).toBe(1)
    expect(nb.items[0]!.record?.attrs.label).toBe('TypeScript')

    // Failing persistence (missing FK target) rolls back optimistic cache
    const badTx = posts.insert({ id: 'p-bad', title: 'Orphan', author: 'missing-user', views: 0 })
    expect(posts.has('p-bad')).toBe(true) // optimistic
    await expect(badTx.isPersisted.promise).rejects.toSatisfy((e: unknown) =>
      isXDBError(e, 'SCHEMA_VIOLATION'),
    )
    expect(posts.has('p-bad')).toBe(false) // rolled back!

    await db.close()
  })
})
