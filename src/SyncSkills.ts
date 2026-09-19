import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { collectSkillCommands, parseSkillFrontmatter } from './Cli.js'
import * as Agents from './internal/agents.js'
import * as Yaml from './internal/yaml.js'
import type * as Mcp from './Mcp.js'
import * as Skill from './Skill.js'

/**
 * Returns the set of skill names that the configured `include` glob
 * patterns would resolve in `cwd`. Mirrors the naming logic in
 * `SyncSkills.sync()`'s include loop without writing or reading
 * descriptions: non-`_root` patterns use the directory basename (no I/O),
 * `_root` reads the SKILL.md frontmatter for its `name:` value.
 *
 * Used by both `SyncSkills.sync()` and `Cli.serve`'s staleness check to
 * filter inline `sync.skills` entries against the same shadow set the
 * install path uses, so a baked inline body whose name is also matched by
 * an `include` source doesn't produce a false "Skills are out of date"
 * prompt when its content is updated. Frontmatter that fails the safety
 * check is silently dropped from the shadow set; the throwing pre-check
 * lives in `SyncSkills.sync()`'s install path so a real attack still
 * surfaces a hard error there, but the read-time staleness check must not
 * crash the CLI for unrelated commands.
 */
export async function expandIncludeNames(
  cliName: string,
  include: ReadonlyArray<string> | undefined,
  cwd: string,
): Promise<Set<string>> {
  const out = new Set<string>()
  if (!include?.length) return out
  for (const pattern of include) {
    const globPattern = pattern === '_root' ? 'SKILL.md' : path.join(pattern, 'SKILL.md')
    for await (const match of fs.glob(globPattern, { cwd })) {
      if (pattern === '_root') {
        try {
          const content = await fs.readFile(path.resolve(cwd, match), 'utf8')
          const nameMatch = content.match(/^name:[^\S\n]*(.*)$/m)
          const skillName = nameMatch?.[1]?.trim() || cliName
          if (isSafeSkillName(skillName)) out.add(skillName)
        } catch {}
      } else {
        out.add(path.basename(path.dirname(match)))
      }
    }
  }
  return out
}

/** @internal Pure predicate version of `assertSafeSkillName`. */
function isSafeSkillName(name: string): boolean {
  return (
    !!name &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0') &&
    name !== '.' &&
    name !== '..'
  )
}

/**
 * Throws if a skill name (or SKILL.md frontmatter `name:` value) is shaped
 * such that it could escape `tmpDir` or — after passing through
 * `Agents.install()`'s `sanitizeName()` — collapse to an empty / `.` / `..`
 * value that would resolve `canonicalDir` to `canonicalBase` itself and let
 * the install loop's `rmForce` wipe every installed skill.
 */
function assertSafeSkillName(name: string, prefix: string): void {
  if (!isSafeSkillName(name)) throw new Error(`${prefix} ${JSON.stringify(name)}`)
}

/**
 * Copies the files beside an included SKILL.md (references, scripts, assets)
 * into its staged directory, so a skill can keep SKILL.md short and load the
 * rest on demand. Skips every SKILL.md (the staged one is written separately;
 * nested ones would install as extra skills) and symlinks, which could point
 * outside the skill. Callers never pass the include root itself, which holds
 * the whole package.
 */
async function copySkillFiles(source: string, destination: string): Promise<void> {
  await fs.cp(source, destination, {
    recursive: true,
    filter: async (file) =>
      path.basename(file) !== 'SKILL.md' && !(await fs.lstat(file)).isSymbolicLink(),
  })
}

