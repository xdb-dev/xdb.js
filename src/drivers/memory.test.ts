import { runDriverSuite } from '../drivertest/suite.js'
import { memory } from './memory.js'

runDriverSuite('memory', () => memory())
