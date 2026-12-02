import { afterEach, describe, expect, it, vi } from 'vitest'
import { subscribeWithSelector } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'

describe('listener notification resilience', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('commits the state atomically before any listener runs', () => {
    const store = createStore(() => ({ count: 0 }))
    const observed: Array<{ arg: number; read: number }> = []

    store.subscribe((state) => {
      observed.push({ arg: state.count, read: store.getState().count })
    })

    store.setState({ count: 1 })

    expect(observed).toEqual([{ arg: 1, read: 1 }])
    expect(store.getState().count).toBe(1)
  })

  it('notifies listeners in stable subscription order with state and prevState', () => {
    const store = createStore(() => ({ count: 0 }))
    const calls: Array<[number, number]> = []

    store.subscribe((state, prev) => calls.push([state.count, prev.count]))
    store.subscribe((state, prev) => calls.push([state.count, prev.count]))
    store.subscribe((state, prev) => calls.push([state.count, prev.count]))

    store.setState({ count: 1 })

    expect(calls).toEqual([
      [1, 0],
      [1, 0],
      [1, 0],
    ])
  })

  it('preserves partial merge and replace semantics', () => {
    const partial = createStore(() => ({ a: 1, b: 2 }))
    partial.setState({ b: 3 })
    expect(partial.getState()).toEqual({ a: 1, b: 3 })

    const replaced = createStore<{ a: number } | { b: number }>(() => ({
      a: 1,
    }))
    replaced.setState({ b: 2 }, true)
    expect(replaced.getState()).toEqual({ b: 2 })
  })

  it('isolates a throwing listener so later listeners still run', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failure = new Error('listener-boom')
    const later = vi.fn()
    const last = vi.fn()
    const store = createStore(() => ({ count: 0 }))

    store.subscribe(() => {
      throw failure
    })
    store.subscribe(later)
    store.subscribe(last)

    expect(() => store.setState({ count: 1 })).not.toThrow()

    expect(later).toHaveBeenCalledTimes(1)
    expect(later).toHaveBeenCalledWith({ count: 1 }, { count: 0 })
    expect(last).toHaveBeenCalledTimes(1)
    expect(consoleError).toHaveBeenCalledTimes(1)
    expect(consoleError).toHaveBeenCalledWith(failure)
  })

  it('reports every failing listener while keeping the others running', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const firstError = new Error('first')
    const secondError = new Error('second')
    const healthy = vi.fn()
    const store = createStore(() => ({ count: 0 }))

    store.subscribe(() => {
      throw firstError
    })
    store.subscribe(healthy)
    store.subscribe(() => {
      throw secondError
    })

    store.setState({ count: 1 })

    expect(healthy).toHaveBeenCalledTimes(1)
    expect(consoleError).toHaveBeenCalledTimes(2)
    expect(consoleError.mock.calls.map((call) => call[0])).toEqual([
      firstError,
      secondError,
    ])
  })

  it('keeps notifying healthy listeners across updates with failing listeners', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const healthy = vi.fn()
    const store = createStore(() => ({ count: 0 }))

    store.subscribe(() => {
      throw new Error('always-fails')
    })
    store.subscribe(healthy)

    store.setState({ count: 1 })
    store.setState({ count: 2 })

    expect(healthy).toHaveBeenCalledTimes(2)
    expect(healthy.mock.calls.map((call) => call[0].count)).toEqual([1, 2])
    expect(store.getState().count).toBe(2)
  })

  it('does not interrupt the dispatch when a listener synchronously setStates', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const second = vi.fn()
    const third = vi.fn()
    const store = createStore(() => ({ count: 0 }))

    store.subscribe((state) => {
      if (state.count === 1) {
        store.setState({ count: 2 })
      }
    })
    store.subscribe(second)
    store.subscribe(third)

    expect(() => store.setState({ count: 1 })).not.toThrow()
    expect(store.getState().count).toBe(2)
    // Every listener of the original dispatch is reached despite the
    // re-entrant update.
    expect(second).toHaveBeenCalled()
    expect(third).toHaveBeenCalled()
  })

  it('notifies from a stable snapshot: subscriptions added mid-dispatch wait', () => {
    const events: string[] = []
    const store = createStore(() => ({ count: 0 }))

    store.subscribe(() => {
      events.push('first')
      store.subscribe(() => events.push('added'))
    })
    store.subscribe(() => events.push('second'))

    store.setState({ count: 1 })
    expect(events).toEqual(['first', 'second'])

    store.setState({ count: 2 })
    expect(events).toEqual(['first', 'second', 'first', 'second', 'added'])
  })

  it('isolates errors raised by subscribeWithSelector selectors', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const rawListener = vi.fn()
    const selectedListener = vi.fn()
    const store = createStore(subscribeWithSelector(() => ({ count: 0 })))

    store.subscribe((state: { count: number }) => {
      if (state.count > 0) {
        throw new Error('selector-boom')
      }
      return state.count
    }, selectedListener)
    store.subscribe(rawListener)

    expect(() => store.setState({ count: 1 })).not.toThrow()
    expect(rawListener).toHaveBeenCalledTimes(1)
    expect(selectedListener).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledWith(expect.any(Error))

    // The store keeps working after the isolated failure.
    store.setState({ count: 2 })
    expect(rawListener).toHaveBeenCalledTimes(2)
  })

  it('keeps unsubscribe working for subsequent updates', () => {
    const listener = vi.fn()
    const store = createStore(() => ({ count: 0 }))
    const unsubscribe = store.subscribe(listener)

    store.setState({ count: 1 })
    unsubscribe()
    store.setState({ count: 2 })

    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith({ count: 1 }, { count: 0 })
  })
})
