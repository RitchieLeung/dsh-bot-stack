// The LlmAdapter that serves every local-agent route. A DS Bot Bot whose model
// is one of these routes answers through a local agent CLI instead of a model
// API: the loop, Sessions, tools and approvals are the ordinary ones; this
// adapter turns each request into a prompt for the CLI session the Session is
// mapped to, and the CLI's output back into stream chunks.
import { createHash } from 'node:crypto'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { textOf } from '../text.js'
import { engineOf, cliMode } from './engines.js'
import { LoopbackMcp } from './mcp.js'
import { isContextMessage, sourceLabel, sourceText } from '../message-source.js'
import { DEFAULT_CONTEXT_WINDOW, trackFrontLocalExec, maybeAutoCompact } from './budget.js'

export { DEFAULT_CONTEXT_WINDOW }
// The replay window when a CLI session is new or its resume failed.
const REPLAY_MESSAGES = 12
const REPLAY_BYTES = 24 * 1024
const IDLE_CLOSE_MS = 10 * 60_000
const APPROVE_TOOL = 'approve_agent_action'

// A title request never reaches the CLI.
function titleChunk(text) {
  const title = text.slice(0, 60)
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: title },
    { type: 'block-end', index: 0, block: { type: 'text', text: title } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

// A compaction request neither: a deterministic digest of the messages.
function digestChunks(messages) {
  const lines = []
  let used = 0
  for (const message of messages ?? []) {
    const text = textOf(message.content).replace(/\s+/g, ' ').trim()
    if (text === '') continue
    const line = `${message.role}: ${text.slice(0, 300)}`
    if (used + line.length > 8 * 1024) break
    lines.push(line)
    used += line.length
  }
  const text = `[Earlier conversation, condensed]\n${lines.join('\n')}`
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

export class LocalAgentAdapter extends LlmAdapter {
  // deps: {rt, findExecutable, spawnEngine(kind,route,engine), record(sessionId),
  //        saveRecord, dropRecord, presetFor(sessionId), toolsFor(options), signInHint(route)}
  constructor(deps) {
    super()
    this.deps = deps
    this.engines = new Map()   // route -> engine driver
    this.live = new Map()      // sessionId -> live session
    this.modelCache = new Map()
    this.disposed = false
  }

  providerInfo(route) {
    const engine = engineOf(route, this.deps.customAgents())
    return { id: route, name: engine?.name ?? route }
  }
  providerRetryPolicy() { return undefined }
  imageRequestPricing() { return undefined }

  // Fork: Codex's MCP config is process-level, so a Codex Bot gets its own
  // app-server per Session (keyed by route + session). ACP and Claude keep one
  // engine per route: theirs accept per-session MCP already.
  engine(route, sessionId) {
    const spec = engineOf(route, this.deps.customAgents())
    if (spec === undefined) throw new LlmError(`Unknown local agent ${route}`, 'NO_ADAPTER')
    const key = spec.kind === 'codex' && sessionId !== undefined ? `${route}\u0000${sessionId}` : route
    let driver = this.engines.get(key)
    if (driver === undefined) {
      driver = this.deps.spawnEngine(spec.kind, route, spec)
      this.engines.set(key, driver)
    }
    return driver
  }

  async listModels(route) {
    const cached = this.modelCache.get(route)
    if (cached !== undefined) return cached
    const spec = engineOf(route, this.deps.customAgents())
    if (spec === undefined) return []
    const fallback = [{ provider: route, id: 'default', name: 'CLI default' }]
    let models
    try {
      models = await this.engine(route).listModels({ cwd: this.deps.probeCwd(), mcp: undefined })
    } catch {
      models = []
    }
    const value = [...fallback, ...(models ?? []).filter(model => model.id !== 'default')
      .map(model => ({ provider: route, id: model.id, name: model.name ?? model.id }))]
    this.modelCache.set(route, value)
    return value
  }

  dropModelCache(route) {
    if (route === undefined) this.modelCache.clear()
    else this.modelCache.delete(route)
  }

  async resolveModel(route, model) {
    const spec = engineOf(route, this.deps.customAgents())
    const listed = (await this.listModels(route).catch(() => [])).find(entry => entry.id === model)
    return {
      provider: route,
      id: model,
      name: listed?.name ?? model,
      inputModalities: ['text', 'image'],
      context: { contextWindow: listed?.contextWindow ?? spec?.contextWindow ?? DEFAULT_CONTEXT_WINDOW },
    }
  }

  // ---------------------------------------------------------------------------
  // The live bridge for one DS Bot Session.
  async liveFor(options) {
    const sessionId = String(options.sessionId)
    let live = this.live.get(sessionId)
    const record = this.deps.record(sessionId)
    const route = options.provider
    if (live !== undefined && !live.dead && live.route === route) return live
    if (live !== undefined) await this.closeLive(live)
    const spec = engineOf(route, this.deps.customAgents())
    if (spec === undefined) throw new LlmError(`Unknown local agent ${route}`, 'NO_ADAPTER')
    const engine = this.engine(route, sessionId)
    live = {
      sessionId, route, spec, engine, dead: false,
      record,
      cliSessionId: record?.cliSessionId,
      handed: record?.handedId,
      promptHash: record?.promptHash,
      engineSession: undefined,
      mcp: undefined,
      events: [],
      waiters: [],
      pending: new Map(),   // dshCallId -> {name, mcpCallId?, reply?}
      started: false,
      // 'idle': no CLI turn. 'running': a prompt is in flight. 'suspended': the
      // turn waits on a bridged tool call or a permission answer.
      state: 'idle',
      // Prompts queued while a turn runs (ACP speaks one prompt at a time);
      // the drain sends the next one when the turn ends.
      queue: [],
      idle: undefined,
      cwd: record?.cwd,
      model: options.model,
    }
    live.push = (event) => {
      clearTimeout(live.idle)
      live.idle = setTimeout(() => void this.closeLive(live, { idle: true }), IDLE_CLOSE_MS)
      live.idle.unref?.()
      const waiter = live.waiters.shift()
      if (waiter !== undefined) waiter(event)
      else live.events.push(event)
    }
    live.next = () => (live.events.length > 0 ? Promise.resolve(live.events.shift()) : new Promise(resolve => live.waiters.push(resolve)))
    this.live.set(sessionId, live)
    return live
  }

  async compactSession(sessionId) {
    const live = this.live.get(String(sessionId))
    if (!live || live.dead || typeof live.engine?.compact !== 'function') return false
    return maybeAutoCompact(live, this.deps.rt, { force: true })
  }

  async closeLive(live, { idle = false } = {}) {
    if (live.dead) return
    live.dead = true
    clearTimeout(live.idle)
    this.live.delete(live.sessionId)
    live.mcp?.close()
    if (idle) {
      // The CLI session survives on the agent side; the process leaves and the
      // next prompt resumes it.
      live.engineSession = undefined
      live.started = false
    }
    for (const waiter of live.waiters.splice(0)) waiter({ type: 'done', reason: 'stop' })
    const stillUsed = [...this.live.values()].some(other => other.engine === live.engine && !other.dead)
    if (!stillUsed) await live.engine.close?.().catch(() => {})
  }

  // The loopback MCP server for one live session; tools/call lands in its event queue.
  async ensureMcp(live, tools) {
    if (live.mcp !== undefined) return live.mcp
    const mcp = new LoopbackMcp(tools, ({ name, arguments: args, callId }) => {
      const dshCallId = `dsbot-${callId}`
      return new Promise((resolve) => {
        live.pending.set(dshCallId, { name, mcpCallId: callId, resolve })
        live.push({ type: 'call', name, args, dshCallId })
      })
    })
    await mcp.listen()
    live.mcp = mcp
    return mcp
  }

  // ---------------------------------------------------------------------------
  async *stream(options) {
    if (this.disposed) throw new LlmError('the local agents adapter is disposed', 'NO_ADAPTER')
    if (options.purpose === 'session-title') {
      const first = (options.messages ?? []).find(message => message.role === 'user' && !isContextMessage(message))
      const title = (textOf(first?.content).split('\n').find(line => line.trim() !== '') ?? 'Chat').trim()
      yield* titleChunk(title === '' ? 'Chat' : title)
      return
    }
    if (options.purpose === 'compaction') {
      yield* digestChunks(options.messages)
      return
    }
    const sessionId = options.sessionId
    if (sessionId === undefined) throw new LlmError('a local agent request needs a session', 'INVALID_REQUEST')
    const live = await this.liveFor(options)

    // What the request carries past the last handed message. When the marker is
    // gone the CLI session is stale or new: it gets a replay instead of a delta.
    const messages = options.messages ?? []
    const at = live.handed === undefined ? -1 : messages.findIndex(message => message.id === live.handed)
    const fresh = live.handed === undefined || at === -1
    const delta = fresh ? [] : messages.slice(at + 1)

    // Results of the calls the last step emitted answer the suspended CLI calls.
    // Scan `messages` (not just `delta`) so a pruned `live.handed` marker can
    // never strand a pending LoopbackMcp call waiting forever for its result.
    // A user message never resolves an approve_agent_action pending: only that
    // tool's own result may. User text may answer a pending bridged MCP call
    // whose DSH tool concluded the turn (a question-type card).
    let resolvedPending = 0
    for (const message of (fresh ? messages : delta)) {
      if (message.role !== 'tool') continue
      const pending = live.pending.get(message.toolCallId)
      if (pending === undefined) continue
      live.pending.delete(message.toolCallId)
      resolvedPending += 1
      pending.resolve({ text: textOf(message.content) || (message.isError ? 'the call failed' : ''), isError: message.isError === true })
    }
    // Runtime, memory and background producers remain context even though DSH
    // represents them with a user model role. Keep their provenance for the CLI.
    const contextText = (fresh ? messages : delta)
      .filter(message => message.role === 'user' && isContextMessage(message))
      .map(sourceText).filter(text => text !== '').join('\n')
    const users = delta.filter(message => message.role === 'user' && !isContextMessage(message))
    // The first open bridged call that is not an approval may take the user's
    // next message as its answer; the rest of the input is new.
    const openCall = [...live.pending.entries()].find(([, entry]) => entry.name !== APPROVE_TOOL)
    const remaining = []
    let answered = openCall === undefined
    for (const message of users) {
      const human = message.source?.kind !== 'bot' && (message.source?.sender?.kind ?? message.source?.actor?.kind ?? 'human') === 'human'
      if (!answered && openCall !== undefined && human) {
        const [id, pending] = openCall
        live.pending.delete(id)
        pending.resolve({ text: textOf(message.content) })
        answered = true
      } else {
        remaining.push(message)
      }
    }

    // A context-only model request neither answers a pending question nor wakes
    // an idle CLI. It is carried into the next actual input in this same Session.
    const lastAction = [...messages].reverse().find(message => message.role !== 'system' && !(message.role === 'user' && isContextMessage(message)))
    const contextOnly = fresh ? lastAction === undefined || lastAction.role === 'assistant'
      : users.length === 0 && !delta.some(message => message.role === 'tool')
    if (contextOnly) {
      live.contextText = [live.contextText, contextText].filter(Boolean).join('\n\n')
      const last = messages.at(-1)
      if (last !== undefined) live.handed = last.id
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const system = messages.filter(message => message.role === 'system').map(message => textOf(message.content)).join('\n').trim()
    const promptHash = system === '' ? undefined : createHash('sha256').update(system).digest('hex')
    const mcp = await this.ensureMcp(live, () => this.deps.toolsFor(options))
    const cwd = live.cwd ?? await this.deps.cwdFor(sessionId)
    live.cwd = cwd

    const preset = this.deps.presetFor(sessionId)
    const mode = cliMode(live.spec.kind, preset, live.engineSession?.modes)
    const instructions = system === '' ? undefined : system

    const freshCli = live.cliSessionId === undefined
    if (live.engineSession === undefined) {
      const openArgs = {
        cwd,
        mcp,
        env: this.deps.envFor?.(sessionId),
        resumeId: live.cliSessionId,
        mode,
        model: options.model,
        // Codex carries the team instructions as developer config on a new
        // thread; Claude gets them appended at spawn; ACP reads them in the
        // first prompt below.
        instructions: live.spec.kind === 'codex' && freshCli ? instructions : undefined,
        system: live.spec.kind === 'claude' ? instructions : undefined,
      }
      live.engineSession = await live.engine.open(sessionId, openArgs)
        .catch(error => { throw toLlmError(error, live) })
      live.cliSessionId = live.engineSession.acpSessionId ?? live.engineSession.threadId ?? live.engineSession.cliSessionId
      live.started = true
      // The session's events feed this Session's queue: a call from any engine
      // kind reaches drain() through live.next().
      const session = live.engineSession
      const token = live.pumpToken = {}
      void (async () => {
        while (live.pumpToken === token && !live.dead) {
          const event = await session.next()
          if (live.pumpToken === token && !live.dead) live.push(event)
        }
      })()
      if (live.spec.kind !== 'acp' && instructions !== undefined) live.promptHash = promptHash
      this.deps.saveRecord(sessionId, { route: live.route, cliSessionId: live.cliSessionId, cwd, handedId: live.handed, promptHash: live.promptHash ?? promptHash, model: options.model })
    }

    const inputText = message => message.source?.sender || message.source?.actor || message.source?.kind === 'bot' ? sourceText(message) : textOf(message.content)
    // When this step only answered pending LoopbackMcp tool calls (and has no
    // new user messages), never trigger a full-history replay even if `fresh`
    // was true due to a pruned `live.handed` marker.
    let promptText = (resolvedPending > 0 && remaining.length === 0) ? ''
      : fresh ? renderReplay(messages, system)
      : remaining.length === 0 ? '' : [live.contextText, contextText, ...remaining.map(inputText)].filter(text => text !== '').join('\n\n')
    if (promptText !== '') live.contextText = ''
    else if (contextText !== '') live.contextText = [live.contextText, contextText].filter(Boolean).join('\n\n')
    let sentInstructions = live.spec.kind !== 'acp' && freshCli && instructions !== undefined
    // A new CLI session gets its instructions in the open args or the replay;
    // the "updated" line is only for a session that saw older ones.
    if (instructions !== undefined && !freshCli && live.promptHash !== promptHash) {
      const updated = `Updated team instructions (replace earlier ones):\n\n${instructions}`
      if (live.spec.kind === 'codex') {
        await live.engine.instruct?.(live.engineSession, updated)
        sentInstructions = true
      } else if (promptText !== '' || live.spec.kind === 'acp' || live.spec.kind === 'claude') {
        promptText = `${updated}\n\n${promptText}`
        sentInstructions = true
      }
    }
    if (promptText !== '') {
      this.sendInput(live, promptText, options.signal)
      if (sentInstructions) live.promptHash = promptHash
      // ACP only counts instructions once they reach the agent with a prompt.
      if (live.spec.kind === 'acp' && (freshCli || sentInstructions)) live.promptHash = promptHash
    }
    if (live.spec.kind === 'acp' && freshCli && promptText === '' && instructions !== undefined) {
      this.sendInput(live, `Follow these instructions from the user's team for everything you do here. They sit on top of your own; when they conflict, these win.\n\n${instructions}`, options.signal)
      live.promptHash = promptHash
    }

    // The last DSH message is handed now; a later call sends only what follows.
    // Prefer the last durable (non-context-snapshot) message so pruning a
    // transient memory context snapshot on the next step does not invalidate
    // `live.handed` and trigger a bogus replay.
    const last = [...messages].reverse().find(message => !(message.role === 'user' && isContextMessage(message))) ?? messages.at(-1)
    if (last !== undefined) {
      live.handed = last.id
      this.deps.saveRecord(sessionId, { route: live.route, cliSessionId: live.cliSessionId, cwd, handedId: live.handed, promptHash: live.promptHash ?? promptHash, model: options.model })
    }

    yield* this.drain(live, options)
  }

  // Input for the CLI: a fresh prompt while it is idle; while a turn runs or
  // waits on a bridged call, steering for Codex and Claude, or a queued prompt
  // for ACP (it speaks one prompt at a time; the drain sends it when the turn
  // ends, inside the same stream). The prompt request itself stays open for
  // the whole turn (ACP session/prompt ends when the agent's turn does), so it
  // is sent but not awaited; a send failure lands in the queue as an error.
  sendInput(live, text, signal) {
    if (live.state !== 'idle') {
      if (live.spec.kind === 'acp') { live.queue.push(text); return }
      const fallbackQueue = () => {
        if (live.dead || signal?.aborted) return
        if (live.state === 'idle') this.sendInput(live, text, signal)
        else live.queue.push(text)
      }
      const doSteer = () => {
        if (typeof live.engine.steer !== 'function') { fallbackQueue(); return }
        try {
          Promise.resolve(live.engine.steer(live.engineSession, text))
            .catch(() => fallbackQueue())
        } catch {
          fallbackQueue()
        }
      }
      if (live.compactPromise) {
        Promise.resolve(live.compactPromise).catch(() => {}).then(() => {
          if (!live.dead && !signal?.aborted) doSteer()
        })
      } else {
        doSteer()
      }
      return
    }
    live.state = 'running'
    live.turnLocalExecs = 0
    live.frontLimitWarned = false
    live.frontLimitInterrupted = false
    const dispatch = () => {
      try {
        Promise.resolve(live.engine.prompt(live.engineSession, [{ type: 'text', text }], { signal }))
          .catch(error => live.push({ type: 'error', error }))
      } catch (error) {
        live.push({ type: 'error', error })
      }
    }
    if (live.compactPromise) {
      Promise.resolve(live.compactPromise).catch(() => {}).then(() => {
        if (!live.dead && !signal?.aborted) dispatch()
      })
    } else {
      dispatch()
    }
  }

  // Consume the CLI's events until the turn ends or a bridged call suspends it.
  async *drain(live, options) {
    let index = 0
    let textBuf = ''
    let textIndex = -1
    let thinkBuf = ''
    let thinkIndex = -1
    // Open text and reasoning stay open in parallel; each closes when it has to.
    const closeBlocks = function* () {
      if (textIndex !== -1) { yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }; textIndex = -1; textBuf = '' }
      if (thinkIndex !== -1) { yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }; thinkIndex = -1; thinkBuf = '' }
    }
    const emitCalls = (calls) => {
      const chunks = []
      calls.forEach((call, offset) => {
        const at = index + offset
        chunks.push(
          { type: 'block-start', index: at, blockType: 'tool-call' },
          { type: 'tool-call-delta', index: at, id: call.dshCallId, name: call.name, argumentsDelta: JSON.stringify(call.args ?? {}) },
          { type: 'block-end', index: at, block: { type: 'tool-call', id: call.dshCallId, name: call.name, arguments: JSON.stringify(call.args ?? {}) } },
        )
      })
      index += calls.length
      return chunks
    }
    // One abort promise for the whole drain: the earlier version added a
    // listener per event and never removed it.
    let abortReject
    const abortPromise = new Promise((_, reject) => { abortReject = reject })
    const onAbort = () => abortReject(options.signal?.reason ?? new Error('aborted'))
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort)
    try {
    for (;;) {
      const event = await Promise.race([live.next(), abortPromise]).catch(error => ({ type: 'abort', error }))
      if (event.type === 'abort') {
        live.state = 'idle'
        live.queue.length = 0
        live.engine.cancel?.(live.engineSession)
        live.mcp?.failAll(new Error('the turn was stopped'))
        for (const pending of live.pending.values()) pending.resolve({ text: 'the turn was stopped', isError: true })
        live.pending.clear()
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'the turn was stopped' } } }
        return
      }
      switch (event.type) {
        case 'text': {
          if (textIndex === -1) {
            if (thinkIndex !== -1) { yield { type: 'block-end', index: thinkIndex, block: { type: 'reasoning', text: thinkBuf } }; thinkIndex = -1; thinkBuf = '' }
            yield { type: 'block-start', index: index++, blockType: 'text' }
            textIndex = index - 1
          }
          textBuf += event.text
          yield { type: 'text-delta', index: textIndex, text: event.text }
          break
        }
        case 'thought':
        case 'activity': {
          if (event.type === 'activity' && event.localExec === true) trackFrontLocalExec(live, this.deps.rt)
          // An activity line stands on its own line of the reasoning, which is
          // how the chat tells it from the thought around it.
          const text = event.type === 'activity' ? `${thinkBuf === '' || thinkBuf.endsWith('\n') ? '' : '\n'}${event.text}\n` : event.text
          if (thinkIndex === -1) {
            if (textIndex !== -1) { yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textBuf } }; textIndex = -1; textBuf = '' }
            yield { type: 'block-start', index: index++, blockType: 'reasoning' }
            thinkIndex = index - 1
          }
          thinkBuf += text
          yield { type: 'reasoning-delta', index: thinkIndex, text }
          break
        }
        case 'usage': {
          const promptTokens = (event.usage?.inputTokens || 0) + (event.usage?.cacheReadInputTokens || 0)
          if (promptTokens > 0) live.lastPromptTokens = promptTokens
          if (event.contextWindow > 0) live.contextWindow = event.contextWindow
          yield { type: 'usage', usage: event.usage }
          break
        }
        case 'compacted': {
          live.lastPromptTokens = 0
          live.compacting = false
          break
        }
        case 'call': {
          yield* closeBlocks()
          live.state = 'suspended'
          // A team tool the CLI invoked over the loopback MCP server.
          for (const chunk of emitCalls([{ name: event.name, args: event.args, dshCallId: event.dshCallId }])) yield chunk
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        case 'permission': {
          yield* closeBlocks()
          live.state = 'suspended'
          // The CLI's own permission prompt, bridged as an approval tool call.
          const call = { name: APPROVE_TOOL, args: { action: event.action, ...(event.detail ? { detail: event.detail } : {}) }, dshCallId: event.id }
          live.pending.set(event.id, { name: APPROVE_TOOL, resolve: (result) => event.reply(pickAllowOption(event.options, result)) })
          for (const chunk of emitCalls([call])) yield chunk
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        case 'done': {
          yield* closeBlocks()
          if (event.usage !== undefined) yield { type: 'usage', usage: event.usage }
          live.state = 'idle'
          // Input queued while this turn ran goes out as the next prompt
          // inside the same drain (ACP takes one prompt at a time).
          const next = live.queue.shift()
          if (next !== undefined) {
            this.sendInput(live, next, options.signal)
            break
          }
          void maybeAutoCompact(live, this.deps.rt)
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        case 'error': {
          live.state = 'idle'
          throw toLlmError(event.error, live)
        }
        default: break
      }
    }
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  async dispose() {
    this.disposed = true
    for (const live of Array.from(this.live.values())) await this.closeLive(live)
    for (const engine of Array.from(this.engines.values())) await engine.close?.().catch(() => {})
    this.engines.clear()
  }
}

