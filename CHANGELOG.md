# Changelog

## [0.1.0] - 2026-12-06

- Hide optional tool groups the prompt does not need, decided on turn 1 by an available classifier model (Jev, Clef Flash, ...), then keep the set stable for prompt caching.
- Bring a hidden group back when a later prompt names it or one of its tools already ran.
- Show the routing result in the footer (`tools 7/13 · hidden: ...`), also on pi-statusline's second line.
