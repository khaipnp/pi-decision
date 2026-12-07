import assert from 'node:assert/strict'
import { test } from 'node:test'
import toolRouterExtension from '../extensions/tool-router.js'
import { formatRouterStatus, groupPrunableTools, pickClassifierModel, planToolRouting } from '../lib/router.js'

const CORE_TOOLS = [
  { name: 'read', description: 'Read a file' },
  { name: 'bash', description: 'Run a shell command' },
  { name: 'edit', description: 'Edit a file' },
  { name: 'write', description: 'Write a file' },
  { name: 'grep', description: 'Search file contents' },
  { name: 'find', description: 'Find files' },
  { name: 'ls', description: 'List directory' }
]

const DELEGATION_TOOLS = [
  { name: 'start_worker', description: 'Start a named Worker process' },
  { name: 'delegate', description: 'Hand a Delegation to a live named Worker' },
  { name: 'wait_delegations', description: 'Wait for Delegations to finish' },
  { name: 'stop_worker', description: 'Stop a live Worker' }
]

const TERMINAL_TOOLS = [
  { name: 'terminal_list', description: 'List open terminal tabs' },
  { name: 'terminal_read', description: 'Read text from a terminal tab' }
]

const MCP_TOOLS = [
  { name: 'create_issue', description: 'Create a GitHub issue', namespace: { name: 'github' } },
  { name: 'list_prs', description: 'List GitHub pull requests', namespace: { name: 'github' } }
]

const ALL_TOOLS = [...CORE_TOOLS, ...DELEGATION_TOOLS, ...TERMINAL_TOOLS, ...MCP_TOOLS]
const ALL_NAMES = ALL_TOOLS.map((tool) => tool.name)

test('pickClassifierModel prefers typesafe jev, then other jev, then clef-flash, then clef, then any available classifier', () => {
  assert.equal(pickClassifierModel([]), undefined)
  assert.equal(
    pickClassifierModel([
      { provider: 'openai', id: 'gpt-6-luna' },
      { provider: 'openrouter', id: 'cloudflare/clef-flash' },
      { provider: 'cloudflare-workers-ai', id: 'typesafe/jev' },
      { provider: 'typesafe', id: 'jev-latest' }
    ])?.id,
    'jev-latest'
  )
  assert.equal(
    pickClassifierModel([
      { provider: 'openai', id: 'gpt-6-luna' },
      { provider: 'openrouter', id: 'cloudflare/clef-flash' }
    ])?.id,
    'cloudflare/clef-flash'
  )
  assert.equal(
    pickClassifierModel([{ provider: 'github-copilot', id: 'gpt-6-luna-decisions' }])?.id,
    'gpt-6-luna-decisions'
  )
})

test('groupPrunableTools keeps core tools out and groups delegation, terminal, and namespaced tools', () => {
  const groups = groupPrunableTools(
    [...ALL_TOOLS, { name: 'mcp__figma__get_screenshot', description: 'Get screenshot' }],
    [...ALL_NAMES, 'mcp__figma__get_screenshot']
  )
  assert.deepEqual(
    groups.map((group) => [group.id, group.tools.map((tool) => tool.name)]),
    [
      ['delegation', ['start_worker', 'delegate', 'wait_delegations', 'stop_worker']],
      ['terminal', ['terminal_list', 'terminal_read']],
      ['github', ['create_issue', 'list_prs']],
      ['figma', ['mcp__figma__get_screenshot']]
    ]
  )
})

test('planToolRouting prunes groups with low probability while keeping core and high-probability groups', async () => {
  let calledWith
  const result = await planToolRouting({
    prompt: 'Fix the typo in src/App.svelte',
    tools: ALL_TOOLS,
    activeNames: ALL_NAMES,
    classify: async (context) => {
      calledWith = context
      return {
        stopReason: 'stop',
        answers: {
          delegation: { type: 'bool', probability: 0.05 },
          terminal: { type: 'bool', probability: 0.1 },
          github: { type: 'bool', probability: 0.02 }
        }
      }
    }
  })

  assert.ok(calledWith)
  assert.deepEqual(Object.keys(calledWith.questions).sort(), ['delegation', 'github', 'terminal'])
  assert.deepEqual(result.nextActive, CORE_TOOLS.map((tool) => tool.name))
  assert.deepEqual(result.prunedGroups.sort(), ['delegation', 'github', 'terminal'])
  assert.equal(result.usedClassifier, true)
})

