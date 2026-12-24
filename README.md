# xdb.js (`@xdb-dev/xdb`)

One schema, one grammar. The TypeScript and browser edition of [XDB](https://github.com/xdb-dev/xdb). Read the docs and try the live IMDb playground at [xdb.dev/docs/js](https://xdb.dev/docs/js/).

Data is stored as typed records (`strict` or `kv`), first-class graph edges (`single`, `many`, `*`), and cursor-based `Watch` events. On top sits an optimistic synchronous `Collection` layer (with Zod / Standard Schema), a fluent join query builder with field-level reactivity, an opt-in `ModeKV` Datalog engine (`@xdb-dev/xdb/datalog`), React 19 hooks, and a transport-agnostic `SyncAdapter` for `xdb` and LittleWork daemons.

## Install

```bash
pnpm add @xdb-dev/xdb zod
```

`zod` is optional. Omitting `schema` opens a collection in `kv` mode.

## Quick Start

```ts
import { z } from 'zod'
import { createDB, createCollection } from '@xdb-dev/xdb'
import { idb } from '@xdb-dev/xdb/idb'

const Director = z.object({
  id: z.string(),
  name: z.string(),
  country: z.string(),
})

const Movie = z.object({
  id: z.string(),
  title: z.string(),
  year: z.number().int(),
  director: z.string(),
  rating: z.number().default(8.0),
  votes: z.number().int().default(0),
})

export const directors = createCollection({ uri: 'xdb://imdb/directors', schema: Director })
export const movies = createCollection({
  uri: 'xdb://imdb/movies',
  schema: Movie,
  edges: {
    director: { target: 'directors', cardinality: 'single', required: true },
    genres: { target: 'genres', cardinality: 'many' },
    related: { target: '*' },
  },
})

const db = await createDB({ driver: idb('xdb-imdb'), collections: { directors, movies } })

// Synchronous optimistic writes (persisted asynchronously; rolled back on error)
directors.insert({ id: 'd-nolan', name: 'Christopher Nolan', country: 'UK' })
movies.insert({
  id: 'm-inception',
  title: 'Inception',
  year: 2010,
  director: 'd-nolan',
  rating: 8.8,
  votes: 2500,
})
movies.update('m-inception', (d) => { d.votes += 100 })

// Inline single-edge expansion
movies.get('m-inception', { expand: ['director'] })

// Graph edges
await movies.link('m-inception', 'genres', 'xdb://imdb/genres/sci-fi', { primary: true })
const related = await movies.walk('m-inception', 'related', { maxDepth: 4 })
```

## Live Queries & React

Queries track field-level footprints: a query selecting `movie.title` subscribes strictly to `movies#title`, leaving it untouched when `movie.votes` changes.

```tsx
import { XDBProvider, useLiveQuery } from '@xdb-dev/xdb/react'
import { eq, gte, icontains, and } from '@xdb-dev/xdb'

function TopMovies() {
  const { data } = useLiveQuery((q) =>
    q
      .from({ movie: movies })
      .innerJoin({ dir: directors }, ({ movie, dir }) => eq(movie.director, dir.id))
      .where(({ movie }) => and(gte(movie.rating, 8.5), icontains(movie.title, 'in')))
      .select(({ movie, dir }) => ({
        id: movie.id,
        title: movie.title,
        director: dir.name,
      })),
  )
  return <ul>{data.map((m) => <li key={m.id}>{m.title} — {m.director}</li>)}</ul>
}
```

## Direct Store, JSON Filters & Batching

```ts
const page = await db.store.list('xdb://imdb/movies', {
  filter: { title: { icontains: 'in' }, rating: { gte: 8.5 } },
  expand: ['director'],
  orderBy: ['-votes'],
  limit: 20,
})

const byURI = await db.store.getMany([
  'xdb://imdb/movies/m-matrix',
  'xdb://imdb/movies/m-inception',
])
await db.store.putMany([directorRec, movieRec]) // parent-first FK ordering
```

## Datalog over `ModeKV` (`@xdb-dev/xdb/datalog`)

`@xdb-dev/xdb/datalog` attaches a lazy, incremental EAV / AEV / scalar-VAE triple index to `ModeKV` schemas for schemaless reverse lookups, co-star joins, negation, disjunction, and cycle-safe recursive rules.

```ts
import { createDB, createCollection } from '@xdb-dev/xdb'
import { liveDatalog } from '@xdb-dev/xdb/datalog'

const people = createCollection({ uri: 'xdb://imdb/people' }) // ModeKV
const films = createCollection({
  uri: 'xdb://imdb/films', // ModeKV
  edges: {
    cast: { target: 'people', cardinality: 'many' },
    inspired: { target: 'films', cardinality: 'many' },
  },
})
const db = await createDB({ collections: { people, films } })

people.insert([
  { id: 'p-cillian', name: 'Cillian Murphy' },
  { id: 'p-leo', name: 'Leonardo DiCaprio' },
])
films.insert({ id: 'f-inception', title: 'Inception', year: 2010, genre: 'sci-fi' })
await films.link('f-inception', 'cast', 'xdb://imdb/people/p-cillian')
await films.link('f-inception', 'cast', 'xdb://imdb/people/p-leo')

const costars = liveDatalog(db.store, {
  find: ['?costarName', '?filmTitle'],
  where: [
    ['?cillian', 'name', 'Cillian Murphy'],
    ['xdb://imdb/films/?f', 'cast', '?cillian'],
    ['xdb://imdb/films/?f', 'cast', '?other'],
    ['xdb://imdb/films/?f', 'title', '?filmTitle'],
    ['?other', 'name', '?costarName'],
    { not: [['?other', 'name', 'Cillian Murphy']] },
  ],
  select: (b) => ({
    costar: String(b['?costarName']),
    film: String(b['?filmTitle']),
  }),
})
```

In React, use `useDatalogQuery` from `@xdb-dev/xdb/react`.

## Sync & Daemon Adapters

`@xdb-dev/xdb/sync` provides a transport-agnostic `SyncAdapter` over cursor-based `Watch` events:

- **`xdbDaemonAdapter({ url })`** (default): connects to an `xdb` HTTP + SSE daemon (`/v1/events`, `/v1/watch`).
- **`lwDaemonAdapter({ url, rpc })`** (custom backend): connects to LittleWork's daemon JSON-RPC (`records.list`, `records.batch`) and `/api/sync` SSE stream.

```ts
import { createDB } from '@xdb-dev/xdb'
import { idb } from '@xdb-dev/xdb/idb'
import { xdbDaemonAdapter } from '@xdb-dev/xdb/sync'

const db = await createDB({
  driver: idb('xdb-imdb'),
  collections: { directors, movies },
  sync: {
    adapter: xdbDaemonAdapter({ url: 'http://localhost:7777' }),
    scopes: ['xdb://imdb'],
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
