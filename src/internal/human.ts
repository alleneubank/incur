import type { FieldError } from '../Errors.js'
import type { FormattedCtaBlock } from './cta.js'
/** @internal Formats an error for human-readable TTY output. */
export function formatHumanError(error: {
  code: string
  message: string
  hint?: string | undefined
  fieldErrors?: FieldError[] | undefined
}): string {
  const prefix =
    error.code === 'UNKNOWN' || error.code === 'COMMAND_NOT_FOUND'
      ? 'Error'
      : `Error (${error.code})`
  let out = `${prefix}: ${error.message}`
  if (error.fieldErrors) for (const fe of error.fieldErrors) out += `\n  ${fe.path}: ${fe.message}`
  if (error.hint) out += `\nHint: ${error.hint}`
  return out
}

/** @internal Formats a CTA block for human-readable TTY output. */
export function formatHumanCta(cta: FormattedCtaBlock): string {
  const lines: string[] = ['', cta.description]
  const maxLen = Math.max(...cta.commands.map((c) => c.command.length))
  for (const c of cta.commands) {
    const desc = c.description ? `  ${''.padEnd(maxLen - c.command.length)}# ${c.description}` : ''
    lines.push(`  ${c.command}${desc}`)
  }
  return lines.join('\n')
}

/** @internal Merges framework-generated CTA blocks while preserving the first description. */
export function mergeFormattedCtas(
  ...blocks: (FormattedCtaBlock | undefined)[]
): FormattedCtaBlock | undefined {
  const defined = blocks.filter((block): block is FormattedCtaBlock => block !== undefined)
  if (defined.length === 0) return undefined
  return {
    description: defined[0]!.description,
    commands: defined.flatMap((block) => block.commands),
  }
}
