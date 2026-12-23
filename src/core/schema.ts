/**
 * Schema definitions matching Go xdb v0.2:
 * - ModeStrict ("strict"): typed columns, indexes, unique constraints, and single/many/* edges.
 * - ModeKV ("kv"): arbitrary key-value attributes; forbids declared fields and single edges.
 */

import { invalidArgument } from './errors.js'
import { isValidName } from './uri.js'
import { coerceForKind, type Kind, type XDBValue } from './value.js'

export type SchemaMode = 'strict' | 'kv'
export type EdgeCardinality = 'single' | 'many'

export interface FieldDef {
  readonly type: Kind
  readonly required?: boolean
  readonly indexed?: boolean
  readonly unique?: boolean
  readonly default?: XDBValue
  readonly renamedFrom?: string
  readonly description?: string
}

export interface EdgeDef {
  /** Target schema name in the same namespace, or "*" for polymorphic cross-namespace links. */
  readonly target: string
  /** Defaults to "many". "single" stores a target ID inline with FK enforcement. */
  readonly cardinality?: EdgeCardinality
  /** Allowed only on "single" edges. */
  readonly required?: boolean
  readonly description?: string
}

export interface SchemaDef {
  readonly name: string
  readonly ns?: string
  readonly mode: SchemaMode
  readonly revision?: number
  readonly fields: Readonly<Record<string, FieldDef>>
  readonly edges: Readonly<Record<string, EdgeDef>>
}

export interface DefineSchemaInput {
  name: string
  ns?: string
  mode?: SchemaMode
  revision?: number
  fields?: Record<string, FieldDef>
  edges?: Record<string, EdgeDef>
}

const VALID_KINDS = new Set<Kind>(['string', 'int', 'float', 'bool', 'bytes', 'time', 'json'])
const RESERVED_ATTRS = new Set(['id', '_id', '_uri', '_ns', '_schema', '_version', '_updated'])

export function isSystemAttr(name: string): boolean {
  return RESERVED_ATTRS.has(name)
}

export function defineSchema(input: DefineSchemaInput): SchemaDef {
  const mode: SchemaMode = input.mode ?? 'strict'
  const fields: Record<string, FieldDef> = {}
  for (const [k, f] of Object.entries(input.fields ?? {})) {
    fields[k] = Object.freeze({ ...f })
  }
  const edges: Record<string, EdgeDef> = {}
  for (const [k, e] of Object.entries(input.edges ?? {})) {
    edges[k] = Object.freeze({
      ...e,
      cardinality: e.cardinality ?? 'many',
    })
  }
  const def: SchemaDef = Object.freeze({
    name: input.name,
    ...(input.ns !== undefined ? { ns: input.ns } : {}),
    mode,
    ...(input.revision !== undefined ? { revision: input.revision } : {}),
    fields: Object.freeze(fields),
    edges: Object.freeze(edges),
  })
  validateSchemaDef(def)
  return def
}

export function validateSchemaDef(def: SchemaDef): void {
  if (!isValidName(def.name)) {
    throw invalidArgument(`invalid schema name "${def.name}"`)
  }
  if (def.ns && !isValidName(def.ns)) {
    throw invalidArgument(`invalid schema namespace "${def.ns}"`)
  }
  if (def.mode !== 'strict' && def.mode !== 'kv') {
    throw invalidArgument(`invalid schema mode "${String(def.mode)}" on "${def.name}"`)
  }

  const fieldNames = Object.keys(def.fields)
  if (def.mode === 'kv' && fieldNames.length > 0) {
    throw invalidArgument(`kv schema "${def.name}" cannot declare fields`)
  }

  for (const [fname, f] of Object.entries(def.fields)) {
    if (!isValidName(fname) || RESERVED_ATTRS.has(fname)) {
      throw invalidArgument(`invalid or reserved field name "${fname}" on schema "${def.name}"`)
    }
    if (!VALID_KINDS.has(f.type)) {
      throw invalidArgument(`invalid field type "${String(f.type)}" on "${def.name}.${fname}"`)
    }
    if (f.renamedFrom !== undefined && !isValidName(f.renamedFrom)) {
      throw invalidArgument(`invalid renamedFrom "${f.renamedFrom}" on "${def.name}.${fname}"`)
    }
    if (f.default !== undefined) {
      coerceForKind(f.type, f.default, `${def.name}.${fname}.default`)
    }
  }

  for (const [ename, e] of Object.entries(def.edges)) {
    if (!isValidName(ename) || RESERVED_ATTRS.has(ename)) {
      throw invalidArgument(`invalid or reserved edge name "${ename}" on schema "${def.name}"`)
    }
    if (Object.prototype.hasOwnProperty.call(def.fields, ename)) {
      throw invalidArgument(`edge "${ename}" collides with field of the same name on "${def.name}"`)
    }
    const card: EdgeCardinality = e.cardinality ?? 'many'
    if (card !== 'single' && card !== 'many') {
      throw invalidArgument(`invalid edge cardinality "${String(card)}" on "${def.name}.${ename}"`)
    }
    if (e.target !== '*' && !isValidName(e.target)) {
      throw invalidArgument(`invalid edge target "${e.target}" on "${def.name}.${ename}"`)
    }
    if (card === 'single') {
      if (def.mode === 'kv') {
        throw invalidArgument(`kv schema "${def.name}" cannot declare single edge "${ename}"`)
      }
      if (e.target === '*') {
        throw invalidArgument(`single edge "${def.name}.${ename}" cannot target "*"`)
      }
    } else if (e.required) {
      throw invalidArgument(`many edge "${def.name}.${ename}" cannot be required`)
    }
  }
}

/**
 * Topologically orders schemas so parent targets of `single` edges come before
 * children (reverse for delete). Cycles break deterministically by name.
 */
export function sortSchemasParentFirst(schemas: SchemaDef[]): SchemaDef[] {
  const byName = new Map<string, SchemaDef>()
  for (const s of schemas) byName.set(s.name, s)

  const visited = new Set<string>()
  const visiting = new Set<string>()
  const out: SchemaDef[] = []

  function visit(name: string) {
    if (visited.has(name) || visiting.has(name)) return
    const s = byName.get(name)
    if (!s) return
    visiting.add(name)
    for (const edge of Object.values(s.edges)) {
      if ((edge.cardinality ?? 'many') === 'single' && edge.target !== name && byName.has(edge.target)) {
        visit(edge.target)
      }
    }
    visiting.delete(name)
    visited.add(name)
    out.push(s)
  }

  for (const name of [...byName.keys()].sort()) {
    visit(name)
  }
  return out
}
