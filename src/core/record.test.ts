import { describe, expect, it } from 'vitest'
import { isXDBError } from './errors.js'
import { diffSchemas } from './migrate.js'
import { fromWireRecord, newRecord, normalizeForPatch, normalizeForPut, toWireRecord } from './record.js'
import { defineSchema, sortSchemasParentFirst } from './schema.js'
import { parseURI } from './uri.js'

describe('Schema, Migrate, and Record', () => {
  const users = defineSchema({
    name: 'users',
    fields: {
      name: { type: 'string', required: true },
      active: { type: 'bool', default: true },
    },
  })

  const posts = defineSchema({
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

  it('enforces ModeKV and single-edge rules', () => {
    expect(() =>
      defineSchema({ name: 'prefs', mode: 'kv', fields: { a: { type: 'string' } } }),
    ).toThrow()
    expect(() =>
      defineSchema({
        name: 'prefs',
        mode: 'kv',
        edges: { owner: { target: 'users', cardinality: 'single' } },
      }),
    ).toThrow()
    expect(() =>
      defineSchema({
        name: 'posts',
        edges: { any: { target: '*', cardinality: 'single' } },
      }),
    ).toThrow()
    expect(() =>
      defineSchema({
        name: 'posts',
        edges: { tags: { target: 'tags', cardinality: 'many', required: true } },
      }),
    ).toThrow()
  })

  it('sorts schemas parent-first and diffs plans with rename and destructive detection', () => {
    const ordered = sortSchemasParentFirst([posts, users])
    expect(ordered.map((s) => s.name)).toEqual(['users', 'posts'])

    const plan1 = diffSchemas('', [], [posts, users])
    expect(plan1.destructive).toBe(false)
    expect(plan1.ops.map((o) => `${o.kind}:${o.schema}`)).toEqual([
      'create_schema:users',
      'create_schema:posts',
    ])

    const usersV2 = defineSchema({
      name: 'users',
      fields: {
        display_name: { type: 'string', required: true, renamedFrom: 'name' },
        active: { type: 'bool', default: true },
      },
    })
    const planRename = diffSchemas('', [users], [usersV2])
    expect(planRename.destructive).toBe(false)
    expect(planRename.ops).toEqual([
      expect.objectContaining({ kind: 'rename_field', from: 'name', to: 'display_name' }),
    ])

    const planDrop = diffSchemas('', [users, posts], [users])
    expect(planDrop.destructive).toBe(true)
    expect(planDrop.ops[0]).toMatchObject({ kind: 'drop_schema', schema: 'posts' })
  })

  it('normalizes Put/Patch, applies defaults, and unsets optional fields with null', () => {
    const uri = parseURI('posts/p-1')
    const putAttrs = normalizeForPut(uri, { title: 'Hi', author: 'u-1', summary: 'draft' }, posts)
    expect(putAttrs).toEqual({ title: 'Hi', author: 'u-1', views: 0, summary: 'draft' })

    const patched = normalizeForPatch(uri, putAttrs, { summary: null, views: 5 }, posts)
    expect(patched).toEqual({ title: 'Hi', author: 'u-1', views: 5 })

    expect(() => normalizeForPatch(uri, putAttrs, { title: null }, posts)).toThrow()
    expect(() => normalizeForPut(uri, { title: 'Hi', author: 'u-1', extra: 1 }, posts)).toThrow()
    try {
      normalizeForPut(uri, { title: 'Hi', author: 'u-1', extra: 1 }, posts)
    } catch (err) {
      expect(isXDBError(err, 'SCHEMA_VIOLATION')).toBe(true)
    }

    const rec = newRecord(uri, putAttrs, { version: 2, updated: new Date('2026-12-23T12:00:00Z') })
    const wire = toWireRecord(rec, posts)
    expect(wire._uri).toBe('xdb:///posts/p-1')
    expect(wire._version).toBe(2)
    expect(fromWireRecord(wire, posts).attrs).toEqual(putAttrs)
  })
})
