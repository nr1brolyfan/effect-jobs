/** A missing authored frame or DOM node indicates an inconsistent illustration. */
export function required<T>(value: T | null | undefined, name: string): T {
  if (value === undefined || value === null) {
    throw new Error(`Missing illustration ${name}`)
  }

  return value
}
