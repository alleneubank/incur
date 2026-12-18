---
'@alleneubank/incur': minor
---

A boolean flag given an attached value, `--flag=<value>`, takes only `true` or `false`. Any other value, such as `1`, `yes` or `True`, fails with `INVALID_ARGUMENT` instead of becoming `false`. The error names the flag but not the value.
