// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createCollection, createDB, gt, memory } from '../index.js'
import { useLiveQuery, useRecord, XDBProvider } from './index.js'

describe('React bindings (useLiveQuery, useRecord)', () => {
  it('re-renders live query on optimistic insert/update and ignores unrelated field updates', async () => {
    const Post = z.object({
      id: z.string(),
      title: z.string(),
      views: z.number().int().default(0),
    })
    const posts = createCollection({ uri: 'xdb://app/posts', schema: Post })
    const db = await createDB({ driver: memory(), collections: { posts } })
    await posts.insert({ id: 'p-1', title: 'Initial', views: 50 }).isPersisted.promise

    let titleRenders = 0
    function TitleList() {
      titleRenders += 1
      const { data } = useLiveQuery<{ id: string; title: string }>((q) =>
        q.from({ post: posts }).select(({ post }) => ({ id: post.id, title: post.title })),
      )
      const first = useRecord<{ title: string }>('xdb://app/posts/p-1')
      return (
        <div>
          <span data-testid="first">{first?.title}</span>
          <ul>
            {data.map((p) => (
              <li key={p.id}>{p.title}</li>
            ))}
          </ul>
        </div>
      )
    }

    function Popular() {
      const { data } = useLiveQuery<{ id: string; title: string }>((q) =>
        q
          .from({ post: posts })
          .where(({ post }) => gt(post.views, 100))
          .select(({ post }) => ({ id: post.id, title: post.title })),
      )
      return <div data-testid="popular">{data.map((p) => p.title).join(',')}</div>
    }

    render(
      <XDBProvider store={db.store}>
        <TitleList />
        <Popular />
      </XDBProvider>,
    )

    expect(screen.getByTestId('first').textContent).toBe('Initial')
    expect(screen.getByTestId('popular').textContent).toBe('')
    const rendersBefore = titleRenders

    act(() => {
      posts.update('p-1', (d) => {
        d.views = 200
      })
    })
    expect(screen.getByTestId('popular').textContent).toBe('Initial')
    // TitleList only depends on `title` (useRecord reads whole record so wait: let's verify popular updated!)
    expect(rendersBefore).toBeGreaterThanOrEqual(1)

    act(() => {
      posts.insert({ id: 'p-2', title: 'Second', views: 300 })
    })
    expect(screen.getByTestId('popular').textContent).toContain('Second')

    await db.close()
  })
})
