import { IDBFactory } from 'fake-indexeddb'
import { runDriverSuite } from '../drivertest/suite.js'
import { idb } from './idb.js'

let counter = 0
runDriverSuite('idb', () => idb(`xdb-test-${++counter}`, { factory: new IDBFactory() }))
