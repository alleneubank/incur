import { encode } from '@toon-format/toon'

import * as Json from './internal/json.js'
import * as Yaml from './internal/yaml.js'

/** Supported output formats. */
export type Format = 'toon' | 'json' | 'yaml' | 'md' | 'jsonl'

/** Serializes a value to the specified format. Defaults to TOON. */
export function format(value: unknown, fmt: Format = 'toon', options: format.Options = {}): string {
  if (value == null) return ''
  if (fmt === 'json') {
    const space = options.pretty === false ? undefined : 2
    const interpreted = Json.interpret(value)
    if (interpreted !== value) {
      try {
        return JSON.stringify(interpreted, null, space)
      } catch {
        /* A deeply nested JSON string can be parsed but exceed the serializer stack. */
      }
    }
    return Json.stringify(value, space)
  }
  if (fmt === 'jsonl') {
    if (Array.isArray(value)) return value.map((v) => Json.stringify(v)).join('\n')
    return Json.stringify(value)
  }
  // Render the same data as the JSON formats (e.g. `undefined` keys dropped, bigints as strings).
  const data = isScalar(value) ? value : Json.normalize(value)
  if (fmt === 'yaml') return Yaml.loadSync().stringify(data)
  if (fmt === 'md') return formatMarkdown(data)
  // toon (default)
  if (isScalar(data)) return String(data)
  const block = multilineStringField(data)
  if (block !== undefined) return block
  return encode(data as Record<string, unknown>)
}

export declare namespace format {
  /** Options for {@link format}. */
  type Options = {
    /**
     * Whether `json` output is indented for human reading. When `false`, `json` is written
     * compactly on one line. Other formats are unaffected.
     * @default true
     */
    pretty?: boolean | undefined
  }
}

/** Whether a value is a scalar (string, number, boolean, null, undefined). */
function isScalar(value: unknown): boolean {
  return value === null || value === undefined || typeof value !== 'object'
}

/** A one-field object whose value is a multiline string prints as that string. */
function multilineStringField(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const keys = Object.keys(value)
  if (keys.length !== 1) return undefined
  const field = (value as Record<string, unknown>)[keys[0]!]
  if (typeof field !== 'string' || !field.includes('\n')) return undefined
  return field
}

/** Whether all values in an object are scalars. */
function isFlat(obj: Record<string, unknown>): boolean {
  return Object.values(obj).every(isScalar)
}

/** Whether a value is an array of plain objects. */
function isArrayOfObjects(value: unknown): value is Record<string, unknown>[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((v) => typeof v === 'object' && v !== null && !Array.isArray(v))
  )
}

/** Renders an aligned markdown table from headers and rows. */
function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)))
  const pad = (s: string, i: number) => s.padEnd(widths[i]!)
  const headerRow = `| ${headers.map(pad).join(' | ')} |`
  const sep = `|${widths.map((w) => '-'.repeat(w + 2)).join('|')}|`
  const body = rows.map((r) => `| ${headers.map((_, i) => pad(r[i] ?? '', i)).join(' | ')} |`)
  return `${headerRow}\n${sep}\n${body.join('\n')}`
}

/** Renders a key-value table from a flat object. */
function kvTable(obj: Record<string, unknown>): string {
  const entries = Object.entries(obj)
  return table(
    ['Key', 'Value'],
    entries.map(([k, v]) => [k, String(v)]),
  )
}

/** Renders a columnar table from an array of objects. Nested cells render as compact JSON. */
function columnarTable(items: Record<string, unknown>[]): string {
  const keys = [...new Set(items.flatMap(Object.keys))]
  return table(
    keys,
    items.map((item) =>
      keys.map((k) => {
        const value = item[k]
        if (isScalar(value)) return String(value ?? '')
        // Escape pipes so the JSON stays inside its cell.
        return Json.stringify(value).replaceAll('|', '\\|')
      }),
    ),
  )
}

/** Renders an array that is not a table: scalars joined by commas, or compact JSON when it nests values. */
function arrayText(value: unknown[]): string {
  return value.every(isScalar) ? String(value) : Json.stringify(value)
}

/** Formats a value as Markdown, recursing into nested objects. */
function formatMarkdown(value: unknown, path: string[] = []): string {
  if (isScalar(value)) {
    if (path.length === 0) return String(value)
    return `## ${path.join('.')}\n\n${String(value)}`
  }

  if (Array.isArray(value)) {
    if (isArrayOfObjects(value)) {
      const table = columnarTable(value)
      if (path.length === 0) return table
      return `## ${path.join('.')}\n\n${table}`
    }
    return formatMarkdown(arrayText(value), path)
  }

  const obj = value as Record<string, unknown>
  const entries = Object.entries(obj)

  // Single flat object at root — no headings needed
  if (path.length === 0 && isFlat(obj)) return kvTable(obj)

  // Check if we need headings (mixed types or nested at root)
  const needsHeadings =
    path.length > 0 || entries.length > 1 || entries.some(([, v]) => !isScalar(v))

  if (needsHeadings) {
    const sections = entries.map(([key, val]) => {
      const childPath = [...path, key]
      if (isScalar(val)) return `## ${childPath.join('.')}\n\n${String(val)}`
      if (isArrayOfObjects(val)) return `## ${childPath.join('.')}\n\n${columnarTable(val)}`
      if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
        const nested = val as Record<string, unknown>
        if (isFlat(nested)) return `## ${childPath.join('.')}\n\n${kvTable(nested)}`
        return formatMarkdown(nested, childPath)
      }
      return `## ${childPath.join('.')}\n\n${arrayText(val as unknown[])}`
    })
    return sections.join('\n\n')
  }

  return kvTable(obj)
}