/** Generates skill files from a command map and installs them natively. */
export async function sync(
  name: string,
  commands: Map<string, any>,
  options: sync.Options = {},
): Promise<sync.Result> {
  const { contextRules = [], cwd, depth = 1, description, global = true } = options
  const root = resolveIncludeRoot(options)
  const contextPath = resolveContextPath({ cwd: cwd ?? process.cwd(), global, name })

  // Pre-load yaml for the sync call paths below (`Skill.split`, `parseFrontmatter`).
  await Yaml.load()

  const groups = new Map<string, string>()
  if (description) groups.set(name, description)
  const entries = collectSkillCommands(commands, [], groups, options.rootCommand)
  const files = Skill.split(name, entries, depth, groups, options.command)

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `incur-skills-${name}-`))
  try {
    const skills: sync.Skill[] = []
    for (const file of files) {
      const nameMatch = file.content.match(/^name:\s*(.+)$/m)
      // Stage under the frontmatter name, not `file.dir`, so a later
      // `include` or `skills` entry with the same skill name overwrites
      // this file in place. `Skill.split` emits `dir = bucket key` (e.g.
      // `auth`) while the frontmatter slug is `<cli>-<bucket>` (e.g.
      // `devctl-auth`), so without this normalization the two sources
      // land at `tmpDir/auth/SKILL.md` and `tmpDir/devctl-auth/SKILL.md`
      // respectively, and `Agents.install()`'s `discoverSkills` walk
      // picks up both as duplicate entries with the same frontmatter
      // name — producing a double path in the install result and a
      // mismatched description in the progress display.
      const skillName = nameMatch?.[1]?.trim() || file.dir || name
      const filePath = file.dir
        ? path.join(tmpDir, skillName, 'SKILL.md')
        : path.join(tmpDir, 'SKILL.md')
      await fs.mkdir(path.dirname(filePath), { recursive: true })
      await fs.writeFile(filePath, `${file.content}\n`)
      const meta = parseSkillFrontmatter(file.content)
      // Report the same normalized name the file was staged under, so the
      // install result and the frontmatter never disagree.
      skills.push({ name: skillName, description: meta.description })
    }

    const context = Skill.generateContext(name, entries, contextRules)
    await fs.mkdir(path.dirname(contextPath), { recursive: true })
    await fs.writeFile(contextPath, `${context}\n`)

    // Include additional SKILL.md files matched by glob patterns
    const tmpDirResolved = path.resolve(tmpDir)
    if (options.include) {
      for (const pattern of options.include) {
        const globPattern = pattern === '_root' ? 'SKILL.md' : path.join(pattern, 'SKILL.md')
        for await (const match of fs.glob(globPattern, { cwd: root })) {
          let content: string
          try {
            content = await fs.readFile(path.resolve(root, match), 'utf8')
          } catch {
            continue
          }
          // `\s*` would match newlines and slide the `(.+)` capture into the
          // next line — for an empty `name:` line, the YAML delimiter `---`
          // on the following line would be picked up as the name. Use
          // `[^\S\n]*` so the match stays anchored to the `name:` line.
          const nameMatch = content.match(/^name:[^\S\n]*(.*)$/m)
          const skillName =
            pattern === '_root'
              ? nameMatch?.[1]?.trim() || name
              : path.basename(path.dirname(match))
          // For non-`_root` patterns the directory basename is structurally
          // safe (no separators by construction). The `_root` case takes
          // its name from the root SKILL.md frontmatter, which is read off
          // disk and could be `..`/`/etc/passwd`/etc — validate it the
          // same way `sync.skills` validates inline names. This vector is
          // reachable in normal use because the shipped CLI defaults to
          // `include: ['_root']` (`src/bin.ts`), so an attacker who can
          // control the root SKILL.md (e.g. via a compromised dependency)
          // would otherwise drop a SKILL.md outside `tmpDir` and the
          // `finally` cleanup wouldn't reach it.
          if (pattern === '_root' && nameMatch?.[1] != null)
            assertSafeSkillName(
              skillName,
              'sync.include _root: invalid SKILL.md frontmatter `name:`',
            )
          const dest = path.join(tmpDir, skillName, 'SKILL.md')
          // Defense in depth: refuse any write whose resolved path is not
          // strictly inside `tmpDir`, so a future regression in the name
          // validator above can never silently land a file outside the
          // cleanup boundary.
          const destResolved = path.resolve(dest)
          if (!destResolved.startsWith(tmpDirResolved + path.sep))
            throw new Error(`sync.include: skill name ${JSON.stringify(skillName)} escapes tmp dir`)
          const source = path.dirname(path.resolve(root, match))
          if (source !== path.resolve(root)) await copySkillFiles(source, path.dirname(dest))
          try {
            await fs.mkdir(path.dirname(dest), { recursive: true })
            await fs.writeFile(dest, content)
            // Include is an *override*, not a fallback: when it finds a
            // skill name already tracked (from the command generator),
            // replace the tracking entry in place so the returned
            // `skills` metadata — and therefore the `skills add` progress
            // display — reflects the hand-authored description, not the
            // command-generated one that would otherwise linger. Read via
            // `parseSkillFrontmatter` so YAML-quoted descriptions (written by
            // `Skill` via `yamlStringify`) round-trip without stray quotes.
            const meta = parseSkillFrontmatter(content)
            const entry: sync.Skill = {
              name: skillName,
              description: meta.description,
              external: true,
            }
            const existingIdx = skills.findIndex((s) => s.name === skillName)
            if (existingIdx >= 0) skills[existingIdx] = entry
            else skills.push(entry)
          } catch {}
        }
      }
    }

    // Include additional SKILL.md files from inline content.
    //
    // Build-time escape hatch for CLIs compiled into single-file executables
    // (e.g. `bun build --compile`): the source tree that `include` globs
    // against no longer exists at runtime, so the caller bakes SKILL.md
    // bodies into the binary via a text import
    // (`import skill from './SKILL.md' with { type: 'text' }`) and passes
    // the strings here. Installed via the same tmpDir pipeline as
    // glob-loaded skills so the downstream install flow is identical.
    //
    // Inline is a *fallback*, not an override: if `include` (or the
    // command generator) already produced a skill with the same name, skip
    // the inline entry entirely. Rationale: in dev mode, `include` reads
    // the live source file, which may be fresher than whatever was baked
    // into the binary at last build; in compiled-binary mode, `include`
    // finds nothing and inline takes over. Using "skip-if-exists" instead
    // of "overwrite" keeps dev-mode edits authoritative.
    if (options.skills) {
      for (const skill of options.skills) {
        // Reject names that could escape `tmpDir` via path traversal *before*
        // touching the filesystem. The downstream `Agents.install()` discovery
        // pass also runs `sanitizeName()`, but only after these writes have
        // already landed — by then a malicious `../foo` payload would have
        // dropped a SKILL.md outside the temp tree, and the `finally` cleanup
        // (which only `rm`s `tmpDir`) would not remove it. Fail loud here
        // instead of silently rewriting, since a path-shaped `name` always
        // indicates a caller bug, not a legitimate use case.
        assertSafeSkillName(skill.name, 'sync.skills: invalid skill name')
        // The frontmatter `name:` is also a vector. `Agents.install()`
        // re-reads SKILL.md from disk and **prefers the frontmatter name
        // over the directory name**, then sanitizes via `sanitizeName()`
        // which collapses `..` to `''`. An empty name then resolves
        // `canonicalDir` to `canonicalBase` itself and `rmForce` would wipe
        // every installed skill. The Agents-layer containment check is the
        // backstop, but we also fail loud here so a buggy caller sees the
        // problem at the source rather than getting a generic install error.
        // `\s*` would match newlines and slide the capture into the next
        // line — for `name: \n---\n` the greedy `(.+)` would then capture
        // the YAML delimiter `---`, smuggling an empty/`...`-shaped name
        // past the validator. Use `[^\S\n]*` (whitespace except newline) so
        // the match stays anchored to the `name:` line.
        const inlineNameMatch = skill.content.match(/^name:[^\S\n]*(.*)$/m)
        if (inlineNameMatch)
          assertSafeSkillName(
            inlineNameMatch[1]?.trim() ?? '',
            'sync.skills: invalid SKILL.md frontmatter `name:`',
          )
        if (skills.some((s) => s.name === skill.name)) continue
        const dest = path.join(tmpDir, skill.name, 'SKILL.md')
        // Defense in depth: even if the regex above misses some platform
        // quirk, refuse to write if the resolved destination is not strictly
        // inside `tmpDir`.
        const destResolved = path.resolve(dest)
        if (!destResolved.startsWith(tmpDirResolved + path.sep))
          throw new Error(`sync.skills: skill name ${JSON.stringify(skill.name)} escapes tmp dir`)
        await fs.mkdir(path.dirname(dest), { recursive: true })
        await fs.writeFile(dest, skill.content)
        const descMatch = skill.content.match(/^description:\s*(.+)$/m)
        skills.push({ name: skill.name, description: descMatch?.[1], external: true })
      }
    }

    const { paths, agents } = Agents.install(tmpDir, { global, cwd })
    // Project installs keep their own metadata, so projects with same-named CLIs stay apart.
    const project = global ? undefined : (cwd ?? process.cwd())

    // Remove stale skills from previous installs
    const currentNames = new Set(paths.map((p) => path.basename(p)))
    const prev = readMeta(name, project)
    if (prev?.skills) {
      for (const old of prev.skills) {
        if (currentNames.has(old)) continue
        Agents.remove(old, { global, cwd })
      }
    }

    // Write skills hash + names for staleness detection. Inline entries are
    // filtered against the union of (command-derived skill names ∪ include
    // glob skill names) before hashing, so changing a baked inline body
    // whose name is shadowed by either source doesn't produce a false
    // "Skills are out of date" prompt — that body would never be installed
    // anyway. The staleness check in `Cli.serve` re-runs the same filter
    // (including the include glob walk via `expandIncludeNames`) so both
    // hashes always agree. `rootCommand` is threaded so the root command's
    // own skill participates in the hash (upstream #103).
    const hashEntries = collectSkillCommands(commands, [], new Map(), options.rootCommand)
    const generatedNames = Skill.generatedNames(name, hashEntries, depth)
    const includeShadowed = await expandIncludeNames(name, options.include, root)
    const shadowed = new Set<string>([...generatedNames, ...includeShadowed])
    const inlineForHash = options.skills?.filter((s) => !shadowed.has(s.name)) ?? undefined
    writeMeta(
      name,
      project,
      Skill.hash(hashEntries, inlineForHash),
      [...currentNames],
      [...paths, ...agents.map((agent) => agent.path)],
    )

    return { skills: skills.sort((a, b) => a.name.localeCompare(b.name)), paths, agents }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}

