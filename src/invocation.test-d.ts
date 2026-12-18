import { Cli, Errors, middleware, z } from 'incur'
import { expectTypeOf, test } from 'vitest'

test('error declarations retain the caller CTA, optional fields and inferred args', () => {
  const options: Errors.ErrorOptions<{ commands: ['status'] }> = {
    code: 'WAIT',
    message: 'wait',
    exitCode: undefined,
    hint: undefined,
    retryable: false,
    cta: { commands: ['status'] },
    fields: { wait: 0, extra: [null, { ok: false }] },
  }
  const error = new Errors.IncurError({ ...options, cause: { reason: 'stopped' } })
  expectTypeOf(error.fields).toEqualTypeOf<Errors.ErrorFields | undefined>()
  expectTypeOf(error.cta).toEqualTypeOf<Errors.IncurError.CtaBlock | undefined>()
  const cli = Cli.create({
    name: 'tool',
    errors: { format: 'json' },
    operands: 'literal',
    warnings: 'final',
    args: z.object({ id: z.coerce.number() }),
    run(c) {
      expectTypeOf(c.args.id).toEqualTypeOf<number>()
      return c.error(options)
    },
  })
  cli.use(middleware((c) => c.error({ ...options, fields: undefined })))
  cli.command('stream', {
    async *run(c) {
      yield 1
      expectTypeOf(c.error).returns.toBeNever()
      // @ts-expect-error the core code cannot be replaced
      c.error({ ...options, fields: { code: 'OK' } })
      // @ts-expect-error only the presentation layer owns the label list
      c.error({ ...options, fields: { _warnings: [] } })
      // @ts-expect-error undefined is not JSON data
      c.error({ ...options, fields: { a: [undefined] } })
      return c.error(options)
    },
  })
})
