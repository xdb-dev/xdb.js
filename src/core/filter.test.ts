import { describe, expect, it } from 'vitest'
import { isXDBError } from './errors.js'
import { evalFilter, fAnd, fGte, fIContains, fIsNull, fNot, fOr, parseFilter } from './filter.js'

describe('JSON Filter (SQL 3VL + icontains)', () => {
  it('evaluates shorthand, comparison, string, and set operators', () => {
    const row = { status: 'published', title: 'First Principles', views: 120, tag: 'go' }
    expect(evalFilter({ status: 'published' }, row)).toBe(true)
    expect(evalFilter({ views: { gte: 100, lt: 200 } }, row)).toBe(true)
    expect(evalFilter({ tag: { in: ['go', 'ts'] } }, row)).toBe(true)
    expect(evalFilter({ title: { contains: 'First' } }, row)).toBe(true)
    expect(evalFilter({ title: { contains: 'first' } }, row)).toBe(false)
    expect(evalFilter({ title: { icontains: 'first' } }, row)).toBe(true)
    expect(evalFilter({ title: { starts_with: 'First', ends_with: 'ciples' } }, row)).toBe(true)
  })

  it('enforces SQL three-valued logic on missing/null attributes', () => {
    const row = { title: 'No views yet' }
    expect(evalFilter({ views: { eq: 0 } }, row)).toBe(false)
    expect(evalFilter({ views: { ne: 0 } }, row)).toBe(false)
    // $not(unknown) stays unknown -> does NOT match
    expect(evalFilter({ $not: { views: { eq: 0 } } }, row)).toBe(false)
    // $or(true, unknown) -> true
    expect(evalFilter({ $or: [{ title: 'No views yet' }, { views: { gt: 10 } }] }, row)).toBe(true)
    // is_null tests nullability explicitly
    expect(evalFilter({ views: { is_null: true } }, row)).toBe(true)
    expect(evalFilter({ views: { is_null: false } }, row)).toBe(false)
    expect(evalFilter(fNot(fIsNull('views', true)), row)).toBe(false)
  })

  it('rejects raw null operands and unknown operators', () => {
    for (const bad of [
      { views: null },
      { views: { eq: null } },
      { views: { in: [1, null] } },
      { views: { bogus: 1 } },
      { $xor: [] },
    ]) {
      expect(() => parseFilter(bad)).toThrow()
      try {
        parseFilter(bad)
      } catch (err) {
        expect(isXDBError(err, 'INVALID_ARGUMENT')).toBe(true)
      }
    }
  })

  it('supports typed constructors and JSON string input', () => {
    const clause = fAnd(fGte('views', 10), fOr(fIContains('title', 'xdb'), fIsNull('archived', true)))
    expect(evalFilter(clause, { views: 15, title: 'Hello' })).toBe(true)
    expect(evalFilter('{"title":{"icontains":"hello"}}', { title: 'HELLO WORLD' })).toBe(true)
  })
})
