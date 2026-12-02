import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { devtools, redux, sanitizeDevtoolsSnapshot } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import { createStore } from 'zustand/vanilla'
import type { StoreApi } from 'zustand/vanilla'

type SentCall = [action: unknown, state: unknown]

type MockConnection = {
  subscribers: ((message: unknown) => void)[]
  api: {
    subscribe: ReturnType<typeof vi.fn>
    unsubscribe: ReturnType<typeof vi.fn>
    send: ReturnType<typeof vi.fn>
    init: ReturnType<typeof vi.fn>
    error: ReturnType<typeof vi.fn>
  }
}

let connector: {
  connect: ReturnType<typeof vi.fn>
  connection: MockConnection
}

const installConnector = (sendImpl?: (...args: unknown[]) => void) => {
  const connection: MockConnection = {
    subscribers: [],
    api: {
      subscribe: vi.fn((listener: (message: unknown) => void) => {
        connection.subscribers.push(listener)
        return () => {
          const index = connection.subscribers.indexOf(listener)
          if (index >= 0) connection.subscribers.splice(index, 1)
        }
      }),
      unsubscribe: vi.fn(() => {
        connection.subscribers.splice(0)
      }),
      send: vi.fn(sendImpl as never),
      init: vi.fn(),
      error: vi.fn(),
    },
  }
  connector = {
    connect: vi.fn(() => connection.api),
    connection,
  }
  ;(window as any).__REDUX_DEVTOOLS_EXTENSION__ = connector
  return connection
}

const dispatchMessage = (message: unknown) => {
  for (const subscriber of connector.connection.subscribers) {
    subscriber(message)
  }
}

const lastSend = (): any[] =>
  connector.connection.api.send.mock.lastCall as any[]

beforeEach(() => {
  installConnector()
})

afterEach(() => {
  ;(window as any).__REDUX_DEVTOOLS_EXTENSION__ = undefined
  vi.restoreAllMocks()
})

