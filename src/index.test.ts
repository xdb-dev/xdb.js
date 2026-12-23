import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createCollection, createDB, eq, gt, icontains, memory } from './index.js'

describe('@xdb-dev/xdb end-to-end', () => {
  it('wires createDB, optimistic collections, live joins, and JSON filters together', async () => {
    const User = z.object({ id: z.string(), name: z.string() })
    const Post = z.object({
      id: z.string(),
      title: z.string(),
      author: z.string(),
      views: z.number().int().default(0),
    })

    const users = createCollection({ uri: 'xdb://app/users', schema: User })
    const posts = createCollection({
      uri: 'xdb://app/posts',
      schema: Post,
      edges: { author: { target: 'users', cardinality: 'single', required: true } },
    })

    const db = await createDB({ driver: memory(), collections: { users, posts } })
    await users.insert({ id: 'u-1', name: 'Ada' }).isPersisted.promise
    await posts.insert({ id: 'p-1', title: 'XDB.js v0.2', author: 'u-1', views: 150 }).isPersisted.promise

    const live = db.live((q) =>
      q
        .from({ post: posts })
        .innerJoin({ user: users }, ({ post, user }) => eq(post.author, user.id))
        .where(({ post }) => gt(post.views, 100))
        .select(({ post, user }) => ({ id: post.id, title: post.title, by: user.name })),
    )
    expect(live.value).toEqual([{ id: 'p-1', title: 'XDB.js v0.2', by: 'Ada' }])

    const page = await db.store.list('xdb://app/posts', {
      filter: { title: { icontains: 'xdb.js' } },
      expand: ['author'],
    })
    expect(page.total).toBe(1)
    expect(page.items[0]!.attrs.author).toEqual({ id: 'u-1', name: 'Ada' })

    live.dispose()
    await db.close()
  })
})
