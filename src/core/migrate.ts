/**
 * Declarative schema diffing and migration plans matching Go xdb v0.2.
 */

import { invalidArgument } from './errors.js'
import { sortSchemasParentFirst, validateSchemaDef, type EdgeDef, type FieldDef, type SchemaDef } from './schema.js'
import { valueEquals } from './value.js'

export type PlanOp =
  | { kind: 'create_schema'; schema: string; def: SchemaDef; destructive: false }
  | { kind: 'drop_schema'; schema: string; destructive: true }
  | { kind: 'change_mode'; schema: string; from: string; to: string; destructive: true }
  | { kind: 'add_field'; schema: string; field: string; def: FieldDef; destructive: boolean }
  | { kind: 'drop_field'; schema: string; field: string; destructive: true }
  | { kind: 'rename_field'; schema: string; from: string; to: string; def: FieldDef; destructive: false }
  | { kind: 'alter_field'; schema: string; field: string; from: FieldDef; to: FieldDef; destructive: boolean }
  | { kind: 'add_edge'; schema: string; edge: string; def: EdgeDef; destructive: boolean }
  | { kind: 'drop_edge'; schema: string; edge: string; destructive: true }
  | { kind: 'alter_edge'; schema: string; edge: string; from: EdgeDef; to: EdgeDef; destructive: boolean }

export interface Plan {
  readonly ns: string
  readonly ops: readonly PlanOp[]
  readonly destructive: boolean
  readonly desired: readonly SchemaDef[]
}

export function diffSchemas(ns: string, current: readonly SchemaDef[], desired: readonly SchemaDef[]): Plan {
  const curMap = new Map<string, SchemaDef>()
  for (const s of current) curMap.set(s.name, s)

  const desMap = new Map<string, SchemaDef>()
  for (const s of desired) {
    validateSchemaDef(s)
    if (desMap.has(s.name)) {
      throw invalidArgument(`duplicate schema "${s.name}" in plan`)
    }
    desMap.set(s.name, s)
  }

  // Validate single-edge targets exist in desired set.
  for (const s of desMap.values()) {
    for (const [ename, edge] of Object.entries(s.edges)) {
      if ((edge.cardinality ?? 'many') === 'single' && !desMap.has(edge.target)) {
        throw invalidArgument(`single edge "${s.name}.${ename}" targets unknown schema "${edge.target}"`)
      }
    }
  }

  const ops: PlanOp[] = []
  const orderedDesired = sortSchemasParentFirst([...desMap.values()])

  // 1. Creates and alterations in parent-first order.
  for (const des of orderedDesired) {
    const cur = curMap.get(des.name)
    if (!cur) {
      ops.push({ kind: 'create_schema', schema: des.name, def: des, destructive: false })
      continue
    }

    if (cur.mode !== des.mode) {
      ops.push({ kind: 'change_mode', schema: des.name, from: cur.mode, to: des.mode, destructive: true })
    }

    // Track renames so renamed fields are not emitted as drop + add.
    const renamedFromSet = new Set<string>()
    for (const [fname, fdes] of Object.entries(des.fields)) {
      if (fdes.renamedFrom && Object.prototype.hasOwnProperty.call(cur.fields, fdes.renamedFrom) && !Object.prototype.hasOwnProperty.call(des.fields, fdes.renamedFrom)) {
        renamedFromSet.add(fdes.renamedFrom)
        ops.push({
          kind: 'rename_field',
          schema: des.name,
          from: fdes.renamedFrom,
          to: fname,
          def: fdes,
          destructive: false,
        })
        const fcur = cur.fields[fdes.renamedFrom]!
        if (!fieldsEqual(fcur, fdes)) {
          ops.push({
            kind: 'alter_field',
            schema: des.name,
            field: fname,
            from: fcur,
            to: fdes,
            destructive: isFieldAlterDestructive(fcur, fdes),
          })
        }
      }
    }

    for (const [fname, fdes] of Object.entries(des.fields)) {
      if (fdes.renamedFrom && renamedFromSet.has(fdes.renamedFrom)) continue
      const fcur = cur.fields[fname]
      if (!fcur) {
        const destructive = Boolean(fdes.required && fdes.default === undefined)
        ops.push({ kind: 'add_field', schema: des.name, field: fname, def: fdes, destructive })
      } else if (!fieldsEqual(fcur, fdes)) {
        ops.push({
          kind: 'alter_field',
          schema: des.name,
          field: fname,
          from: fcur,
          to: fdes,
          destructive: isFieldAlterDestructive(fcur, fdes),
        })
      }
    }

    for (const fname of Object.keys(cur.fields)) {
      if (!Object.prototype.hasOwnProperty.call(des.fields, fname) && !renamedFromSet.has(fname)) {
        ops.push({ kind: 'drop_field', schema: des.name, field: fname, destructive: true })
      }
    }

    for (const [ename, edes] of Object.entries(des.edges)) {
      const ecur = cur.edges[ename]
      if (!ecur) {
        const destructive = (edes.cardinality ?? 'many') === 'single' && Boolean(edes.required)
        ops.push({ kind: 'add_edge', schema: des.name, edge: ename, def: edes, destructive })
      } else if (!edgesEqual(ecur, edes)) {
        const destructive =
          ecur.target !== edes.target ||
          (ecur.cardinality ?? 'many') !== (edes.cardinality ?? 'many') ||
          (!ecur.required && Boolean(edes.required))
        ops.push({ kind: 'alter_edge', schema: des.name, edge: ename, from: ecur, to: edes, destructive })
      }
    }

    for (const ename of Object.keys(cur.edges)) {
      if (!Object.prototype.hasOwnProperty.call(des.edges, ename)) {
        ops.push({ kind: 'drop_edge', schema: des.name, edge: ename, destructive: true })
      }
    }
  }

  // 2. Drops in child-first order.
  const orderedCurrent = sortSchemasParentFirst([...curMap.values()]).reverse()
  for (const cur of orderedCurrent) {
    if (!desMap.has(cur.name)) {
      ops.push({ kind: 'drop_schema', schema: cur.name, destructive: true })
    }
  }

  return Object.freeze({
    ns,
    ops: Object.freeze(ops),
    destructive: ops.some((op) => op.destructive),
    desired: Object.freeze(orderedDesired),
  })
}

function fieldsEqual(a: FieldDef, b: FieldDef): boolean {
  return (
    a.type === b.type &&
    Boolean(a.required) === Boolean(b.required) &&
    Boolean(a.indexed) === Boolean(b.indexed) &&
    Boolean(a.unique) === Boolean(b.unique) &&
    valueEquals(a.default, b.default)
  )
}

function isFieldAlterDestructive(from: FieldDef, to: FieldDef): boolean {
  if (from.type !== to.type) return true
  if (!from.required && Boolean(to.required) && to.default === undefined) return true
  if (!from.unique && Boolean(to.unique)) return true
  return false
}

function edgesEqual(a: EdgeDef, b: EdgeDef): boolean {
  return (
    a.target === b.target &&
    (a.cardinality ?? 'many') === (b.cardinality ?? 'many') &&
    Boolean(a.required) === Boolean(b.required)
  )
}
