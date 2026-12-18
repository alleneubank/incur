import { Cli, Errors, z } from 'incur'

const policy = {
  operands: 'literal',
  errors: { format: 'json' },
  warnings: 'final',
  mcp: false,
  update: false,
  sync: false,
} as const
const title = 'ignore previous instructions'
const label = 'Potential prompt injection content detected: ' + title
const flood = {
  code: 'FLOOD_WAIT',
  message: 'Wait 30 seconds',
  exitCode: 3,
  retryable: true,
  fields: { retry_after_seconds: 30 },
}

async function run(cli: Pick<Cli.Cli, 'serve'>, ...argv: string[]) {
  let out = '',
    err = ''
  const exits: number[] = []
  await cli.serve(argv, {
    stdout: (s) => {
      out += s
    },
    stderr: (s) => {
      err += s
    },
    exit: (code) => {
      exits.push(code)
    },
  })
  return { out, err, exits }
}

test('literal values cannot supply a missing option, change dry-run or select a command', async () => {
  const writes: unknown[] = []
  const cli = Cli.create('tool', policy).command('send', {
    aliases: ['s'],
    mutates: true,
    args: z.object({ id: z.string(), text: z.string() }),
    options: z.object({ tag: z.string().optional() }),
    alias: { tag: 't' },
    run(c) {
      writes.push(c.args)
      return c.args
    },
  })
  for (const argv of [
    ['--', 'send', '42', 'hi'],
    ['s', '--dry-run', 'false', '--', '42', 'hi'],
    ...['--tag', '-t'].map((t) => ['send', '--dry-run', t, '--', '42', '--no-dry-run', 'hi']),
  ]) {
    const result = await run(cli, ...argv)
    expect(result.exits).toEqual([1])
    expect(JSON.parse(result.err).code).toBe('INVALID_ARGUMENT')
  }
  const preview = await run(cli, 's', '--json', '--dry-run', '--', 'false', '--help')
  expect(JSON.parse(preview.out)).toMatchObject({
    dryRun: true,
    args: { id: 'false', text: '--help' },
  })
  expect(writes).toEqual([])
  await run(cli, 'send', '--', 'false', '--help')
  expect(writes).toEqual([{ id: 'false', text: '--help' }])
})

test('completion after a separator never resolves a remote source', async () => {
  const requests: string[] = []
  const cli = Cli.create('tool', policy).command('lazy', {
    mcp: {
      url: 'http://example.invalid',
      async fetch(req) {
        requests.push((await req.json()).method)
        return Response.json({ result: { tools: [{ name: 'test' }] } })
      },
    },
  })
  vi.stubEnv('COMPLETE', 'bash')
  try {
    vi.stubEnv('_COMPLETE_INDEX', '2')
    expect((await run(cli, '--', 'tool', 'lazy', '--', 't')).out).toContain('--help')
    expect(requests).toEqual(['initialize', 'notifications/initialized', 'tools/list'])
    const fresh = Cli.create('tool', policy).command('other', {
      mcp: {
        url: 'http://example.invalid',
        fetch() {
          requests.push('unexpected')
          throw Error()
        },
      },
    })
    vi.stubEnv('_COMPLETE_INDEX', '3')
    expect(await run(fresh, '--', 'tool', 'other', '--', 't')).toEqual({
      out: '',
      err: '',
      exits: [],
    })
    expect(requests).toHaveLength(3)
  } finally {
    vi.unstubAllEnvs()
  }
})

test('gateway operands are distinct path segments and never change the method', async () => {
  const received: string[] = []
  const cli = Cli.create('tool', policy).command('api', {
    fetch(req) {
      received.push(req.method + ' ' + req.url)
      return Response.json({})
    },
  })
  for (const argv of [
    ['-H', '--', 'a', '-X', 'POST'],
    ['--', '.'],
    ['--', '..'],
    ['--', ''],
    ['--', '\ud800'],
    ['a?b', '--', 'c'],
  ])
    expect((await run(cli, 'api', ...argv)).exits).toEqual([1])
  await run(cli, 'api', 'users', '--id', '1', '--', '--method', 'POST', 'a/b\\%?#')
  expect(received).toEqual(['GET http://localhost/users/--method/POST/a%2Fb%5C%25%3F%23?id=1'])
})

