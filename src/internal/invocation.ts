import { ParseError } from '../Errors.js'
import type { Shell } from './command.js'

type Completion =
  | { type: 'register' | 'empty'; shell: Shell }
  | { type: 'query'; shell: Shell; prefix: string[]; partial: string }

function completion(input: string[], shell: Shell): Completion {
  const words = input[0] === '--' ? input.slice(1) : input
  if (!words.length) return { type: 'register', shell }
  const cursor = process.env._COMPLETE_INDEX
  const index = cursor === undefined ? words.length - 1 : Number(cursor)
  if (!Number.isInteger(index) || index < 0 || index > words.length || cursor?.trim() === '')
    return { type: 'empty', shell }
  const before = words.slice(0, index)
  if (before.includes('--')) return { type: 'empty', shell }
  return { type: 'query', shell, prefix: before.slice(1), partial: words[index] ?? '' }
}

/** Seal the operand vector before any asynchronous startup or routing. */
export function invocation(input: string[], literal: boolean) {
  const shell = process.env.COMPLETE as Shell | undefined
  const hook = literal && shell ? completion(input, shell) : undefined
  const separator = literal && !hook ? input.indexOf('--') : -1
  const head = hook ? [] : input.slice(0, separator < 0 ? undefined : separator)
  const tail = separator < 0 ? [] : input.slice(separator + 1)
  return {
    literal,
    head,
    hook,
    separated: separator >= 0,
    count: tail.length,
    append: literal
      ? (values: string[]) => {
          for (const item of tail) values.push(item)
        }
      : undefined,
    path(base: string) {
      if (!tail.length) return base
      if (/[?#]/.test(base))
        throw new ParseError({
          message: 'Gateway path cannot include a query or fragment before operands',
        })
      const segments = tail.map((value) => {
        if (!value || value === '.' || value === '..' || !value.isWellFormed())
          throw new ParseError({ message: 'Invalid gateway path segment' })
        return encodeURIComponent(value)
      })
      return base.replace(/\/$/, '') + '/' + segments.join('/')
    },
  }
}