export declare namespace sync {
  /** Options for syncing skills. */
  type Options = {
    /** Command the generated skill files show in place of the CLI name, such as `bunx @scope/my-cli`. Defaults to the CLI name. */
    command?: string | undefined
    /** Project directory that `global: false` installs go to. Also resolves `include` globs when `root` is unset. Defaults to `process.cwd()`. */
    cwd?: string | undefined
    /** Rules to include in generated `CONTEXT.md`. */
    contextRules?: string[] | undefined
    /** Grouping depth for skill files. Defaults to `1`. */
    depth?: number | undefined
    /** CLI description, used as the top-level group description. */
    description?: string | undefined
    /** Install globally (`~/.config/agents/skills/`) instead of project-local. Defaults to `true`. */
    global?: boolean | undefined
    /** Glob patterns for directories containing SKILL.md files to include (e.g. `"skills/*"`, `"my-skill"`). Skill name is the parent directory name. */
    include?: string[] | undefined
    /** Directory that `include` globs resolve against. Defaults to `cwd` when set, otherwise the package root of the running bin (the nearest `package.json` above `process.argv[1]`). */
    root?: string | undefined
    /** Root command definition (when the CLI itself has a `run` handler). */
    rootCommand?:
      | {
          description?: string | undefined
          args?: any
          destructive?: boolean | undefined
          env?: any
          hint?: string | undefined
          mcp?: false | { annotations?: Mcp.ToolAnnotations | undefined } | undefined
          options?: any
          output?: any
          examples?: any[] | undefined
        }
      | undefined
    /**
     * Inline SKILL.md entries to install alongside the generated and
     * glob-included ones. Intended for CLIs compiled into single-file
     * executables where `include` globs cannot reach the original source
     * tree at runtime — bake the body in via a text import at build time
     * (e.g. Bun's `import skill from './SKILL.md' with { type: 'text' }`)
     * and pass it through here. Inline entries act as a fallback: if a
     * skill with the same `name` was already produced by the command
     * generator or by `include`, the inline entry is skipped so dev-mode
     * filesystem edits stay authoritative.
     */
    skills?: Array<{ name: string; content: string }> | undefined
  }
  /** Result of a sync operation. */
  type Result = {
    /** Per-agent install details (non-universal agents only). */
    agents: import('./internal/agents.js').install.AgentInstall[]
    /** Canonical install paths. */
    paths: string[]
    /** Synced skills with metadata. */
    skills: Skill[]
  }
  /** A synced skill entry. */
  type Skill = {
    /** Description extracted from the skill frontmatter. */
    description?: string | undefined
    /** Whether this skill was included from a local file (not generated from commands). */
    external?: boolean | undefined
    /** Skill directory name. */
    name: string
  }
}

