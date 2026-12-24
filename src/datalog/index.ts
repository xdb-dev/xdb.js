export {
  KVTripleIndex,
  MAX_VAE_STRING_LENGTH,
  attachKVIndex,
  scalarValueKey,
} from './index-kv.js'
export type { Fact } from './index-kv.js'
export { datalog, evaluateDatalog, isVar, liveDatalog } from './engine.js'
export type {
  Bindings,
  DatalogQuery,
  DatalogRuleBranch,
  PatternClause,
  Var,
  WhereClause,
} from './engine.js'
