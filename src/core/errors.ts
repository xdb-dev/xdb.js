/**
 * Structured error model shared across core, store, drivers, collections, and sync.
 * Codes match Go xdb v0.2 plus client-side VALIDATION and UNAVAILABLE.
 */

export type ErrorCode =
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'CONFLICT'
  | 'UNIQUE_VIOLATION'
  | 'INVALID_ARGUMENT'
  | 'SCHEMA_VIOLATION'
  | 'CROSS_NAMESPACE_TX'
  | 'DESTRUCTIVE_MIGRATION'
  | 'UNSUPPORTED'
  | 'NOT_IMPLEMENTED'
  | 'VALIDATION'
  | 'UNAVAILABLE'

export interface ValidationIssue {
  path?: Array<string | number>
  message: string
}

export interface XDBErrorOptions {
  uri?: string
  hint?: string
  issues?: ValidationIssue[]
  cause?: unknown
}

export class XDBError extends Error {
  readonly code: ErrorCode
  readonly uri?: string
  readonly hint?: string
  readonly issues?: ValidationIssue[]

  constructor(code: ErrorCode, message: string, opts: XDBErrorOptions = {}) {
    const full = opts.uri ? `xdb [${code}] ${opts.uri}: ${message}` : `xdb [${code}]: ${message}`
    super(full, opts.cause !== undefined ? { cause: opts.cause } : undefined)
    this.name = 'XDBError'
    this.code = code
    if (opts.uri !== undefined) this.uri = opts.uri
    if (opts.hint !== undefined) this.hint = opts.hint
    if (opts.issues !== undefined) this.issues = opts.issues
  }
}

export function isXDBError(err: unknown, code?: ErrorCode): err is XDBError {
  if (!(err instanceof XDBError)) return false
  return code === undefined || err.code === code
}

export const notFound = (message: string, opts?: XDBErrorOptions) =>
  new XDBError('NOT_FOUND', message, opts)

export const alreadyExists = (message: string, opts?: XDBErrorOptions) =>
  new XDBError('ALREADY_EXISTS', message, opts)

export const conflict = (message: string, opts?: XDBErrorOptions) =>
  new XDBError('CONFLICT', message, opts)

export const uniqueViolation = (message: string, opts?: XDBErrorOptions) =>
  new XDBError('UNIQUE_VIOLATION', message, opts)

export const invalidArgument = (message: string, opts?: XDBErrorOptions) =>
  new XDBError('INVALID_ARGUMENT', message, opts)

export const invalidURI = (message: string, uri?: string) =>
  new XDBError('INVALID_ARGUMENT', `invalid URI: ${message}`, uri ? { uri } : undefined)

export const invalidFilter = (message: string, hint?: string) =>
  new XDBError('INVALID_ARGUMENT', `invalid filter: ${message}`, hint ? { hint } : undefined)

export const schemaViolation = (message: string, opts?: XDBErrorOptions) =>
  new XDBError('SCHEMA_VIOLATION', message, opts)

export const crossNamespaceTx = (message: string, opts?: XDBErrorOptions) =>
  new XDBError('CROSS_NAMESPACE_TX', message, opts)

export const destructiveMigration = (message: string, opts?: XDBErrorOptions) =>
  new XDBError('DESTRUCTIVE_MIGRATION', message, opts)

export const unsupported = (message: string, opts?: XDBErrorOptions) =>
  new XDBError('UNSUPPORTED', message, opts)

export const validation = (message: string, issues?: ValidationIssue[], opts?: XDBErrorOptions) =>
  new XDBError('VALIDATION', message, { ...opts, issues })

export const unavailable = (message: string, opts?: XDBErrorOptions) =>
  new XDBError('UNAVAILABLE', message, opts)
