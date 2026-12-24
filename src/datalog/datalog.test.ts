import { describe, expect, it } from 'vitest'
import { createCollection } from '../collection/collection.js'
import { defineSchema } from '../core/schema.js'
import { memory } from '../drivers/memory.js'
import { createDB } from '../index.js'
import { Store } from '../store/store.js'
import { MAX_VAE_STRING_LENGTH, attachKVIndex, datalog, liveDatalog } from './index.js'

describe('@xdb-dev/xdb/datalog over ModeKV', () => {
  it('indexes only ModeKV schemas, uses scalar-only VAE, and joins across KV schemas', async () => {
    const strictPosts = defineSchema({
      name: 'strict_posts',
      ns: 'app',
      mode: 'strict',
      fields: { title: { type: 'string', required: true } },
    })

    // Schemaless collections automatically run in ModeKV
    const people = createCollection({ uri: 'xdb://app/people' })
    const notes = createCollection({
      uri: 'xdb://app/notes',
      edges: { links: { target: '*' } },
    })

    const db = await createDB({
      driver: memory(),
      schemas: [strictPosts],
      collections: { people, notes },
    })

    // Write into ModeStrict — must NOT enter KVTripleIndex
    await db.store.put({ uri: 'xdb://app/strict_posts/sp-1', attrs: { title: 'Strict Row' } })

    const idx = attachKVIndex(db.store)
    expect(idx.factCount).toBe(0)

    const longBody = 'x'.repeat(MAX_VAE_STRING_LENGTH + 50)
    people.insert([
      { id: 'u-1', name: 'Ada', role: 'researcher' },
      { id: 'u-2', name: 'Bob', role: 'designer' },
    ])
    notes.insert([
      { id: 'n-1', title: 'Graph Scratchpad', author: 'u-1', tag: 'urgent', views: 10, body: longBody, meta: { pinned: true } },
      { id: 'n-2', title: 'Theme Tokens', author: 'u-2', tag: 'ui', views: 5 },
      { id: 'n-3', title: 'Archived Note', author: 'u-1', tag: 'urgent', archived: true, views: 1 },
    ])

    // Long strings and JSON objects are skipped in VAE to avoid memory bloat...
    expect(idx.vae.has(`s:${longBody}`)).toBe(false)
    expect(idx.vae.has('s:urgent')).toBe(true)

    // ...yet querying by long string or JSON object still works accurately via AEV fallback!
    const byLongBody = datalog(db.store, {
      find: ['?title'],
      where: [
        ['?e', 'body', longBody],
        ['?e', 'title', '?title'],
      ],
    })
    expect(byLongBody).toEqual([['Graph Scratchpad']])

    const byJson = datalog(db.store, {
      find: ['?title'],
      where: [
        ['?e', 'meta', { pinned: true }],
        ['?e', 'title', '?title'],
      ],
    })
    expect(byJson).toEqual([['Graph Scratchpad']])

    // Cross-schema join using path templates (`xdb://app/notes/?n` -> `?u` -> `xdb://app/people/?u`)
    // plus negation (`not: archived`) and typed `select` projection.
    const urgentNotes = datalog(db.store, {
      find: ['?n', '?title', '?authorName'],
      where: [
        ['xdb://app/notes/?n', 'tag', 'urgent'],
        ['xdb://app/notes/?n', 'title', '?title'],
        ['xdb://app/notes/?n', 'author', '?u'],
        ['xdb://app/people/?u', 'name', '?authorName'],
        { not: [['xdb://app/notes/?n', 'archived', true]] },
      ],
      select: (b) => ({
        id: String(b['?n']),
        title: String(b['?title']),
        by: String(b['?authorName']),
      }),
    })

    expect(urgentNotes).toEqual([
      { id: 'n-1', title: 'Graph Scratchpad', by: 'Ada' },
    ])

    // Disjunction (`or`) + JS predicate filter
    const filtered = datalog(db.store, {
      find: ['?title'],
      where: [
        ['xdb://app/notes/?n', 'title', '?title'],
        ['xdb://app/notes/?n', 'views', '?v'],
        {
          or: [
            [['xdb://app/notes/?n', 'tag', 'ui']],
            [['xdb://app/notes/?n', 'tag', 'urgent']],
          ],
        },
        (b) => Number(b['?v']) >= 5,
      ],
    })
    expect(filtered.map((r) => r[0]).sort()).toEqual(['Graph Scratchpad', 'Theme Tokens'])

    await db.close()
  })

  it('evaluates cycle-safe recursive Datalog rules over KV attributes and graph edges', async () => {
    const blocks = defineSchema({
      name: 'blocks',
      mode: 'kv',
      edges: { refs: { target: '*' } },
    })
    const st = await Store.open({ driver: memory(), schemas: [blocks] })
    await st.hydrate('blocks')

    await st.put({ uri: 'blocks/b-1', attrs: { text: 'Root' } })
    await st.put({ uri: 'blocks/b-2', attrs: { text: 'Child' } })
    await st.put({ uri: 'blocks/b-3', attrs: { text: 'Leaf' } })

    // Cyclic reference graph: b-1 -> b-2 -> b-3 -> b-1
    await st.link('blocks/b-1', 'refs', 'blocks/b-2')
    await st.link('blocks/b-2', 'refs', 'blocks/b-3')
    await st.link('blocks/b-3', 'refs', 'blocks/b-1')

    const reachable = datalog(st, {
      find: ['?dst', '?text'],
      where: [
        { rule: ['reachable', 'blocks/b-1', '?dst'] },
        ['?dst', 'text', '?text'],
      ],
      rules: {
        reachable: [
          {
            head: ['?a', '?b'],
            where: [['?a', 'refs', '?b']],
          },
          {
            head: ['?a', '?c'],
            where: [
              ['?a', 'refs', '?b'],
              { rule: ['reachable', '?b', '?c'] },
            ],
          },
        ],
      },
    })

    expect(reachable.map((r) => r[1]).sort()).toEqual(['Child', 'Leaf', 'Root'])
    await st.close()
  })

  it('tracks attribute-level Footprints and ignores ModeStrict writes and unrelated KV attributes', async () => {
    const strictLogs = defineSchema({
      name: 'logs',
      mode: 'strict',
      fields: { msg: { type: 'string', required: true } },
    })
    const notes = createCollection({ uri: 'xdb:///notes' })
    const db = await createDB({ driver: memory(), schemas: [strictLogs], collections: { notes } })

    notes.insert({ id: 'n-1', title: 'Draft', tag: 'urgent', views: 1 })

    let evalCount = 0
    const live = liveDatalog(db.store, {
      find: ['?title'],
      where: [
        ['notes/?id', 'tag', 'urgent'],
        ['notes/?id', 'title', '?title'],
      ],
      select: (b) => {
        evalCount += 1
        return String(b['?title'])
      },
    })

    expect(live.value).toEqual(['Draft'])
    expect(evalCount).toBe(1)

    // 1. ModeStrict write MUST NOT re-evaluate liveDatalog.
    await db.store.put({ uri: 'logs/l-1', attrs: { msg: 'tick' } })
    expect(evalCount).toBe(1)

    // 2. Updating unrelated KV attribute (`views`) MUST NOT re-evaluate liveDatalog.
    notes.update('n-1', (d) => {
      d.views = 999
    })
    expect(evalCount).toBe(1)

    // 3. Updating watched KV attribute (`title`) MUST re-evaluate immediately.
    notes.update('n-1', (d) => {
      d.title = 'Published'
    })
    expect(evalCount).toBe(2)
    expect(live.value).toEqual(['Published'])

    // 4. Deleting the ModeKV schema evicts facts and invalidates cleanly.
    await db.store.deleteSchema('notes')
    expect(live.value).toEqual([])

    live.dispose()
    await db.close()
  })
})
