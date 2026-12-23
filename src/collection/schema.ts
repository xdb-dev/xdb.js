/**
 * Maps a Zod (v3/v4) or Standard Schema into an XDB v0.2 SchemaDef (`strict` or `kv`)
 * and validates items on insert/update.
 */

import { validation, type ValidationIssue } from '../core/errors.js'
import { defineSchema, isSystemAttr, type EdgeDef, type FieldDef, type SchemaDef, type SchemaMode } from '../core/schema.js'
import type { Kind } from '../core/value.js'

interface StandardSchemaV1 {
  '~standard': {
    validate(value: unknown): { value: unknown } | { issues: ReadonlyArray<{ message: string; path?: ReadonlyArray<unknown> }> }
  }
}

function isStandardSchema(s: unknown): s is StandardSchemaV1 {
  return typeof s === 'object' && s !== null && '~standard' in s
}

export function parseItem<T>(schema: unknown, raw: unknown): T {
  if (!schema) return raw as T
  if (isStandardSchema(schema)) {
    const res = schema['~standard'].validate(raw)
    if ('issues' in res && res.issues) {
      const issues: ValidationIssue[] = res.issues.map((i) => ({
        message: i.message,
        path: i.path?.map((p) => (typeof p === 'object' && p !== null && 'key' in p ? String((p as { key: unknown }).key) : String(p))),
      }))
      throw validation(issues.map((i) => i.message).join('; ') || 'validation failed', issues)
    }
    return (res as { value: T }).value
  }
  const maybeZod = schema as { safeParse?: (v: unknown) => { success: boolean; data?: T; error?: { issues: Array<{ message: string; path: Array<string | number> }> } } }
  if (typeof maybeZod.safeParse === 'function') {
    const res = maybeZod.safeParse(raw)
    if (!res.success) {
      const issues = res.error?.issues.map((i) => ({ message: i.message, path: i.path })) ?? []
      throw validation(issues.map((i) => i.message).join('; ') || 'validation failed', issues)
    }
    return res.data as T
  }
  return raw as T
}

/** Extracts an XDB v0.2 `SchemaDef` from an optional Zod schema + edge declarations. */
export function schemaDefFromZod(opts: {
  name: string
  ns?: string
  mode?: SchemaMode
  schema?: unknown
  edges?: Record<string, EdgeDef>
  fields?: Record<string, FieldDef>
}): SchemaDef {
  const mode: SchemaMode = opts.mode ?? (opts.schema || opts.fields ? 'strict' : 'kv')
  if (mode === 'kv') {
    return defineSchema({ name: opts.name, ns: opts.ns, mode: 'kv', edges: opts.edges })
  }

  const edges = opts.edges ?? {}
  const fields: Record<string, FieldDef> = {}

  const shape = extractZodShape(opts.schema)
  if (shape) {
    for (const [key, fieldSchema] of Object.entries(shape)) {
      if (isSystemAttr(key)) continue
      // Single edges live in `edges`, not `fields`.
      if (Object.prototype.hasOwnProperty.call(edges, key)) continue
      fields[key] = zodFieldToFieldDef(fieldSchema)
    }
  }

  for (const [k, f] of Object.entries(opts.fields ?? {})) {
    if (!isSystemAttr(k) && !Object.prototype.hasOwnProperty.call(edges, k)) {
      fields[k] = f
    }
  }

  return defineSchema({
    name: opts.name,
    ns: opts.ns,
    mode: 'strict',
    fields,
    edges,
  })
}

function extractZodShape(schema: unknown): Record<string, unknown> | null {
  if (!schema || typeof schema !== 'object') return null
  const s = schema as Record<string, any>
  if (typeof s.shape === 'object' && s.shape !== null) return s.shape
  if (typeof s._def?.shape === 'function') return s._def.shape()
  if (typeof s._def?.shape === 'object' && s._def.shape !== null) return s._def.shape
  if (typeof s.def?.shape === 'object' && s.def.shape !== null) return s.def.shape
  return null
}

function zodFieldToFieldDef(fieldSchema: unknown): FieldDef {
  let cur: any = fieldSchema
  let required = true
  let defaultVal: unknown = undefined

  // Unwrap optional / nullable / default / pipe / transform wrappers (Zod v3 & v4).
  for (let depth = 0; depth < 8 && cur && typeof cur === 'object'; depth++) {
    const def = cur.def ?? cur._def ?? cur._zod?.def
    const typeName: string = def?.type ?? def?.typeName ?? ''
    if (typeName === 'optional' || typeName === 'ZodOptional') {
      required = false
      cur = def.innerType
      continue
    }
    if (typeName === 'nullable' || typeName === 'ZodNullable') {
      required = false
      cur = def.innerType
      continue
    }
    if (typeName === 'default' || typeName === 'ZodDefault') {
      required = false
      defaultVal = typeof def.defaultValue === 'function' ? def.defaultValue() : def.defaultValue
      cur = def.innerType
      continue
    }
    if (typeName === 'pipe' || typeName === 'ZodPipeline') {
      cur = def.out ?? def.in
      continue
    }
    if (typeName === 'effects' || typeName === 'ZodEffects') {
      cur = def.schema
      continue
    }
    break
  }

  const def = cur?.def ?? cur?._def ?? cur?._zod?.def
  const typeName: string = def?.type ?? def?.typeName ?? ''
  let kind: Kind = 'json'

  if (typeName === 'string' || typeName === 'ZodString' || typeName === 'enum' || typeName === 'ZodEnum' || typeName === 'literal' || typeName === 'ZodLiteral') {
    kind = 'string'
  } else if (typeName === 'number' || typeName === 'ZodNumber') {
    const checks: any[] = def?.checks ?? []
    const isInt = checks.some(
      (c) =>
        c?.kind === 'int' ||
        c?.def?.format === 'safeint' ||
        c?._zod?.def?.format === 'safeint' ||
        c?.isInt === true,
    ) || def?.format === 'safeint'
    kind = isInt ? 'int' : 'float'
  } else if (typeName === 'int') {
    kind = 'int'
  } else if (typeName === 'boolean' || typeName === 'ZodBoolean') {
    kind = 'bool'
  } else if (typeName === 'date' || typeName === 'ZodDate') {
    kind = 'time'
  } else if (typeName === 'instanceof' && def?.cls === Uint8Array) {
    kind = 'bytes'
  } else {
    kind = 'json'
  }

  return {
    type: kind,
    ...(required ? { required: true } : {}),
    ...(defaultVal !== undefined ? { default: defaultVal as any } : {}),
  }
}