test('planToolRouting keeps groups deterministically on keyword match or session history without calling classifier for them', async () => {
  let askedGroups = []
  const result = await planToolRouting({
    prompt: 'Delegate a scout worker to inspect the codebase',
    tools: ALL_TOOLS,
    activeNames: ALL_NAMES,
    sessionUsedGroups: new Set(['terminal']),
    classify: async (context) => {
      askedGroups = Object.keys(context.questions)
      return {
        stopReason: 'stop',
        answers: {
          github: { type: 'bool', probability: 0.05 }
        }
      }
    }
  })

  assert.deepEqual(askedGroups, ['github'])
  assert.ok(result.nextActive.includes('delegate'))
  assert.ok(result.nextActive.includes('terminal_read'))
  assert.ok(!result.nextActive.includes('create_issue'))
})

test('planToolRouting fails open on uncertain probabilities, classifier errors, or missing classifier', async () => {
  const uncertain = await planToolRouting({
    prompt: 'Check what failed in CI',
    tools: ALL_TOOLS,
    activeNames: ALL_NAMES,
    classify: async () => ({
      stopReason: 'stop',
      answers: {
        delegation: { type: 'bool', probability: 0.3 },
        terminal: { type: 'bool', probability: 0.4 },
        github: { type: 'bool', probability: 0.8 }
      }
    })
  })
  assert.deepEqual(uncertain.nextActive, ALL_NAMES)
  assert.deepEqual(uncertain.prunedGroups, [])

  const errored = await planToolRouting({
    prompt: 'Fix bug',
    tools: ALL_TOOLS,
    activeNames: ALL_NAMES,
    classify: async () => ({ stopReason: 'error', errorMessage: '429', answers: {} })
  })
  assert.deepEqual(errored.nextActive, ALL_NAMES)

  const threw = await planToolRouting({
    prompt: 'Fix bug',
    tools: ALL_TOOLS,
    activeNames: ALL_NAMES,
    classify: async () => { throw new Error('timeout') }
  })
  assert.deepEqual(threw.nextActive, ALL_NAMES)

  const noClassifier = await planToolRouting({
    prompt: 'Fix bug',
    tools: ALL_TOOLS,
    activeNames: ALL_NAMES
  })
  assert.deepEqual(noClassifier.nextActive, ALL_NAMES)
  assert.equal(noClassifier.usedClassifier, false)
})

test('tool-router extension locks Turn 1 pruned set for prompt caching, updates selectedTools, and expands only on rule match', async () => {
  const handlers = new Map()
  let allTools = [...CORE_TOOLS, ...DELEGATION_TOOLS, ...TERMINAL_TOOLS]
  let active = allTools.map((tool) => tool.name)
  let classifyCalls = 0
  const pi = {
    on(event, fn) {
      handlers.set(event, fn)
    },
    getAllTools: () => allTools,
    getActiveTools: () => [...active],
    setActiveTools(next) {
      active = [...next]
    }
  }
  toolRouterExtension(pi)

  const statuses = []
  const ctx = {
    hasUI: true,
    ui: { setStatus: (key, text) => statuses.push([key, text]) },
    modelRegistry: {
      getAvailableOfType: async () => [{ provider: 'typesafe', id: 'jev-latest' }],
      classify: async (_model, context) => {
        classifyCalls++
        return {
          stopReason: 'stop',
          answers: Object.fromEntries(
            Object.keys(context.questions).map((id) => [id, { type: 'bool', probability: 0.05 }])
          )
        }
      }
    }
  }

  await handlers.get('session_start')({}, ctx)

  // Turn 1: classifies once and updates both activeTools and systemPromptOptions.selectedTools.
  const turn1Selected = [...active]
  await handlers.get('before_agent_start')(
    { messageType: 'user', prompt: 'Rename variable foo to bar', systemPromptOptions: { selectedTools: turn1Selected } },
    ctx
  )
  assert.equal(classifyCalls, 1)
  assert.deepEqual(active, CORE_TOOLS.map((tool) => tool.name))
  assert.deepEqual(turn1Selected, CORE_TOOLS.map((tool) => tool.name))
  assert.deepEqual(statuses.slice(-2), [
    ['tool-router', 'tools: routing\u2026'],
    ['tool-router', 'tools 7/13 \u00b7 hidden: delegation, terminal']
  ])

  // Turn 2: async MCP tools arrive, but locked set stays identical without calling classify again.
  allTools = [...allTools, ...MCP_TOOLS]
  active = [...active, ...MCP_TOOLS.map((tool) => tool.name)]
  const turn2Selected = [...active]
  await handlers.get('before_agent_start')(
    { messageType: 'user', prompt: 'Now explain line 10', systemPromptOptions: { selectedTools: turn2Selected } },
    ctx
  )
  assert.equal(classifyCalls, 1)
  assert.deepEqual(active, CORE_TOOLS.map((tool) => tool.name))
  assert.deepEqual(turn2Selected, CORE_TOOLS.map((tool) => tool.name))

  // Turn 3: mentioning a pruned group expands monotonically without calling classify.
  await handlers.get('before_agent_start')({ messageType: 'user', prompt: 'Open a github issue' }, ctx)
  assert.equal(classifyCalls, 1)
  assert.ok(active.includes('create_issue'))
  assert.ok(active.includes('list_prs'))
  assert.ok(!active.includes('delegate'))

  // Custom continuation turn restores full baseline.
  await handlers.get('before_agent_start')({ messageType: 'custom' }, ctx)
  assert.deepEqual(active, allTools.map((tool) => tool.name))
  assert.deepEqual(statuses.at(-1), ['tool-router', 'tools: all 15'])
})

