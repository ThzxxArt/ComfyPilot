import { describe, expect, it } from 'vitest'
import { isChildAlive } from '../../src/main/services/instance/liveness'

describe('isChildAlive (0.2.7 WP4)', () => {
  it('treats a child without exit or signal as alive', () => {
    expect(isChildAlive({ exitCode: null, signalCode: null })).toBe(true)
  })

  it('keeps mocks that omit signalCode/exitCode alive (nullish checks)', () => {
    expect(isChildAlive({ exitCode: null })).toBe(true)
    expect(isChildAlive({})).toBe(true)
    expect(isChildAlive({ signalCode: null })).toBe(true)
  })

  it('treats a signal-killed child with exitCode null as exited', () => {
    expect(isChildAlive({ exitCode: null, signalCode: 'SIGKILL' })).toBe(false)
    expect(isChildAlive({ exitCode: null, signalCode: 'SIGTERM' })).toBe(false)
  })

  it('treats a normal exit as exited', () => {
    expect(isChildAlive({ exitCode: 0, signalCode: null })).toBe(false)
    expect(isChildAlive({ exitCode: 1, signalCode: null })).toBe(false)
    expect(isChildAlive({ exitCode: 0, signalCode: 'SIGTERM' })).toBe(false)
  })

  it('treats missing handles as not alive', () => {
    expect(isChildAlive(undefined)).toBe(false)
    expect(isChildAlive(null)).toBe(false)
  })
})
