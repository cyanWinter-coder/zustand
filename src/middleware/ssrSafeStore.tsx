import React from 'react'
import { useStore } from '../react.ts'
import { createStore } from '../vanilla.ts'
import type {
  ExtractState,
  StateCreator,
  StoreApi,
  StoreMutatorIdentifier,
} from '../vanilla.ts'

// This is experimental middleware. It will be changed before finalizing it.
// https://github.com/pmndrs/zustand/discussions/2740
//
// A module-level store is shared across every concurrent request handled by a
// server. Creating the store inside a React Context instead gives each request
// its own instance, while on the client a lazily created module-level store
// keeps plain SPAs working without an explicit provider.

const isSSR = () => typeof window === 'undefined'

type SsrSafeStore<S extends StoreApi<unknown>> = {
  StoreProvider: (props: {
    children: React.ReactNode
    value?: S
  }) => React.ReactElement
  useStore: {
    (): ExtractState<S>
    <U>(selector: (state: ExtractState<S>) => U): U
  }
}

export function createSsrSafeStore<
  T,
  Mos extends [StoreMutatorIdentifier, unknown][] = [],
>(
  initializer: StateCreator<T, [], Mos>,
): SsrSafeStore<ReturnType<typeof createStore<T, Mos>>> {
  // Lazily created, so the module can be imported on the server without
  // sharing any state between requests. It is only used when no provider
  // wraps the component, which can only happen on the client.
  let globalStore: ReturnType<typeof createStore<T, Mos>> | undefined

  const StoreContext = React.createContext<
    ReturnType<typeof createStore<T, Mos>> | undefined
  >(undefined)

  const StoreProvider = ({
    children,
    value,
  }: {
    children: React.ReactNode
    value?: ReturnType<typeof createStore<T, Mos>>
  }) => {
    // Re-render safe: the store is created once per provider instance. On the
    // server every request mounts its own provider and gets its own store.
    const storeRef = React.useRef<
      ReturnType<typeof createStore<T, Mos>> | undefined
    >(undefined)
    if (!storeRef.current) {
      storeRef.current = value ?? createStore(initializer)
    }
    return React.createElement(
      StoreContext.Provider,
      { value: storeRef.current },
      children,
    )
  }

  const useBoundStore = (<U,>(selector?: (state: T) => U) => {
    const store = React.useContext(StoreContext)
    if (store) {
      return useStore(store, selector as never)
    }
    // On the server every render must be wrapped in a provider, otherwise the
    // module-level fallback would leak state across concurrent requests.
    if (isSSR()) {
      throw new Error(
        'Cannot use an SSR-safe store outside of its provider on the server. ' +
          'Wrap the component tree with the store provider so that each ' +
          'request gets its own store instance.',
      )
    }
    if (!globalStore) {
      globalStore = createStore(initializer)
    }
    return useStore(globalStore, selector as never)
  }) as SsrSafeStore<ReturnType<typeof createStore<T, Mos>>>['useStore']

  return { StoreProvider, useStore: useBoundStore }
}
