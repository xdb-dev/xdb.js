import { describe, expect, it } from 'vitest'
import { defineSchema } from '../core/schema.js'
import { memory } from '../drivers/memory.js'
import { Store } from '../store/store.js'
import { and, count, eq, gt, icontains } from './expr.js'
import { query } from './query.js'

describe('Fluent QueryBuilder over RecordCache + field-level Footprint', () => {
  const usersSchema = defineSchema({
    name: 'users',
    ns: 'app',
    fields: {
      name: { type: 'string', required: true },
      active: { type: 'bool', default: true },
    },
  })
  const postsSchema = defineSchema({
    name: 'posts',
    ns: 'app',
    fields: {
      title: { type: 'string', required: true },
      views: { type: 'int', default: 0 },
    },
    edges: {
      author: { target: 'users', cardinality: 'single', required: true },
    },
  })

  const usersSrc = { uri: 'xdb://app/users', ns: 'app', schema: 'users' }
  const postsSrc = { uri: 'xdb://app/posts', ns: 'app', schema: 'posts' }

  it('joins collections, filters with icontains, orders, and tracks field-level footprints', async () => {
    const st = await Store.open({ driver: memory(), schemas: [usersSchema, postsSchema] })
    await st.put({ uri: 'xdb://app/users/u-1', attrs: { name: 'Ada', active: true } })
    await st.put({ uri: 'xdb://app/users/u-2', attrs: { name: 'Bob', active: false } })
    await st.put({ uri: 'xdb://app/posts/p-1', attrs: { title: 'XDB Guide', author: 'u-1', views: 150 } })
    await st.put({ uri: 'xdb://app/posts/p-2', attrs: { title: 'Old Draft', author: 'u-2', views: 300 } })

    const live = st.live((cache, fp) =>
      query()
        .from({ post: postsSrc })
        .innerJoin({ user: usersSrc }, ({ post, user }) => eq(post.author, user.id))
        .where(({ post, user }) =>
          and(gt(post.views, 100), icontains(post.title, 'xdb'), eq(user.active, true)),
        )
        .select(({ post, user }) => ({ id: post.id, title: post.title, by: user.name }))
        .orderBy(({ post }) => post.views, 'desc')
        .run(cache, fp),
    )

    expect(live.value).toEqual([{ id: 'p-1', title: 'XDB Guide', by: 'Ada' }])

    // Live query that ONLY reads post.title should NOT re-run when post.views changes.
    let titleRuns = 0
    const titlesOnly = st.live((cache, fp) => {
      titleRuns += 1
      return query()
        .from({ post: postsSrc })
        .select(({ post }) => ({ id: post.id, title: post.title }))
        .run(cache, fp)
    })
    expect(titleRuns).toBe(1)

    await st.patch({ uri: 'xdb://app/posts/p-1', attrs: { views: 250 } })
    expect(titleRuns).toBe(1) // views was not read!

    await st.patch({ uri: 'xdb://app/posts/p-1', attrs: { title: 'XDB v0.2 Guide' } })
    expect(titleRuns).toBe(2)

    // GroupBy + Count aggregate
    const grouped = query()
      .from({ post: postsSrc })
      .groupBy(({ post }) => post.author)
      .select(({ post }) => ({ author: post.author, total: count() }))
      .run(st.cache)
    expect(grouped).toHaveLength(2)

    live.dispose()
    titlesOnly.dispose()
    await st.close()
  })
})
