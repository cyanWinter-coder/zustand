/// <reference types="node" />

import { act, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import type { PersistStorage, StorageValue } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'

type State = { count: number }

const quotaError = () => {
  const error = new Error('QuotaExceededError')
  error.name = 'QuotaExceededError'
  return error
}

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

const deferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('persist transactional migration writes', () => {
  it('does not publish the migrated state when the migration write hits quota', async () => {
    const oldSnapshot = JSON.stringify({ state: { count: 42 }, version: 1 })
    let stored = oldSnapshot
    const setItem = vi.fn((_name: string, _value: string) => {
      throw quotaError()
    })
    const storage = {
      getItem: () => stored,
      setItem,
      removeItem: vi.fn(() => {
        stored = null as unknown as string
      }),
    }
    const onRehydrate = vi.fn()

    const store = createStore(
      persist<State>(() => ({ count: 0 }), {
        name: 'atomic-quota-sync',
        version: 2,
        storage: createJSONStorage<State>(() => storage),
        migrate: () => ({ count: 99 }),
        onRehydrateStorage: () => onRehydrate,
        skipHydration: true,
      }),
    )

    const listener = vi.fn()
    store.subscribe(listener)
    const onFinishHydration = vi.fn()
    store.persist.onFinishHydration(onFinishHydration)

    const hydration = store.persist.rehydrate()

    // The synchronous storage + migration + failed write settle within
    // rehydrate(); the candidate must never have been published.
    expect(store.getState()).toEqual({ count: 0 })
    expect(store.persist.hasHydrated()).toBe(false)
    expect(listener).not.toHaveBeenCalled()
    expect(onFinishHydration).not.toHaveBeenCalled()
    expect(store.persist.getBaseline()).toBeUndefined()

    // The migration write was attempted with the new versioned envelope...
    expect(setItem).toHaveBeenCalledExactlyOnceWith(
      'atomic-quota-sync',
      JSON.stringify({ state: { count: 99 }, version: 2 }),
    )
    // ...but the old snapshot is still the one in storage.
    expect(stored).toBe(oldSnapshot)

    expect(onRehydrate).toHaveBeenCalledExactlyOnceWith(
      undefined,
      expect.objectContaining({ name: 'QuotaExceededError' }),
    )
    expect(onRehydrate.mock.calls[0]?.[1]).toBeInstanceOf(Error)
    expect((onRehydrate.mock.calls[0]?.[1] as Error).message).toBe(
      'QuotaExceededError',
    )

    await hydration
    // rehydrate() resolves instead of rejecting; the error is reported via
    // the onRehydrateStorage completion callback.
    expect(store.getState()).toEqual({ count: 0 })
    expect(listener).not.toHaveBeenCalled()
    expect(onFinishHydration).not.toHaveBeenCalled()
  })

  it('keeps the initial state when auto hydration fails the synchronous migration write', () => {
    const oldSnapshot = JSON.stringify({ state: { count: 42 }, version: 1 })
    const storage = {
      getItem: () => oldSnapshot,
      setItem: () => {
        throw quotaError()
      },
      removeItem: () => {},
    }
    const onRehydrate = vi.fn()

    // No skipHydration: the whole synchronous transaction runs during create().
    const useBoundStore = create(
      persist<State>(() => ({ count: 0 }), {
        name: 'atomic-auto-quota',
        version: 2,
        storage: createJSONStorage<State>(() => storage),
        migrate: () => ({ count: 99 }),
        onRehydrateStorage: () => onRehydrate,
      }),
    )

    // The unpublished migrated candidate must not leak through the middleware
    // return value that createStore assigns as the initial state either.
    expect(useBoundStore.getState()).toEqual({ count: 0 })
    expect(useBoundStore.persist.hasHydrated()).toBe(false)
    expect(useBoundStore.persist.getBaseline()).toBeUndefined()
    expect(onRehydrate).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ name: 'QuotaExceededError' }),
    )
  })

  it('writes the migrated snapshot before publishing and notifies once', async () => {
    const order: string[] = []
    const setItem = vi.fn((_name: string, _value: StorageValue<State>) => {
      order.push('write')
    })
    const storage: PersistStorage<State> = {
      getItem: () => ({ state: { count: 42 }, version: 1 }),
      setItem,
      removeItem: vi.fn(),
    }

    const store = createStore(
      persist<State>(() => ({ count: 0 }), {
        name: 'atomic-success-order',
        version: 2,
        storage,
        migrate: () => ({ count: 99 }),
        skipHydration: true,
      }),
    )

    const listener = vi.fn((state: State) =>
      order.push(`notify:${state.count}`),
    )
    store.subscribe(listener)

    await store.persist.rehydrate()

    expect(order).toEqual(['write', 'notify:99'])
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener.mock.calls[0]?.[0]).toEqual({ count: 99 })
    expect(store.getState()).toEqual({ count: 99 })
    expect(store.persist.hasHydrated()).toBe(true)
    expect(setItem).toHaveBeenCalledExactlyOnceWith('atomic-success-order', {
      state: { count: 99 },
      version: 2,
    })
    expect(store.persist.getBaseline()).toEqual({
      state: { count: 99 },
      version: 2,
    })
  })

  it('skips the write and publication when asynchronous migration rejects', async () => {
    const migration = deferred<State>()
    const setItem = vi.fn()
    const onRehydrate = vi.fn()
    const storage: PersistStorage<State> = {
      getItem: () => ({ state: { count: 42 }, version: 1 }),
      setItem,
      removeItem: vi.fn(),
    }

    const store = createStore(
      persist<State>(() => ({ count: 0 }), {
        name: 'atomic-migrate-reject',
        version: 2,
        storage,
        migrate: () => migration.promise,
        onRehydrateStorage: () => onRehydrate,
        skipHydration: true,
      }),
    )

    const listener = vi.fn()
    store.subscribe(listener)

    const hydration = store.persist.rehydrate()
    expect(setItem).not.toHaveBeenCalled()

    const error = new Error('migrate failed')
    migration.reject(error)
    await Promise.all([hydration, migration.promise.catch(() => {})])

    expect(store.getState()).toEqual({ count: 0 })
    expect(listener).not.toHaveBeenCalled()
    expect(setItem).not.toHaveBeenCalled()
    expect(store.persist.hasHydrated()).toBe(false)
    expect(store.persist.getBaseline()).toBeUndefined()
    expect(onRehydrate).toHaveBeenCalledExactlyOnceWith(undefined, error)
  })

  it('does not publish when an asynchronous migration write rejects', async () => {
    const write = deferred<void>()
    const setItem = vi.fn(() => write.promise)
    const onRehydrate = vi.fn()
    const storage: PersistStorage<State> = {
      getItem: () => ({ state: { count: 42 }, version: 1 }),
      setItem,
      removeItem: vi.fn(),
    }

    const store = createStore(
      persist<State>(() => ({ count: 0 }), {
        name: 'atomic-write-reject',
        version: 2,
        storage,
        migrate: () => ({ count: 99 }),
        onRehydrateStorage: () => onRehydrate,
        skipHydration: true,
      }),
    )

    const listener = vi.fn()
    store.subscribe(listener)

    const hydration = store.persist.rehydrate()
    expect(setItem).toHaveBeenCalledOnce()
    expect(store.persist.hasHydrated()).toBe(false)
    expect(listener).not.toHaveBeenCalled()

    const error = quotaError()
    write.reject(error)
    await Promise.all([hydration, write.promise.catch(() => {})])

    expect(store.getState()).toEqual({ count: 0 })
    expect(listener).not.toHaveBeenCalled()
    expect(store.persist.hasHydrated()).toBe(false)
    expect(store.persist.getBaseline()).toBeUndefined()
    expect(onRehydrate).toHaveBeenCalledExactlyOnceWith(undefined, error)
  })

  it('keeps the old snapshot and allows a later successful rehydrate after quota recovers', async () => {
    let writeFails = true
    let storedEnvelope: { state: State; version: number } = {
      state: { count: 42 },
      version: 1,
    }
    const storage: PersistStorage<State> = {
      getItem: () => storedEnvelope,
      setItem: vi.fn((_name, value) => {
        if (writeFails) {
          throw quotaError()
        }
        storedEnvelope = value
      }),
      removeItem: vi.fn(),
    }

    const store = createStore(
      persist<State>(() => ({ count: 0 }), {
        name: 'atomic-recovery',
        version: 2,
        storage,
        migrate: (persisted) => ({ count: (persisted as State).count * 10 }),
        skipHydration: true,
      }),
    )

    const listener = vi.fn()
    store.subscribe(listener)

    // First rehydration: migration succeeds but the write fails (quota full).
    await store.persist.rehydrate()
    expect(store.getState()).toEqual({ count: 0 })
    expect(listener).not.toHaveBeenCalled()
    expect(storedEnvelope).toEqual({ state: { count: 42 }, version: 1 })
    expect(store.persist.getBaseline()).toBeUndefined()

    // Quota recovers: rehydration reads the untouched old snapshot again,
    // migrates and commits; exactly one publication reaches subscribers.
    writeFails = false
    await store.persist.rehydrate()

    expect(store.getState()).toEqual({ count: 420 })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener.mock.calls[0]?.[0]).toEqual({ count: 420 })
    expect(storedEnvelope).toEqual({ state: { count: 420 }, version: 2 })
    expect(store.persist.getBaseline()).toEqual({
      state: { count: 420 },
      version: 2,
    })
  })

  it('applies partialize to the migrated state written before publication', async () => {
    const setItem = vi.fn()
    const storage: PersistStorage<{ count: number }> = {
      getItem: () => ({ state: { count: 42 }, version: 1 }),
      setItem,
      removeItem: vi.fn(),
    }

    const store = createStore(
      persist(() => ({ count: 0, label: 'initial' }), {
        name: 'atomic-partialize',
        version: 2,
        storage,
        migrate: () => ({ count: 99 }),
        partialize: (state) => ({ count: state.count }),
        skipHydration: true,
      }),
    )

    await store.persist.rehydrate()

    expect(setItem).toHaveBeenCalledExactlyOnceWith('atomic-partialize', {
      state: { count: 99 },
      version: 2,
    })
    // The published memory state keeps the non-persisted fields.
    expect(store.getState()).toEqual({ count: 99, label: 'initial' })
  })

  it('round-trips a migration through the real window.localStorage', () => {
    const name = 'atomic-real-localstorage'
    window.localStorage.setItem(
      name,
      JSON.stringify({ state: { count: 7 }, version: 1 }),
    )
    const onRehydrate = vi.fn()

    try {
      const useBoundStore = create(
        persist<State>(() => ({ count: 0 }), {
          name,
          version: 2,
          storage: createJSONStorage(() => window.localStorage),
          migrate: (persisted) => ({
            count: (persisted as State).count + 100,
          }),
          onRehydrateStorage: () => onRehydrate,
        }),
      )

      // Sync storage + sync migration + sync write complete during create().
      expect(useBoundStore.getState()).toEqual({ count: 107 })
      expect(onRehydrate).toHaveBeenCalledWith({ count: 107 }, undefined)
      expect(JSON.parse(window.localStorage.getItem(name) ?? '{}')).toEqual({
        state: { count: 107 },
        version: 2,
      })
      expect(useBoundStore.persist.getBaseline()).toEqual({
        state: { count: 107 },
        version: 2,
      })
    } finally {
      window.localStorage.removeItem(name)
    }
  })

  it('keeps a React selector on the initial slice when the migration write fails', async () => {
    const write = deferred<void>()
    const rawStorage = {
      getItem: () => JSON.stringify({ state: { count: 42 }, version: 1 }),
      setItem: () => write.promise,
      removeItem: () => {},
    }
    const onRehydrate = vi.fn()

    const useBoundStore = create(
      persist<State>(() => ({ count: 0 }), {
        name: 'atomic-react-selector',
        version: 2,
        storage: createJSONStorage<State>(() => rawStorage),
        migrate: () => ({ count: 99 }),
        onRehydrateStorage: () => onRehydrate,
      }),
    )

    let renders = 0
    function Counter() {
      renders += 1
      const count = useBoundStore((state) => state.count)
      return <div>count: {count}</div>
    }

    render(<Counter />)
    expect(screen.getByText('count: 0')).toBeInTheDocument()
    expect(renders).toBe(1)

    await act(async () => {
      write.reject(quotaError())
      await write.promise.catch(() => {})
    })

    // The migrated value was never published, so the selector never sees 99
    // and the component does not re-render from the failed transaction.
    expect(screen.getByText('count: 0')).toBeInTheDocument()
    expect(renders).toBe(1)
    expect(useBoundStore.getState()).toEqual({ count: 0 })
    expect(useBoundStore.persist.hasHydrated()).toBe(false)
    expect(onRehydrate).toHaveBeenCalledExactlyOnceWith(
      undefined,
      expect.objectContaining({ name: 'QuotaExceededError' }),
    )
  })
})
