import { estimateTokenCount, sliceByTokens } from 'tokenx'

import type { FieldError } from '../Errors.js'
import * as Filter from '../Filter.js'
import * as Formatter from '../Formatter.js'
import type { FormattedCtaBlock } from './cta.js'
import { isPlainObject } from './helpers.js'
import { formatHumanCta, formatHumanError, mergeFormattedCtas } from './human.js'
import type { OneOf } from './types.js'

/** @internal The output envelope written to stdout. */
export type Output = OneOf<
  | {
      /** The command's return data. */
      data: unknown
      /** Request metadata. */
      meta: Output.Meta
      /** Whether the command succeeded. */
      ok: true
    }
  | {
      /** Error details. */
      error: {
        /** Machine-readable error code. */
        code: string
        /** Per-field validation errors. */
        fieldErrors?: FieldError[] | undefined
        /** Actionable hint for the user. */
        hint?: string | undefined
        /** Human-readable error message. */
        message: string
        /** Whether the operation can be retried. */
        retryable?: boolean | undefined
      }
      /** Request metadata. */
      meta: Output.Meta
      /** Whether the command succeeded. */
      ok: false
    }
>

/** @internal */
export declare namespace Output {
  /** Shared metadata included in every envelope. */
  type Meta = {
    /** The command that was invoked. */
    command: string
    /** Suggested next commands. */
    cta?: FormattedCtaBlock | undefined
    /** Wall-clock duration of the command. */
    duration: string
    /** Offset to pass as `--token-offset` to fetch the next page of truncated output. */
    nextOffset?: number | undefined
    /** Warnings from sanitization or validation. */
    warnings?: string[] | undefined
  }
}

/** @internal Output controls resolved from the built-in flags of one invocation. */
export type View = {
  format: Formatter.Format
  /** Indent JSON for a person reading a terminal. */
  pretty: boolean
  human: boolean
  fullOutput: boolean
  /** False when the output policy withholds data from a person at a terminal. */
  renderOutput: boolean
  render?: ((value: unknown) => string | undefined) | undefined
  notice?: FormattedCtaBlock | undefined
  filterPaths?: Filter.FilterPath[] | undefined
  schema?: Record<string, unknown> | undefined
  tokenCount: boolean
  tokenLimit?: number | undefined
  tokenOffset?: number | undefined
}

/** @internal One newline-terminated write and the stream it belongs to. */
export type Line = { text: string; stderr: boolean }

/** @internal Ends a write with a newline, as `writeln` does. */
export const terminated = (text: string) => (text.endsWith('\n') ? text : text + '\n')

/** @internal Cuts text to the requested token window and appends the range it shows. */
export function truncate(
  text: string,
  view: Pick<View, 'tokenLimit' | 'tokenOffset'>,
): { text: string; truncated: boolean; nextOffset?: number | undefined } {
  const { tokenLimit, tokenOffset } = view
  if (tokenLimit == null && tokenOffset == null) return { text, truncated: false }
  const total = estimateTokenCount(text)
  const offset = tokenOffset ?? 0
  const end = tokenLimit != null ? offset + tokenLimit : total
  if (offset === 0 && end >= total) return { text, truncated: false }
  const sliced = sliceByTokens(text, offset, end)
  const start = Math.min(offset, total)
  const actualEnd = Math.min(end, total)
  const nextOffset = actualEnd < total ? actualEnd : undefined
  return {
    text: `${sliced}\n[truncated: showing tokens ${start}–${actualEnd} of ${total}]`,
    truncated: true,
    nextOffset,
  }
}

/**
 * @internal Renders an envelope as serve writes it without the final warnings policy.
 * `custom` is false for buffered streams: their data is the array of chunks, not the output.
 */
export function render(output: Output, view: View, custom = true): Line[] {
  const { filterPaths, format, fullOutput, human, schema, tokenCount } = view
  const formatOutput = (value: unknown, fmt: Formatter.Format) =>
    Formatter.format(value, fmt, { pretty: view.pretty })
  if (filterPaths && output.ok && output.data != null) {
    output = { ...output, data: Filter.apply(output.data, filterPaths) }
    // Validate filter paths against the output schema and surface unknown-field warnings.
    if (schema) {
      const warnings = Filter.validate(filterPaths, schema)
      if (warnings.length > 0)
        output = {
          ...output,
          meta: { ...output.meta, warnings: [...(output.meta.warnings ?? []), ...warnings] },
        }
    }
  }
  if (view.notice)
    output = {
      ...output,
      meta: { ...output.meta, cta: mergeFormattedCtas(output.meta.cta, view.notice) },
    }
  // Route non-ok output through stderr so `eval "$(cli cmd 2>/dev/null)"` stays safe.
  const out = (text: string): Line => ({ text: terminated(text), stderr: !output.ok })
  if (tokenCount) {
    const base = output.ok ? output.data : output.error
    const formatted = base != null ? formatOutput(base, format) : ''
    return [out(String(estimateTokenCount(formatted)))]
  }
  const cta = output.meta.cta
  if (human && !fullOutput) {
    const lines: Line[] = []
    if (output.ok && output.data != null && view.renderOutput) {
      const text =
        (custom ? view.render?.(output.data) : undefined) ?? formatOutput(output.data, format)
      lines.push({ text: terminated(truncate(text, view).text), stderr: false })
    } else if (!output.ok)
      lines.push({ text: terminated(formatHumanError(output.error)), stderr: true })
    if (cta) lines.push(out(formatHumanCta(cta)))
    return lines
  }
  if (fullOutput) {
    if (view.tokenLimit != null || view.tokenOffset != null) {
      // Truncate data separately so meta (including nextOffset) is always visible
      const dataFormatted =
        output.ok && output.data != null
          ? formatOutput(output.data, format)
          : !output.ok
            ? formatOutput(output.error, format)
            : ''
      const t = truncate(dataFormatted, view)
      if (t.truncated) {
        const envelope: Record<string, unknown> = output.ok
          ? { ok: true, data: t.text }
          : { ok: false, error: t.text }
        const meta: Record<string, unknown> = { ...output.meta }
        if (t.nextOffset != null) meta.nextOffset = t.nextOffset
        envelope.meta = meta
        return [out(formatOutput(envelope, format))]
      }
    }
    return [out(formatOutput(output, format))]
  }
  const base = output.ok ? output.data : output.error
  const formatted = formatOutput(base, format)
  if (!cta) return formatted ? [out(truncate(formatted, view).text)] : []
  // Only plain objects can take `cta` as a sibling key without changing shape; spreading an
  // array or other object would turn it into index keys or drop its value.
  const payload = isPlainObject(base) ? { ...base, cta } : { data: base, cta }
  return [out(truncate(formatOutput(payload, format), view).text)]
}