describe('sanitizeDevtoolsSnapshot', () => {
  it('passes JSON-safe primitives and structures through unchanged', () => {
    const value = {
      string: 'foo',
      number: 42,
      float: 1.5,
      boolean: true,
      nil: null,
      array: [1, 'two', false, null],
      nested: { a: { b: [1, 2, 3] } },
    }
    expect(sanitizeDevtoolsSnapshot(value)).toEqual(value)
  })

  it('masks functions with their readable name', () => {
    const named = function myAction() {}
    const arrow = () => {}
    const result = sanitizeDevtoolsSnapshot({
      named,
      arrow,
      anonymous: () => {},
    })
    expect(result).toEqual({
      named: '[Function: myAction]',
      arrow: '[Function: arrow]',
      anonymous: '[Function: anonymous]',
    })
    // A function with no inferred name gets a generic marker.
    expect(sanitizeDevtoolsSnapshot(() => {})).toBe('[Function]')
    expect(() => JSON.stringify(result)).not.toThrow()
  })

  it('masks bigints and symbols with readable descriptions', () => {
    const result = sanitizeDevtoolsSnapshot({
      big: 12345678901234567890n,
      sym: Symbol('secret'),
      bareSym: Symbol(),
    })
    expect(result).toEqual({
      big: '[BigInt: 12345678901234567890]',
      sym: '[Symbol: secret]',
      bareSym: '[Symbol]',
    })
  })

  it('breaks circular references instead of recursing forever', () => {
    const circular: any = { type: 'loop' }
    circular.self = circular
    circular.nested = { back: circular }

    const result = sanitizeDevtoolsSnapshot(circular) as any
    expect(result.type).toBe('loop')
    expect(result.self).toBe('[Circular]')
    expect(result.nested.back).toBe('[Circular]')
    expect(() => JSON.stringify(result)).not.toThrow()
  })

  it('renders built-in values as readable JSON-safe forms', () => {
    const result = sanitizeDevtoolsSnapshot({
      date: new Date(0),
      regexp: /abc/gi,
      error: new Error('boom'),
      map: new Map<string, number>([
        ['a', 1],
        ['b', 2],
      ]),
      set: new Set([1, 2, 3]),
      nan: Number.NaN,
      infinity: Number.POSITIVE_INFINITY,
    })
    expect(result).toEqual({
      date: '1970-01-01T00:00:00.000Z',
      regexp: '[RegExp: /abc/gi]',
      error: { name: 'Error', message: 'boom' },
      map: [
        ['a', 1],
        ['b', 2],
      ],
      set: [1, 2, 3],
      nan: null,
      infinity: null,
    })
  })

  it('truncates overlong strings with the omitted length', () => {
    const long = 'x'.repeat(5000)
    const result = sanitizeDevtoolsSnapshot(long) as string
    expect(result.startsWith('x'.repeat(500))).toBe(true)
    expect(result).toContain('[truncated 4500 chars]')
    expect(result.length).toBeLessThan(700)
  })

  it('caps deep nesting', () => {
    let deep: any = 'leaf'
    for (let i = 0; i < 200; i += 1) deep = { level: deep }
    const result = sanitizeDevtoolsSnapshot(deep)
    expect(() => JSON.stringify(result)).not.toThrow()
    expect(JSON.stringify(result).length).toBeLessThan(2000)
  })

  it('caps wide arrays and objects', () => {
    const wideArray = Array.from({ length: 100000 }, (_, i) => i)
    const wideObject = Object.fromEntries(
      Array.from({ length: 50000 }, (_, i) => [`key${i}`, i]),
    )

    const arraySnapshot = sanitizeDevtoolsSnapshot(wideArray) as unknown[]
    const objectSnapshot = sanitizeDevtoolsSnapshot(wideObject) as Record<
      string,
      unknown
    >

    expect(arraySnapshot.length).toBe(101)
    expect(arraySnapshot.at(-1)).toBe('[+99900 more items]')
    expect(Object.keys(objectSnapshot).length).toBe(101)
    expect(objectSnapshot.__zustandDevtoolsTruncated__).toBe(
      '[+49900 more keys]',
    )
    expect(() => {
      JSON.stringify(arraySnapshot)
      JSON.stringify(objectSnapshot)
    }).not.toThrow()
  })

  it('never throws on a property getter that throws', () => {
    const hostile = {
      get bad() {
        throw new Error('getter boom')
      },
      ok: 1,
    }
    expect(() => sanitizeDevtoolsSnapshot(hostile)).not.toThrow()
    const result = sanitizeDevtoolsSnapshot(hostile) as Record<string, unknown>
    expect(result.ok).toBe(1)
    expect(String(result.bad)).toContain('getter boom')
    expect(() => JSON.stringify(result)).not.toThrow()
  })
})

describe('replay phase', () => {
  it('does not record actions while time-traveling and resumes afterwards', () => {
    const api = createStore<{ count: number }>()(
      devtools(() => ({ count: 0 }), { enabled: true }),
    )

    api.setState({ count: 1 }, false, 'first')
    api.setState({ count: 2 }, false, 'second')
    expect(connector.connection.api.send).toHaveBeenCalledTimes(2)
    connector.connection.api.send.mockClear()

    for (const type of ['JUMP_TO_ACTION', 'JUMP_TO_STATE', 'ROLLBACK']) {
      dispatchMessage({
        type: 'DISPATCH',
        payload: { type },
        state: JSON.stringify({ count: 0 }),
      })
      expect(connector.connection.api.send).not.toHaveBeenCalled()
      expect(api.getState().count).toBe(0)
    }

    api.setState({ count: 3 }, false, 'third')
    expect(connector.connection.api.send).toHaveBeenCalledTimes(1)
    expect(lastSend()[0]).toEqual({ type: 'third' })
    expect(api.getState().count).toBe(3)
  })

  it('does not record the state applied through a devtools __setState action', () => {
    const api = createStore<{ count: number }>()(
      devtools(() => ({ count: 0 }), { enabled: true }),
    )
    connector.connection.api.send.mockClear()

    dispatchMessage({
      type: 'ACTION',
      payload: JSON.stringify({ type: '__setState', state: { count: 7 } }),
    })

    expect(api.getState().count).toBe(7)
    expect(connector.connection.api.send).not.toHaveBeenCalled()

    api.setState({ count: 8 }, false, 'after-replay')
    expect(lastSend()[0]).toEqual({ type: 'after-replay' })
  })

  it('suppresses re-entrant setStates fired by subscribers during replay', () => {
    const api = createStore<{ count: number }>()(
      devtools(() => ({ count: 0 }), { enabled: true }),
    )
    api.subscribe((state) => {
      if (state.count === 5) {
        // A listener reacting to the replayed state must not be recorded.
        api.setState({ count: 6 }, false, 'from-listener')
      }
    })

    connector.connection.api.send.mockClear()
    dispatchMessage({
      type: 'DISPATCH',
      payload: { type: 'JUMP_TO_STATE' },
      state: JSON.stringify({ count: 5 }),
    })

    expect(api.getState().count).toBe(6)
    expect(connector.connection.api.send).not.toHaveBeenCalled()

    api.setState({ count: 9 }, false, 'normal')
    expect(lastSend()[0]).toEqual({ type: 'normal' })
  })

  it('releases the replay marker when applying the state throws', () => {
    const api = createStore<{ count: number }>()(
      devtools(() => ({ count: 0 }), { enabled: true }),
    )
    // A subscriber throws once while the replay state is applied.
    let hasThrown = false
    api.subscribe(() => {
      if (!hasThrown) {
        hasThrown = true
        throw new Error('listener boom')
      }
    })

    expect(() =>
      dispatchMessage({
        type: 'DISPATCH',
        payload: { type: 'JUMP_TO_STATE' },
        state: JSON.stringify({ count: 1 }),
      }),
    ).toThrow('listener boom')

    // The replay phase must have been released: normal recording works again.
    api.setState({ count: 2 }, false, 'after-throw')
    expect(lastSend()[0]).toEqual({ type: 'after-throw' })
  })
})

