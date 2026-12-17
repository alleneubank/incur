---
'@alleneubank/incur': minor
---

Rebase the fork onto upstream incur 0.12.1 (`wevm/incur` 277215b), bringing in MCP 2026-07-28 serving (elicitation, apps, resources, prompts, and cache hints), `render` for human output, per-project skills metadata, `sync.command`, globals parsed with the command's option arity, and upstream's parser, filter, and OpenAPI fixes. Fork behavior carried onto the new code:

- `sync.include` globs resolve from `sync.cwd`, else the package root, for both `skills add` and the staleness check. This replaces the fork's stored `includeCwd`.
- Errors from upstream's new paths go to stderr: global option errors, a failed `--update`, a missing `mcp add` value, and failures inside streamed output.
- Global option parse errors report `INVALID_ARGUMENT`, and MCP startup errors keep their own code (such as `MCP_TOOL_NAME_COLLISION`), instead of `UNKNOWN`.
- `sanitize` applies to every MCP server: stdio, HTTP, and the MCP 2026-07-28 paths.
- OpenAPI options flattened from a composed body (`oneOf`, `anyOf`, `allOf`) stay optional next to `--body`. A field every variant requires is still checked when the command runs.
- Help lists upstream's `--json` shorthand under Global Options, and `mcp: false` also removes `--mcp` from completions.

The fork's own copy of the bun-compile MCP stdio import fix is dropped because upstream ships the same fix. The fork publishes only the TypeScript package. Upstream's Rust, Python, and Zig ports stay in `langs/` but are not built or released.
