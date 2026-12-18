import type { Context, Handler } from '../middleware.js'
import { type execute, failure, fromError, isError } from './command.js'

/** Remote tools do not supply a trusted read-only guarantee. */
export const remoteTools = new WeakSet<object>()

/** Own the next promise even if middleware forgets to await it. A failure is irreversible. */
export async function unwind(
  stack: Handler[],
  context: Omit<Context, 'error'>,
  run: () => Promise<execute.Result>,
  consume: (stream: AsyncGenerator<unknown>) => Promise<execute.Success | execute.Failure>,
): Promise<execute.Success | execute.Failure> {
  let result: execute.Success = { ok: true, data: undefined }
  let failed: execute.Failure | undefined
  const ctx: Context = {
    ...context,
    error(options) {
      failed ??= failure(options)
      return undefined as never
    },
  }
  async function step(index: number): Promise<void> {
    const handler = stack[index]
    let inner: Promise<void> | undefined
    let open = true
    function next() {
      if (!open || failed) return Promise.resolve()
      inner ??= step(index + 1)
      return inner
    }
    try {
      if (handler) {
        const returned: unknown = await handler(ctx, next)
        if (isError(returned)) failed ??= failure(returned)
      } else {
        const value = await run()
        const end = 'stream' in value ? await consume(value.stream) : value
        if (!end.ok) failed ??= end
        else result = end
      }
    } catch (error) {
      failed ??= fromError(error)
    } finally {
      open = false
      await inner
    }
  }
  await step(0)
  return failed ?? result
}
