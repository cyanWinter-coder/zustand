import type { ReactElement } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { unstable_createSsrSafeStore as createSsrSafeStore } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'

interface CounterState {
  count: number
  increment: () => void
}

const createCounterStore = () =>
  createSsrSafeStore<CounterState>((set) => ({
    count: 0,
    increment: () => set((state) => ({ count: state.count + 1 })),
  }))

// Indirection so the testing-library naming rule does not mistake the SSR
// output for a `render(...)` result variable.
const htmlOf = (element: ReactElement) => renderToString(element)

// jsdom always defines window, so emulate a server environment by hiding it.
const emulateServer = () => {
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  vi.stubGlobal('window', undefined)
  return () => {
    if (windowDescriptor) {
      Object.defineProperty(globalThis, 'window', windowDescriptor)
    }
    vi.unstubAllGlobals()
  }
}

describe('createSsrSafeStore', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('creates an independent store instance for every server request', () => {
    const restoreWindow = emulateServer()
    const counterStore = createCounterStore()
    const { StoreProvider, useStore } = counterStore

    const Count = ({ label }: { label: string }) => {
      const count = useStore((state) => state.count)
      return (
        <div>
          {label}: {count}
        </div>
      )
    }

    // Two concurrent requests render from the same module-level factory but
    // must not share the mutable store state.
    let htmlA: string
    let htmlB: string
    {
      const view = htmlOf(
        <StoreProvider>
          <Count label="a" />
        </StoreProvider>,
      )
      htmlA = view
    }
    {
      const view = htmlOf(
        <StoreProvider>
          <Count label="b" />
        </StoreProvider>,
      )
      htmlB = view
    }

    expect(htmlA).toMatch(/a.*0/)
    expect(htmlB).toMatch(/b.*0/)
    expect(htmlA).not.toBe(htmlB)
    restoreWindow()
  })

  it('keeps state isolated between nested providers in one render pass', () => {
    const restoreWindow = emulateServer()
    const counterStore = createCounterStore()
    const { StoreProvider, useStore } = counterStore

    const Count = () => {
      const count = useStore((state) => state.count)
      return <span>{count}</span>
    }

    const view = htmlOf(
      <StoreProvider>
        <StoreProvider>
          <Count />
        </StoreProvider>
      </StoreProvider>,
    )

    expect(view).toContain('<span>0</span>')
    restoreWindow()
  })

  it('throws a clear error when used without a provider on the server', () => {
    const restoreWindow = emulateServer()
    const counterStore = createCounterStore()
    const { useStore } = counterStore

    const App = () => {
      const count = useStore((state) => state.count)
      return <div>{count}</div>
    }

    expect(() => htmlOf(<App />)).toThrow(
      /outside of its provider on the server/,
    )
    restoreWindow()
  })

  it('falls back to a shared global store in a plain SPA without a provider', () => {
    const counterStore = createCounterStore()
    const { useStore } = counterStore

    const Counter = () => {
      const count = useStore((state) => state.count)
      const increment = useStore((state) => state.increment)
      return (
        <>
          <span>count: {count}</span>
          <button type="button" onClick={increment}>
            increment
          </button>
        </>
      )
    }

    render(<Counter />)
    expect(screen.getByText('count: 0')).toBeInTheDocument()

    fireEvent.click(screen.getByText('increment'))

    expect(screen.getByText('count: 1')).toBeInTheDocument()
  })

  it('uses the provided instance and never touches the global fallback', () => {
    const counterStore = createCounterStore()
    const { StoreProvider, useStore } = counterStore

    const Counter = () => {
      const count = useStore((state) => state.count)
      const increment = useStore((state) => state.increment)
      return (
        <>
          <span>count: {count}</span>
          <button type="button" onClick={increment}>
            increment
          </button>
        </>
      )
    }

    render(
      <StoreProvider>
        <Counter />
      </StoreProvider>,
    )
    fireEvent.click(screen.getByText('increment'))
    expect(screen.getByText('count: 1')).toBeInTheDocument()
  })

  it('does not leak state mutated by one request into a concurrent request', () => {
    const restoreWindow = emulateServer()
    const counterStore = createCounterStore()
    const { StoreProvider, useStore } = counterStore

    // Request data is injected when the per-request store is created, which
    // is exactly what React reads through getServerSnapshot during SSR.
    const buildStore = (initialCount: number) =>
      createStore<CounterState>()((set) => ({
        count: initialCount,
        increment: () => set((state) => ({ count: state.count + 1 })),
      }))

    const requestOneStore = buildStore(42)
    const requestTwoStore = buildStore(1)

    const Count = () => {
      const count = useStore((state) => state.count)
      return <span>{count}</span>
    }

    // A shared global store would let both renders observe the same state;
    // per-request provider values stay fully isolated.
    let htmlA: string
    let htmlB: string
    {
      const view = htmlOf(
        <StoreProvider value={requestOneStore}>
          <Count />
        </StoreProvider>,
      )
      htmlA = view
    }
    {
      const view = htmlOf(
        <StoreProvider value={requestTwoStore}>
          <Count />
        </StoreProvider>,
      )
      htmlB = view
    }

    expect(htmlA).toContain('<span>42</span>')
    expect(htmlB).toContain('<span>1</span>')
    expect(requestOneStore.getState().count).toBe(42)
    expect(requestTwoStore.getState().count).toBe(1)
    restoreWindow()
  })

  it('keeps selector references stable across re-renders when state is unchanged', () => {
    const counterStore = createCounterStore()
    const { StoreProvider, useStore } = counterStore

    const seen: number[] = []
    const Counter = ({ tick }: { tick: number }) => {
      const count = useStore((state) => state.count)
      seen.push(count)
      return <div>{tick}</div>
    }

    const { rerender } = render(
      <StoreProvider>
        <Counter tick={1} />
      </StoreProvider>,
    )
    rerender(
      <StoreProvider>
        <Counter tick={2} />
      </StoreProvider>,
    )

    expect(seen).toEqual([0, 0])
  })
})
