# pi-decision

Trims the tool list Pi sends to the model. Before the first user turn of a session it asks a classifier model which optional tool groups the prompt might need, and hides the groups it is at least 75% sure are not needed.

- **Core tools are never hidden:** `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `codemode`.
- **Groups:** `mcp__<server>__*` tools group by server, delegation tools form `delegation`, `terminal_*` form `terminal`. Other tools group by namespace or by name prefix (`foo_bar` → `foo`).
- **Stable for prompt caching:** the set picked on turn 1 stays locked. A hidden group comes back only when a later prompt names it (group id, tool name or keyword) or a tool from it has already run in the session.
- **Fails open:** with no classifier, an error, a timeout (2s per model) or an uncertain answer, every tool stays active.
- **Non-user runs** (custom messages, continuations) always get the full tool set.
- **Classifier choice:** Pi's available `classifier` models, tried in order: typesafe Jev, other Jev, Clef Flash, Clef, then the rest. If one fails, the next is tried.
- Disabled in delegation worker processes (`PI_DELEGATION_ROLE=worker`), which already have a restricted tool list.

## Status

The footer shows what pi-decision did for the current session:

| Status | Meaning |
|---|---|
| `tools: routing…` | Asking the classifier (turn 1) |
| `tools 7/13 · hidden: delegation, terminal` | 7 of 13 tools active; these groups are hidden (at most 3 names, then `+N`) |
| `tools: all 13` | Nothing hidden: every group may be needed, the classifier failed, or a non-user run |
| `tools: all (no classifier)` | No classifier model available |

It works with Pi's default footer and with [pi-statusline](https://github.com/khaipnp/pi-statusline), which shows it on the second line when "Other extension statuses" is checked.

## Install

```bash
pi install git:github.com/khaipnp/pi-decision
```

It needs at least one classifier model in Pi's model registry; without one it does nothing.

**Upgrading from `pi-tool-router`:** the package was renamed. Remove the old source and install the new one:

```bash
pi remove git:github.com/khaipnp/pi-tool-router
pi install git:github.com/khaipnp/pi-decision
```

## Development

```bash
npm test
pi -e ./extensions/pi-decision.js
```

## License

MIT
