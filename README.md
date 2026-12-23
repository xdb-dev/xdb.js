# xdb.js (`@xdb-dev/xdb`)

One schema, one grammar. The TypeScript and browser edition of [XDB](https://github.com/xdb-dev/xdb). Read the docs at [xdb.dev/docs/js](https://xdb.dev/docs/js/).

Data is stored as typed records (`strict` or `kv`), first-class graph edges (`single`, `many`, `*`), and cursor-based `Watch` events. On top sits an optimistic synchronous `Collection` layer (with Zod / Standard Schema), a fluent join query builder with field-level reactivity, React 19 hooks, and a transport-agnostic `SyncAdapter` for `xdb` and LittleWork daemons.

## Install

```bash
pnpm add @xdb-dev/xdb zod
```

`zod` is optional. Without a schema, a collection runs in `kv` mode.

## Quick Start

```ts
import { z } from 'zod'
import { createDB, createCollection, eq, gt, icontains, and } from '@xdb-dev/xdb'
import { idb } from '@xdb-dev/xdb/idb'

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

export const users = createCollection({ uri: 'xdb://app/users', schema: User })
export const posts = createCollection({
  uri: 'xdb://app/posts',
  schema: Post,
  edges: {
    author: { target: 'users', cardinality: 'single', required: true },
    tags: { target: 'tags', cardinality: 'many' },
    mentions: { target: '*' },
  },
})

const db = await createDB({ driver: idb('myapp'), collections: { users, posts } })

// Synchronous optimistic writes (persisted asynchronously; rolled back on error)
users.insert({ id: 'u-1', name: 'Ada', active: true })
posts.insert({ id: 'p-1', title: 'First principles', author: 'u-1', views: 0 })
posts.update('p-1', (d) => { d.views += 1 })

// Inline single-edge expansion
posts.get('p-1', { expand: ['author'] })

// Graph edges
await posts.link('p-1', 'tags', 'xdb://app/tags/ts', { pinned: true })
const related = await posts.walk('p-1', 'mentions', { maxDepth: 4 })
```

## Live Queries & React

Queries track field-level footprints, so updating `post.views` will not re-render a query that only selected `post.title`.

```tsx
import { XDBProvider, useLiveQuery } from '@xdb-dev/xdb/react'
import { gt, icontains, and } from '@xdb-dev/xdb'

function PopularPosts() {
  const { data } = useLiveQuery((q) =>
    q
      .from({ post: posts })
      .where(({ post }) => and(gt(post.views, 100), icontains(post.title, 'xdb')))
      .select(({ post }) => ({ id: post.id, title: post.title })),
  )
  return <ul>{data.map((p) => <li key={p.id}>{p.title}</li>)}</ul>
}
```

## Direct Store, JSON Filters & Batching

```ts
const page = await db.store.list('xdb://app/posts', {
  filter: { title: { icontains: 'xdb' }, views: { gte: 100 } },
  expand: ['author'],
  orderBy: ['-views'],
  limit: 20,
})

const byURI = await db.store.getMany(['xdb://app/posts/p-1', 'xdb://app/posts/p-2'])
await db.store.putMany([recA, recB]) // parent-first FK ordering
```

## Sync & Daemon Adapters

`@xdb-dev/xdb/sync` provides a transport-agnostic `SyncAdapter` over cursor-based `Watch` events:

- **`xdbDaemonAdapter({ url })`** (default): connects to an `xdb` HTTP + SSE daemon (`/v1/events`, `/v1/watch`).
- **`lwDaemonAdapter({ url, rpc })`** (custom backend): connects to LittleWork's daemon JSON-RPC (`records.list`, `records.batch`) and `/api/sync` SSE stream.

```ts
import { createDB } from '@xdb-dev/xdb'
import { idb } from '@xdb-dev/xdb/idb'
import { xdbDaemonAdapter } from '@xdb-dev/xdb/sync'

const db = await createDB({
  driver: idb('myapp'),
  collections: { users, posts },
  sync: {
    adapter: xdbDaemonAdapter({ url: 'http://localhost:7777' }),
    scopes: ['xdb://app'],
  },
})
```

## Drivers

| Driver | Import | Storage |
| --- | --- | --- |
| `memory()` | `@xdb-dev/xdb` or `@xdb-dev/xdb/memory` | In-memory reference driver with all optional capabilities. |
| `idb(name)` | `@xdb-dev/xdb/idb` | IndexedDB (`schemas`, `records`, `edges`, `events` object stores). |

Verify any custom `Driver` with `runDriverSuite` from `@xdb-dev/xdb/drivertest`.

## Develop

```bash
pnpm install
pnpm check   # typecheck, vitest, and build
```
