import { describe, expect, it } from 'vitest'
import { isXDBError } from '../core/errors.js'
import { defineSchema } from '../core/schema.js'
import { memory } from '../drivers/memory.js'
import { schemaCacheKey } from './cache.js'
import { Store } from './store.js'

describe('Store reactivity, field-level Footprint, and Tx', () => {
  const postsSchema = defineSchema({
    name: 'posts',
    fields: {
      title: { type: 'string', required: true },
      views: { type: 'int', default: 0 },
    },
  })

  it('tracks field-level Footprints so unrelated field updates do not re-run live queries', async () => {
    const st = await Store.open({ driver: memory(), schemas: [postsSchema] })
    await st.put({ uri: 'posts/p-1', attrs: { title: 'Hello', views: 1 } })

    let runs = 0
    const titles = st.live((cache, fp) => {
      runs += 1
      const sk = schemaCacheKey('', 'posts')
      fp.recordField(sk, 'title')
      return cache.listRecords('', 'posts', fp).map((r) => r.attrs.title as string)
    })

    expect(titles.value).toEqual(['Hello'])
    expect(runs).toBe(1)

    // Patching `views` (not read by `titles`) should NOT re-run `titles`.
    await st.patch({ uri: 'posts/p-1', attrs: { views: 99 } })
    expect(runs).toBe(1)

    // Patching `title` (read by `titles`) MUST re-run `titles`.
    await st.patch({ uri: 'posts/p-1', attrs: { title: 'Updated' } })
    expect(runs).toBe(2)
    expect(titles.value).toEqual(['Updated'])

    // Inserting a new post MUST re-run `titles` (schema membership changed).
    await st.put({ uri: 'posts/p-2', attrs: { title: 'Second' } })
    expect(runs).toBe(3)
    expect(titles.value).toEqual(['Updated', 'Second'])

    titles.dispose()
    await st.close()
  })

  it('enforces single-namespace Tx and rolls back on error', async () => {
    const st = await Store.open({ driver: memory(), schemas: [postsSchema] })
    await st.put({ uri: 'posts/p-1', attrs: { title: 'Before', views: 1 } })

    await expect(
      st.tx('', async (tx) => {
        await tx.patch({ uri: 'posts/p-1', attrs: { title: 'During' } })
        await tx.put({ uri: 'xdb://other/posts/p-2', attrs: { title: 'Cross-NS' } })
      }),
    ).rejects.toSatisfy((e: unknown) => isXDBError(e, 'CROSS_NAMESPACE_TX'))

    // Rolled back cleanly
    expect((await st.get('posts/p-1')).attrs.title).toBe('Before')
    await st.close()
  })
})