/** Lists skills derived from a CLI's command map with install status. */
export async function list(
  name: string,
  commands: Map<string, any>,
  options: list.Options = {},
): Promise<list.Skill[]> {
  const { cwd, depth = 1, description } = options
  const root = resolveIncludeRoot(options)

  // Pre-load yaml for the sync call paths below (`Skill.split`, `parseFrontmatter`).
  await Yaml.load()

  const groups = new Map<string, string>()
  if (description) groups.set(name, description)
  const entries = collectSkillCommands(commands, [], groups, options.rootCommand)
  const files = Skill.split(name, entries, depth, groups, options.command)

  const skills: list.Skill[] = []
  const installed = readInstalledSkills(name, { cwd })

  for (const file of files) {
    const meta = parseSkillFrontmatter(file.content)
    const skillName = meta.name ?? (file.dir || name)
    skills.push({
      name: skillName,
      description: meta.description,
      installed: installed.has(skillName),
    })
  }

  // Include additional SKILL.md files matched by glob patterns
  if (options.include) {
    for (const pattern of options.include) {
      const globPattern = pattern === '_root' ? 'SKILL.md' : path.join(pattern, 'SKILL.md')
      for await (const match of fs.glob(globPattern, { cwd: root })) {
        try {
          const content = await fs.readFile(path.resolve(root, match), 'utf8')
          const meta = parseSkillFrontmatter(content)
          const skillName =
            pattern === '_root' ? (meta.name ?? name) : path.basename(path.dirname(match))
          if (!skills.some((s) => s.name === skillName)) {
            skills.push({
              name: skillName,
              description: meta.description,
              installed: installed.has(skillName),
            })
          }
        } catch {}
      }
    }
  }

  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

/** Returns whether any previously synced skills are still installed on disk. */
export function hasInstalledSkills(name: string, options: scope.Options = {}): boolean {
  return readScopeSkills(name, options).size > 0
}

export declare namespace scope {
  /** Selects the skills metadata of one install scope. */
  type Options = {
    /** Project directory of `global: false` installs. Defaults to `process.cwd()`. */
    cwd?: string | undefined
    /** Read the metadata of global installs (`true`, the default) or of the project in `cwd` (`false`). */
    global?: boolean | undefined
  }
}

export declare namespace list {
  /** Options for listing skills. */
  type Options = {
    /** Command the generated skill files show in place of the CLI name, such as `bunx @scope/my-cli`. Defaults to the CLI name. */
    command?: string | undefined
    /** Project directory checked for skills installed with `global: false`. Also resolves `include` globs when `root` is unset. Defaults to `process.cwd()`. */
    cwd?: string | undefined
    /** Grouping depth for skill files. Defaults to `1`. */
    depth?: number | undefined
    /** CLI description, used as the top-level group description. */
    description?: string | undefined
    /** Glob patterns for directories containing SKILL.md files to include. */
    include?: string[] | undefined
    /** Directory that `include` globs resolve against. Defaults to `cwd` when set, otherwise the package root of the running bin (the nearest `package.json` above `process.argv[1]`). */
    root?: string | undefined
    /** Root command definition (when the CLI itself is a command). */
    rootCommand?:
      | {
          description?: string | undefined
          args?: any
          destructive?: boolean | undefined
          env?: any
          hint?: string | undefined
          mcp?: false | { annotations?: Mcp.ToolAnnotations | undefined } | undefined
          options?: any
          output?: any
          examples?: any[] | undefined
        }
      | undefined
  }
  /** A skill entry with install status. */
  type Skill = {
    /** Description extracted from the skill frontmatter. */
    description?: string | undefined
    /** Whether this skill is currently installed. */
    installed: boolean
    /** Skill name. */
    name: string
  }
}

/**
 * Resolves the directory `include` globs resolve against, the same way
 * `sync()` and `list()` do. The staleness check in `Cli.serve` uses it so
 * the read side walks the same directory as the install side.
 */
export function resolveIncludeRoot(
  options: { cwd?: string | undefined; root?: string | undefined } = {},
): string {
  return options.root ?? options.cwd ?? resolvePackageRoot()
}

/** Resolves the package root from the executing bin script (`process.argv[1]`). Walks up from the bin's directory looking for `package.json`. Falls back to `process.cwd()`. */
function resolvePackageRoot(): string {
  const bin = process.argv[1]
  if (!bin) return process.cwd()
  let dir = path.dirname(
    (() => {
      try {
        // resolve symlinks for normal bin scripts
        return fsSync.realpathSync(bin)
      } catch {
        // Bun compiled binaries use a virtual `/$bunfs/` path for argv[1]
        return process.execPath
      }
    })(),
  )
  const root = path.parse(dir).root
  while (dir !== root) {
    try {
      fsSync.accessSync(path.join(dir, 'package.json'))
      return dir
    } catch {}
    dir = path.dirname(dir)
  }
  return process.cwd()
}

/** Returns the metadata file path for a CLI's global installs, or for its installs in a project directory. */
function hashPath(name: string, project?: string | undefined): string {
  const dir = path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
    'incur',
  )
  if (project === undefined) return path.join(dir, `${name}.json`)
  const key = createHash('sha256').update(path.resolve(project)).digest('hex').slice(0, 16)
  return path.join(dir, 'projects', key, `${name}.json`)
}

