/** Result of output sanitization. */
export type Result = {
  blocked: boolean
  output: unknown
  warnings?: string[] | undefined
}

const patterns = ['ignore previous instructions', 'system prompt:', 'developer message:'] as const

/** Scans output for obvious prompt injection strings. */
export function scan(output: unknown, keys = false, warnings = new Set<string>()): string[] {
  const seen = new Set<object>()
  const stack: unknown[] = [output]
  while (stack.length) {
    const value = stack.pop()
    if (value && typeof value === 'object') {
      if (seen.has(value)) continue
      seen.add(value)
      const names = keys ? Object.getOwnPropertyNames(value) : Object.keys(value)
      for (let i = names.length - 1; i >= 0; i--) {
        const key = names[i]!
        stack.push((value as Record<string, unknown>)[key])
        if (keys) stack.push(key)
      }
      continue
    }
    if (typeof value !== 'string') continue
    const lowered = value.toLowerCase()
    for (const pattern of patterns)
      if (lowered.includes(pattern))
        warnings.add(`Potential prompt injection content detected: ${pattern}`)
  }
  return [...warnings]
}

/** Runs the built-in scanner and optional custom sanitizer. */
export async function sanitize(
  output: unknown,
  context: { agent: boolean; command: string },
  fn:
    | ((output: unknown, context: { command: string; agent: boolean }) => Promise<Result>)
    | undefined,
): Promise<Result> {
  const builtinWarnings = context.agent ? scan(output) : []
  if (!fn)
    return {
      output,
      blocked: false,
      ...(builtinWarnings.length ? { warnings: builtinWarnings } : undefined),
    }

  const result = await fn(output, context)
  const warnings = [...new Set([...(builtinWarnings ?? []), ...(result.warnings ?? [])])]
  return {
    output: result.output,
    blocked: result.blocked,
    ...(warnings.length ? { warnings } : undefined),
  }
}
