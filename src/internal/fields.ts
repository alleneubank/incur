import type { ErrorFields, JsonValue } from '../Errors.js'

/** Keys owned by the CLI, error object or serialization machinery. */
export const reserved = [
  'code',
  'message',
  'hint',
  'retryable',
  'fieldErrors',
  'cta',
  'exitCode',
  '_warnings',
  'warnings',
  'cause',
  'details',
  'stack',
  'name',
  'shortMessage',
  'ok',
  'error',
  'data',
  'meta',
  'type',
  'diagnostic',
  '__proto__',
  'constructor',
  'prototype',
  'toJSON',
] as const

const outer = new Set<string>(reserved)
const unsafe = new Set(['__proto__', 'constructor', 'prototype', 'toJSON'])

/** Snapshot an error declaration without calling getters or serialization hooks. */
export function snapshot(source: object): ErrorFields | undefined {
  const ancestors = new Set<object>()
  function copy(value: unknown): JsonValue {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (!value || typeof value !== 'object' || ancestors.has(value)) throw new TypeError()
    const array = Array.isArray(value)
    const proto = Object.getPrototypeOf(value)
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
      throw new TypeError()
    const keys = Reflect.ownKeys(value)
    if (array && keys.length !== value.length + 1) throw new TypeError()
    const result: Record<string, JsonValue> = Object.create(null)
    const list: JsonValue[] = []
    const forbidden = ancestors.size ? unsafe : outer
    ancestors.add(value)
    for (const key of keys) {
      if (array && key === 'length') continue
      if (typeof key !== 'string' || forbidden.has(key)) throw new TypeError()
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !('value' in descriptor)) throw new TypeError()
      if (array) {
        if (key !== String(list.length)) throw new TypeError()
        list.push(copy(descriptor.value))
      } else result[key] = copy(descriptor.value)
    }
    ancestors.delete(value)
    return array ? list : result
  }
  try {
    const field = Object.getOwnPropertyDescriptor(source, 'fields')
    if (!field) return
    if (!('value' in field)) throw new TypeError()
    const value = field.value
    if (value === undefined) return
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError()
    return copy(value) as ErrorFields
  } catch {
    throw new TypeError('Invalid error fields')
  }
}
