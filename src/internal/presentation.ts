import { estimateTokenCount, sliceByTokens } from 'tokenx'

import { ParseError } from '../Errors.js'
import * as Filter from '../Filter.js'
import * as Formatter from '../Formatter.js'
import * as Sanitize from '../Sanitize.js'
import type { Annotations } from './annotations.js'
import * as Command from './command.js'
import { formatCtaBlock, type FormattedCtaBlock } from './cta.js'
import type { delivery, RecordOutput } from './delivery.js'
import * as Envelope from './envelope.js'
import { isRecord } from './helpers.js'
import { formatHumanError, formatHumanCta, mergeFormattedCtas } from './human.js'
import * as Json from './json.js'

type Failure = Command.execute.Failure & {
  diagnostic?: unknown
  expanded?: FormattedCtaBlock | undefined
}
type Success = Command.execute.Success
/** One terminal outcome, distinct from any incremental data. */
export type Completion =
  | Failure
  | Success
  | { type: 'builtin'; data: unknown }
  | { type: 'text' | 'protocol' | 'handoff' | 'withheld' }

type View = Envelope.View & {
  formatExplicit: boolean
  command: string
  displayName: string
  start: number
  hidden: boolean
  gateway: boolean
}

const blocked = 'Output withheld by the sanitizer'
const invalid = 'Output could not be serialized'
const repeat = 'Do not repeat the command'
const controls = [
  'cta',
  'meta',
  'nextOffset',
  'hasMore',
  'retryable',
  'truncated',
  'offset',
  'total',
  'end',
  'more',
  'retry',
  'continuation',
]
const line = (s: string) => (!s || s.endsWith('\n') ? s : s + '\n')
function warn(labels: Set<string>) {
  return labels.size ? 'Warnings:\n' + [...labels].map((label) => '- ' + label + '\n').join('') : ''
}
/** One `key: value` line per annotation, as a terminal shows them before the warnings. */
function annotated(notes: Annotations | undefined) {
  return Object.entries(notes ?? {})
    .map(([key, value]) => key + ': ' + Json.stringify(value) + '\n')
    .join('')
}
/** What a record carries at its root beside the data. */
type Frame = {
  /** The record reports a write, so its value cannot own an output control. */
  write?: boolean | undefined
  cta?: FormattedCtaBlock | undefined
  notes?: Annotations | undefined
}
/** Keep effect state and warning provenance outside of returned data. */
export function presentation(
  name: string,
  tty: boolean,
  options: {
    json: boolean
    final: boolean
    sanitize?: Parameters<typeof Sanitize.sanitize>[2]
    /** Annotation keys the CLI reserves. A success value owning one never stands at the root. */
    annotations?: readonly string[] | undefined
  },
  chunks: ReturnType<typeof delivery>['chunks'],
) {
  const { json, final, sanitize, annotations: reserved = [] } = options
  const declared = reserved.length > 0
  const owns = (value: unknown) =>
    isRecord(value) && reserved.some((key) => Object.hasOwn(value, key))
  /**
   * With declared annotation keys, a success value stands at the root only as a record that owns
   * none of them. Anything else moves under `value`, annotated or not, so data never supplies a
   * root line of its own.
   */
  const reserve = (value: unknown) =>
    declared && (!isRecord(value) || owns(value)) ? { value: value ?? null } : value
  /**
   * Places framework keys at the root of the emitted record. A value that already owns one moves
   * under `value`. Without final warnings, `_warnings` keeps its legacy meaning and belongs to the value.
   * Annotations follow the data and precede `_warnings`; a value that is not a record moves under `value`.
   */
  function marked(value: unknown, set: Set<string>, frame: Frame = {}) {
    const { write, cta, notes } = frame
    const collision =
      isRecord(value) &&
      ((final && Object.hasOwn(value, '_warnings')) ||
        (cta && Object.hasOwn(value, 'cta')) ||
        (write && controls.some((key) => Object.hasOwn(value, key))))
    const base = collision ? { value } : value
    const content = cta ? { ...(isRecord(base) ? base : { data: base ?? null }), cta } : base
    const record = notes
      ? { ...(isRecord(content) ? content : { value: content ?? null }), ...notes }
      : content
    if (!set.size) return record
    return { ...(isRecord(record) ? record : { value: record ?? null }), _warnings: [...set] }
  }
  const view: View = {
    displayName: name,
    command: name,
    start: performance.now(),
    format: 'toon',
    formatExplicit: false,
    fullOutput: false,
    pretty: tty,
    human: tty,
    renderOutput: true,
    hidden: false,
    gateway: false,
    tokenCount: false,
  }
  let effect: 'read' | 'preview' | 'write' = 'read'
  const labels = new Set<string>()
  let streaming = false
  let withheld: string | undefined
  let count = 0
  const buffer: unknown[] = []
  const incremental = () =>
    view.format === 'jsonl' || (!view.formatExplicit && view.format === 'toon')
  const terminal = () => view.human && !view.fullOutput
  const meta = () => ({
    command: view.command,
    duration: Math.round(performance.now() - view.start) + 'ms',
  })
  // Reads without final warnings keep the success output serve has always written.
  const compatible = () => !final && effect !== 'write'
  const scan = (value: unknown, set = labels) => {
    if (final) Sanitize.scanGraph(value, set)
  }
  function inspect(value: unknown, set = labels) {
    scan(value, set)
    const data = value === undefined ? undefined : Json.normalize(value)
    scan(data, set)
    return data
  }
  function format(value: unknown) {
    if (view.format === 'json')
      return value == null ? '' : Json.stringify(value, tty ? 2 : undefined)
    // With declared annotation keys, a multiline string never prints as lines of its own.
    return Formatter.format(value, view.format, {
      pretty: tty,
      multiline: declared ? 'quoted' : 'raw',
    })
  }
  function mutate() {
    if ((view.tokenOffset ?? 0) > 0)
      throw new ParseError({ message: 'Cannot use --token-offset on a write' })
    effect = 'write'
  }
  function failure(f: Failure): RecordOutput {
    const { fields, exitCode, diagnostic } = f
    const error = { ...f.error, message: f.shortMessage ?? f.error.message }
    const status =
      exitCode && Number.isInteger(exitCode) && exitCode >= 1 && exitCode <= 255 ? exitCode : 1
    try {
      scan([error, fields, f.cta, diagnostic, f.source])
      const cta = f.expanded ?? formatCtaBlock(view.displayName, f.cta)

      const flat = inspect({
        ...error,
        ...(cta ? { cta } : {}),
        ...(diagnostic ? { diagnostic } : {}),
        ...fields,
      })
      if (json) return { status, err: Json.stringify(marked(flat, labels)) + '\n' }
      if (terminal()) {
        let text = line(formatHumanError(error))
        for (const [key, v] of Object.entries(fields ?? {}))
          text += key + ': ' + Json.stringify(v) + '\n'
        if (diagnostic) text += line(Json.stringify(diagnostic))
        if (cta) text += line(formatHumanCta(cta))
        scan(text)
        return { status, err: text + warn(labels) }
      }
      const { cta: expanded, ...value } = flat as Record<string, unknown>
      const envelope = {
        ok: false,
        error: value,
        meta: { ...meta(), ...(expanded ? { cta: expanded } : {}) },
      }
      const body =
        streaming && view.format === 'jsonl'
          ? { type: 'error', ...envelope }
          : view.fullOutput
            ? envelope
            : flat
      scan(body)
      return { status, err: line(format(marked(body, labels))) }
    } catch {
      labels.add('Output withheld')
      const safe = marked(
        { code: error.code, message: 'Error details withheld', retryable: error.retryable },
        labels,
      )
      return { status, err: Json.stringify(safe) + '\n' }
    }
  }
  function fallback(
    reason: string,
    chunk = false,
    known = labels,
    notes?: Annotations,
  ): RecordOutput {
    if (effect !== 'write')
      return failure(
        Command.failure(
          reason === blocked
            ? {
                code: 'SANITIZED_OUTPUT_BLOCKED',
                message: 'Command output was blocked by sanitization',
              }
            : { code: 'UNKNOWN', message: invalid },
        ),
      )
    if (view.hidden) return {}
    const fixed = new Set([...known, reason, repeat])
    if (terminal()) return { out: annotated(notes) + warn(fixed) }
    const body =
      chunk && view.format === 'jsonl'
        ? { type: 'chunk', data: null }
        : view.fullOutput
          ? { ok: true, data: null, meta: meta() }
          : { value: null }
    const record = marked(body, fixed, { notes })
    try {
      return { out: line(format(record)) }
    } catch {
      return { out: Json.stringify(record) + '\n' }
    }
  }
  async function prepare(raw: unknown, set: Set<string>) {
    const context = { command: view.command, agent: !view.human }
    const visible = view.hidden ? new Set<string>() : set
    scan(raw, visible)
    let value = raw
    if (final) {
      if (sanitize) {
        try {
          const result = await sanitize(raw, context)
          if (result.warnings?.length) {
            scan(result.warnings, visible)
            visible.add('Custom sanitizer reported a warning')
          }
          if (result.blocked) throw blocked
          value = result.output
        } catch {
          throw blocked
        }
      }
    } else if (!view.gateway && !streaming) {
      const result = await Sanitize.sanitize(raw, context, sanitize)
      if (result.blocked) throw blocked
      value = result.output
      if (result.warnings?.length && isRecord(value))
        value = { ...value, _warnings: result.warnings }
    }
    // Envelope.render projects and formats compatible reads itself.
    if (compatible()) return value
    if (view.hidden) return
    if (value !== raw) scan(value, visible)
    // Without final warnings, incremental chunks print unprojected, as serve always has.
    const projected = final || !streaming || !incremental()
    if (view.filterPaths && value != null && projected)
      value = Filter.apply(value, view.filterPaths)

    const data = value === undefined ? undefined : Json.normalize(value)
    scan(data, visible)
    return data
  }
  function body(
    data: unknown,
    set: Set<string>,
    chunk = false,
    cta?: FormattedCtaBlock,
    notes?: Annotations,
  ) {
    const {
      tokenCount,
      tokenLimit,
      tokenOffset = 0,
      format: fmt,
      fullOutput,
      filterPaths,
      schema,
    } = view
    const write = effect === 'write'
    const jsonl = fmt === 'jsonl'
    const warnings = filterPaths && schema ? Filter.validate(filterPaths, schema) : []
    const info = { ...meta(), ...(cta ? { cta } : {}), ...(warnings.length ? { warnings } : {}) }
    scan(info, set)
    // A custom renderer receives the value itself, so a value owning a reserved key uses the default.
    const custom =
      terminal() && !streaming && !tokenCount && data != null && !owns(data)
        ? view.render?.(data)
        : undefined
    scan(custom, set)
    // Formatter interprets a JSON string only where the data stands alone. Wrapped data is literal.
    const alone = fmt === 'json' ? Json.interpret(data) : data
    const wrapped = !!cta && !fullOutput && !terminal()
    if (!wrapped && !fullOutput && alone !== data) {
      scan(alone, set)
      data = alone
    }
    // The page basis is the record without warnings or annotations. Under full output it is the data alone.
    const basisValue = wrapped && !tokenCount ? marked(reserve(data), new Set(), { cta }) : alone
    // An interpreted basis that is not the output reaches it only through a count or a cut window.
    const paged = new Set<string>()
    if (basisValue === alone && alone !== data) scan(alone, paged)
    // At a terminal the text is the record, so a value owning a reserved key renders nested.
    const basis = custom ?? format(terminal() ? reserve(basisValue) : basisValue)
    if (tokenCount) {
      for (const label of paged) set.add(label)
      count += estimateTokenCount(basis)
      if (chunk) return ''
      return countText(set, notes)
    }
    if (tokenLimit != null || tokenOffset > 0) {
      const total = estimateTokenCount(basis)
      const offset = Math.min(total, tokenOffset)
      const end = Math.min(total, offset + (tokenLimit ?? total))
      if (tokenOffset > 0 || end < total) {
        const window = sliceByTokens(basis, offset, end)
        for (const label of paged) set.add(label)
        scan(window, set)
        if (write) set.add(chunk ? repeat : 'Write output truncated. Do not repeat the command')
        const page = write
          ? { truncated: true }
          : {
              truncated: true,
              offset,
              end,
              total,
              ...(end < total && end > offset ? { nextOffset: end } : {}),
            }
        if (terminal())
          return (
            line(window) +
            (write
              ? ''
              : '[truncated: showing tokens ' + offset + '–' + end + ' of ' + total + ']\n') +
            (cta ? line(formatHumanCta(cta)) : '') +
            annotated(notes) +
            warn(set)
          )
        const cut = (() => {
          if (chunk && jsonl) return { type: 'chunk', data: window, meta: page }
          if (fullOutput) return { ok: true, data: window, meta: { ...info, ...page } }
          if (write) return { value: window, truncated: true }
          return { value: window, meta: page }
        })()
        return line(format(marked(cut, set, { notes })))
      }
    }
    if (terminal()) {
      const suggestions = cta ? line(formatHumanCta(cta)) : ''
      scan(suggestions, set)
      const text = line(basis) + suggestions + annotated(notes)
      return text + warn(set)
    }
    if (chunk && jsonl) return line(format(marked({ type: 'chunk', data: data ?? null }, set)))
    if (fullOutput && !chunk)
      return line(format(marked({ ok: true, data, meta: info }, set, { notes })))
    // Rows carry the labels and annotations. Without rows, one record carries them.
    if (final && jsonl && Array.isArray(data) && !cta && (data.length || (!set.size && !notes)))
      return line(format(data.map((row) => marked(reserve(row), set, { write, notes }))))
    return line(format(marked(reserve(data), set, { write, cta, notes })))
  }
  function countText(set: Set<string>, notes?: Annotations) {
    if (effect === 'write') set.add('Write executed. Do not repeat the command')
    if (terminal()) return count + '\n' + annotated(notes) + warn(set)
    return line(format(set.size || notes ? marked({ tokenCount: count }, set, { notes }) : count))
  }
  /** One incremental chunk, or nothing for a buffered one, as serve writes it without final warnings. */
  function compatibleChunk(data: unknown): RecordOutput {
    if (!incremental()) {
      buffer.push(data)
      return {}
    }
    if (view.format === 'jsonl')
      return { out: Envelope.terminated(Json.stringify({ type: 'chunk', data })) }
    if (!view.renderOutput) return {}
    const text = Envelope.truncate(Formatter.format(data, view.format), view).text
    return { out: Envelope.terminated(text) }
  }
  /** The success output of a compatible read after any incremental chunks. */
  function compatibleSuccess(data: unknown, block: Success['cta']) {
    const cta = formatCtaBlock(view.displayName, block)
    const info = { ...meta(), ...(cta ? { cta } : undefined) }
    if (streaming && incremental()) {
      if (view.format === 'jsonl')
        return Envelope.terminated(JSON.stringify({ type: 'done', ok: true, meta: info }))
      return cta ? Envelope.terminated(formatHumanCta(cta)) : ''
    }
    const lines = Envelope.render({ ok: true, data, meta: info }, view, !streaming)
    return lines.map((output) => output.text).join('')
  }
  async function chunk(raw: unknown): Promise<RecordOutput> {
    const own = new Set<string>()
    try {
      const data = await prepare(raw, own)
      if (compatible()) return compatibleChunk(data)
      if (view.hidden) return {}
      if (!incremental()) {
        if (!withheld) buffer.push(data)
        return {}
      }
      return { out: body(data, own, true) }
    } catch (error) {
      const reason = error === blocked ? blocked : invalid
      if (incremental() && !view.tokenCount && effect === 'write') {
        const output = fallback(reason, true, own)
        own.add(reason)
        own.add(repeat)
        return output
      }
      withheld ??= reason
      return {}
    } finally {
      for (const label of own) labels.add(label)
    }
  }
  async function consume(stream: AsyncGenerator<unknown>): Promise<Success | Failure> {
    streaming = true
    let end: Success | Failure = { ok: true, data: undefined }
    let done = false
    try {
      while (!chunks.closed) {
        const next = await stream.next()
        done = !!next.done
        const value = next.value
        if (Command.isError(value)) {
          end = Command.failure(value)
          break
        }
        if (done) {
          if (Command.isOk(value))
            end = {
              ok: true,
              data: value.data,
              cta: value.cta,
              ...(value.annotations ? { annotations: value.annotations } : undefined),
            }
          break
        }
        if (chunks.closed) break
        const record = await chunk(value)
        if (record.out) await chunks.submit(record.out)
        if (withheld && effect !== 'write') break
      }
    } catch (error) {
      end = Command.fromError(error)
    }
    if (!done)
      try {
        await stream.return(undefined)
      } catch (error) {
        if (end.ok) end = Command.fromError(error)
      }
    return end
  }
  async function finish(result: Completion, text: string, notices: string): Promise<RecordOutput> {
    if ('ok' in result && !result.ok) return failure(result)
    // Errors and framework records never carry annotations.
    const notes = 'type' in result || !result.ok ? undefined : result.annotations
    try {
      scan(notices)
      if ('type' in result) {
        if (result.type === 'handoff') return {}
        if (result.type === 'withheld') return fallback(invalid)
        if (result.type === 'builtin') {
          const data = inspect(result.data)
          view.human = false
          return { out: body(data, labels) }
        }
        scan(text)
        if (result.type === 'protocol' && labels.size) return { err: warn(labels) }
        return { out: text + warn(labels), err: notices }
      }
      if (!view.hidden) scan([result.cta, view.notice, notes])
      const data = streaming ? buffer : await prepare(result.data, labels)
      if (streaming && !view.hidden) scan(result.data)
      if (withheld) return fallback(withheld, false, labels, notes)
      if (compatible()) return { out: compatibleSuccess(data, result.cta), err: notices }
      const hideCta = effect === 'write' || (final && !!sanitize)
      const cta = hideCta
        ? undefined
        : mergeFormattedCtas(formatCtaBlock(view.displayName, result.cta), view.notice)
      scan(cta)
      const err = notices
      if (view.hidden) return { out: (cta ? line(formatHumanCta(cta)) : '') + warn(labels), err }
      if (streaming && incremental()) {
        const info = { ...meta(), ...(cta ? { cta } : {}) }
        scan(info)
        if (view.tokenCount) return { out: countText(labels, notes), err }
        if (view.format === 'jsonl') {
          const done = marked({ type: 'done', ok: true, meta: info }, labels, { notes })
          return { out: line(format(done)), err }
        }
        return {
          out: (cta ? line(formatHumanCta(cta)) : '') + annotated(notes) + warn(labels),
          err,
        }
      }
      return { out: body(data, labels, false, cta, notes), err }
    } catch (error) {
      return fallback(error === blocked ? blocked : invalid, false, labels, notes)
    }
  }
  return {
    final,
    view,
    finish,
    mutate,
    consume,
    scan,
    preview() {
      effect = 'preview'
    },
  }
}
