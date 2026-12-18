---
'@alleneubank/incur': minor
---

Keep data from forging annotation lines in text formats. A CLI that declares `annotations` writes every success value that is not a record under `value`, and its TOON, YAML and Markdown output writes a string that contains a line break as one quoted, escaped literal. `Formatter.format` accepts `multiline: 'quoted'` for the same encoding. CLIs that declare no annotations keep their output.
