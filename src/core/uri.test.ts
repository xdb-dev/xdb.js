import { describe, expect, it } from 'vitest'
import { isXDBError } from './errors.js'
import { formatURI, inScope, newURI, parseURI } from './uri.js'

describe('URI', () => {
  it('parses full and shorthand forms identically for default namespace', () => {
    const a = parseURI('xdb:///posts/p-1#title')
    const b = parseURI('posts/p-1#title')
    expect(a.ns).toBe('')
    expect(a.schema).toBe('posts')
    expect(a.id).toBe('p-1')
    expect(a.attr).toBe('title')
    expect(a.depth).toBe(4)
    expect(a.toString()).toBe('xdb:///posts/p-1#title')
    expect(b.toString()).toBe(a.toString())
    expect(a.schemaURI()).toBe('xdb:///posts')
    expect(a.recordURI()).toBe('xdb:///posts/p-1')
  })

  it('parses named namespace, hierarchical IDs, and namespace-only URIs', () => {
    const nsOnly = parseURI('xdb://billing')
    expect(nsOnly.ns).toBe('billing')
    expect(nsOnly.schema).toBe('')
    expect(nsOnly.depth).toBe(1)
    expect(nsOnly.toString()).toBe('xdb://billing')

    const nested = parseURI('xdb://drive/files/docs/2026/spec.md')
    expect(nested.ns).toBe('drive')
    expect(nested.schema).toBe('files')
    expect(nested.id).toBe('docs/2026/spec.md')
    expect(nested.depth).toBe(3)
  })

  it('rejects malformed URIs, dot segments, and wrong schemes', () => {
    for (const bad of [
      '',
      'xdb://',
      'xdb:///',
      'xdb://ns/',
      'xdb://ns/schema/',
      'http://ns/schema/id',
      'posts/..',
      'posts/a/../b',
      'posts/p-1#',
      'xdb://ns#attr',
    ]) {
      expect(() => parseURI(bad), bad).toThrow()
      try {
        parseURI(bad)
      } catch (err) {
        expect(isXDBError(err, 'INVALID_ARGUMENT')).toBe(true)
      }
    }
  })

  it('checks scope containment accurately', () => {
    const rec = parseURI('xdb://app/posts/p-1')
    expect(inScope(rec, '')).toBe(true)
    expect(inScope(rec, 'xdb://app')).toBe(true)
    expect(inScope(rec, 'xdb://app/posts')).toBe(true)
    expect(inScope(rec, 'xdb://app/posts/p-1')).toBe(true)
    expect(inScope(rec, 'xdb://app/users')).toBe(false)
    expect(inScope(rec, 'xdb://other')).toBe(false)
    expect(formatURI('app', 'posts', 'p-1')).toBe(newURI('app', 'posts', 'p-1').toString())
  })
})