test('tool-router extension falls back to clef-flash when typesafe jev fails or hits quota', async () => {
  const handlers = new Map()
  let active = [...ALL_NAMES]
  const tried = []
  toolRouterExtension({
    on: (event, fn) => handlers.set(event, fn),
    getAllTools: () => ALL_TOOLS,
    getActiveTools: () => [...active],
    setActiveTools: (next) => { active = [...next] }
  })

  const ctx = {
    modelRegistry: {
      getAvailableOfType: async () => [
        { provider: 'cloudflare-workers-ai', id: '@cf/cloudflare/clef-flash' },
        { provider: 'typesafe', id: 'jev-latest' }
      ],
      classify: async (model, context) => {
        tried.push(`${model.provider}/${model.id}`)
        if (model.provider === 'typesafe') return { stopReason: 'error', errorMessage: '429 quota exceeded', answers: {} }
        return {
          stopReason: 'stop',
          answers: Object.fromEntries(
            Object.keys(context.questions).map((id) => [id, { type: 'bool', probability: 0.05 }])
          )
        }
      }
    }
  }

  await handlers.get('session_start')({}, ctx)
  await handlers.get('before_agent_start')({ messageType: 'user', prompt: 'Fix typo in README' }, ctx)
  assert.deepEqual(tried, ['typesafe/jev-latest', 'cloudflare-workers-ai/@cf/cloudflare/clef-flash'])
  assert.deepEqual(active, CORE_TOOLS.map((tool) => tool.name))
})

test('tool-router extension does nothing inside worker processes', () => {
  const prev = process.env.PI_DELEGATION_ROLE
  process.env.PI_DELEGATION_ROLE = 'worker'
  try {
    let registered = 0
    toolRouterExtension({ on: () => { registered++ } })
    assert.equal(registered, 0)
  } finally {
    if (prev === undefined) delete process.env.PI_DELEGATION_ROLE
    else process.env.PI_DELEGATION_ROLE = prev
  }
})

test('formatRouterStatus shows active/total, hidden groups capped at three, or a note', () => {
  const names = ALL_NAMES
  assert.equal(formatRouterStatus({ tools: ALL_TOOLS, activeNames: names, baselineNames: names }), `tools: all ${names.length}`)
  assert.equal(formatRouterStatus({ tools: ALL_TOOLS, activeNames: names, baselineNames: names, note: 'routing' }), 'tools: routing')
  const extra = [{ name: 'slack_post' }, { name: 'jira_create' }]
  const all = [...ALL_TOOLS, ...extra]
  const core = CORE_TOOLS.map((tool) => tool.name)
  assert.equal(
    formatRouterStatus({ tools: all, activeNames: core, baselineNames: all.map((tool) => tool.name) }),
    `tools 7/${all.length} \u00b7 hidden: delegation, terminal, github +2`
  )
})
