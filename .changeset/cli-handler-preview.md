---
'@alleneubank/incur': minor
---

Let a mutating command preview with its own handler. With `preview: 'handler'`, `--dry-run` runs the handler with `c.preview` set instead of printing the resolved context, and `previewWhen` can enter the same state without `--dry-run`. A preview never enters write state, so its output carries no write warning and follows read rules for token windows.
