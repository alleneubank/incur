/** Serializes JSON with BigInt values represented as decimal strings. */
export function stringify(value: unknown, space?: number): string {
  return JSON.stringify(
    value,
    (_key, value) => {
      if (typeof value === 'bigint') return value.toString()
      return value
    },
    space,
  )
}

/** Converts a value to JSON-compatible data. */
export function normalize(value: unknown): unknown {
  return JSON.parse(stringify(value))
}

/** JSON output interprets standalone object and array strings as data. */
export function interpret(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const first = value.trimStart()[0]
  if (first !== '{' && first !== '[') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}
