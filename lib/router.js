export const CORE_TOOLS = new Set(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'codemode'])

export const DELEGATION_TOOLS = new Set([
  'start_worker',
  'delegate',
  'wait_delegations',
  'answer_worker',
  'steer_worker',
  'worker_diff',
  'merge_worker',
  'list_workers',
  'stop_worker'
])

// Only prune a tool group when the decision model is >= 75% confident it is not needed.
export const PRUNE_THRESHOLD = 0.25

const GROUP_KEYWORDS = {
  delegation: /\b(?:delegate|delegation|worker|workers|scout|reviewer|subagent|worktree|parallel)\b|\/delegate\b/i,
  terminal: /\b(?:terminal|terminals|pty|shell tab|terminal tab|pane)\b/i
}

const MODEL_PRIORITY = [
  (model) => model.provider === 'typesafe' && /\bjev\b|jev-/i.test(model.id),
  (model) => /\bjev\b|jev-/i.test(model.id),
  (model) => /clef-flash/i.test(model.id),
  (model) => /\bclef\b|\/clef$/i.test(model.id)
]

export function rankClassifierModels(available) {
  if (!Array.isArray(available) || available.length === 0) return []
  const priorityOf = (model) => {
    if (typeof model?.id !== 'string') return MODEL_PRIORITY.length
    const idx = MODEL_PRIORITY.findIndex((matches) => matches(model))
    return idx === -1 ? MODEL_PRIORITY.length : idx
  }
  return available
    .map((model, index) => ({ model, index, rank: priorityOf(model) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.model)
}

export function pickClassifierModel(available) {
  return rankClassifierModels(available)[0]
}

export function groupIdForTool(tool) {
  const name = typeof tool === 'string' ? tool : tool?.name
  if (!name || CORE_TOOLS.has(name)) return undefined
  if (DELEGATION_TOOLS.has(name)) return 'delegation'
  if (name.startsWith('terminal_')) return 'terminal'
  const mcp = name.match(/^mcp__([^_]+(?:_[^_]+)*)__/)
  if (mcp) return mcp[1]
  const ns = typeof tool === 'object' ? (typeof tool?.namespace === 'string' ? tool.namespace : tool?.namespace?.name) : undefined
  if (typeof ns === 'string' && ns.trim()) return ns.trim().replace(/^mcp__/, '')
  const sep = name.search(/[_:/-]/)
  return sep > 0 ? name.slice(0, sep) : name
}

export function groupPrunableTools(tools, activeNames) {
  const active = new Set(activeNames)
  const byGroup = new Map()
  for (const tool of tools) {
    if (!tool?.name || !active.has(tool.name)) continue
    const id = groupIdForTool(tool)
    if (!id) continue
    let list = byGroup.get(id)
    if (!list) {
      list = []
      byGroup.set(id, list)
    }
    list.push({ name: tool.name, description: typeof tool.description === 'string' ? tool.description : '' })
  }
  return [...byGroup.entries()].map(([id, groupTools]) => ({ id, tools: groupTools }))
}

const STATUS_MAX_GROUPS = 3

// Footer status text: how many tools are active and which groups are hidden.
export function formatRouterStatus({ tools, activeNames, baselineNames, note }) {
  if (note) return `tools: ${note}`
  const active = new Set(activeNames)
  const hidden = groupPrunableTools(tools, baselineNames.filter((name) => !active.has(name))).map((group) => group.id)
  if (hidden.length === 0) return `tools: all ${baselineNames.length}`
  const shown = hidden.slice(0, STATUS_MAX_GROUPS).join(', ')
  const more = hidden.length > STATUS_MAX_GROUPS ? ` +${hidden.length - STATUS_MAX_GROUPS}` : ''
  return `tools ${activeNames.length}/${baselineNames.length} · hidden: ${shown}${more}`
}

export function matchedByRule(group, prompt) {
  const pattern = GROUP_KEYWORDS[group.id]
  if (pattern?.test(prompt)) return true
  const lower = prompt.toLowerCase()
  if (group.id.length >= 3 && lower.includes(group.id.toLowerCase())) return true
  return group.tools.some((tool) => lower.includes(tool.name.toLowerCase()))
}

export async function planToolRouting({
  prompt,
  tools,
  activeNames,
  sessionUsedGroups = new Set(),
  classify
}) {
  const baseActive = [...activeNames]
  if (typeof prompt !== 'string' || !prompt.trim()) {
    return { nextActive: baseActive, prunedGroups: [], keptGroups: [], usedClassifier: false }
  }

  const groups = groupPrunableTools(tools, baseActive)
  if (groups.length === 0) {
    return { nextActive: baseActive, prunedGroups: [], keptGroups: [], usedClassifier: false }
  }

  const keptGroups = []
  const undecided = []
  for (const group of groups) {
    if (sessionUsedGroups.has(group.id) || matchedByRule(group, prompt)) keptGroups.push(group.id)
    else undecided.push(group)
  }

  if (undecided.length === 0 || typeof classify !== 'function') {
    return { nextActive: baseActive, prunedGroups: [], keptGroups: groups.map((group) => group.id), usedClassifier: false }
  }

  const questions = {}
  const toolGroups = {}
  for (const group of undecided) {
    const summary = group.tools
      .slice(0, 8)
      .map((tool) => (tool.description ? `${tool.name} (${tool.description})` : tool.name))
      .join('; ')
    toolGroups[group.id] = group.tools.map((tool) => tool.name)
    questions[group.id] = {
      type: 'bool',
      instructions: `Might the coding assistant need the "${group.id}" tool group (${summary}) to answer this user prompt?`,
      criteria: {
        true: `The prompt may require or benefit from tools in "${group.id}".`,
        false: `The prompt can clearly be handled without any tool in "${group.id}".`
      }
    }
  }

  const failOpen = () => ({ nextActive: baseActive, prunedGroups: [], keptGroups: groups.map((group) => group.id), usedClassifier: true })

  let result
  try {
    result = await classify({
      state: {
        prompt: prompt.length > 2_000 ? prompt.slice(0, 2_000) : prompt,
        candidate_tool_groups: toolGroups
      },
      questions
    })
  } catch {
    return failOpen()
  }

  if (!result || result.stopReason !== 'stop' || typeof result.answers !== 'object' || !result.answers) {
    return failOpen()
  }

  const prunedGroups = []
  const prunedTools = new Set()
  for (const group of undecided) {
    const answer = result.answers[group.id]
    if (answer?.type === 'bool' && typeof answer.probability === 'number' && answer.probability < PRUNE_THRESHOLD) {
      prunedGroups.push(group.id)
      for (const tool of group.tools) prunedTools.add(tool.name)
    } else {
      keptGroups.push(group.id)
    }
  }

  const nextActive = prunedTools.size > 0 ? baseActive.filter((name) => !prunedTools.has(name)) : baseActive
  return { nextActive, prunedGroups, keptGroups, usedClassifier: true }
}