/** @internal Writes the skills metadata for staleness detection and cleanup. */
function writeMeta(
  name: string,
  project: string | undefined,
  hash: string,
  skills: string[],
  paths: string[],
) {
  const file = hashPath(name, project)
  const dir = path.dirname(file)
  if (!fsSync.existsSync(dir)) fsSync.mkdirSync(dir, { recursive: true })
  fsSync.writeFileSync(
    file,
    JSON.stringify({ hash, skills, paths, at: new Date().toISOString() }) + '\n',
  )
}

/** @internal Reads the stored metadata for a CLI's global installs, or for its installs in a project directory. */
function readMeta(
  name: string,
  project?: string | undefined,
): { hash: string; paths?: string[] | undefined; skills?: string[] | undefined } | undefined {
  try {
    return JSON.parse(fsSync.readFileSync(hashPath(name, project), 'utf-8'))
  } catch {
    return undefined
  }
}

/** Reads the names of previously synced skills that are still installed on disk, globally or in the project. */
function readInstalledSkills(
  name: string,
  options: { cwd?: string | undefined } = {},
): Set<string> {
  return new Set([
    ...readScopeSkills(name, options),
    ...readScopeSkills(name, { ...options, global: false }),
  ])
}

/** Reads the names of previously synced skills of one install scope that are still installed on disk. */
function readScopeSkills(name: string, options: scope.Options = {}): Set<string> {
  const { global = true } = options
  const cwd = options.cwd ?? process.cwd()
  const meta = readMeta(name, global ? undefined : cwd)
  if (!meta?.skills?.length) return new Set()

  if (meta.paths?.length) {
    const installed = meta.paths
      .filter((skillPath) => isInstalledSkillPath(skillPath))
      .map((skillPath) => path.basename(skillPath))
    return new Set(installed)
  }

  const bases = [path.join(os.homedir(), '.agents', 'skills'), path.join(cwd, '.agents', 'skills')]
  const installed = meta.skills.filter((skill) =>
    bases.some((base) => isInstalledSkillPath(path.join(base, skill))),
  )
  return new Set(installed)
}