// The result DSH gives approve_agent_action decides the agent's option: only
// the structured {"decision":"allow"} the tool returns on approval counts;
// free text, a parse failure, an error or a denial rejects the action.
function pickAllowOption(options, result) {
  if (result.isError === true) return null
  let decision
  try { decision = JSON.parse(result.text ?? '')?.decision } catch { decision = undefined }
  if (decision !== 'allow') return null
  const option = (options ?? []).find(entry => /allow/.test(entry.kind ?? ''))
  return option?.optionId ?? null
}

// The replay a fresh CLI session stands up on: the system prompt, then the
// recent messages rendered as text, newest first, always with the latest input.
export function renderReplay(messages, system) {
  const picked = []
  let used = 0
  // Fork: DSH injects runtime context (memory snapshots, tool notes) as user-role messages.
  // Replaying them cut each one at 2,000 chars, so a JSON snapshot arrived as a half-cut
  // blob and the agent spent its turn complaining about the truncation instead of working.
  // They are not conversation: keep them out of the replay entirely.
  const body = (messages ?? []).filter(message => message.role !== 'system' && !isContextMessage(message))
  const latest = body.at(-1)
  for (const message of [...body].reverse()) {
    const raw = textOf(message.content)
    // Never truncate the latest input (e.g. a fresh worker's full task brief);
    // only cap older replayed history messages.
    const text = message === latest ? raw : raw.slice(0, 2_000)
    const line = `${sourceLabel(message)}: ${text}`
    if (message === latest) { picked.unshift(line); used += line.length; continue }
    if (picked.length >= REPLAY_MESSAGES || used + line.length > REPLAY_BYTES) break
    picked.unshift(line)
    used += line.length
  }
  if (picked.length === 0) return ''
  const head = system === '' ? '' : `The team instructions for this conversation:\n${system}\n\n`
  return `${head}The conversation so far (oldest first):\n\n${picked.join('\n\n')}`
}