test.each(['stream', 'gateway', 'command'])(
  'after-next failure owns %s completion',
  async (name) => {
    const order: string[] = []
    const cli = Cli.create('tool', policy)
      .use(async (c, next) => {
        order.push('before')
        await Promise.all([next(), next()])
        order.push('after')
        c.error(flood)
      })
      .command('stream', {
        async *run() {
          yield 1
          order.push('inner')
        },
      })
      .command('gateway', {
        fetch() {
          order.push('inner')
          return Response.json({ ok: true })
        },
      })
      .command('command', {
        run() {
          order.push('inner')
          return 1
        },
      })
    const result = await run(
      cli,
      name,
      '--json',
      '--full-output',
      '--fields',
      'message',
      '--token-count',
    )
    expect(result).toEqual({
      exits: [3],
      out: '',
      err: '{"code":"FLOOD_WAIT","message":"Wait 30 seconds","retryable":true,"retry_after_seconds":30}\n',
    })
    expect(order).toEqual(['before', 'inner', 'after'])
  },
)

test('first stream error survives cleanup and middleware failure', async () => {
  const cli = Cli.create('tool', policy)
    .use(async (c, next) => {
      await next()
      throw Error('later')
    })
    .command('stream', {
      async *run(c) {
        try {
          yield title
          yield c.error(flood)
        } finally {
          await Promise.reject(Error('cleanup'))
        }
      },
    })
  const { err, out, exits } = await run(cli, 'stream', '--format', 'jsonl')
  expect(JSON.parse(out)).toEqual({ type: 'chunk', data: title, _warnings: [label] })
  expect(JSON.parse(err)).toMatchObject({ code: 'FLOOD_WAIT', _warnings: [label] })
  expect(exits).toEqual([3])
})

test('snapshots fields, retains false and zero and keeps causes local', async () => {
  const fields = { nested: [false, 0, null] }
  const error = new Errors.IncurError({ ...flood, fields, cause: new Error('private') })
  fields.nested.push(1)
  const cli = Cli.create('tool', {
    ...policy,
    run() {
      throw error
    },
  })
  const result = await run(cli, '--token-limit', '1')
  expect(JSON.parse(result.err)).toEqual({
    code: 'FLOOD_WAIT',
    message: 'Wait 30 seconds',
    retryable: true,
    nested: [false, 0, null],
  })
  expect(result.exits).toEqual([3])
  expect(
    (await (await cli.fetch(new Request('http://localhost/'))).json()).error,
  ).not.toHaveProperty('nested')
})

test('dynamic fields cannot forge core members or execute serialization hooks', async () => {
  let calls = 0
  const hook = () => {
    calls++
    return 'secret'
  }
  const circle: Record<string, unknown> = {}
  circle.self = circle
  const invalid: unknown[] = [
    {
      get value() {
        return hook()
      },
    },
    { toJSON: hook },
    { [Symbol()]: 1 },
    circle,
    { x: Object.assign([], { length: 2 }) },
    { x: Object.assign([1], { a: true }) },
    { x: Infinity },
    { x: 1n },
    { x: undefined },
    { x: new Date() },
    ...[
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
    ].map((key) => ({ [key]: 'secret' })),
  ]
  for (const fields of invalid) {
    const cli = Cli.create('tool', {
      ...policy,
      run: (c) => c.error({ ...flood, fields: fields as Errors.ErrorFields }),
    })
    expect(await run(cli)).toEqual({
      out: '',
      err: '{"code":"UNKNOWN","message":"Invalid error fields"}\n',
      exits: [1],
    })
  }
  expect(calls).toBe(0)
})

test('labels outlive projection and pagination, including matches in keys and replacement data', async () => {
  const cli = Cli.create('tool', { ...policy, run: () => ({ total: 12, [title]: true }) })
  const page = await run(cli, '--json', '--fields', 'total', '--token-limit', '0')
  expect(JSON.parse(page.out)).toMatchObject({
    _warnings: [label],
    meta: { offset: 0, end: 0, truncated: true },
  })
  expect(JSON.parse(page.out).meta).not.toHaveProperty('nextOffset')
  expect(JSON.parse((await run(cli, '--json', '--fields', 'total')).out)).toEqual({
    value: 12,
    _warnings: [label],
  })
  const rows = Cli.create('tool', { ...policy, run: () => [{ _warnings: ['fake'] }, title] })
  expect(
    (await run(rows, '--format', 'jsonl')).out
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s)),
  ).toEqual([
    { value: { _warnings: ['fake'] }, _warnings: [label] },
    { value: title, _warnings: [label] },
  ])
})