/** Returns whether a skill directory currently contains a skill file. */
function isInstalledSkillPath(skillPath: string): boolean {
  return fsSync.existsSync(path.join(skillPath, 'SKILL.md'))
}

/** Reads the stored skills hash for a CLI's global installs, or with `global: false`, for its installs in the project. Returns `undefined` if no hash exists. */
export function readHash(name: string, options: scope.Options = {}): string | undefined {
  const { global = true } = options
  return readMeta(name, global ? undefined : (options.cwd ?? process.cwd()))?.hash
}

/**
 * Per-CLI context file path.
 *
 * Historically this returned the shared `CONTEXT.md` at the repo root
 * (project-local mode) or `~/.agents/CONTEXT.md` (global mode), which
 * caused two problems flagged in review:
 *
 * 1. In project-local mode the repo-root `CONTEXT.md` is commonly a
 *    user-authored file (loaded by LLM wrappers, checked into git). Every
 *    `skills add --no-global` run clobbered it.
 * 2. In global mode `~/.agents/CONTEXT.md` is shared across every CLI on
 *    the system. Running `skills add` on any single CLI wiped whatever
 *    the previous one wrote — two CLIs with `incur` context files could
 *    not coexist.
 *
 * The new layout is per-CLI and isolated from user-owned files:
 *
 * - global:        `~/.agents/contexts/<name>.md`
 * - project-local: `<cwd>/.agents/contexts/<name>.md`
 *
 * No migration is done for old files at the legacy path — they are left
 * in place so a user who had content there doesn't silently lose it.
 */
function resolveContextPath(options: { cwd: string; global: boolean; name: string }): string {
  const base = options.global
    ? path.join(os.homedir(), '.agents')
    : path.join(options.cwd, '.agents')
  return path.join(base, 'contexts', `${options.name}.md`)
}