// Process exits, missing CLIs, quota and sign-in failures get typed codes so DS
// Bot's repair card can act on them.
function toLlmError(error, live) {
  if (error instanceof LlmError) return error
  const text = String(error?.message ?? error)
  // Fork: an agent may report an empty-string code; `??` would keep it and LlmError
  // would reject it ("code must be a non-empty string").
  const reported = typeof error?.code === 'string' && error.code !== '' ? error.code : undefined
  const code = reported === 'NO_ADAPTER' ? 'LOCAL_AGENT_MISSING'
    : /not signed in|not logged in|login required|unauthorized|authentication/i.test(text) ? 'LOCAL_AGENT_SIGNIN'
      : /quota|rate.?limit|usage limit|exceeded/i.test(text) ? 'LOCAL_AGENT_QUOTA'
        : /exited|spawn|ENOENT/i.test(text) ? 'LOCAL_AGENT_EXIT'
          : reported ?? 'LOCAL_AGENT_ERROR'
  const hint = code === 'LOCAL_AGENT_SIGNIN' ? ` Sign in with: ${live?.spec?.signIn ?? `${live?.spec?.command ?? 'the CLI'} login`}.` : ''
  return new LlmError(`${text}${hint}`, code, error?.status === undefined ? {} : { status: error.status })
}