describe('sanitized snapshots on the send boundary', () => {
  it('sends a JSON-safe bounded action while keeping the readable type', () => {
    const api = createStore<{ count: number }>()(
      devtools(() => ({ count: 0 }), { enabled: true }),
    )
    const circular: any = { type: 'bad-action' }
    circular.self = circular
    const originalAction = {
      type: 'bad-action',
      fn: () => {},
      big: 10n,
      sym: Symbol('x'),
      circular,
      date: new Date(0),
      payload: 'a'.repeat(5000),
    }

    api.setState({ count: 1 }, false, originalAction)

    const [sentAction] = lastSend()
    expect(sentAction.type).toBe('bad-action')
    expect(() => JSON.stringify(sentAction)).not.toThrow()
    expect(sentAction.fn).toBe('[Function: fn]')
    expect(sentAction.big).toBe('[BigInt: 10]')
    expect(sentAction.sym).toBe('[Symbol: x]')
    expect(sentAction.circular.type).toBe('bad-action')
    expect(sentAction.circular.self).toBe('[Circular]')
    expect(sentAction.date).toBe('1970-01-01T00:00:00.000Z')
    expect(String(sentAction.payload)).toContain('[truncated 4500 chars]')

    // The live action object is untouched by sanitization.
    expect(originalAction.fn).toEqual(expect.any(Function))
    expect(originalAction.big).toBe(10n)
    expect(originalAction.circular.self).toBe(originalAction.circular)
  })

  it('keeps every history entry when several actions carry bad fields', () => {
    const api = createStore<{ count: number }>()(
      devtools(() => ({ count: 0 }), { enabled: true }),
    )

    for (const type of ['one', 'two', 'three']) {
      const cyclic: any = { type }
      cyclic.me = cyclic
      api.setState(
        { count: Number(type === 'one' ? 1 : type === 'two' ? 2 : 3) },
        false,
        {
          type,
          cyclic,
          big: 1n,
        },
      )
    }

    const calls = connector.connection.api.send.mock.calls as SentCall[]
    expect(calls).toHaveLength(3)
    expect(calls.map(([action]) => (action as { type: string }).type)).toEqual([
      'one',
      'two',
      'three',
    ])
    for (const [action] of calls) {
      expect(() => JSON.stringify(action)).not.toThrow()
    }
  })

  it('forwards the live state (with action functions) unchanged', () => {
    const api = createStore(
      devtools(
        () => ({
          count: 0,
          setCount: (count: number) =>
            api.setState({ count }, false, 'set-count'),
        }),
        { enabled: true },
      ),
    )

    api.setState({ count: 1 }, false, 'set-count')
    const [, sentState] = lastSend()
    expect(sentState.count).toBe(1)
    expect(sentState.setCount).toEqual(expect.any(Function))
  })

  it('falls back to the readable action name when delivery keeps failing', () => {
    installConnector(() => {
      throw new Error('DataCloneError: could not serialize')
    })
    const api = createStore<{ count: number }>()(
      devtools(() => ({ count: 0 }), { enabled: true }),
    )

    expect(() =>
      api.setState({ count: 1 }, false, { type: 'doomed', weird: 1n }),
    ).not.toThrow()
    expect(api.getState().count).toBe(1)

    const calls = connector.connection.api.send.mock.calls as SentCall[]
    expect(calls.length).toBeGreaterThanOrEqual(3)
    const finalCall = calls.at(-1)!
    expect(finalCall[0]).toEqual({ type: 'doomed' })
    expect(finalCall[1]).toBeUndefined()
  })

  it('prefixes the store name and sanitizes the action on a shared connection', () => {
    const name = 'safety-shared'
    const api = createStore(
      devtools(() => ({ count: 0 }), {
        enabled: true,
        name,
        store: 'store-a',
      }),
    )

    api.setState({ count: 2 }, false, { type: 'update', bad: 1n })

    const [sentAction, sentState] = lastSend() as [
      { type: string; bad: unknown },
      Record<string, unknown>,
    ]
    expect(sentAction.type).toBe('store-a/update')
    expect(sentAction.bad).toBe('[BigInt: 1]')
    expect(sentState).toEqual({ 'store-a': { count: 2 } })

    api.devtools.cleanup()
  })
})

