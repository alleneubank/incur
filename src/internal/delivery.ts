import type { serve } from '../Cli.js'

/** A terminal presentation with its delivery channel and selected process status. */
export type RecordOutput = {
  out?: string | undefined
  err?: string | undefined
  status?: number | undefined
}

type Event =
  | { type: 'stdout' | 'stderr' | 'notice' | 'progress'; text: string }
  | { type: 'exit'; code: number }

let active = 0
function legacyError(error: NodeJS.ErrnoException) {
  if (active) return
  if (error.code !== 'EPIPE') throw error
  process.exit(0)
}

type Descriptor = typeof process.stdout | typeof process.stderr
const pending = new WeakMap<Descriptor, Set<() => void>>()

// The write callback can precede the error event. Keep the shared listener through delivery.
function descriptor(stream: Descriptor, override?: (text: string) => void) {
  let closed = false
  let last = Promise.resolve()
  function write(text: string) {
    if (!text || closed) return Promise.resolve()
    if (override) {
      try {
        override(text)
      } catch {
        closed = true
      }
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      let listeners = pending.get(stream)
      if (!listeners) {
        const set = new Set<() => void>()
        listeners = set
        pending.set(stream, set)
        stream.on('error', broken)
        function broken() {
          for (const close of set) close()
        }
        // Each stream has one listener, shared across concurrent invocations.
        const cleanup = () => {
          if (set.size === 0) {
            stream.removeListener('error', broken)
            pending.delete(stream)
          }
        }
        cleanups.set(stream, cleanup)
      }
      function finish() {
        listeners?.delete(fail)
        cleanups.get(stream)?.()
        resolve()
      }
      function fail() {
        closed = true
        finish()
      }
      listeners.add(fail)
      try {
        stream.write(text, (error) => {
          if (error) {
            closed = true
            setImmediate(finish)
          } else finish()
        })
      } catch {
        fail()
      }
    })
  }
  return {
    get closed() {
      return closed
    },
    async submit(text: string) {
      await last
      last = write(text)
    },
    drain: () => last,
  }
}
const cleanups = new WeakMap<Descriptor, () => void>()

/** Only the serving invocation owns process descriptors, injected writers and exit. */
export function delivery(options: serve.Options, settled: boolean, json: boolean) {
  const exit = options.exit ?? ((code: number) => process.exit(code))
  const stdout = descriptor(process.stdout, options.stdout)
  const stderr = descriptor(process.stderr, options.stderr)
  let text = ''
  let notices = ''
  if (settled) active++
  return {
    tty: process.stdout.isTTY === true,
    startOutput() {
      if (!settled && !options.stdout && !process.stdout.listeners('error').includes(legacyError))
        process.stdout.on('error', legacyError)
    },
    event(event: Event) {
      if (settled) {
        if (event.type === 'stdout') text += event.text
        else if (event.type === 'notice' && !json) notices += event.text
        else if (event.type === 'exit' || event.type === 'stderr')
          throw new Error('Expected a structured CLI failure')
        return
      }
      switch (event.type) {
        case 'progress':
        case 'stdout':
          if (options.stdout) options.stdout(event.text)
          else process.stdout.write(event.text)
          break
        case 'stderr':
          if (options.stderr) options.stderr(event.text)
          else process.stderr.write(event.text)
          break
        case 'notice':
          process.stderr.write(event.text)
          break
        case 'exit':
          exit(event.code)
          break
      }
    },
    staged: () => ({ text, notices }),
    chunks: {
      submit: stdout.submit,
      get closed() {
        return stdout.closed
      },
    },
    async finish(record: RecordOutput) {
      if (!settled) return
      try {
        if (record.err) await stderr.submit(record.err)
        if (record.out) await stdout.submit(record.out)
        await Promise.all([stdout.drain(), stderr.drain()])
      } finally {
        active--
      }
      if (record.status) exit(record.status)
    },
  }
}
