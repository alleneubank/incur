---
'@alleneubank/incur': minor
---

Add root annotations for final CLI results. A CLI declares reserved keys with `annotations`, handlers attach scalar values with `c.ok(data, { annotations })`, and every final success record carries them at its root after projection, token windows and counts. A success value that owns a declared key moves under `value` whether or not it is annotated.