describe('compatibility', () => {
  it('works without the DevTools extension and never sanitizes the live setter', () => {
    ;(window as any).__REDUX_DEVTOOLS_EXTENSION__ = undefined
    const api = createStore<{ count: number }>()(
      devtools(() => ({ count: 0 }), { enabled: true }),
    )

    expect(() =>
      api.setState({ count: 1 }, false, { type: 'plain', weird: () => {} }),
    ).not.toThrow()
    expect(api.getState().count).toBe(1)
    expect((api as any).devtools).toBeUndefined()
  })

  it('keeps Redux dispatching and passes the original action to the reducer', () => {
    const receivedActions: unknown[] = []
    const api = createStore(
      devtools(
        redux(
          (state: { count: number }, action: { type: string }) => {
            receivedActions.push(action)
            return {
              count: state.count + (action.type === 'INCREMENT' ? 1 : 0),
            }
          },
          { count: 0 },
        ),
        { enabled: true },
      ),
    )

    const cyclic: any = { type: 'INCREMENT' }
    cyclic.self = cyclic
    const action = { type: 'INCREMENT', handler: () => {}, cyclic }
    ;(
      api as StoreApi<{ count: number }> & {
        dispatch: (a: unknown) => unknown
      }
    ).dispatch(action)

    expect(api.getState().count).toBe(1)
    // The reducer received the original, unsanitized action.
    expect(receivedActions[0]).toBe(action)
    expect((receivedActions[0] as any).handler).toEqual(expect.any(Function))

    const [sentAction] = lastSend()
    expect(sentAction.type).toBe('INCREMENT')
    expect(sentAction.handler).toBe('[Function: handler]')
    expect(() => JSON.stringify(lastSend()[0])).not.toThrow()
  })

  it('keeps Immer draft updates and time-travel working', () => {
    const api = createStore<{ count: number; inc: () => void }>()(
      devtools(
        immer((set) => ({
          count: 0,
          inc: () =>
            set(
              (draft) => {
                draft.count += 1
              },
              false,
              'inc',
            ),
        })),
        { enabled: true },
      ),
    )

    api.getState().inc()
    expect(api.getState().count).toBe(1)
    expect(lastSend()[0]).toEqual({ type: 'inc' })
    expect((lastSend()[1] as { count: number }).count).toBe(1)

    connector.connection.api.send.mockClear()
    dispatchMessage({
      type: 'DISPATCH',
      payload: { type: 'JUMP_TO_ACTION' },
      state: JSON.stringify({ count: 0 }),
    })

    expect(api.getState().count).toBe(0)
    expect(connector.connection.api.send).not.toHaveBeenCalled()

    api.getState().inc()
    expect(api.getState().count).toBe(1)
    expect(lastSend()[0]).toEqual({ type: 'inc' })
  })
})
