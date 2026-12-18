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

test('annotations are scalar records under underscore keys other than _warnings', () => {
  const cli = Cli.create('tool', { warnings: 'final', annotations: ['_filtered'] })
  // @ts-expect-error a declared key starts with an underscore
  Cli.create('tool', { warnings: 'final', annotations: ['filtered'] })
  cli.command('read', {
    run(c) {
      c.ok(1, { annotations: { _filtered: true, _scope: 'chat', _count: 0, _none: null } })
      // @ts-expect-error an annotation key starts with an underscore
      c.ok(1, { annotations: { filtered: true } })
      // @ts-expect-error only the presentation layer owns the label list
      c.ok(1, { annotations: { _warnings: null } })
      // @ts-expect-error annotation values are JSON scalars
      c.ok(1, { annotations: { _filtered: { nested: true } } })
      return c.ok(1, { cta: { commands: ['read'] }, annotations: undefined })
    },
  })
})

test('a handler-owned preview needs a mutating command and types its condition', () => {
  const cli = Cli.create('tool')
  cli.command('reply', {
    mutates: true,
    preview: 'handler',
    args: z.object({ chat: z.coerce.number() }),
    options: z.object({ explain: z.boolean().default(false) }),
    previewWhen({ args, options }) {
      expectTypeOf(args.chat).toEqualTypeOf<number>()
      expectTypeOf(options.explain).toEqualTypeOf<boolean>()
      return options.explain
    },
    run(c) {
      expectTypeOf(c.preview).toEqualTypeOf<boolean>()
      expectTypeOf(c.dryRun).toEqualTypeOf<boolean>()
      return c.preview
    },
  })
  // @ts-expect-error a preview needs mutates: true
  cli.command('read', { preview: 'handler', run: () => 1 })
  // @ts-expect-error a condition needs a handler-owned preview
  cli.command('send', { mutates: true, previewWhen: () => true, run: () => 1 })
})
