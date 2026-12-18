---
'@alleneubank/incur': minor
---

Under `operands: 'literal'`, a spaced `true` or `false` after a boolean flag is an operand on every command, not only when a positional slot is free. Pass `--flag=false` or `--no-flag` instead. CLIs without the opt-in keep their parsing.
