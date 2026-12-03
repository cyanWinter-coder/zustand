const isIterable = (obj: object): obj is Iterable<unknown> =>
  Symbol.iterator in obj

const hasIterableEntries = (
  value: Iterable<unknown>,
): value is Iterable<unknown> & {
  entries(): Iterable<[unknown, unknown]>
} =>
  // HACK: avoid checking entries type
  'entries' in value

// Shallow comparison must stay one level deep and always terminate. A
// self-referencing object or an iterator that never yields `done` would
// otherwise make the loops below run forever, so traversal is bounded.
const MAX_ENTRIES = 100_000

const compareEntries = (
  valueA: { entries(): Iterable<[unknown, unknown]> },
  valueB: { entries(): Iterable<[unknown, unknown]> },
  seen: WeakSet<object>,
) => {
  const mapA = valueA instanceof Map ? valueA : new Map(valueA.entries())
  const mapB = valueB instanceof Map ? valueB : new Map(valueB.entries())
  if (mapA.size !== mapB.size) {
    return false
  }
  let count = 0
  for (const [key, value] of mapA) {
    if (++count > MAX_ENTRIES) {
      return false
    }
    if (key !== null && typeof key === 'object') {
      // A key that is part of a cycle cannot match a key consumed from
      // another structure, so bail out instead of revisiting it.
      if (seen.has(key)) {
        return false
      }
      seen.add(key)
    }
    if (!mapB.has(key) || !Object.is(value, mapB.get(key))) {
      return false
    }
  }
  return true
}

// Ordered iterables
const compareIterables = (
  valueA: Iterable<unknown>,
  valueB: Iterable<unknown>,
  seen: WeakSet<object>,
) => {
  if (seen.has(valueA) || seen.has(valueB)) {
    // The same iterable object is revisited through a cycle.
    return false
  }
  seen.add(valueA)
  seen.add(valueB)
  const iteratorA = valueA[Symbol.iterator]()
  const iteratorB = valueB[Symbol.iterator]()
  let nextA = iteratorA.next()
  let nextB = iteratorB.next()
  let count = 0
  while (!nextA.done && !nextB.done) {
    if (++count > MAX_ENTRIES) {
      return false
    }
    if (!Object.is(nextA.value, nextB.value)) {
      return false
    }
    nextA = iteratorA.next()
    nextB = iteratorB.next()
  }
  return !!nextA.done && !!nextB.done
}

export function shallow<T>(valueA: T, valueB: T): boolean {
  if (Object.is(valueA, valueB)) {
    return true
  }
  if (
    typeof valueA !== 'object' ||
    valueA === null ||
    typeof valueB !== 'object' ||
    valueB === null
  ) {
    return false
  }
  if (Object.getPrototypeOf(valueA) !== Object.getPrototypeOf(valueB)) {
    return false
  }
  if (isIterable(valueA) && isIterable(valueB)) {
    if (hasIterableEntries(valueA) && hasIterableEntries(valueB)) {
      return compareEntries(valueA, valueB, new WeakSet())
    }
    return compareIterables(valueA, valueB, new WeakSet())
  }
  // assume plain objects
  return compareEntries(
    { entries: () => Object.entries(valueA) },
    { entries: () => Object.entries(valueB) },
    new WeakSet(),
  )
}