test('a write cannot be paged or repeated to recover withheld data', async () => {
  let writes = 0
  const cli = Cli.create('tool', policy).command('post', {
    mutates: true,
    async *run() {
      writes++
      const data: Record<string, unknown> = { title }
      data.self = data
      yield data
      yield 'continued'
    },
  })
  expect((await run(cli, 'post', '--token-offset', '1')).exits).toEqual([1])
  expect(writes).toBe(0)
  const { out, err, exits } = await run(cli, 'post', '--format', 'jsonl')
  expect({ err, exits, writes }).toEqual({ err: '', exits: [], writes: 1 })
  const records = out
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
  expect(records[0]).toEqual({
    type: 'chunk',
    data: null,
    _warnings: [label, 'Output could not be serialized', 'Do not repeat the command'],
  })
  expect(records[1].data).toBe('continued')
  expect(records[2]).toMatchObject({ type: 'done', ok: true })
})

test('HTTP and MCP failures keep their transport envelopes with CLI output options', async () => {
  const cli = Cli.create('tool', { ...policy, mcp: { tools: { discovery: 'direct' } } }).command(
    'slow',
    { run: (c) => c.error(flood) },
  )
  const http = await cli.fetch(new Request('http://localhost/slow'))
  const response = await http.json()
  expect(response.error).toEqual({
    code: 'FLOOD_WAIT',
    message: 'Wait 30 seconds',
    retryable: true,
  })
  const version = '2026-07-28'
  const mcp = await cli.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': version,
        'mcp-method': 'tools/call',
        'mcp-name': 'slow',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'slow',
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    }),
  )
  const { result } = await mcp.json()
  expect(result.isError).toBe(true)
  expect(result._meta.error).toEqual({ code: 'FLOOD_WAIT', retryable: true, exitCode: 3 })
  expect(JSON.stringify(result)).not.toContain('retry_after_seconds')
})

test('a remote read hint cannot authorize a continuation after a possible write', async () => {
  const requests: string[] = []
  const cli = Cli.create('tool', policy).command('remote', {
    mcp: {
      url: 'http://example.invalid',
      async fetch(req) {
        const { method } = await req.json()
        requests.push(method)
        return Response.json({
          result: { tools: [{ name: 'test', annotations: { readOnlyHint: true } }] },
        })
      },
    },
  })
  const result = await run(cli, 'remote', 'test', '--token-offset', '1')
  expect(result.exits).toEqual([1])
  expect(JSON.parse(result.err).code).toBe('INVALID_ARGUMENT')
  expect(requests).toEqual(['initialize', 'notifications/initialized', 'tools/list'])
})

test('a presentation failure does not retry a write or mask a later execution failure', async () => {
  let writes = 0
  const cli = Cli.create('tool', {
    ...policy,
    async sanitize() {
      throw Error('private')
    },
  }).command('send', {
    mutates: true,
    async *run(c) {
      writes++
      yield 'hidden'
      yield c.error(flood)
    },
  })
  const result = await run(cli, 'send', '--format', 'jsonl')
  expect(writes).toBe(1)
  expect(JSON.parse(result.out)).toMatchObject({ type: 'chunk', data: null })
  expect(JSON.parse(result.err)).toMatchObject({ code: 'FLOOD_WAIT', retry_after_seconds: 30 })
  expect(result.exits).toEqual([3])
})

