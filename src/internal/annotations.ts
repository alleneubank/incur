/** A JSON scalar carried by a root annotation. */
export type Value = string | number | boolean | null

/** Annotations validated against the keys a CLI declares. */
export type Annotations = Record<string, Value>

const pattern = /^_[a-z][a-z_]*$/
const limit = 8

/**
 * Validates the annotation keys a CLI reserves. Annotations sit beside the final warnings, so a
 * declaration requires them. Throws at construction.
 */
export function declaration(keys: unknown, final: boolean): string[] {
  if (keys === undefined) return []
  if (!final) throw new Error("Annotations require warnings: 'final'.")
  if (!Array.isArray(keys)) throw new Error('Annotations must be an array of keys.')
  if (keys.length > limit) throw new Error(`A CLI declares at most ${limit} annotation keys.`)
  const seen = new Set<string>()
  for (const key of keys) {
    if (typeof key !== 'string' || !pattern.test(key))
      throw new Error(`Annotation key ${JSON.stringify(key)} must match ${pattern}.`)
    if (key === '_warnings') throw new Error('Annotation key "_warnings" is reserved for warnings.')
    if (seen.has(key)) throw new Error(`Annotation key "${key}" is declared twice.`)
    seen.add(key)
  }
  return [...seen]
}

/**
 * Copies the `annotations` a handler passes to `ok()` without calling getters or serialization
 * hooks. Every key must be declared and every value a JSON scalar. An empty record is none.
 * Throws a `TypeError` that names no key or value.
 */
export function snapshot(meta: object, declared: readonly string[]): Annotations | undefined {
  const field = Object.getOwnPropertyDescriptor(meta, 'annotations')
  if (!field) return
  if (!('value' in field)) throw new TypeError('Invalid annotations')
  const source: unknown = field.value
  if (source === undefined) return
  if (typeof source !== 'object' || source === null || Array.isArray(source))
    throw new TypeError('Invalid annotations')
  const proto = Object.getPrototypeOf(source)
  if (proto !== Object.prototype && proto !== null) throw new TypeError('Invalid annotations')
  const result: Annotations = Object.create(null)
  for (const key of Reflect.ownKeys(source)) {
    if (typeof key !== 'string' || !declared.includes(key))
      throw new TypeError('Invalid annotations')
    const descriptor = Object.getOwnPropertyDescriptor(source, key)
    if (!descriptor?.enumerable || !('value' in descriptor) || !scalar(descriptor.value))
      throw new TypeError('Invalid annotations')
    result[key] = descriptor.value
  }
  return Object.keys(result).length ? result : undefined
}

function scalar(value: unknown): value is Value {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
}
