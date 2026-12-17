import { formatRouterStatus, groupIdForTool, groupPrunableTools, matchedByRule, planToolRouting, rankClassifierModels } from '../lib/router.js'

const CLASSIFY_TIMEOUT_MS = 2_000
const STATUS_KEY = 'pi-decision'

function sameToolList(a, b) {
  return a.length === b.length && a.every((name, index) => name === b[index])
}

function classifySignal(parentSignal) {
  const timeout = AbortSignal.timeout(CLASSIFY_TIMEOUT_MS)
  if (!parentSignal) return timeout
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([parentSignal, timeout]) : parentSignal
}

export default function (pi) {
  // Workers already run with a profile-restricted tool list.
  if (process.env.PI_DELEGATION_ROLE === 'worker') return

  let baselineActive = null
  let lockedActive = null
  const sessionUsedGroups = new Set()

  function syncBaseline() {
    const current = pi.getActiveTools()
    const known = new Set(pi.getAllTools().map((tool) => tool.name))
    if (!baselineActive) {
      baselineActive = [...current]
      return baselineActive
    }
    const merged = baselineActive.filter((name) => known.has(name))
    const seen = new Set(merged)
    for (const name of current) {
      if (!seen.has(name)) {
        merged.push(name)
        seen.add(name)
      }
    }
    baselineActive = merged
    return baselineActive
  }

  function showStatus(ctx, text) {
    if (ctx?.hasUI && typeof ctx.ui?.setStatus === 'function') ctx.ui.setStatus(STATUS_KEY, text)
  }

  function applyActive(next, event, ctx, note) {
    showStatus(ctx, formatRouterStatus({ tools: pi.getAllTools(), activeNames: next, baselineNames: baselineActive ?? next, note }))
    if (!sameToolList(pi.getActiveTools(), next)) {
      pi.setActiveTools(next)
    }
    const selected = event?.systemPromptOptions?.selectedTools
    if (Array.isArray(selected) && !sameToolList(selected, next)) {
      selected.splice(0, selected.length, ...next)
    }
  }

  pi.on('session_start', (_event, ctx) => {
    baselineActive = [...pi.getActiveTools()]
    lockedActive = null
    sessionUsedGroups.clear()
    showStatus(ctx, undefined)
  })

  pi.on('tool_execution_start', (event) => {
    const tool = pi.getAllTools().find((item) => item.name === event?.toolName) ?? event?.toolName
    const group = groupIdForTool(tool)
    if (group) sessionUsedGroups.add(group)
  })

  pi.on('before_agent_start', async (event, ctx) => {
    const baseline = syncBaseline()

    // Always restore full baseline on non-user runs (e.g. delegation continuations).
    if (event?.messageType !== 'user') {
      lockedActive = null
      applyActive(baseline, event, ctx)
      return
    }

    // After Turn 1 locks the active set, keep it stable for prompt caching; only expand on explicit rule match.
    if (lockedActive) {
      const prompt = typeof event.prompt === 'string' ? event.prompt : ''
      const lockedSet = new Set(lockedActive)
      const hiddenNames = baseline.filter((name) => !lockedSet.has(name))
      const hiddenGroups = groupPrunableTools(pi.getAllTools(), hiddenNames)
      const additions = []
      for (const group of hiddenGroups) {
        if (sessionUsedGroups.has(group.id) || (prompt && matchedByRule(group, prompt))) {
          for (const tool of group.tools) additions.push(tool.name)
        }
      }
      if (additions.length > 0) lockedActive = [...lockedActive, ...additions]
      applyActive(lockedActive, event, ctx)
      return
    }

    const registry = ctx?.modelRegistry
    if (typeof registry?.getAvailableOfType !== 'function' || typeof registry?.classify !== 'function') {
      applyActive(baseline, event, ctx, 'all (no classifier)')
      return
    }

    let available
    try {
      available = await registry.getAvailableOfType('classifier')
    } catch {
      applyActive(baseline, event, ctx, 'all (no classifier)')
      return
    }

    const models = rankClassifierModels(available)
    if (models.length === 0) {
      applyActive(baseline, event, ctx, 'all (no classifier)')
      return
    }

    showStatus(ctx, 'tools: routing…')

    const plan = await planToolRouting({
      prompt: event.prompt,
      tools: pi.getAllTools(),
      activeNames: baseline,
      sessionUsedGroups,
      classify: async (context) => {
        for (const model of models) {
          if (ctx?.signal?.aborted) return { stopReason: 'aborted', answers: {} }
          try {
            const res = await registry.classify(model, context, { signal: classifySignal(ctx?.signal) })
            if (res?.stopReason === 'stop' && res.answers && typeof res.answers === 'object') return res
          } catch {
            // Try the next ranked classifier model (e.g. clef-flash if typesafe jev hits quota).
          }
        }
        return { stopReason: 'error', answers: {} }
      }
    })

    lockedActive = [...plan.nextActive]
    applyActive(lockedActive, event, ctx)
  })
}