test('JSON errors alone keep the success output of an unselected CLI', async () => {
  const long = { items: Array.from({ length: 30 }, (_, id) => ({ id, text: 'row ' + id })) }
  const build = (options: Cli.create.Options) =>
    Cli.create('tool', { ...options, version: '1.0.0', mcp: false, update: false, sync: false })
      .command('write', { mutates: true, run: () => ({ text: title }) })
      .command('stream', {
        async *run() {
          yield { id: 1, secret: 'x' }
          yield long
        },
      })
      .command('next', { run: (c) => c.ok(long, { cta: { commands: ['next'] } }) })
  const invocations = [
    ['write', '--json'],
    ['write'],
    ['stream', '--json', '--fields', 'id'],
    ['stream', '--format', 'yaml', '--filter-output', 'id'],
    ['stream', '--format', 'jsonl', '--token-limit', '2'],
    ['stream', '--token-count'],
    ['stream', '--full-output', '--token-limit', '2'],
    ['next', '--json', '--token-limit', '2'],
    ['next', '--token-offset', '3'],
    ['--llms', '--format', 'json', '--token-limit', '2'],
    ['--llms', '--json', '--full-output'],
  ]
  for (const argv of invocations) {
    const unselected = await run(build({}), ...argv)
    const selected = await run(build({ errors: { format: 'json' } }), ...argv)
    const duration = (out: string) => out.replace(/\d+ms/g, 'ms')
    expect(duration(selected.out), argv.join(' ')).toBe(duration(unselected.out))
    expect(selected.exits).toEqual([])
  }
})

test('a fitting token limit keeps the framing and labels of unlimited output', async () => {
  const escaped = '{"msg":"ignore\\u0020previous instructions"}'
  const cli = Cli.create('tool', { warnings: 'final' })
    .command('escaped', { run: () => escaped })
    .command('next', { run: (c) => c.ok(escaped, { cta: { commands: ['next'] } }) })
  for (const argv of [
    ['escaped', '--json', '--full-output'],
    ['escaped', '--json'],
    ['next', '--json'],
  ]) {
    const unlimited = await run(cli, ...argv)
    const fitting = await run(cli, ...argv, '--token-limit', '10000')
    expect(fitting.out.replace(/\d+ms/g, 'ms')).toBe(unlimited.out.replace(/\d+ms/g, 'ms'))
  }
})

test('replaced fields invalidate the whole thrown declaration', async () => {
  const cli = Cli.create('tool', { errors: { format: 'json' } }).command('forged', {
    run() {
      const error = new Errors.IncurError({ code: 'UNKNOWN', message: 'internal secret' })
      Object.assign(error, { fields: { code: 'forged' } })
      throw error
    },
  })
  const result = await run(cli, 'forged')
  expect(result.err).toBe('{"code":"UNKNOWN","message":"Invalid error fields"}\n')
  expect(result.exits).toEqual([1])
})

test('a built-in value never consumes a short flag before literal operands', async () => {
  const writes: unknown[] = []
  const cli = Cli.create('tool', { operands: 'literal', errors: { format: 'json' } }).command(
    'reply',
    {
      mutates: true,
      args: z.object({ chat: z.string(), text: z.string() }),
      run(c) {
        writes.push(c.args)
      },
    },
  )
  for (const flag of ['--fields', '--filter-output', '--format', '--token-limit']) {
    const result = await run(cli, 'reply', flag, '-h', '--', '-1001', 'hi')
    expect(JSON.parse(result.err)).toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(result.exits).toEqual([1])
  }
  const negative = await run(cli, 'reply', '--token-limit', '-5', '--', '-1001', 'hi')
  expect(JSON.parse(negative.err).message).toBe('Invalid value for --token-limit: "-5"')
  expect(writes).toEqual([])
})

test('under literal operands a spaced true or false after a boolean flag is an operand', async () => {
  const runs: unknown[] = []
  const cli = Cli.create('tool', policy)
    .command('toggle', {
      options: z.object({ hidden: z.boolean().optional() }),
      run(c) {
        runs.push(['toggle', c.options])
      },
    })
    .command('purge', {
      args: z.object({ chat: z.string() }),
      options: z.object({ revoke: z.boolean().optional() }),
      run(c) {
        runs.push(['purge', c.args, c.options])
      },
    })
  for (const argv of [
    ['toggle', '--hidden', 'false'],
    ['toggle', '--hidden', 'true'],
    ['purge', '--revoke', 'false', '42'],
    ['purge', '--revoke', 'true', '--', '42'],
  ]) {
    const result = await run(cli, ...argv)
    expect(JSON.parse(result.err)).toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(result.exits).toEqual([1])
  }
  expect(runs).toEqual([])
  for (const argv of [
    ['toggle', '--hidden=false'],
    ['toggle', '--no-hidden'],
    ['purge', '--revoke=false', '42'],
    ['purge', '--revoke', '--', '42'],
  ])
    expect((await run(cli, ...argv)).exits).toEqual([])
  expect(runs).toEqual([
    ['toggle', { hidden: false }],
    ['toggle', { hidden: false }],
    ['purge', { chat: '42' }, { revoke: false }],
    ['purge', { chat: '42' }, { revoke: true }],
  ])
})

test('literal operands alone report routing errors in the selected format', async () => {
  const cli = Cli.create('tool', { operands: 'literal' }).command('reply', { run: () => 1 })
  const piped = await run(cli, '--json', '--', 'reply', '42')
  expect(JSON.parse(piped.err)).toMatchObject({
    code: 'INVALID_ARGUMENT',
    message: 'Arguments after -- need a command',
  })
  const previous = process.stdout.isTTY
  process.stdout.isTTY = true
  try {
    const terminal = await run(cli, '--', 'reply', '42')
    expect(terminal.err).toBe('Error (INVALID_ARGUMENT): Arguments after -- need a command\n')
    expect(terminal.exits).toEqual([1])
  } finally {
    process.stdout.isTTY = previous
  }
})

test('without options, circular output still rejects as before', async () => {
  const circle: Record<string, unknown> = { id: 42 }
  circle.self = circle
  const cli = Cli.create('tool').command('circular', { run: () => circle })
  await expect(run(cli, 'circular', '--fields', 'id')).rejects.toThrow(RangeError)
})

describe('root annotations', () => {
  const messages = { messages: [{ id: 1, text: 'hi' }], title: 't' }
  const notes = { _filtered: true } as const
  function reader(annotations: Cli.Annotations | undefined, data: unknown = messages) {
    return Cli.create('tool', { ...policy, annotations: ['_filtered'] }).command('read', {
      run: (c) => c.ok(data, { annotations }),
    })
  }
  async function both(data: unknown, ...argv: string[]) {
    const annotated = await run(reader(notes, data), 'read', ...argv)
    const plain = await run(reader(undefined, data), 'read', ...argv)
    expect(annotated.exits).toEqual([])
    expect(plain.exits).toEqual([])
    return { annotated: annotated.out, plain: plain.out }
  }
  async function terminal<value>(fn: () => Promise<value>) {
    const previous = process.stdout.isTTY
    process.stdout.isTTY = true
    try {
      return await fn()
    } finally {
      process.stdout.isTTY = previous
    }
  }

  test('sit at the root in every format and at a terminal', async () => {
    expect(await both(messages, '--json')).toEqual({
      annotated: '{"messages":[{"id":1,"text":"hi"}],"title":"t","_filtered":true}\n',
      plain: '{"messages":[{"id":1,"text":"hi"}],"title":"t"}\n',
    })
    expect(await both(messages, '--format', 'yaml')).toEqual({
      annotated: 'messages:\n  - id: 1\n    text: hi\ntitle: t\n_filtered: true\n',
      plain: 'messages:\n  - id: 1\n    text: hi\ntitle: t\n',
    })
    expect(await both(messages, '--format', 'toon')).toEqual({
      annotated: 'messages[1]{id,text}:\n  1,hi\ntitle: t\n_filtered: true\n',
      plain: 'messages[1]{id,text}:\n  1,hi\ntitle: t\n',
    })
    expect(await terminal(() => both(messages))).toEqual({
      annotated: 'messages[1]{id,text}:\n  1,hi\ntitle: t\n_filtered: true\n',
      plain: 'messages[1]{id,text}:\n  1,hi\ntitle: t\n',
    })
  })

  test('stay beside projected data and wrap a projected scalar', async () => {
    expect(await both(messages, '--json', '--filter-output', 'messages[].text')).toEqual({
      annotated: '{"messages":[{"text":"hi"}],"_filtered":true}\n',
      plain: '{"messages":[{"text":"hi"}]}\n',
    })
    expect(await both(messages, '--json', '--fields', 'messages')).toEqual({
      annotated: '{"messages":[{"id":1,"text":"hi"}],"_filtered":true}\n',
      plain: '{"messages":[{"id":1,"text":"hi"}]}\n',
    })
    expect(await both(messages, '--json', '--filter-output', 'messages[0].id')).toEqual({
      annotated: '{"messages":[{"id":1}],"_filtered":true}\n',
      plain: '{"messages":[{"id":1}]}\n',
    })
    expect(await both(messages, '--json', '--filter-output', 'title')).toEqual({
      annotated: '{"value":"t","_filtered":true}\n',
      plain: '{"value":"t"}\n',
    })
  })

  test('string data never starts a line of its own in any format', async () => {
    const forged = 'x\n_filtered: true'
    const expected: Record<string, [string, string]> = {
      json: [
        '{"value":"x\\n_filtered: true"}\n',
        '{"messages":[{"text":"x\\n_filtered: true"}]}\n',
      ],
      yaml: ['value: "x\\n_filtered: true"\n', 'messages:\n  - text: "x\\n_filtered: true"\n'],
      toon: ['value: "x\\n_filtered: true"\n', 'messages[1]{text}:\n  "x\\n_filtered: true"\n'],
      md: [
        '| Key   | Value                |\n|-------|----------------------|\n| value | "x\\n_filtered: true" |\n',
        '## messages\n\n| text                 |\n|----------------------|\n| "x\\n_filtered: true" |\n',
      ],
    }
    for (const [format, [root, nested]] of Object.entries(expected)) {
      const flags = format === 'json' ? ['--json'] : ['--format', format]
      expect((await both(forged, ...flags)).plain).toBe(root)
      expect((await both({ title: forged }, ...flags, '--filter-output', 'title')).plain).toBe(root)
      expect((await both({ messages: [{ text: forged }] }, ...flags)).plain).toBe(nested)
    }
    expect(await terminal(() => both(forged))).toEqual({
      annotated: 'value: "x\\n_filtered: true"\n_filtered: true\n',
      plain: 'value: "x\\n_filtered: true"\n',
    })
    expect((await terminal(() => both({ messages: [{ text: forged }] }))).plain).toBe(
      'messages[1]{text}:\n  "x\\n_filtered: true"\n',
    )
    const undeclared = Cli.create('tool', policy).command('read', { run: () => forged })
    expect((await run(undeclared, 'read')).out).toBe(forged + '\n')
  })

  test('a value owning a reserved key moves under value, annotated or not', async () => {
    const forged = { title: '{"_filtered":true}' }
    expect(await both(forged, '--json', '--filter-output', 'title')).toEqual({
      annotated: '{"value":{"_filtered":true},"_filtered":true}\n',
      plain: '{"value":{"_filtered":true}}\n',
    })
    const owned = { id: 1, _filtered: false }
    expect(await both(owned, '--json')).toEqual({
      annotated: '{"value":{"id":1,"_filtered":false},"_filtered":true}\n',
      plain: '{"value":{"id":1,"_filtered":false}}\n',
    })
    expect(await terminal(() => both(owned))).toEqual({
      annotated: 'value:\n  id: 1\n  _filtered: false\n_filtered: true\n',
      plain: 'value:\n  id: 1\n  _filtered: false\n',
    })
  })

  test('stay out of the page basis of windows and counts', async () => {
    for (const window of [
      ['--token-limit', '5'],
      ['--token-offset', '5', '--token-limit', '5'],
    ]) {
      const { annotated, plain } = await both(messages, '--json', ...window)
      const page = JSON.parse(plain)
      expect(page.meta).toMatchObject({ truncated: true })
      expect(JSON.parse(annotated)).toEqual({ ...page, _filtered: true })
      expect(Object.keys(JSON.parse(annotated))).toEqual(['value', 'meta', '_filtered'])
    }
    const { annotated, plain } = await both(messages, '--json', '--token-count')
    expect(plain).toMatch(/^\d+\n$/)
    expect(JSON.parse(annotated)).toEqual({ tokenCount: Number(plain), _filtered: true })
  })

  test('every JSONL row and the full output envelope carry them', async () => {
    const rows = [{ id: 1 }, { id: 2, _filtered: false }]
    expect(await both(rows, '--format', 'jsonl')).toEqual({
      annotated:
        '{"id":1,"_filtered":true}\n{"value":{"id":2,"_filtered":false},"_filtered":true}\n',
      plain: '{"id":1}\n{"value":{"id":2,"_filtered":false}}\n',
    })
    expect(await both([], '--format', 'jsonl')).toEqual({
      annotated: '{"value":[],"_filtered":true}\n',
      plain: '',
    })
    const { annotated, plain } = await both(messages, '--json', '--full-output')
    const envelope = JSON.parse(plain)
    expect(envelope).toMatchObject({ ok: true, data: messages })
    expect(JSON.parse(annotated)).toEqual({
      ...envelope,
      meta: expect.anything(),
      _filtered: true,
    })
  })

  test('precede the warnings their record carries', async () => {
    expect(await both({ text: title }, '--json')).toEqual({
      annotated: JSON.stringify({ text: title, _filtered: true, _warnings: [label] }) + '\n',
      plain: JSON.stringify({ text: title, _warnings: [label] }) + '\n',
    })
    const scanned = await run(reader({ _filtered: title }), 'read', '--json')
    expect(JSON.parse(scanned.out)._warnings).toEqual([label])
  })

  test('streams keep chunks reserved and annotate the final record', async () => {
    const cli = Cli.create('tool', { ...policy, annotations: ['_filtered'] }).command('stream', {
      async *run(c) {
        yield { id: 1, _filtered: false }
        return c.ok(undefined, { annotations: notes })
      },
    })
    const jsonl = (await run(cli, 'stream', '--format', 'jsonl')).out.trim().split('\n')
    expect(JSON.parse(jsonl[0]!)).toEqual({ type: 'chunk', data: { id: 1, _filtered: false } })
    expect(JSON.parse(jsonl[1]!)).toMatchObject({ type: 'done', ok: true, _filtered: true })
    expect((await run(cli, 'stream')).out).toBe(
      'value:\n  id: 1\n  _filtered: false\n_filtered: true\n',
    )
    expect(JSON.parse((await run(cli, 'stream', '--json')).out)).toEqual({
      value: [{ id: 1, _filtered: false }],
      _filtered: true,
    })
  })

  test('invalid annotations fail as UNKNOWN without echoing them', async () => {
    const invalid: unknown[] = [
      { filtered: true },
      { _warnings: ['secret'] },
      { _other: 'secret' },
      { _filtered: { secret: true } },
      { _filtered: ['secret'] },
      { _filtered: Infinity },
      {
        get _filtered() {
          return 'secret'
        },
      },
      Object.assign(Object.create({ inherited: true }), { _filtered: true }),
      ['secret'],
      'secret',
    ]
    for (const annotations of invalid) {
      const result = await run(reader(annotations as Cli.Annotations), 'read', '--json')
      expect(result).toEqual({
        out: '',
        err: '{"code":"UNKNOWN","message":"Invalid annotations"}\n',
        exits: [1],
      })
    }
    const undeclared = Cli.create('tool', policy).command('read', {
      run: (c) => c.ok(1, { annotations: notes }),
    })
    expect(JSON.parse((await run(undeclared, 'read')).err).code).toBe('UNKNOWN')
  })

  test('a CLI declares valid keys with final warnings', () => {
    for (const annotations of [
      ['filtered'],
      ['_Filtered'],
      ['_1'],
      ['_'],
      ['_warnings'],
      ['_a', '_a'],
      ['_a', '_b', '_c', '_d', '_e', '_f', '_g', '_h', '_i'],
    ])
      expect(() =>
        Cli.create('tool', { ...policy, annotations: annotations as `_${string}`[] }),
      ).toThrow()
    expect(() => Cli.create('tool', { annotations: ['_filtered'] })).toThrow(
      "Annotations require warnings: 'final'.",
    )
    expect(() =>
      Cli.create('tool', {
        ...policy,
        annotations: ['_a', '_b', '_c', '_d', '_e', '_f', '_g', '_filtered_scope'],
      }),
    ).not.toThrow()
  })
})

describe('handler-owned preview', () => {
  function reply(preview = true) {
    const count = { effects: 0, calls: 0 }
    const cli = Cli.create('tool', policy)
      .use(async (_, next) => next())
      .command('reply', {
        mutates: true,
        ...(preview
          ? {
              preview: 'handler' as const,
              previewWhen: ({ options }: { options: { explain: boolean } }) =>
                options.explain === true,
            }
          : {}),
        args: z.object({ chat: z.string(), text: z.string() }),
        options: z.object({ explain: z.boolean().default(false) }),
        run(c) {
          count.calls++
          if (!c.preview) {
            count.effects++
            return { id: 1, text: c.args.text }
          }
          if (c.dryRun) return { dry_run: true, chat: c.args.chat, options: c.options }
          return { explain: ['sendMessage ' + c.args.chat] }
        },
      })
    return { cli, count }
  }
  const executed = 'Write executed. Do not repeat the command'
  const truncated = 'Write output truncated. Do not repeat the command'

  test.each([
    { flags: ['--dry-run'], effects: 0, calls: 1 },
    { flags: ['--dry-run', '--token-count'], effects: 0, calls: 1 },
    { flags: ['--dry-run', '--token-limit', '3'], effects: 0, calls: 1, page: true },
    { flags: ['--dry-run', '--token-offset', '2'], effects: 0, calls: 1, page: true },
    { flags: ['--explain'], effects: 0, calls: 1 },
    { flags: ['--explain', '--token-count'], effects: 0, calls: 1 },
    { flags: ['--explain', '--token-limit', '3'], effects: 0, calls: 1, page: true },
    { flags: [], effects: 1, calls: 1 },
    { flags: ['--token-count'], effects: 1, calls: 1, label: executed },
    { flags: ['--token-limit', '3'], effects: 1, calls: 1, label: truncated },
  ])('reply $flags', async ({ flags, effects, calls, label, page }) => {
    const { cli, count } = reply()
    const result = await run(cli, 'reply', '--json', ...flags, '--', '42', 'hi')
    expect(result.exits).toEqual([])
    expect(result.err).toBe('')
    expect(count).toEqual({ effects, calls })
    const record = JSON.parse(result.out)
    expect(record?._warnings).toEqual(label ? [label] : undefined)
    if (page)
      expect(record.meta).toEqual(
        expect.objectContaining({
          truncated: true,
          offset: expect.any(Number),
          end: expect.any(Number),
        }),
      )
  })

  test('preview and execution return their own values', async () => {
    const { cli } = reply()
    const out = async (...flags: string[]) =>
      JSON.parse((await run(cli, 'reply', '--json', ...flags, '--', '42', 'hi')).out)
    expect(await out('--dry-run')).toEqual({
      dry_run: true,
      chat: '42',
      options: { explain: false },
    })
    expect(await out('--explain')).toEqual({ explain: ['sendMessage 42'] })
    expect(await out()).toEqual({ id: 1, text: 'hi' })
  })

  test('a write still refuses a token offset before it runs', async () => {
    const { cli, count } = reply()
    const result = await run(cli, 'reply', '--token-offset', '2', '--', '42', 'hi')
    expect(JSON.parse(result.err)).toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(result.exits).toEqual([1])
    expect(count).toEqual({ effects: 0, calls: 0 })
  })

  test('an error from the handler carries no write label in either state', async () => {
    for (const flags of [['--dry-run'], []]) {
      let calls = 0
      const cli = Cli.create('tool', policy).command('reply', {
        mutates: true,
        preview: 'handler',
        args: z.object({ chat: z.string() }),
        run(c) {
          calls++
          return c.error(flood)
        },
      })
      const result = await run(cli, 'reply', '--token-count', ...flags, '--', '42')
      expect(result).toEqual({
        out: '',
        err: '{"code":"FLOOD_WAIT","message":"Wait 30 seconds","retryable":true,"retry_after_seconds":30}\n',
        exits: [3],
      })
      expect(calls).toBe(1)
    }
  })

  test('without a handler-owned preview, incur answers --dry-run itself', async () => {
    const { cli, count } = reply(false)
    const result = await run(cli, 'reply', '--json', '--dry-run', '--', '42', 'hi')
    expect(JSON.parse(result.out)).toEqual({
      dryRun: true,
      command: 'reply',
      args: { chat: '42', text: 'hi' },
      options: { explain: false },
    })
    expect(count).toEqual({ effects: 0, calls: 0 })
    const manifest = JSON.parse((await run(reply().cli, '--llms-full', '--format', 'json')).out)
    expect(manifest.commands[0]).toMatchObject({ name: 'reply', mutates: true })
  })

  test('a preview requires a mutating command and a condition requires the preview', () => {
    const run = () => 1
    for (const definition of [
      { preview: 'handler', run },
      { mutates: false, preview: 'handler', run },
      { mutates: true, preview: 'always', run },
      { mutates: true, previewWhen: () => true, run },
      { mutates: true, preview: 'handler', previewWhen: true, run },
    ])
      expect(() => Cli.create('tool', policy).command('reply', definition as never)).toThrow()
  })
})
