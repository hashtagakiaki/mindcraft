'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { moduleRoot } = require('./dependency_root.cjs')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const repo = path.resolve(__dirname, '..')
const node = process.execPath
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
async function until(check) { for (let i = 0; i < 300; i++) { if (check()) return; await delay(10) } throw new Error('fixture condition timed out') }

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mindcraft-native-test-'))
  const oldCwd = process.cwd()
  const oldBin = process.env.MINDCRAFT_CODEX_BIN
  const oldCodexHome = process.env.CODEX_HOME
  const oldSessionStore = process.env.MINDCRAFT_CODEX_SESSIONS_DIR
  try {
    await fs.cp(path.join(repo, 'src'), path.join(root, 'src'), { recursive: true })
    await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}')
    await fs.writeFile(path.join(root, 'settings.js'), 'export default {}; export function setSettings() {}')
    await fs.symlink(moduleRoot(), path.join(root, 'node_modules'))
    await fs.mkdir(path.join(root, 'bots'))
    for (const file of ['bots/execTemplate.js', 'bots/lintTemplate.js', 'eslint.config.js']) await fs.copyFile(path.join(repo, file), path.join(root, file))
    process.chdir(root)
    const sourceHome = path.join(root, 'user-codex-home')
    await fs.mkdir(path.join(sourceHome, 'sessions'), { recursive: true })
    await fs.writeFile(path.join(sourceHome, 'auth.json'), 'fixture auth')
    await fs.writeFile(path.join(sourceHome, 'config.toml'), '# fixture config')
    await fs.writeFile(path.join(sourceHome, 'AGENTS.md'), 'GLOBAL_DEVELOPMENT_MARKER')
    process.env.CODEX_HOME = sourceHome
    const load = relative => import(pathToFileURL(path.join(root, relative)))
    const { default: settings } = await load('src/agent/settings.js')
    Object.assign(settings, { agent_runtime: 'codex-session', allow_insecure_coding: true, codex_session: { action_timeout_ms: 2000, output_limit: 16000 }, language: 'en' })
    const { CodexRuntime: NativeCodexRuntime, validateCodexRuntime, observedState, modelObservation, modelOperationResult } = await load('src/agent/codex_runtime.js')
    // Scripted model decisions use the same wait-for-tool-result boundary as app-server.
    // Existing multi-step scripts remain useful for host ownership/error/budget scenarios.
    class CodexRuntime extends NativeCodexRuntime {
      constructor(agent, options = {}) {
        const factory = options.makeSession
        super(agent, !factory ? options : { ...options, makeSession: opts => {
          const session = factory(opts)
          const decide = session.runTurn.bind(session)
          session.threadId ||= 'fixture-thread'
          session.runTurn = async (input, runOptions) => {
            while (true) {
              const decision = await decide(input, runOptions)
              if (!decision.operation) return decision
              const result = await decision.operation
              input = (await opts.prepareResult(result)).contentItems[0].text
            }
          }
          return session
        } })
      }
    }
    const { operationFactsSummary } = await load('src/agent/library/operation_context.js')
    const { ActionManager } = await load('src/agent/action_manager.js')
    const { Coder } = await load('src/agent/coder.js')
    const { CodexSession } = await load('src/process/codex_session.js')
    const { createSdkDocumentation } = await load('src/process/codex_sdk.js')
    const sdkFixtureDocs = [
      'world.getPosition\nDOCUMENTATION_ONLY_MARKER: get the current position.',
      'world.getNearestBlocksWhere\nDOCUMENTATION_ONLY_MARKER: search nearby matching blocks.'
    ]
    const sdkFixture = createSdkDocumentation(sdkFixtureDocs)
    assert.deepEqual(sdkFixture.catalog.split('\n').slice(1), sdkFixtureDocs.map(doc => doc.split('\n')[0]))
    assert.doesNotMatch(sdkFixture.catalog, /DOCUMENTATION_ONLY_MARKER/, 'only method names enter the always-visible catalog')
    assert.ok(sdkFixture.tools[0].tools.every(tool => tool.deferLoading === true), 'full documentation remains deferred')
    assert.equal(sdkFixture.readDocumentation('world_getNearestBlocksWhere'), sdkFixtureDocs[1])
    assert.throws(() => sdkFixture.readDocumentation('world_findBlocks'), /Unknown SDK documentation/, 'invented methods are absent')
    const { History } = await load('src/agent/history.js')
    const { Agent } = await load('src/agent/agent.js')
    const { EventEmitter } = require('node:events')
    assert.throws(() => validateCodexRuntime({ model: 'openai/gpt-6-luna' }), /explicit codex/)
    settings.allow_insecure_coding = false
    assert.throws(() => validateCodexRuntime({ model: 'codex/gpt-6-luna' }), /allow_insecure/)
    settings.allow_insecure_coding = true
    settings.codex_session.action_timeout_ms = 0
    assert.throws(() => validateCodexRuntime({ model: 'codex/gpt-6-luna' }), /Invalid/)
    settings.codex_session.action_timeout_ms = 2000
    settings.codex_session.stall_timeout_ms = 30000
    assert.throws(() => validateCodexRuntime({ model: 'codex/gpt-6-luna' }), /stall_timeout_ms was removed/, 'a stale action-wide stall setting fails instead of being ignored')
    delete settings.codex_session.stall_timeout_ms
    const defaultConfig = { ...settings.codex_session }
    delete settings.codex_session.action_timeout_ms
    const longDefaults = validateCodexRuntime({ model: 'codex/gpt-6-luna' }).config
    assert.equal(longDefaults.action_timeout_ms, 600000)
    for (const key of ['task_budget_ms', 'max_operations', 'max_turns']) {
      assert.equal(longDefaults[key], null)
      for (const value of [0, -1, false, '32', NaN, Infinity]) {
        settings.codex_session[key] = value
        assert.throws(() => validateCodexRuntime({ model: 'codex/gpt-6-luna' }), new RegExp(`Invalid codex_session.${key}`))
      }
      settings.codex_session[key] = null
    }
    settings.codex_session.max_operations = 1.5
    assert.throws(() => validateCodexRuntime({ model: 'codex/gpt-6-luna' }), /max_operations/)
    settings.codex_session = defaultConfig
    const routed = [], rows = []
    const makeAgent = name => {
      const agent = Object.create(Agent.prototype)
      agent.name = name
      agent._messageGeneration = 0
      agent._managementGeneration = 0
      agent.checkTaskDone = async () => false
      agent.bot = Object.assign(new EventEmitter(), { output: '', interrupt_code: false, players: {}, game: { dimension: 'overworld' }, entity: { position: { x: 0, y: 64, z: 0 } }, inventory: { items: () => [] }, modes: { isOn: () => false, pause() {}, unpause() {}, flushBehaviorLog: () => '' } })
      agent.clearBotLogs = () => { agent.bot.output = ''; agent.bot.interrupt_code = false }
      agent.requestInterrupt = () => { agent.bot.interrupt_code = true; agent.interrupt?.() }
      agent.prompter = { profile: { model: 'codex/gpt-6-luna' }, skill_libary: { getAllSkillDocs: async () => ['skills.wait\nWait for a bounded number of milliseconds.', 'skills.goToPlayer\nNavigate to a named player and return false when it is missing.', 'communication.sendToBot\nSend a bounded peer message into an authenticated native task inbox.', 'diagnostics.lastTask\nRead bounded previous task diagnostics.'] } }
      agent.history = { memory: 'vision used to be unavailable', invalidations: 0, invalidateSummaries() { this.invalidations++ }, getHistory: () => [{ role: 'user', content: 'test' }], add: async (...args) => rows.push(args), checkpointAdd: async (...args) => { rows.push(args); await agent.history.save(); return { saved: true } }, save: async () => {} }
      agent.routeResponse = (source, text) => routed.push(text)
      agent.self_prompter = { state: null, prompt: '', stopForRecovery() {}, isStopped: () => true, isActive: () => false, shouldInterrupt: () => false }
      agent.actions = new ActionManager(agent)
      agent.coder = new Coder(agent)
      return agent
    }
    const script = path.join(root, 'evaluation.mjs')
    await fs.writeFile(script, `export async function run(execute) {
      const result = await execute('await Promise.resolve(); log(bot, "scripted operation");');
      if (!result.success) throw new Error(result.message);
      return 'Scripted fixture complete';
    }`)
    const originalSettings = { ...settings }
    const scriptAgent = makeAgent('ScriptFixture')
    try {
      Object.assign(settings, { evaluation_script: script, host: '127.0.0.1', port: 25568 })
      assert.throws(() => new CodexRuntime(scriptAgent), /fresh isolated Codex runtime/)
      settings.port = 25569
      const scriptRuntime = new CodexRuntime(scriptAgent)
      scriptAgent.codexRuntime = scriptRuntime
      await until(() => scriptAgent.coder.code_template && scriptAgent.coder.code_lint_template)
      assert.equal(await scriptRuntime.run('operator', () => true, 'script-fixture'), true)
      assert.equal(routed.pop(), 'Scripted fixture complete')
      const waitingAgent = makeAgent('ScriptWaitsForWater')
      const waterGate = deferred()
      const waterAction = waitingAgent.actions.runAction('mode:self_preservation', async () => waterGate.promise,
        { timeout: 0, reflex: true })
      await until(() => waitingAgent.actions.selfPreservationActive())
      const waitingRuntime = new CodexRuntime(waitingAgent)
      waitingAgent.codexRuntime = waitingRuntime
      const waitingRun = waitingRuntime.run('operator', () => true, 'script-waits-for-water')
      await until(() => waitingRuntime.active)
      await delay(30)
      assert.equal(waitingAgent.actions.currentActionLabel, 'mode:self_preservation', 'script waits before its first operation')
      assert.equal(waitingAgent.actions.getCancellationContext().signal.aborted, false)
      waterGate.resolve()
      assert.equal((await waterAction).success, true)
      assert.equal(await waitingRun, true)
      assert.equal(routed.pop(), 'Scripted fixture complete')
      rows.length = 0
    } finally {
      for (const key of Object.keys(settings)) delete settings[key]
      Object.assign(settings, originalSettings)
    }
    const agent = makeAgent('NativeFixture')
    const nativeObservation = observedState(agent.bot, agent.getObservationScope())
    assert.equal(nativeObservation.observationScope.dimension, 'overworld')
    assert.equal(nativeObservation.observationScope.worldConnectionGeneration, null,
      'native snapshots do not relabel a management socket epoch as a Minecraft connection generation')
    assert.equal(nativeObservation.observationScope.managementConnectionGeneration, 0)
    assert.equal(nativeObservation.observationScope.managementConnectionReady, false)
    assert.equal(nativeObservation.observationScope.managementServerGeneration, null)
    assert.match(nativeObservation.observationScope.observedAt, /^\d{4}-\d\d-\d\dT/)
    assert.equal(nativeObservation.timeOfDay, null, 'missing time stays unknown')
    agent.bot.time = { timeOfDay: 6000 }
    const timedObservation = observedState(agent.bot, agent.getObservationScope())
    assert.equal(modelObservation(timedObservation).timeOfDay, 6000, 'initial model observation includes game time')
    assert.equal(modelOperationResult({ observed: timedObservation }).observed.timeOfDay, 6000,
      'settled operation observations use the same game time projection')
    for (const timeOfDay of [NaN, Infinity, '6000']) {
      agent.bot.time.timeOfDay = timeOfDay
      assert.equal(observedState(agent.bot).timeOfDay, null)
    }
    delete agent.bot.time
    const rawObservation = { ...nativeObservation, items: [
      { name: 'oak_boat', count: 1 }, { name: 'oak_boat', count: 1 },
      { name: 'wooden_axe', count: 1, durabilityUsed: 2, maxDurability: 59 },
      { name: 'wooden_axe', count: 1, durabilityUsed: 8, maxDurability: 59 }
    ], equipment: [{ slot: 45, name: 'shield', count: 1, durabilityUsed: 10, maxDurability: 336 }] }
    const projection = modelObservation(rawObservation)
    assert.deepEqual(projection.inventory, { oak_boat: 2, wooden_axe: 2 })
    assert.deepEqual(projection.tools.map(tool => tool.remaining), [57, 51], 'individual tool durability is retained')
    assert.equal(projection.equipment[0].remaining, 326)
    assert.equal(Object.hasOwn(projection, 'items'), false)
    const rawOperation = { success: false, error: 'EXACT_FAILURE', domainReturn: false, operationSettlement: 'settled',
      observed: rawObservation, confirmedChanges: [{ block: 'chest' }], unconfirmedChanges: [{ block: 'unknown' }],
      trackingScope: 'public SDK only', lateDiagnostics: [], stopRequestedPhase: null }
    const projectedOperation = modelOperationResult(rawOperation)
    assert.equal(projectedOperation.domainReturn, false)
    assert.equal(projectedOperation.error, 'EXACT_FAILURE')
    assert.deepEqual(projectedOperation.confirmedChanges, rawOperation.confirmedChanges)
    assert.deepEqual(projectedOperation.unconfirmedChanges, rawOperation.unconfirmedChanges)
    assert.equal(projectedOperation.operationSettlement, 'settled')
    assert.equal(projectedOperation.trackingScope, 'public SDK only')
    assert.equal(rawOperation.observed.items.length, 4, 'raw diagnostics remain unchanged')
    const timedCall = { id: 'child', parentCallId: 'parent', startedAt: 'start', endedAt: 'end',
      status: 'returned_false', result: { ok: false, code: 'route_failed' },
      waits: [{ status: 'settled' }, { status: 'stalled', reason: 'no_progress' }] }
    const change = { taskId: 'task', actionId: 4, callId: 'child', quantity: 2, observedAt: 'now' }
    const compact = modelOperationResult({ taskId: 'task', actionId: 4, skillResults: [timedCall],
      confirmedChanges: [change], unconfirmedChanges: [{ ...change, actionId: 3 }] })
    assert.deepEqual(compact.skillResults, [{ id: 'child', parentCallId: 'parent', status: 'returned_false',
      result: timedCall.result, waits: [timedCall.waits[1]] }])
    assert.deepEqual(compact.confirmedChanges, [{ callId: 'child', quantity: 2, observedAt: 'now' }])
    assert.equal(compact.unconfirmedChanges[0].actionId, 3)
    assert.equal(timedCall.waits.length, 2)
    assert.equal(change.taskId, 'task')
    await until(() => agent.coder.code_template && agent.coder.code_lint_template)
    const syncQuery = await agent.actions.runAction('sync-query',
      () => agent.coder.executeCode('const p = world.getPosition(); log(bot, JSON.stringify(p));'), { timeout: 0 })
    assert.equal(syncQuery.success, true, 'synchronous SDK observations need no dummy await')
    assert.match(syncQuery.message, /"y":64/)
    assert.match(await agent.coder._lintCode('export async function main() { missingIdentifier(); }'), /not defined/,
      'native lint still rejects undefined variables')
    assert.match(await agent.coder._lintCode('export async function main() { world.inventedMethod(); }'), /do not exist/,
      'native lint still rejects unknown SDK methods')
    settings.agent_runtime = 'legacy'
    assert.match(await agent.coder._lintCode('export async function main(bot) { return bot; }'), /has no 'await'/,
      'legacy lint retains require-await')
    settings.agent_runtime = 'codex-session'
    const result = await agent.actions.runAction('compound', () => agent.coder.executeCode('log(bot, "first");\nawait Promise.resolve();\nlog(bot, "second");'), { timeout: 0, outputLimit: 16000 })
    assert.equal(result.success, true)
    assert.match(result.message, /first[\s\S]*second/)
    settings.generated_code_fail_on_false = []
    const falseDefault = await agent.actions.runAction('generated-false-default', () => agent.coder.executeCode('await skills.goToPlayer({playerName: "missing"});\nlog(bot, "continued after false");'), { timeout: 0 })
    assert.equal(falseDefault.success, false, 'native SDK stops on false without caller checks')
    assert.doesNotMatch(falseDefault.message, /continued after false/)
    assert.equal(falseDefault.sdkFailure.result.ok, false)
    assert.equal(falseDefault.sdkFailure.result.code, 'target_not_found', 'the observed cause reaches sdkFailure without log parsing')
    assert.match(falseDefault.sdkFailure.error, /target_not_found/)
    assert.equal(falseDefault.skillResults.find(call => call.skill === 'skills.goToPlayer').result.code, 'target_not_found')
    const { sdkFailureMessage } = await load('src/agent/coder.js')
    assert.equal(sdkFailureMessage('skills.takeFromChest', { ok: false, status: 'blocked', reason: 'chest_unavailable' }),
      'skills.takeFromChest failed: blocked (chest_unavailable)', 'a result with only a reason names it in the error')
    assert.equal(sdkFailureMessage('skills.craftItem', { ok: false, status: 'failed', code: 'missing_station', reason: 'needs a table' }),
      'skills.craftItem failed: failed (missing_station: needs a table)')
    settings.generated_code_fail_on_false = ['goToPlayer']
    const { goToPlayer } = await load('src/agent/library/skills.js')
    assert.equal(await goToPlayer(agent.bot, 'missing'), false, 'direct SDK/skill callers retain the standard boolean API')
    const falseConfigured = await agent.actions.runAction('generated-false-configured', () => agent.coder.executeCode('await skills.goToPlayer({playerName: "missing"});\nlog(bot, "must not run");'), { timeout: 0 })
    assert.equal(falseConfigured.success, false, 'configured generated SDK false stops the generated action')
    assert.match(falseConfigured.message, /skills\.goToPlayer returned false/)
    assert.match(falseConfigured.message, /target_not_found/, 'the configured false error names the cause the skill reported')
    assert.doesNotMatch(falseConfigured.message, /must not run/)
    assert.equal(falseConfigured.skillResults.some(call => call.skill === 'skills.goToPlayer' && call.status === 'returned_false'), true)
    const caughtFalse = await agent.actions.runAction('generated-caught-false', () => agent.coder.executeCode(
      'try { await skills.goToPlayer({playerName: "missing"}); } catch (error) { log(bot, error.message); }\nlog(bot, "continued after catch");'), { timeout: 0 })
    assert.equal(caughtFalse.success, false, 'caught failure remains a failed native operation')
    assert.match(caughtFalse.message, /continued after catch/)
    const unhandledSdkRejections = []
    const onUnhandledSdkRejection = reason => unhandledSdkRejections.push(reason)
    process.on('unhandledRejection', onUnhandledSdkRejection)
    const unawaitedFalse = await agent.actions.runAction('generated-unawaited-false', () => agent.coder.executeCode('skills.goToPlayer({playerName: "missing"});\nawait Promise.resolve();'), { timeout: 0 })
    await delay(20)
    process.removeListener('unhandledRejection', onUnhandledSdkRejection)
    assert.equal(unawaitedFalse.success, false, 'unawaited native failure is retained at completion')
    assert.equal(unawaitedFalse.skillResults.some(call => call.skill === 'skills.goToPlayer' && call.status === 'returned_false'), true, 'the owned derived promise is drained into the action result')
    assert.deepEqual(unhandledSdkRejections, [], 'the generated false mode does not leak an unhandled rejection')
    settings.generated_code_fail_on_false = []
    const domainFalse = await agent.actions.runAction('domain-false', async () => false, { timeout: 0 })
    assert.equal(domainFalse.success, true, 'executor success remains independent of a false domain return')
    assert.equal(domainFalse.domainReturn, false)
    assert.equal(domainFalse.executionStatus, 'completed')
    const legacyFalse = operationFactsSummary({ ...domainFalse, skillResults: [{ skill: 'collect', status: 'returned_false' }] })
    assert.match(legacyFalse, /executor=success; execution=completed; domain=returned false/)
    assert.match(legacyFalse, /skill collect=returned_false/)
    const legacyError = operationFactsSummary({ success: false, executionStatus: 'error', skillResults: [{ skill: 'craft', status: 'error', error: 'recipe failed' }] })
    assert.match(legacyError, /executor=failure; execution=error; skill craft=error \(recipe failed\)/)
    const lateOutput = await agent.actions.runAction('unawaited-sdk-child', () => agent.coder.executeCode(
      'skills.wait({milliseconds: 80}).then(() => log(bot, "late child completed")).catch(() => {});\nawait Promise.resolve();'), { timeout: 0 })
    assert.equal(lateOutput.success, true)
    assert.match(lateOutput.message, /late child completed/, 'ActionManager settlement includes the unawaited SDK child output')
    const settledOutput = agent.bot.output
    await delay(130)
    assert.equal(agent.actions.executing, false)

    // Exercise the actual Coder/SES/ActionManager path with mocked owned SDK work.
    // Mock place writes stand in for edits; real block changes are checked by terrain eval.
    const batchAgent = makeAgent('CompoundBatches')
    await until(() => batchAgent.coder.code_template && batchAgent.coder.code_lint_template)
    const batchBody = windowMs => `const MAX_EDITS_PER_CHECK = 8;
const CHUNK_WINDOW_MS = ${windowMs};
const deadline = Date.now() + CHUNK_WINDOW_MS;
for (let batch = 0; batch < 10; batch++) {
    const state = places.find({text: "batch-state"});
    if (state.remaining === 0) { log(bot, "batch complete"); return; }
    for (let i = 0; i < Math.min(MAX_EDITS_PER_CHECK, state.remaining); i++) {
        if (Date.now() >= deadline) { log(bot, "batch yield"); return; }
        const ok = await places.setAlias({alias: "mock-step", placeId: "mock-place"});
        if (!ok) { log(bot, "batch false"); return; }
    }
}`
    let batchEdits, batchCalls, batchObservations
    for (const scenario of ['normal', 'false', 'window']) {
      batchEdits = 0; batchCalls = 0; batchObservations = []
      batchAgent.places = { sdk: {
        find: () => { batchObservations.push(batchEdits); return { remaining: 20 - batchEdits } },
        setAlias: async () => {
          batchCalls++
          if (scenario === 'false' && batchCalls === 3) return false
          if (scenario === 'window') await delay(10)
          batchEdits++
          return true
        }
      } }
      const checked = await batchAgent.actions.runAction('batch-' + scenario,
        () => batchAgent.coder.executeCode(batchBody(scenario === 'window' ? 5 : 1000)), { timeout: 0 })
      assert.equal(checked.success, scenario !== 'false', 'native false stops; voluntary return settles normally')
      if (scenario === 'normal') {
        assert.equal(batchEdits, 20)
        assert.deepEqual(batchObservations, [0, 8, 16, 20], 'fresh checks occur between batches in one call')
        assert.match(checked.message, /batch complete/)
      } else if (scenario === 'false') {
        assert.equal(batchEdits, 2); assert.equal(batchCalls, 3)
        assert.equal(checked.sdkFailure.method, 'places.setAlias')
        assert.deepEqual(checked.sdkFailure.result, { ok: false, status: 'failed', code: 'returned_false', reason: null })
      } else {
        assert.equal(batchEdits, 1); assert.equal(batchCalls, 1)
        assert.match(checked.message, /batch yield/)
      }
    }
    // The caller supplies only a finite action loop. SDK guards own failure
    // stopping, including catch/unawaited work, and the soft execution window.
    const simpleLoop = 'for (let i = 0; i < 20; i++) { await places.setAlias({alias: "mock-step", placeId: "mock-place"}); }'
    for (const mode of ['false', 'error', 'structured', 'caught', 'window']) {
      batchAgent.actions.beginUserIntent()
      batchEdits = 0; batchCalls = 0
      batchAgent.places = { sdk: { setAlias: async () => {
        batchCalls++
        if (mode === 'window') await delay(10)
        if (batchCalls === 3) {
          if (mode === 'error') throw new Error('mock step failed')
          if (mode === 'structured') return { ok: false, status: 'unreachable', confirmed: 2 }
          if (mode === 'false' || mode === 'caught') return false
        }
        batchEdits++
        return true
      } } }
      settings.codex_session.execution_window_ms = mode === 'window' ? 5 : 1000
      const code = mode === 'caught'
        ? `try { ${simpleLoop} } catch (error) { try { await places.setAlias({alias: "after-failure", placeId: "mock-place"}); } catch (later) { log(bot, later.message); } }`
        : simpleLoop
      const guarded = await batchAgent.actions.runAction('sdk-owned-' + mode,
        () => batchAgent.coder.executeCode(code), { timeout: 0 })
      assert.equal(guarded.success, mode === 'window')
      assert.equal(batchEdits, mode === 'window' ? 1 : 2)
      assert.equal(batchCalls, mode === 'window' ? 1 : 3, 'no later SDK step starts')
      if (mode === 'window') {
        assert.deepEqual(guarded.executionYield, { reason: 'execution-window', windowMs: 5 })
        assert.equal(guarded.operationSettlement, 'settled')
        assert.equal(guarded.skillResults.find(call => call.skill === 'generated_code').status, 'yielded', 'soft yield is not an unchanged failure')
      } else {
        assert.equal(guarded.sdkFailure.method, 'places.setAlias')
        if (mode === 'structured') assert.deepEqual(guarded.sdkFailure.result,
          { ok: false, status: 'unreachable', confirmed: 2 })
      }
    }
    batchAgent.actions.beginUserIntent()
    let editsAfterQuery = 0
    batchAgent.places = { sdk: {
      find: () => false,
      verify: async () => ({ status: 'unknown', reason: 'target_not_observed' }),
      tendFarm: async () => ({ ok: false, status: 'partial', harvested: 1, planted: 0, stored: 0, remainingWork: { matureCrops: 1, emptySoil: 0 } }),
      setAlias: async () => { editsAfterQuery++; return true }
    } }
    const queryFalse = await batchAgent.actions.runAction('query-false-is-data',
      () => batchAgent.coder.executeCode('const absent = await places.find({kind:"storage"}); const unknown = await places.verify({placeId:"mock-place"}); await places.setAlias({alias:"still-running",placeId:"mock-place"});'), { timeout: 0 })
    assert.equal(queryFalse.success, true, 'false and unknown query observations are ordinary data')
    assert.equal(editsAfterQuery, 1)
    batchAgent.actions.beginUserIntent()
    editsAfterQuery = 0
    const partialFarm = await batchAgent.actions.runAction('partial-farm-fails-batch',
      () => batchAgent.coder.executeCode('await places.tendFarm({farmId:"farm-1"}); await places.setAlias({alias:"must-not-run",placeId:"mock-place"});'), { timeout: 0 })
    assert.equal(partialFarm.success, false)
    assert.equal(partialFarm.sdkFailure.method, 'places.tendFarm')
    assert.equal(partialFarm.sdkFailure.result.status, 'partial')
    assert.equal(editsAfterQuery, 0, 'partial farm work stops the same code batch')
    batchAgent.actions.beginUserIntent()
    settings.codex_session.execution_window_ms = 1000
    batchEdits = 0; batchCalls = 0; batchObservations = []
    batchAgent.places = { sdk: {
      find: () => { batchObservations.push(batchEdits); return { remaining: 20 - batchEdits } },
      setAlias: async () => { batchCalls++; batchEdits++; return true }
    } }
    const continued = await batchAgent.actions.runAction('sdk-owned-multiple-batches',
      () => batchAgent.coder.executeCode(`for (let batch = 0; batch < 10; batch++) {
        const state = places.find({text: "batch-state"});
        if (state.remaining === 0) return;
        for (let i = 0; i < Math.min(8, state.remaining); i++)
          await places.setAlias({alias: "mock-step", placeId: "mock-place"});
      }`), { timeout: 0 })
    assert.equal(continued.success, true)
    assert.equal(batchEdits, 20); assert.equal(batchCalls, 20)
    assert.deepEqual(batchObservations, [0, 8, 16, 20], 'normal work continues across fresh batches without a clock or false-check wrapper')
    delete settings.codex_session.execution_window_ms
    for (const reason of ['operator_stop', 'superseded', 'disconnect', 'shutdown']) {
      const pendingBatch = deferred(), enteredBatch = deferred()
      batchEdits = 0; batchCalls = 0
      batchAgent.places = { sdk: {
        find: () => ({ remaining: 20 - batchEdits }),
        setAlias: async () => {
          batchCalls++
          if (batchCalls === 3) { enteredBatch.resolve(); await pendingBatch.promise }
          batchEdits++
          return true
        }
      } }
      const runningBatch = batchAgent.actions.runAction('batch-cancel-' + reason,
        () => batchAgent.coder.executeCode(batchBody(1000)), { timeout: 0 })
      await enteredBatch.promise
      const stoppingBatch = batchAgent.actions.stop(reason)
      pendingBatch.resolve()
      const cancelledBatch = await runningBatch
      await stoppingBatch
      assert.equal(cancelledBatch.success, false)
      assert.equal(batchCalls, 3, 'cancelled loop starts no further SDK work after the in-flight step')
      assert.equal(batchEdits, 3, 'earlier mock writes remain after cancellation')
      assert.equal(batchAgent.actions.executing, false)
    }

    // Native peer communication is an owned SDK call and is acknowledged only after inbox acceptance.
    const { default: convoManager } = await load('src/agent/conversation.js')
    const { serverProxy } = await load('src/agent/mindserver_proxy.js')
    const savedProxy = { socket: serverProxy.socket, managementReady: serverProxy.managementReady,
      managementCredential: serverProxy.managementCredential, connectionGeneration: serverProxy.connectionGeneration,
      serverGeneration: serverProxy.serverGeneration }
    const sentNative = []
    serverProxy.socket = { emit(event, recipient, payload, acknowledge) {
      sentNative.push({ event, recipient, payload })
      acknowledge({ accepted: true, messageId: payload.nativeMessage.id,
        taskId: payload.nativeMessage.senderTaskId, receiverTaskId: 'peer-current-task' })
    } }
    serverProxy.managementReady = true
    serverProxy.managementCredential = { token: 'synthetic-token', spawnId: 'synthetic-spawn' }
    serverProxy.connectionGeneration = 5
    serverProxy.serverGeneration = 'synthetic-hub-generation'
    const peerAgent = makeAgent('PeerSender')
    peerAgent.currentTaskId = 'peer-sender-task'
    convoManager.initAgent(peerAgent)
    convoManager.updateAgents([{ name: 'PeerSender', in_game: true }, { name: 'PeerReceiver', in_game: true }])
    let nativeRuntime
    const peerInputs = []
    nativeRuntime = new CodexRuntime(peerAgent, { makeSession: () => ({
      open: async () => {},
      runTurn: async input => {
        peerInputs.push(input)
        if (peerInputs.length === 1) {
          const native = { id: 'peer-message-1', senderTaskId: 'other-task', senderActionId: 'other-action',
            senderConnectionGeneration: 4, senderManagementGeneration: 2, senderAgent: 'PeerReceiver',
            senderSpawnId: 'other-spawn', receiverConnectionGeneration: 5, hubGeneration: 'synthetic-hub-generation' }
          assert.equal(nativeRuntime.acceptPeerMessage('PeerReceiver', 'please inspect the chest', native,
            { connectionGeneration: 5 }).accepted, true)
          const duplicate = nativeRuntime.acceptPeerMessage('PeerReceiver', 'please inspect the chest', native,
            { connectionGeneration: 5 })
          assert.equal(duplicate.accepted, true)
          assert.equal(duplicate.duplicate, true, 'same sender/message ID is accepted idempotently')
          const contextEnvelope = { taskId: 'peer-sender-task', messageId: 'operator-context-1',
            receiverConnectionGeneration: 5, connectionGeneration: 5,
            serverGeneration: 'synthetic-hub-generation', hubGeneration: 'synthetic-hub-generation' }
          assert.equal(nativeRuntime.acceptOperatorContext('iron stock increased at the shared base', contextEnvelope).accepted, true)
          assert.equal(nativeRuntime.acceptOperatorContext('iron stock increased at the shared base', contextEnvelope).duplicate, true)
          assert.equal(nativeRuntime.acceptOperatorContext('different facts', contextEnvelope).accepted, false,
            'the same message ID cannot be reused with different content')
          assert.equal(nativeRuntime.acceptOperatorContext('wrong task', { ...contextEnvelope, taskId: 'another-task' }).accepted, false)
          assert.equal(nativeRuntime.acceptSystemEvent('You died at position x: 1 and have respawned.').accepted, true,
            'host events such as death enter the running task inbox')
          for (let index = nativeRuntime.seenNativeMessageIds.size; index < 256; index++) nativeRuntime.seenNativeMessageIds.set(`filled-${index}`, 'fixture-hash')
          const oldAfterCapacity = nativeRuntime.acceptPeerMessage('PeerReceiver', 'please inspect the chest', native,
            { connectionGeneration: 5 })
          assert.equal(oldAfterCapacity.duplicate, true, 'seen IDs remain retained at the dedupe cap')
          assert.equal(nativeRuntime.acceptPeerMessage('PeerReceiver', 'changed body', native,
            { connectionGeneration: 5 }).accepted, false, 'peer IDs cannot be reused with different content')
          const overCapacity = nativeRuntime.acceptPeerMessage('PeerReceiver', 'new', { ...native, id: 'new-at-cap' },
            { connectionGeneration: 5 })
          assert.equal(overCapacity.accepted, false, 'new IDs are rejected instead of evicting replay protection')
          const oldConnection = nativeRuntime.acceptPeerMessage('PeerReceiver', 'old connection', { ...native, id: 'old-conn' },
            { connectionGeneration: 4 })
          assert.equal(oldConnection.accepted, false, 'inbox admission rejects a replaced receiver connection')
          return { operation: Promise.resolve({ success: true }) }
        }
        return { operation: null, messages: ['task finished'] }
      }, close: async () => {} }) })
    peerAgent.codexRuntime = nativeRuntime
    assert.equal(await nativeRuntime.run('operator', () => true, 'peer-sender-task'), true)
    assert.equal(peerInputs.filter(input => input.includes('please inspect the chest')).length, 1,
      'an accepted peer message appears once at the following native turn')
    assert.equal(peerInputs.filter(input => input.includes('iron stock increased at the shared base')).length, 1,
      'operator context is delivered once without replacing the current task')
    assert.equal(peerInputs.filter(input => input.includes('system from SYSTEM') && input.includes('You died at position')).length, 1,
      'a death report reaches the next native turn once')
    assert.equal(peerInputs[1].includes('sender task other-task'), true, 'sender task identity is distinct from receiver task')
    assert.equal(peerAgent.currentTaskId, 'peer-sender-task')
    const invalidatedAgent = makeAgent('NativeInboxInvalidation')
    invalidatedAgent.currentTaskId = 'receiver-old-task'
    const invalidatedRuntime = new CodexRuntime(invalidatedAgent)
    invalidatedRuntime.taskId = 'receiver-old-task'
    invalidatedRuntime.active = true
    invalidatedRuntime.acceptingNativeInbox = true
    invalidatedRuntime._taskScope = { taskId: 'receiver-old-task', messageGeneration: 0, managementGeneration: 0,
      connectionGeneration: 5, isCurrent: () => invalidatedAgent.currentTaskId === 'receiver-old-task'
        && invalidatedAgent._messageGeneration === 0 && serverProxy.connectionGeneration === 5 }
    const invalidationEnvelope = { id: 'invalidate-on-stop', senderTaskId: 'other-task', senderActionId: 'action',
      senderConnectionGeneration: 4, senderManagementGeneration: 2, senderAgent: 'PeerReceiver',
      senderSpawnId: 'other-spawn', receiverConnectionGeneration: 5, hubGeneration: 'synthetic-hub-generation' }
    assert.equal(invalidatedRuntime.acceptPeerMessage('PeerReceiver', 'queued before stop', invalidationEnvelope,
      { connectionGeneration: 5 }).accepted, true)
    invalidatedAgent.currentTaskId = 'receiver-new-task'
    invalidatedAgent._messageGeneration++
    assert.equal(invalidatedRuntime.acceptPeerMessage('PeerReceiver', 'old message', { ...invalidationEnvelope, id: 'after-new-task' },
      { connectionGeneration: 5 }).accepted, false, 'a superseded native task cannot accept more inbox messages')
    invalidatedRuntime.cancel('superseded')
    assert.equal(invalidatedRuntime.nativeInbox.length, 0, 'Stop/task replacement invalidates already queued inbox messages')

    // Operator and peer messages share the final inbox admission/drain boundary.
    const boundaryAgent = makeAgent('ContextBoundary')
    boundaryAgent.currentTaskId = 'context-boundary-task'
    const checkpointEntered = deferred(), releaseCheckpoint = deferred()
    const originalCheckpointAdd = boundaryAgent.history.checkpointAdd
    boundaryAgent.history.checkpointAdd = async (...args) => {
      checkpointEntered.resolve()
      await releaseCheckpoint.promise
      return originalCheckpointAdd(...args)
    }
    let boundaryTurn = 0
    const boundaryInputs = []
    const boundaryRuntime = new CodexRuntime(boundaryAgent, { makeSession: () => ({
      open: async () => {}, close: async () => {},
      runTurn: async input => { boundaryInputs.push(input); boundaryTurn++; return { messages: [`response ${boundaryTurn}`] } }
    }) })
    boundaryAgent.codexRuntime = boundaryRuntime
    const boundaryRun = boundaryRuntime.run('operator', () => true, 'context-boundary-task')
    await checkpointEntered.promise
    const beforeBoundary = boundaryRuntime.acceptOperatorContext('new stock observation', {
      taskId: 'context-boundary-task', messageId: 'before-boundary', receiverConnectionGeneration: 5,
      connectionGeneration: 5, serverGeneration: 'synthetic-hub-generation', hubGeneration: 'synthetic-hub-generation'
    })
    assert.equal(beforeBoundary.accepted, true, 'context is accepted while history persistence is pending')
    const peerBeforeBoundary = boundaryRuntime.acceptPeerMessage('PeerReceiver', 'peer boundary observation', {
      id: 'peer-before-boundary', senderTaskId: 'peer-task', senderActionId: 'peer-action',
      senderConnectionGeneration: 4, senderManagementGeneration: 2, senderAgent: 'PeerReceiver',
      senderSpawnId: 'peer-spawn', receiverConnectionGeneration: 5, hubGeneration: 'synthetic-hub-generation'
    }, { connectionGeneration: 5 })
    assert.equal(peerBeforeBoundary.accepted, true, 'peer context is accepted before the shared completion boundary')
    releaseCheckpoint.resolve()
    assert.equal(await boundaryRun, true)
    assert.equal(boundaryInputs.length, 2, 'accepted context causes a new judgment turn before reporting')
    assert.match(boundaryInputs[1], /new stock observation/)
    assert.match(boundaryInputs[1], /peer boundary observation/)
    assert.equal(boundaryRuntime.acceptingNativeInbox, false)
    assert.equal(boundaryRuntime.acceptOperatorContext('too late', {
      taskId: 'context-boundary-task', messageId: 'after-boundary', receiverConnectionGeneration: 5,
      connectionGeneration: 5, serverGeneration: 'synthetic-hub-generation', hubGeneration: 'synthetic-hub-generation'
    }).accepted, false, 'context after the completion boundary is explicitly rejected')
    const latePeer = boundaryRuntime.acceptPeerMessage('PeerReceiver', 'too late peer context', {
      id: 'peer-after-boundary', senderTaskId: 'peer-task', senderActionId: 'peer-action',
      senderConnectionGeneration: 4, senderManagementGeneration: 2, senderAgent: 'PeerReceiver',
      senderSpawnId: 'peer-spawn', receiverConnectionGeneration: 5, hubGeneration: 'synthetic-hub-generation'
    }, { connectionGeneration: 5 })
    assert.deepEqual([latePeer.accepted, latePeer.queuedForNextTask, latePeer.receiverTaskId], [true, true, null],
      'peer context for an idle bot is queued for its next task')
    boundaryTurn = 0
    boundaryInputs.length = 0
    boundaryAgent.currentTaskId = 'context-next-task'
    assert.equal(await boundaryRuntime.run('operator', () => true, 'context-next-task'), true)
    assert.match(boundaryInputs[0], /too late peer context/, 'the queued peer context reaches the next task')

    const nativeSendAgent = makeAgent('NativeSend')
    await until(() => nativeSendAgent.coder.code_template && nativeSendAgent.coder.code_lint_template)
    nativeSendAgent.currentTaskId = 'native-send-task'
    convoManager.initAgent(nativeSendAgent)
    convoManager.updateAgents([{ name: 'NativeSend', in_game: true }, { name: 'PeerReceiver', in_game: true }])
    // Exercise the actual generated SDK + ActionManager ownership with a one-operation fake session.
    const nativeSendRuntime = new CodexRuntime(nativeSendAgent, { makeSession: ({ execute }) => {
      let turn = 0
      return { open: async () => {}, runTurn: async () => ++turn === 1
        ? { operation: execute('await communication.sendToBot({recipient:"PeerReceiver", message:"owned send"});\nlog(bot, "ack retained");') }
        : { operation: null, messages: ['sent'] }, close: async () => {} }
    } })
    nativeSendAgent.codexRuntime = nativeSendRuntime
    const sendOutput = await nativeSendRuntime.run('operator', () => true, 'native-send-task')
    assert.equal(sendOutput, true)
    assert.equal(sentNative.length, 1)
    assert.equal(sentNative[0].event, 'chat-message')
    assert.equal(sentNative[0].recipient, 'PeerReceiver')
    assert.equal(sentNative[0].payload.nativeMessage.senderTaskId, 'native-send-task')
    assert.equal(typeof sentNative[0].payload.nativeMessage.senderActionId, 'string')
    assert.ok(sentNative[0].payload.nativeMessage.senderActionId.length > 0)
    const sendTraceFile = (await fs.readdir(path.join(root, 'bots/NativeSend/histories')))[0]
    const sendTrace = (await fs.readFile(path.join(root, 'bots/NativeSend/histories', sendTraceFile), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line))
    assert.match(sendTrace.find(event => event.type === 'operation_result').result.message, /ack retained/)

    // A stopped owner rejects the pending send; a late transport ACK cannot revive it.
    const lateAck = deferred()
    serverProxy.socket.emit = (event, recipient, payload, acknowledge) => { sentNative.push({ event, recipient, payload }); lateAck.resolve(acknowledge) }
    const cancelAgent = makeAgent('NativeCancel')
    await until(() => cancelAgent.coder.code_template && cancelAgent.coder.code_lint_template)
    cancelAgent.currentTaskId = 'cancelled-send-task'
    convoManager.initAgent(cancelAgent)
    convoManager.updateAgents([{ name: 'NativeCancel', in_game: true }, { name: 'PeerReceiver', in_game: true }])
    let cancelRuntime
    cancelRuntime = new CodexRuntime(cancelAgent, { makeSession: ({ execute }) => {
      let turn = 0
      return { open: async () => {}, runTurn: async () => ++turn === 1
        ? { operation: execute('await communication.sendToBot({recipient:"PeerReceiver", message:"cancel me"});') }
        : { operation: null, messages: ['unexpected'] }, close: async () => {} }
    } })
    cancelAgent.codexRuntime = cancelRuntime
    const cancelRun = cancelRuntime.run('operator', () => true, 'cancelled-send-task')
    const lateAcknowledge = await lateAck.promise
    cancelRuntime.cancel('user-stop')
    await cancelAgent.actions.stop('user-stop')
    assert.equal(await cancelRun, false, 'cancelled send does not complete or report the native task')
    lateAcknowledge({ accepted: true, messageId: sentNative.at(-1).payload.nativeMessage.id,
      taskId: 'cancelled-send-task', receiverTaskId: 'late-task' })
    assert.equal(cancelRuntime.nativeInbox.length, 0, 'late ACK cannot restore an invalidated inbox')

    // Normal legacy chat still uses the original anonymous chat-message shape.
    settings.chat_bot_messages = false
    convoManager.initAgent(peerAgent)
    convoManager.updateAgents([{ name: 'PeerSender', in_game: true }, { name: 'PeerReceiver', in_game: true }])
    convoManager.sendToBot('PeerReceiver', 'legacy conversation')
    assert.equal(sentNative.at(-1).payload.nativeMessage, undefined)
    assert.equal(sentNative.at(-1).payload.message, 'legacy conversation')
    Object.assign(serverProxy, savedProxy)

    // Worker admission is synchronous, busy requests do not replace ownership, and cancel binds to one exact handle.
    const workerProxyState = { socket: serverProxy.socket, managementReady: serverProxy.managementReady,
      connectionGeneration: serverProxy.connectionGeneration, serverGeneration: serverProxy.serverGeneration }
    const workerEvents = []
    serverProxy.socket = { connected: true, emit(event, payload, acknowledge) {
      workerEvents.push({ event, payload })
      acknowledge({ accepted: true })
    } }
    serverProxy.managementReady = true
    serverProxy.connectionGeneration = 21
    serverProxy.serverGeneration = 'worker-fixture-hub'
    const workerAgent = Object.create(Agent.prototype)
    Object.assign(workerAgent, { name: 'WorkerLifecycle', _shutdownStarted: false, managementPaused: false,
      _intentReservation: null, _workerTask: null, actions: { executing: false, stop: async () => ({ stopped: true }) } })
    const workerRun = deferred()
    let workerHandleMessageCalls = 0
    workerAgent.handleMessage = (_source, _message, _limit, options) => {
      workerHandleMessageCalls++
      workerAgent.currentTaskId = options.taskId
      const runtime = { terminalOutcome: null, cancel: async reason => { runtime.cancelReason = reason } }
      options.workerTask.runtime = runtime
      workerAgent.codexRuntime = runtime
      workerAgent._intentReservation = null
      return workerRun.promise
    }
    const makeWorkerHandle = taskId => ({ id: `handle-${taskId}`, taskId, requestId: `request-${taskId}`,
      bot: 'WorkerLifecycle', hubGeneration: 'worker-fixture-hub', connectionGeneration: 21 })
    const primaryHandle = makeWorkerHandle('primary')
    let acceptedWorker
    assert.equal(workerAgent.acceptWorkerTask({ handle: primaryHandle, message: 'finish one result' }, value => { acceptedWorker = value }), true)
    assert.deepEqual(acceptedWorker, { accepted: true, taskId: 'primary', handleId: 'handle-primary' })
    const competingHandle = makeWorkerHandle('competing')
    let rejectedWorker
    assert.equal(workerAgent.acceptWorkerTask({ handle: competingHandle, message: 'replace current work' }, value => { rejectedWorker = value }), false)
    assert.equal(rejectedWorker.accepted, false)
    assert.equal(rejectedWorker.admission.available, false)
    assert.equal(rejectedWorker.admission.workerTaskId, 'primary')
    assert.ok(rejectedWorker.admission.reasons.includes('worker-task'))
    assert.equal(workerAgent._workerTask.handle.id, primaryHandle.id, 'busy admission preserves the current worker handle')
    assert.equal(workerHandleMessageCalls, 0, 'accepted task begins in the queued boundary, after the immediate ACK')
    await until(() => workerHandleMessageCalls === 1)
    let staleCancel
    assert.equal(await workerAgent.cancelWorkerTask({ handle: { ...primaryHandle, taskId: 'later-task' } }, value => { staleCancel = value }), false)
    assert.equal(staleCancel.accepted, false, 'an altered old handle cannot cancel the worker')
    let acceptedCancel
    assert.equal(await workerAgent.cancelWorkerTask({ handle: primaryHandle }, value => { acceptedCancel = value }), true)
    assert.equal(acceptedCancel.status, 'stopping')
    assert.equal(workerAgent.codexRuntime.cancelReason, 'worker-cancel')
    workerAgent.codexRuntime.terminalOutcome = { status: 'cancelled', completion: 'unknown', operationSettlement: 'settled', saveSucceeded: true }
    workerRun.resolve(false)
    await until(() => workerEvents.some(event => event.event === 'worker-task-event' && event.payload.type === 'terminal'))
    assert.equal(workerEvents.filter(event => event.event === 'worker-task-event' && event.payload.type === 'terminal').length, 1)
    assert.equal(workerEvents.at(-1).payload.outcome.status, 'cancelled')
    const afterTerminalCancel = await workerAgent.cancelWorkerTask({ handle: primaryHandle })
    assert.equal(afterTerminalCancel, false, 'the Agent no longer recognizes a completed worker as current')
    assert.equal(workerAgent._workerTask, null)

    // A superseded runtime can still be cleaning up while the replacement has
    // already started an action. The old handle must never stop that action.
    const replacementRuntime = { active: true, cancel: async () => { throw new Error('replacement runtime was cancelled') } }
    const oldWorkerRuntime = { active: false, cancelCalls: 0, async cancel() { this.cancelCalls++ } }
    const oldWorker = { handle: primaryHandle, taskId: primaryHandle.taskId, requestId: primaryHandle.requestId,
      connectionGeneration: 21, hubGeneration: 'worker-fixture-hub', runtime: oldWorkerRuntime,
      terminal: false, cancelRequested: false, status: 'running' }
    let replacementActionStops = 0
    workerAgent._workerTask = oldWorker
    workerAgent.codexRuntime = replacementRuntime
    workerAgent.currentTaskId = 'replacement-task'
    workerAgent.actions.executing = true
    workerAgent.actions.currentAction = { operation: { taskId: 'replacement-task' } }
    workerAgent.actions.stop = async () => { replacementActionStops++; return { stopped: true } }
    let racedCancel
    assert.equal(await workerAgent.cancelWorkerTask({ handle: primaryHandle }, value => { racedCancel = value }), false,
      'an old handle is rejected once a replacement runtime owns the Agent')
    assert.equal(racedCancel.accepted, false)
    assert.equal(oldWorker.cancelRequested, false, 'a stale cancellation does not mutate the old task')
    assert.equal(oldWorkerRuntime.cancelCalls, 0, 'a stale cancellation does not cancel the replacement runtime')
    assert.equal(replacementActionStops, 0, 'a stale cancellation does not stop the replacement action')

    // The ordinary operator supersede path may leave its worker settlement
    // pending while a new action starts. Its old handle must not stop it.
    const oldSettlement = deferred()
    oldWorkerRuntime.cancel = async () => { oldWorkerRuntime.cancelCalls++; await oldSettlement.promise }
    workerAgent._workerTask = oldWorker
    workerAgent.codexRuntime = oldWorkerRuntime
    workerAgent.currentTaskId = oldWorker.taskId
    workerAgent.actions.currentAction = { operation: { taskId: oldWorker.taskId } }
    assert.equal(workerAgent._markWorkerTaskStopping('superseded-by-operator-intent'), true)
    assert.equal(oldWorker.cancelRequested, true, 'operator supersede marks the old worker as stopping')
    assert.equal(oldWorkerRuntime.cancelCalls, 1, 'the old runtime is still in cleanup when replacement starts')
    workerAgent.codexRuntime = replacementRuntime
    workerAgent.currentTaskId = 'replacement-task'
    workerAgent.actions.currentAction = { operation: { taskId: 'replacement-task' } }
    let supersededCancel
    assert.equal(await workerAgent.cancelWorkerTask({ handle: primaryHandle }, value => { supersededCancel = value }), false,
      'a superseded worker with pending settlement cannot stop the new operator task')
    assert.equal(supersededCancel.accepted, false)
    assert.equal(replacementActionStops, 0, 'pending old settlement never stops a newer action')
    oldSettlement.resolve()
    Object.assign(serverProxy, workerProxyState)

    assert.equal(agent.bot.output, settledOutput, 'no late output mutates state after action settlement')
    const bad = await agent.actions.runAction('lint', () => agent.coder.executeCode('await skills.nonexistent(bot);'), { timeout: 0 })
    assert.equal(bad.success, false)
    assert.match(bad.message, /functions do not exist/)
    const partial = await agent.actions.runAction('partial', () => agent.coder.executeCode('log(bot, "kept mutation");\nawait Promise.resolve();\nthrow new Error("boom");'), { timeout: 0 })
    assert.match(partial.message, /kept mutation[\s\S]*boom/)
    const stopped = deferred()
    agent.interrupt = () => stopped.resolve()
    const stopping = agent.actions.runAction('action:codex-code', async () => { agent.bot.output = 'x'.repeat(4232); await stopped.promise }, { timeout: 1, outputLimit: 16000 })
    await delay(20)
    await agent.actions.stop('superseded')
    const stoppedAction = await stopping
    assert.equal(stoppedAction.reason, 'superseded')
    assert.ok(stoppedAction.message.includes('x'.repeat(4232)), '4232-character result is retained')
    assert.equal(agent.actions.executing, false)
    // A native task suppresses the old recovery actor and NPC idle during inference.
    agent.codexRuntime = { active: true }
    assert.equal(agent.isIdle(), false)
    assert.equal(agent.onRecoveryResult({ reason: 'timeout' }), false)
    agent.codexRuntime = null

    // Real transport + owned helper, disposable fake app-server. No model/network.
    const binary = path.join(root, 'fake-codex')
    await fs.writeFile(binary, `#!${node}\nimport {createInterface} from 'node:readline';\nimport {existsSync,writeFileSync,readFileSync} from 'node:fs';\nimport path from 'node:path';\nif(!process.argv.includes('agents.enabled=false')||!process.argv.includes('cli_auth_credentials_store=\"file\"')||!process.argv.includes('model_auto_compact_token_limit=180000'))throw Error('missing bot isolation or proactive auto-compaction settings');\nif(!process.argv.includes('web_search=\"disabled\"')||process.argv.some(arg=>arg.startsWith('tools.web_search')))throw Error('standard web search must stay disabled; the wiki SDK pins articles to the server version');\nif(existsSync(path.join(process.env.CODEX_HOME,'AGENTS.md')))throw Error('global instructions leaked');\nwriteFileSync(path.join(process.env.CODEX_HOME,'auth.json'),'fixture refreshed auth');\nlet turn=0; const out=m=>process.stdout.write(JSON.stringify(m)+'\\n');\ncreateInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);\nif(m.method==='initialize')out({id:m.id,result:{}});\nif(m.method==='thread/start'){writeFileSync(path.join(process.env.CODEX_HOME,'sessions','fixture-thread'),'t');out({id:m.id,result:{model:m.params.model,reasoningEffort:'medium',thread:{id:'t'}}});}\nif(m.method==='turn/start'){turn++;out({id:m.id,result:{turn:{id:'u'+turn}}});if(turn===1){out({method:'item/started',params:{item:{id:'wiki-1',type:'webSearch',query:'farmland'}}});out({method:'item/completed',params:{item:{id:'wiki-1',type:'webSearch',action:{type:'search',query:'farmland'}}}});}if(turn===1)out({id:900,method:'item/tool/call',params:{threadId:'t',turnId:'u1',tool:'minecraft_execute',arguments:{code:'log(bot, "from tool");\\nawait Promise.resolve();'}}});else {out({method:'item/completed',params:{item:{type:'agentMessage',text:'verified'}}});out({method:'turn/completed',params:{turn:{id:'u'+turn,status:'completed'}}});}}\nif(m.method==='thread/resume'){if(readFileSync(path.join(process.env.CODEX_HOME,'sessions','fixture-thread'),'utf8')!==m.params.threadId)throw Error('durable thread lost');out({id:m.id,result:{model:m.params.model,reasoningEffort:'medium',thread:{id:m.params.threadId}}});}\nif(m.id===900&&!m.method){if(!m.result?.contentItems?.[0]?.text)throw Error('missing completed tool result');out({method:'item/completed',params:{item:{type:'agentMessage',text:'checking state',phase:'commentary'}}});out({method:'item/completed',params:{item:{type:'agentMessage',text:'verified',phase:'final_answer'}}});out({method:'turn/completed',params:{turn:{id:'u1',status:'completed'}}});}\nif(m.method==='turn/interrupt')throw Error('unexpected model interruption');\n});`)
    await fs.chmod(binary, 0o700)
    process.env.MINDCRAFT_CODEX_BIN = binary
    const events = [], gate = deferred()
    let calls = 0
    const session = new CodexSession({ model: 'gpt-6-luna', ...sdkFixture, record: (type, detail) => events.push({ type, detail }), execute: async () => { calls++; return gate.promise } })
    const nativeRequest = session.request.bind(session)
    let threadParams
    session.request = (method, params) => { if (method === 'thread/start') threadParams = params; return nativeRequest(method, params) }
    try {
      await session.open(new AbortController().signal)
      assert.equal(Object.hasOwn(threadParams, 'baseInstructions'), false)
      assert.equal(Object.hasOwn(threadParams, 'environments'), false, 'default workspace access enables native bot AGENTS discovery')
      assert.deepEqual(threadParams.selectedCapabilityRoots, [], 'unrelated capabilities remain unselected')
      assert.notEqual(session.codexHome, sourceHome)
      for (const name of ['auth.json', 'config.toml']) {
        assert.equal(await fs.readlink(path.join(session.codexHome, name)), path.join(sourceHome, name))
      }
      assert.equal(await fs.readlink(path.join(session.codexHome, 'sessions')),
        path.join(sourceHome, 'mindcraft-sessions'))
      await assert.rejects(fs.access(path.join(session.codexHome, 'AGENTS.md')), { code: 'ENOENT' })
      assert.equal(await fs.readFile(path.join(sourceHome, 'auth.json'), 'utf8'), 'fixture refreshed auth', 'refresh writes through the existing auth backend')
      const loadedInstructions = await fs.readFile(path.join(session.cwd, 'AGENTS.md'), 'utf8')
      assert.equal(loadedInstructions, (await fs.readFile(path.join(root, 'src/process/codex/AGENTS.md'), 'utf8')) + '\n' + sdkFixture.catalog + '\n')
      assert.match(loadedInstructions, /次の操作が分かる作業は、一度の `minecraft_execute` に条件分岐や終了条件のある有限ループでまとめる/)
      assert.equal(loadedInstructions.split('AVAILABLE MINECRAFT SDK METHODS (names only):').length - 1, 1)
      assert.doesNotMatch(loadedInstructions, /DOCUMENTATION_ONLY_MARKER/)
      assert.deepEqual(threadParams.dynamicTools[1], sdkFixture.tools[0])
      let finished = false
      const running = session.runTurn('do work').finally(() => { finished = true })
      await until(() => calls === 1)
      await delay(100)
      assert.equal(finished, false, 'turn waits for the actual operation result')
      assert.equal(events.some(event => event.type === 'turn_completed'), false)
      gate.resolve({ success: true, value: 42 })
      const first = await running
      assert.deepEqual(first.messages, ['verified'], 'commentary cannot become a terminal response')
      assert.equal(events.at(-1).detail.status, 'completed')
      assert.equal(calls, 1, 'the settled operation is never replayed')
      assert.deepEqual(events.filter(event => event.type === 'web_search').map(event => event.detail.phase), ['started', 'completed'])
      assert.deepEqual(events.find(event => event.type === 'web_search' && event.detail.phase === 'completed').detail.action, { type: 'search', query: 'farmland' })
      for (const type of ['commandExecution', 'fileChange', 'mcpToolCall']) {
        await assert.rejects(session.receive({ method: 'item/started', params: { item: { type } } }), /Unexpected non-Minecraft tool/)
      }
    } finally { await session.close() }
    await assert.rejects(fs.access(session.cwd), { code: 'ENOENT' })
    assert.equal(await fs.readFile(path.join(sourceHome, 'AGENTS.md'), 'utf8'), 'GLOBAL_DEVELOPMENT_MARKER')

    // Session close must reap the helper without joining a tool call whose
    // underlying Minecraft operation has not settled. The action stop path
    // remains the owner of that operation and decides whether shutdown is needed.
    const closeGate = deferred(), closeStarted = deferred()
    let closeWorkSettled = false
    const closingSession = new CodexSession({ model: 'gpt-6-luna', ...sdkFixture,
      execute: async () => { closeStarted.resolve(); try { return await closeGate.promise } finally { closeWorkSettled = true } } })
    try {
      await closingSession.open(new AbortController().signal)
      const turn = closingSession.runTurn('leave pending work').catch(() => null)
      await closeStarted.promise
      await closingSession.close()
      assert.equal(closingSession.closed, true, 'close completes after the owned helper exits')
      assert.equal(closeWorkSettled, false, 'session close does not pretend pending game work settled')
      closeGate.resolve({ success: false, operationSettlement: 'pending' })
      await closingSession.toolWork
      assert.equal(closeWorkSettled, true)
      await turn
    } finally {
      closeGate.resolve({ success: false, operationSettlement: 'pending' })
      await closingSession.close()
    }

    const lifecycleWorker = path.join(root, 'stop-lifecycle-worker.mjs')
    const lifecycleTrace = path.join(root, 'stop-lifecycle.trace')
    const proxyStub = path.join(root, 'lifecycle-proxy.mjs')
    await fs.writeFile(proxyStub, 'export const serverProxy = { async connect() {}, setAgent() {} }\n')
    let lifecycleSource = await fs.readFile(path.join(repo, 'src/process/init_agent.js'), 'utf8')
    lifecycleSource = lifecycleSource
      .replace("import { Agent } from '../agent/agent.js';", `import { Agent } from './src/agent/agent.js';
import { EventEmitter } from 'node:events';
import { appendFileSync } from 'node:fs';
import { ActionManager } from './src/agent/action_manager.js';
import { CodexSession } from './src/process/codex_session.js';
const realTimeout = setTimeout;
globalThis.setTimeout = (callback, ms, ...args) => realTimeout(callback, ms === 10000 ? 80 : ms === 2800 ? 100 : ms, ...args);
const recordLifecycle = value => appendFileSync(process.env.LIFECYCLE_TRACE, value + '\\n');
Agent.prototype.start = async function() {
  this.bot = Object.assign(new EventEmitter(), { output: '', interrupt_code: false, end() { recordLifecycle('bot-ended') } });
  this.history = { beginShutdown() {}, async saveShutdownRecord(reason, outcome) {
    recordLifecycle(JSON.stringify({ type: 'shutdown-record', reason, ...outcome }));
    return { saved: true };
  } };
  this.self_prompter = { stopForRecovery() {} };
  this.actions = new ActionManager(this);
  this.requestInterrupt = () => { this.bot.interrupt_code = true };
  let started;
  const operationStarted = new Promise(resolve => { started = resolve });
  const neverSettles = new Promise(() => {});
  const session = new CodexSession({ model: 'gpt-6-luna', execute: async () => { recordLifecycle('tool-started'); started(); return neverSettles } });
  await session.open(new AbortController().signal);
  this.codexRuntime = { cancel: () => session.close() };
  session.runTurn('fixture task').catch(() => null);
  await operationStarted;
  void this.actions.runAction('action:codex-code', () => neverSettles, { timeout: 0 });
  recordLifecycle('action-started');
  realTimeout(() => void this.actions.stop('superseded'), 20);
  await new Promise(() => {});
};`)
      .replace("import { serverProxy } from '../agent/mindserver_proxy.js';", "import { serverProxy } from './lifecycle-proxy.mjs';")
    await fs.writeFile(lifecycleWorker, lifecycleSource)
    const lifecycleChild = spawn(node, [lifecycleWorker, '-n', 'Fixture', '-p', '1', '-l', 'false', '-c', '0'], { cwd: root, stdio: 'ignore', env: {
      ...process.env, CODEX_HOME: sourceHome, MINDCRAFT_CODEX_BIN: binary,
      MINDCRAFT_CODEX_SESSIONS_DIR: path.join(root, 'lifecycle-sessions'), LIFECYCLE_TRACE: lifecycleTrace,
    } })
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        lifecycleChild.kill('SIGKILL')
        reject(new Error('uncooperative action shutdown fixture did not exit'))
      }, 15000)  // a hang guard only; 3s was exceeded by a passing child under load 9.5 (apply during qa runs)
      lifecycleChild.once('error', error => { clearTimeout(timer); reject(error) })
      lifecycleChild.once('close', (code, signal) => {
        clearTimeout(timer)
        if (code === 1 && !signal) resolve()
        else reject(new Error(`uncooperative action fixture exited with code=${code}, signal=${signal}`))
      })
    })
    const lifecycleEvents = (await fs.readFile(lifecycleTrace, 'utf8')).trim().split('\n')
    assert.ok(lifecycleEvents.includes('tool-started'), 'the fixture-owned helper delivered an actual pending tool call')
    assert.ok(lifecycleEvents.includes('action-started'), 'the actual ActionManager owns the pending game operation')
    assert.ok(lifecycleEvents.includes('bot-ended'), 'Agent.shutdown reached Minecraft connection teardown')
    assert.ok(lifecycleEvents.some(line => line.includes('"stopped":false') && line.includes('"reason":"stop-failed"')),
      'init_agent exits after Agent.shutdown records the still-pending operation as failed')

    const botInstructions = path.join(root, 'src/process/codex/AGENTS.md')
    const originalInstructions = await fs.readFile(botInstructions, 'utf8')
    const refreshedInstructions = originalInstructions + '\nBOT_INSTRUCTIONS_UPDATED_ON_RESUME\n'
    await fs.writeFile(botInstructions, refreshedInstructions)
    const resumedSession = new CodexSession({ model: 'gpt-6-luna', ...sdkFixture, threadId: session.threadId, execute: async () => ({ success: true }) })
    try {
      await resumedSession.open()
      assert.notEqual(resumedSession.codexHome, session.codexHome, 'resume has a fresh isolated home')
      assert.equal(await fs.readFile(path.join(resumedSession.cwd, 'AGENTS.md'), 'utf8'), refreshedInstructions + '\n' + sdkFixture.catalog + '\n', 'catalog is restored on resume without embedding full documentation')
      assert.equal(resumedSession.resumed, true, 'saved thread survives removal of the earlier private home')
    } finally { await resumedSession.close(); await fs.writeFile(botInstructions, originalInstructions) }
    // A failed result preparation must close admission before another queued operation can start.
    let queuedExecutions = 0
    const queued = new CodexSession({ model: 'fixture', execute: async () => { queuedExecutions++; return { success: true } },
      prepareResult: async () => { throw Error('result preparation failed') } })
    queued.threadId = 'queued-thread'
    queued.turn = { reject() {} }
    const toolCall = id => ({ id, method: 'item/tool/call', params: { threadId: queued.threadId,
      turnId: 'queued-turn', tool: 'minecraft_execute', arguments: { code: 'await Promise.resolve();' } } })
    await Promise.all([queued.receive(toolCall(1)), queued.receive(toolCall(2))])
    assert.equal(queuedExecutions, 1)
    assert.match(queued.failure.message, /result preparation failed/)
    queued.turn = null
    await queued.close()
    // A goal owns automatic turns until a terminal goal and its turn settle.
    let continuations = 0
    const goalEvents = [], goalReplies = []
    const goalSession = new CodexSession({ model: 'fixture',
      execute: async () => ({ success: true, observedCounter: 2 }),
      record: (type, detail) => goalEvents.push({ type, detail }),
      onContinuation: () => { continuations++ } })
    goalSession.threadId = 'goal-thread'
    goalSession.send = message => goalReplies.push(message)
    goalSession.request = async (method, params) => {
      if (method === 'thread/goal/set') {
        assert.equal(params.status, 'active')
        assert.equal(params.origin, 'user')
        return { goal: { status: 'active', objective: params.objective } }
      }
      assert.equal(method, 'turn/start')
      queueMicrotask(async () => {
        const notify = (method, params) => goalSession.receive({ method, params: { threadId: 'goal-thread', ...params } })
        await notify('turn/started', { turn: { id: 'goal-1' } })
        await notify('item/completed', { item: { type: 'agentMessage', text: 'まだ未達', phase: 'final_answer' } })
        await notify('turn/completed', { turn: { id: 'goal-1', status: 'completed' } })
        assert.ok(goalSession.turn, 'an active goal keeps the same waiter')
        await notify('turn/started', { turn: { id: 'goal-2' } })
        await goalSession.receive({ id: 901, method: 'item/tool/call', params: {
          threadId: 'goal-thread', turnId: 'goal-2', tool: 'minecraft_execute', arguments: { code: 'await Promise.resolve();' } } })
        await notify('thread/goal/updated', { goal: { status: 'complete' } })
        await notify('item/completed', { item: { type: 'agentMessage', text: '観測して完了', phase: 'final_answer' } })
        await notify('turn/completed', { turn: { id: 'goal-2', status: 'completed' } })
      })
      return {}
    }
    const goalResult = await goalSession.runTurn('simulated task', { goalObjective: 'counter = 2' })
    assert.deepEqual(goalResult.messages, ['観測して完了'])
    assert.equal(goalResult.goal.status, 'complete')
    assert.equal(continuations, 1)
    assert.equal(goalReplies.length, 1)
    assert.equal(goalEvents.filter(event => event.type === 'goal_continuation').length, 1)
    await goalSession.close()
    // `blocked` before the third goal turn is returned to active (qa runs, 2026-11-21).
    const blockedEvents = [], blockedSets = []
    const blockedGoal = new CodexSession({ model: 'fixture', record: (type, detail) => blockedEvents.push({ type, detail }),
      onContinuation: () => {} })
    blockedGoal.threadId = 'blocked-thread'
    blockedGoal.request = async (method, params) => {
      if (method === 'thread/goal/set') { blockedSets.push(params.status); return { goal: { status: 'active', objective: params.objective } } }
      assert.equal(method, 'turn/start')
      queueMicrotask(async () => {
        const notify = (method, params) => blockedGoal.receive({ method, params: { threadId: 'blocked-thread', ...params } })
        await notify('turn/started', { turn: { id: 'b-1' } })
        await notify('thread/goal/updated', { goal: { status: 'blocked', objective: 'logs = 4' } })
        await notify('turn/completed', { turn: { id: 'b-1', status: 'completed' } })
        assert.ok(blockedGoal.turn, 'an early blocked goal keeps the task running')
        await notify('turn/started', { turn: { id: 'b-2' } })
        await notify('thread/goal/updated', { goal: { status: 'complete', objective: 'logs = 4' } })
        await notify('item/completed', { item: { type: 'agentMessage', text: '4個集めた', phase: 'final_answer' } })
        await notify('turn/completed', { turn: { id: 'b-2', status: 'completed' } })
      })
      return {}
    }
    const blockedResult = await blockedGoal.runTurn('task', { goalObjective: 'logs = 4' })
    assert.equal(blockedResult.goal.status, 'complete')
    assert.deepEqual(blockedSets, ['active', 'active'], 'the goal is set active at start and again after the early block')
    assert.equal(blockedEvents.filter(event => event.type === 'goal_block_rejected').length, 1)
    // A failed critical trace write for a response rejects the request instead of leaving it unresolved.
    const traceFailing = new CodexSession({ model: 'fixture', record: type => {
      if (type === 'codex_response_received') throw new Error('diagnostics quota lock is busy') } })
    traceFailing.send = () => {}
    const unanswered = traceFailing.request('thread/read', {})
    const [requestId] = traceFailing.pending.keys()
    await assert.rejects(traceFailing.receive({ id: requestId, result: {} }), /quota lock is busy/)
    const unresolved = new Promise((_, reject) => setTimeout(() => reject(new Error('request left unresolved')), 1000))
    await assert.rejects(Promise.race([unanswered, unresolved]), /quota lock is busy/, 'the awaiting caller sees the trace failure')
    await blockedGoal.close()
    // Completing a verified goal before the final message needs no automatic turn.
    const sameTurnEvents = []
    const sameTurnGoal = new CodexSession({ model: 'fixture',
      record: type => sameTurnEvents.push(type),
      onContinuation: () => { throw Error('completed goal must not need a continuation') } })
    sameTurnGoal.threadId = 'same-turn-thread'
    sameTurnGoal.request = async method => {
      if (method === 'thread/goal/set') return { goal: { status: 'active' } }
      assert.equal(method, 'turn/start')
      queueMicrotask(async () => {
        const notify = (method, params) => sameTurnGoal.receive({ method, params: { threadId: sameTurnGoal.threadId, ...params } })
        await notify('turn/started', { turn: { id: 'verified-turn' } })
        await notify('thread/goal/updated', { goal: { status: 'complete' } })
        await notify('item/completed', { item: { type: 'agentMessage', text: '昼間です', phase: 'final_answer' } })
        await notify('turn/completed', { turn: { id: 'verified-turn', status: 'completed' } })
      })
      return {}
    }
    const sameTurnResult = await sameTurnGoal.runTurn('timeOfDay = 6000', { goalObjective: '今の時間帯は？' })
    assert.deepEqual(sameTurnResult.messages, ['昼間です'])
    assert.equal(sameTurnResult.goal.status, 'complete')
    assert.ok(sameTurnEvents.indexOf('goal_updated') < sameTurnEvents.indexOf('model_message'))
    assert.equal(sameTurnEvents.includes('goal_continuation'), false)
    await sameTurnGoal.close()
    // Fast completion and controller resume exactly once on the same thread.
    const native = new CodexRuntime(agent)
    agent.codexRuntime = native
    assert.equal(await native.run('operator', () => true), true)
    assert.equal(routed.at(-1), 'verified')
    assert.equal(native.active, false)
    const mainAgent = makeAgent('MainPath')
    await until(() => mainAgent.coder.code_template && mainAgent.coder.code_lint_template)
    let acknowledgement
    assert.equal(await mainAgent.handleMessage('operator', 'do the fixture task', null,
      { taskId: 'eval-task-1', onAccepted: value => { acknowledgement = value } }), true)
    assert.ok(mainAgent.codexRuntime, 'actual Agent.handleMessage uses the native runtime')
    assert.equal(mainAgent.history.invalidations, 1, 'new accepted task invalidates any earlier summary epoch')
    assert.deepEqual(acknowledgement, { accepted: true, taskId: 'eval-task-1' })
    assert.equal(mainAgent.codexRuntime.taskId, 'eval-task-1')
    const traceFiles = await fs.readdir(path.join(root, 'bots/MainPath/histories'))
    const taskEvents = (await fs.readFile(path.join(root, 'bots/MainPath/histories', traceFiles[0]), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line))
    assert.equal(taskEvents.filter(event => event.type === 'task_accepted').length, 1)
    assert.equal(taskEvents.filter(event => event.type === 'finished').length, 1)
    assert.equal(taskEvents.filter(event => event.type === 'response_checkpoint').length, 1)
    assert.equal(taskEvents.filter(event => event.type === 'response_reported').length, 1)
    assert.ok(Date.parse(taskEvents.find(event => event.type === 'response_checkpoint').generatedAt)
      <= Date.parse(taskEvents.find(event => event.type === 'response_reported').reportedAt),
      'model generation checkpoint and actual report time remain separate events')
    assert.ok(taskEvents.every(event => event.taskId === 'eval-task-1'), 'accepted task ID reaches every task event')
    let replayAck
    const invalidationsBeforeReplay = mainAgent.history.invalidations
    const intentEpochBeforeReplay = mainAgent.actions.intentEpoch
    assert.equal(await mainAgent.handleMessage('operator', 'must not replay', null,
      { taskId: 'eval-task-1', onAccepted: value => { replayAck = value } }), false,
      'a completed operator task ID is rejected instead of starting a new native task')
    assert.equal(replayAck.accepted, false)
    assert.equal(mainAgent.history.invalidations, invalidationsBeforeReplay, 'stale duplicate does not cancel or invalidate the current turn')
    assert.equal(mainAgent.actions.intentEpoch, intentEpochBeforeReplay, 'stale duplicate does not begin a second user intent')
    assert.equal((await fs.readdir(path.join(root, 'bots/MainPath/histories'))).length, traceFiles.length,
      'stale duplicate does not create a second task trace or terminal')

    const dedupeAgent = Object.create(Agent.prototype)
    dedupeAgent._messageGeneration = 0
    let admissionGate = deferred()
    let admissionRuns = 0
    dedupeAgent._handleMessageInternal = async (_source, _message, _limit, options) => {
      admissionRuns++
      dedupeAgent.currentTaskId = options.taskId
      dedupeAgent.codexRuntime = { active: true }
      options.onAccepted({ accepted: true, taskId: options.taskId })
      await admissionGate.promise
      return true
    }
    const acceptedAcks = []
    const firstDispatch = dedupeAgent.handleMessage('operator', 'one task', null,
      { taskId: 'active-dispatch', onAccepted: value => acceptedAcks.push(value) })
    await until(() => acceptedAcks.length === 1)
    assert.equal(await dedupeAgent.handleMessage('operator', 'duplicate', null,
      { taskId: 'active-dispatch', onAccepted: value => acceptedAcks.push(value) }), true,
      'resending the active task ID receives idempotent acceptance')
    assert.equal(admissionRuns, 1, 'same active task ID is never executed twice')
    assert.equal(acceptedAcks[1].duplicate, true)
    admissionGate.resolve()
    await firstDispatch
    dedupeAgent.codexRuntime.active = false
    assert.equal(await dedupeAgent.handleMessage('operator', 'old replay', null, { taskId: 'active-dispatch' }), false,
      'the same ID cannot restart after its accepted task has ended')
    const cappedAdmissionAgent = Object.create(Agent.prototype)
    cappedAdmissionAgent.currentTaskId = 'retained-old-id'
    cappedAdmissionAgent.codexRuntime = { active: true }
    cappedAdmissionAgent._externalTaskAdmissions = new Map(Array.from({ length: 256 }, (_, index) => [
      index === 0 ? 'retained-old-id' : `accepted-${index}`, { status: 'accepted', settled: Promise.resolve() }
    ]))
    assert.equal(await cappedAdmissionAgent.handleMessage('operator', 'old ID retry', null, { taskId: 'retained-old-id' }), true,
      'the bounded admission cache retains old IDs rather than evicting replay protection')
    let capacityAck
    assert.equal(await cappedAdmissionAgent.handleMessage('operator', 'new task at cap', null,
      { taskId: 'new-at-cap', onAccepted: value => { capacityAck = value } }), false)
    assert.equal(capacityAck.accepted, false, 'capacity exhaustion rejects new task IDs explicitly')

    const blockedReplacementAgent = makeAgent('BlockedReplacement')
    let releaseOldAction
    const oldActionGate = new Promise(resolve => { releaseOldAction = resolve })
    let cleanKills = 0
    blockedReplacementAgent.cleanKill = () => { cleanKills++ }
    blockedReplacementAgent.codexRuntime = { active: true, async cancel() {} }
    const oldAction = blockedReplacementAgent.actions.runAction('unresponsive-old-action', () => oldActionGate, { timeout: 0 })
    await until(() => blockedReplacementAgent.actions.executing)
    let rejectedReplacement
    const replacementTask = blockedReplacementAgent.handleMessage('operator', 'replacement request', null,
      { taskId: 'replacement-while-pending', onAccepted: value => { rejectedReplacement = value } })
    assert.equal(await replacementTask, false, 'a replacement is rejected while the previous operation remains unsettled')
    assert.equal(rejectedReplacement.accepted, false)
    assert.equal(rejectedReplacement.taskId, 'replacement-while-pending')
    assert.match(rejectedReplacement.error, /previous Minecraft action did not settle/)
    assert.match(rejectedReplacement.error, /will not be started later/)
    assert.equal(blockedReplacementAgent.actions.executing, true, 'rejection does not pretend the old operation stopped')
    releaseOldAction()
    await oldAction
    assert.equal(blockedReplacementAgent.actions.executing, false, 'the original action can still settle cooperatively')
    assert.equal(cleanKills, 0, 'cooperative settlement does not cause a reconnect or process kill')
    let duplicateReplacement
    assert.equal(await blockedReplacementAgent.handleMessage('operator', 'retry rejected request', null,
      { taskId: 'replacement-while-pending', onAccepted: value => { duplicateReplacement = value } }), false)
    assert.equal(duplicateReplacement.accepted, false, 'settlement later does not run a task ID already rejected')
    assert.match(duplicateReplacement.error, /already accepted or rejected/)

    const cooperativeReplacementAgent = makeAgent('CooperativeReplacement')
    await until(() => cooperativeReplacementAgent.coder.code_template && cooperativeReplacementAgent.coder.code_lint_template)
    let releaseCooperativeAction
    const cooperativeActionGate = new Promise(resolve => { releaseCooperativeAction = resolve })
    let cooperativeCleanKills = 0
    cooperativeReplacementAgent.cleanKill = () => { cooperativeCleanKills++ }
    cooperativeReplacementAgent.codexRuntime = { active: true, async cancel() { this.active = false; releaseCooperativeAction() } }
    const cooperativeOldAction = cooperativeReplacementAgent.actions.runAction('cooperative-old-action', () => cooperativeActionGate, { timeout: 0 })
    await until(() => cooperativeReplacementAgent.actions.executing)
    let acceptedReplacement
    assert.equal(await cooperativeReplacementAgent.handleMessage('operator', 'cooperative replacement', null,
      { taskId: 'cooperative-replacement', onAccepted: value => { acceptedReplacement = value } }), true)
    assert.deepEqual(acceptedReplacement, { accepted: true, taskId: 'cooperative-replacement' },
      'a quickly settled prior action does not turn ordinary replacement into rejection')
    assert.equal((await cooperativeOldAction).success, true)
    assert.equal(cooperativeCleanKills, 0, 'normal cooperative replacement does not restart the agent')

    // A new operator task is accepted promptly, but its action waits for an
    // already-running self-preservation reflex instead of cancelling egress.
    const waterAgent = makeAgent('WaterReflexAdmission')
    const waterGate = deferred(), waterOrder = []
    waterAgent.codexRuntime = { active: false, async cancel() {}, async run() {
      this.active = true
      const result = await waterAgent.actions.runAction('action:codex-code', async () => waterOrder.push('task'), { timeout: 0 })
      this.active = false
      return result.success
    } }
    const waterEscape = waterAgent.actions.runAction('mode:self_preservation', async () => {
      await waterGate.promise
      waterOrder.push('escape')
    }, { timeout: 0, reflex: true })
    await until(() => waterAgent.actions.currentActionLabel === 'mode:self_preservation')
    const waterContext = waterAgent.actions.getCancellationContext()
    let waterAck
    const waterTask = waterAgent.handleMessage('operator', 'go after the escape', null,
      { taskId: 'water-reflex-task', onAccepted: value => { waterAck = value } })
    await until(() => waterAck)
    assert.deepEqual(waterAck, { accepted: true, taskId: 'water-reflex-task' })
    assert.equal(waterContext.signal.aborted, false)
    assert.deepEqual(waterOrder, [])
    waterGate.resolve()
    assert.equal((await waterEscape).success, true)
    assert.equal(await waterTask, true)
    assert.deepEqual(waterOrder, ['escape', 'task'])

    const retreatAgent = makeAgent('RetreatAdmission')
    retreatAgent.codexRuntime = { active: false, async cancel() {}, async run() { return true } }
    const retreat = retreatAgent.actions.runAction('mode:cowardice', async () => {
      await new Promise(resolve => retreatAgent.actions.getCancellationContext().signal.addEventListener('abort', resolve))
    }, { timeout: 0, reflex: true })
    await until(() => retreatAgent.actions.currentActionLabel === 'mode:cowardice')
    assert.equal(await retreatAgent.handleMessage('operator', 'replace retreat', null, { taskId: 'retreat-task' }), true)
    assert.equal((await retreat).reason, 'superseded', 'operator still replaces cowardice')

    const saveFailureAgent = makeAgent('SaveFailure')
    await until(() => saveFailureAgent.coder.code_template && saveFailureAgent.coder.code_lint_template)
    saveFailureAgent.history.save = async () => { throw new Error('fixture save failure') }
    const saveFailureRuntime = new CodexRuntime(saveFailureAgent, { makeSession: () => ({
      open: async () => {}, runTurn: async () => ({ operation: null, messages: ['I completed the request.'] }), close: async () => {}
    }) })
    saveFailureAgent.codexRuntime = saveFailureRuntime
    assert.equal(await saveFailureRuntime.run('operator', () => true, 'save-failure-task'), false)
    const saveFailureFiles = await fs.readdir(path.join(root, 'bots/SaveFailure/histories'))
    const saveFailureEvents = (await fs.readFile(path.join(root, 'bots/SaveFailure/histories', saveFailureFiles[0]), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line))
    const saveFailureTerminals = saveFailureEvents.filter(event => event.type === 'finished')
    assert.equal(saveFailureTerminals.length, 1, 'save failure still emits one terminal event')
    assert.equal(saveFailureTerminals[0].completion, 'reported')
    assert.equal(saveFailureTerminals[0].saveSucceeded, false)
    assert.equal(saveFailureTerminals[0].diagnosticSaveSucceeded, false, 'diagnostic checkpoint failure is separately reported')
    assert.equal(saveFailureTerminals[0].response, 'I completed the request.')
    assert.ok(Number.isFinite(Date.parse(saveFailureTerminals[0].reportedAt)), 'response route time is preserved independently of save failure')
    assert.equal(saveFailureEvents.filter(event => event.type === 'response_checkpoint').length, 1)
    assert.equal(saveFailureEvents.filter(event => event.type === 'history_checkpoint_error').length, 1)
    assert.equal(saveFailureEvents.filter(event => event.type === 'response_reported').length, 1,
      'history I/O failure does not relabel a successfully routed response as unreported')

    const brokenTracePath = path.join(root, 'trace-write-failure-directory')
    await fs.mkdir(brokenTracePath)
    const traceFailureAgent = makeAgent('TraceWriteFailure')
    await until(() => traceFailureAgent.coder.code_template && traceFailureAgent.coder.code_lint_template)
    const traceFailureRuntime = new CodexRuntime(traceFailureAgent, { traceFilePath: brokenTracePath, makeSession: () => ({
      open: async () => {}, runTurn: async () => ({ operation: null, messages: ['The trace writer is unavailable.'] }), close: async () => {}
    }) })
    traceFailureAgent.codexRuntime = traceFailureRuntime
    assert.equal(await traceFailureRuntime.run('operator', () => true, 'trace-write-failure-task'), true,
      'JSONL checkpoint or terminal I/O failure does not block an otherwise accepted response')
    assert.deepEqual(routed.filter(message => message === 'The trace writer is unavailable.'), ['The trace writer is unavailable.'],
      'response routing is preserved when trace writes fail')
    assert.equal(traceFailureRuntime.terminalOutcome.completion, 'reported')
    assert.equal(traceFailureRuntime.terminalOutcome.saveSucceeded, true, 'memory checkpoint result remains distinct from task trace failure')
    assert.equal(traceFailureRuntime.terminalOutcome.terminalWritten, false, 'failed terminal append is not reported as persisted')
    assert.equal(traceFailureRuntime.terminalOutcome.traceSaveSucceeded, false)
    assert.ok(traceFailureRuntime.terminalOutcome.traceWriteFailures.some(failure => failure.type === 'response_checkpoint'))
    assert.ok(traceFailureRuntime.terminalOutcome.traceWriteFailures.some(failure => failure.type === 'finished'))

    settings.max_messages = 5
    const summaryPendingAgent = makeAgent('SummaryPending')
    let summaryCalls = 0
    summaryPendingAgent.prompter.promptMemSaving = async () => { summaryCalls++; throw Error('native summary model must not run') }
    summaryPendingAgent.history = new History(summaryPendingAgent)
    summaryPendingAgent.history.max_messages = 4
    for (let index = 1; index <= 4; index++) await summaryPendingAgent.history.add('SummaryPending', `older turn ${index}`)
    const summaryPendingRuntime = new CodexRuntime(summaryPendingAgent, { makeSession: () => ({
      open: async () => {}, runTurn: async () => ({ messages: ['The answer is checkpointed and reported.'] }), close: async () => {}
    }) })
    summaryPendingAgent.codexRuntime = summaryPendingRuntime
    let finishRoute
    summaryPendingAgent.routeResponse = async () => new Promise(resolve => { finishRoute = resolve })
    const summaryRun = summaryPendingRuntime.run('operator', () => true, 'summary-pending-task')
    await until(() => typeof finishRoute === 'function')
    const summaryPendingFiles = await fs.readdir(path.join(root, 'bots/SummaryPending/histories'))
    const summaryTracePath = path.join(root, 'bots/SummaryPending/histories', summaryPendingFiles.find(file => file.startsWith('codex-')))
    const beforeRouteEvents = (await fs.readFile(summaryTracePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(beforeRouteEvents.filter(event => event.type === 'response_checkpoint').length, 1)
    assert.equal(beforeRouteEvents.some(event => ['response_reported', 'finished'].includes(event.type)), false)
    finishRoute()
    assert.equal(await summaryRun, true)
    const summaryPendingMemory = JSON.parse(await fs.readFile(path.join(root, 'bots/SummaryPending/memory.json'), 'utf8'))
    assert.equal(summaryPendingMemory.turns.length, 4, 'native UI history is bounded without another model')
    assert.match(summaryPendingMemory.turns.at(-1).content, /The answer is checkpointed/)
    assert.equal(summaryCalls, 0, 'Codex owns native compaction, not promptMemSaving')

    // Old shutdown records remain readable but never consume model input or raw sequence deltas.
    const historyAgent = makeAgent('ContextHistory')
    historyAgent.history = new History(historyAgent)
    const history = historyAgent.history
    const shutdown = 'Agent shutdown (restart). Final outcome: {"saved":true}. Natural language shutdown summary skipped.'
    await history.add('operator', 'EARLIER_INTENT')
    await history.add('system', shutdown)
    await history.checkpointCodexThread('history-thread', {})
    await history.add('system', shutdown)
    await history.add('system', 'RECIPIENT_CONTEXT and concrete failure')
    await history.add('operator', 'CURRENT_INTENT')
    assert.equal(history.getHistory().length, 5)
    assert.deepEqual(history.getCodexInput(true).map(turn => turn.content),
      ['RECIPIENT_CONTEXT and concrete failure', 'operator: CURRENT_INTENT'])
    assert.equal(history.getCodexInput(false).length, 3)
    await history.checkpointCodexThread('history-thread', {})
    assert.deepEqual(history.getCodexInput(true), [], 'filtering does not rewind the raw cursor')
    const sequence = history.historySequence
    assert.equal((await history.saveShutdownRecord('fixture')).saved, true)
    assert.equal(history.historySequence, sequence, 'archived shutdown does not consume conversation sequence')
    const archive = JSON.parse(await fs.readFile(history.full_history_fp, 'utf8'))
    assert.match(archive.at(-1).content, /Agent shutdown/)
    const restoredHistory = new History(historyAgent)
    restoredHistory.load()
    assert.equal(restoredHistory.getHistory().length, 5, 'old raw shutdown notices stay in memory')
    assert.deepEqual(restoredHistory.getCodexInput(true), [])
    await restoredHistory.add('operator', 'AFTER_RESTART')
    assert.deepEqual(restoredHistory.getCodexInput(true).map(turn => turn.content), ['operator: AFTER_RESTART'])
    const failureHistoryAgent = makeAgent('ContextArchiveFailure')
    const failureHistory = new History(failureHistoryAgent)
    failureHistory.full_history_fp = './bots/ContextArchiveFailure/histories'
    await failureHistory.add('operator', 'intent preserved')
    assert.equal((await failureHistory.saveShutdownRecord('failed archive')).saved, true)
    assert.match(failureHistory.getHistory().at(-1).content, /Agent shutdown/,
      'archive failure retains the raw notice in the saved memory')
    assert.equal(failureHistory.getCodexInput(false).length, 1)

    // Stored native threads survive a new runtime/History instance, but never cross scopes.
    settings.place_world_id = 'harness-world'
    const persistentAgent = makeAgent('Persistent')
    persistentAgent.history = new History(persistentAgent)
    await until(() => persistentAgent.coder.code_template && persistentAgent.coder.code_lint_template)
    await persistentAgent.history.add('operator', 'OLDER_REQUEST_MARKER')
    persistentAgent.currentTaskId = 'persistent-first'
    const firstRuntime = new CodexRuntime(persistentAgent)
    persistentAgent.codexRuntime = firstRuntime
    assert.equal(await firstRuntime.run('operator', () => true, persistentAgent.currentTaskId), true)
    assert.equal(firstRuntime.session.resumed, undefined)
    const savedThread = persistentAgent.history.codexThread
    assert.equal(savedThread.threadId, 't')
    assert.equal(savedThread.scope.worldId, 'harness-world')
    persistentAgent.history = new History(persistentAgent)
    assert.equal(persistentAgent.history.codexThread, null, 'without load_memory, a new instance starts fresh')
    persistentAgent.history.load()
    await persistentAgent.history.add('system', shutdown)
    await persistentAgent.history.add('system', 'NEW_RECIPIENT_CONTEXT')
    await persistentAgent.history.add('system', 'NEW_BEHAVIOR_LOG')
    await persistentAgent.history.add('operator', 'LATEST_REQUEST_MARKER')
    persistentAgent.currentTaskId = 'persistent-second'
    const secondRuntime = new CodexRuntime(persistentAgent)
    persistentAgent.codexRuntime = secondRuntime
    assert.equal(await secondRuntime.run('operator', () => true, persistentAgent.currentTaskId), true)
    assert.equal(secondRuntime.session.resumed, true)
    const persistentTraces = (await Promise.all((await fs.readdir('bots/Persistent/histories')).filter(name => name.startsWith('codex-'))
      .map(name => fs.readFile('bots/Persistent/histories/' + name, 'utf8')))).join('\n').trim().split('\n').filter(Boolean).map(JSON.parse)
    const resumedStart = persistentTraces.find(row => row.taskId === 'persistent-second' && row.type === 'task_start')
    assert.match(resumedStart.input, /LATEST_REQUEST_MARKER/)
    assert.doesNotMatch(resumedStart.input, /Agent shutdown/)
    assert.match(resumedStart.input, /NEW_RECIPIENT_CONTEXT/)
    assert.match(resumedStart.input, /NEW_BEHAVIOR_LOG/)
    assert.doesNotMatch(resumedStart.input, /verified/, 'the previous native answer was already part of the thread')
    assert.doesNotMatch(resumedStart.input, /OLDER_REQUEST_MARKER/, 'resumed thread is not fed the old conversation again')
    assert.doesNotMatch(await fs.readFile(path.join(root, 'src/process/codex/AGENTS.md'), 'utf8'), /Wait for a bounded number/, 'full SDK stays out of fixed instructions')
    assert.equal(resumedStart.instructionsFile, 'src/process/codex/AGENTS.md')
    assert.equal(resumedStart.capabilities.execution_window_ms, 45000)
    assert.equal(resumedStart.capabilities.sdk_stops_on_failure, true)
    assert.equal(Object.hasOwn(resumedStart.capabilities, 'navigation_edits'), false, 'route permissions depend on the method')
    assert.doesNotMatch(resumedStart.input, /SDK DOCUMENTATION|Signature: world\./)
    assert.equal(resumedStart.input.split('LATEST_REQUEST_MARKER').length, 2, 'request appears only in current context')
    assert.match(persistentTraces.find(row => row.taskId === 'persistent-second' && row.type === 'turn_input').input, /CURRENT CAPABILITIES/)
    for (const scope of [{ ...savedThread.scope, bot: 'Other' }, { ...savedThread.scope, worldId: 'another-world' },
      { ...savedThread.scope, model: 'another-model' }, { ...savedThread.scope, sdk: 'changed-sdk' }]) {
      assert.equal(persistentAgent.history.getCodexThread(scope), null)
    }
    settings.place_world_id = 'another-world'
    await persistentAgent.history.add('operator', 'fresh world request')
    persistentAgent.currentTaskId = 'persistent-new-world'
    const newWorldRuntime = new CodexRuntime(persistentAgent)
    persistentAgent.codexRuntime = newWorldRuntime
    assert.equal(await newWorldRuntime.run('operator', () => true, persistentAgent.currentTaskId), true)
    assert.equal(newWorldRuntime.session.resumed, undefined)
    persistentAgent.history.clear()
    assert.equal(persistentAgent.history.codexThread, null, 'clear invalidates the native thread pointer')
    settings.place_world_id = null

    // Real interpreter + Coder + ActionManager: native image bypasses the helper model.
    const { VisionInterpreter } = await load('src/agent/vision/vision_interpreter.js')
    const imageAgent = makeAgent('NativeImage')
    imageAgent.bot.blockAtCursor = () => null
    imageAgent.bot.lookAt = async () => {}
    imageAgent.prompter.skill_libary.getAllSkillDocs = async () => ['vision.lookAtPosition\nCapture an image at coordinates.']
    imageAgent.prompter.promptVision = async () => { throw Error('second vision model must not run') }
    imageAgent.vision_interpreter = new VisionInterpreter(imageAgent, false)
    imageAgent.vision_interpreter.allow_vision = true
    imageAgent.vision_interpreter.camera = { capture: async () => 'fixture' }
    await fs.mkdir('bots/NativeImage/screenshots', { recursive: true })
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    await fs.writeFile('bots/NativeImage/screenshots/fixture.jpg', jpeg)
    imageAgent.currentTaskId = 'native-image-task'
    let imageResult
    const imageRuntime = new NativeCodexRuntime(imageAgent, { makeSession: ({ execute, prepareResult, tools, readDocumentation }) => ({
      open: async () => {
        assert.equal(tools[0].tools[0].deferLoading, true)
        assert.match(readDocumentation('vision_lookAtPosition'), /position/)
        assert.throws(() => readDocumentation('unknown'), /Unknown SDK/)
      },
      runTurn: async input => {
        for (const method of ['getPosition', 'getInventoryCounts', 'getNearestBlocks', 'getNearbyBlockTypes', 'getNearbyEntities', 'inspectBlockAt']) {
          assert.ok(input.includes(readDocumentation('world_' + method)), 'initial documentation matches the runtime registry')
        }
        assert.doesNotMatch(input, /Signature: vision\.|Native execution:/)
        assert.ok(input.indexOf('CURRENT OBSERVATION:') > input.indexOf('HISTORY'))
        const result = await execute('log(bot, JSON.stringify(await vision.lookAtPosition({position:{x:1,y:64,z:3}})));')
        assert.equal(result.success, true)
        assert.match(result.message, /Screenshot attached/)
        imageResult = await prepareResult(result)
        return { messages: ['image observed'] }
      }, close: async () => {}
    }) })
    imageAgent.codexRuntime = imageRuntime
    await until(() => imageAgent.coder.code_template && imageAgent.coder.code_lint_template)
    assert.equal(await imageRuntime.run('operator', () => true, imageAgent.currentTaskId), true)
    assert.equal(imageResult.contentItems[1].type, 'inputImage')
    assert.equal(imageResult.contentItems[1].imageUrl, 'data:image/jpeg;base64,' + jpeg.toString('base64'))
    assert.match(imageResult.contentItems[0].text, /COMPLETED OPERATION RESULT/)
    const imageTraceFile = (await fs.readdir('bots/NativeImage/histories'))[0]
    assert.doesNotMatch(await fs.readFile('bots/NativeImage/histories/' + imageTraceFile, 'utf8'), /data:image|\/9j\//,
      'host trace and diagnostics retain image metadata, not base64')
    assert.throws(() => imageRuntime.attachImage(jpeg, {}), /current owned native operation/)
    // Bound attachment count/bytes in a current owned action, including partial failure.
    let boundedResult
    const boundedRuntime = new NativeCodexRuntime(imageAgent, { makeSession: ({ execute, prepareResult }) => ({
      open: async () => {}, runTurn: async () => {
        await fs.writeFile('bots/NativeImage/screenshots/fixture.jpg', Buffer.alloc(2 * 1024 * 1024 + 1))
        const tooLarge = await execute('await vision.lookAtPosition({position:{x:1,y:64,z:3}});')
        assert.equal(tooLarge.success, false)
        assert.match(tooLarge.message, /Screenshot exceeds/)
        await prepareResult(tooLarge)
        await fs.writeFile('bots/NativeImage/screenshots/fixture.jpg', jpeg)
        const tooMany = await execute('for (let i = 0; i < 5; i++) { await vision.lookAtPosition({position:{x:1,y:64,z:3}}); }')
        assert.equal(tooMany.success, false)
        assert.match(tooMany.message, /At most 4 screenshots/)
        boundedResult = await prepareResult(tooMany)
        return { messages: ['partial images retained'] }
      }, close: async () => {}
    }) })
    imageAgent.currentTaskId = 'native-image-bounds'
    imageAgent.codexRuntime = boundedRuntime
    assert.equal(await boundedRuntime.run('operator', () => true, imageAgent.currentTaskId), true)
    assert.equal(boundedResult.contentItems.filter(item => item.type === 'inputImage').length, 4)
    assert.equal(boundedResult.success, false, 'an SDK failure remains visible alongside partial screenshots')

    // Cross-task diagnostics are a projection in existing memory, never replayed code.
    settings.place_world_id = 'fixture-world-a'
    const diagnosticAgent = makeAgent('Diagnostics')
    diagnosticAgent.history = new History(diagnosticAgent)
    await until(() => diagnosticAgent.coder.code_template && diagnosticAgent.coder.code_lint_template)
    const faultyCode = 'log(bot, "partial before error");\nawait Promise.resolve();\nbot.health = 19;\nbot.modes.missing.isOn();'
    const diagnosticRuntime = new CodexRuntime(diagnosticAgent, { makeSession: ({ execute }) => {
      let turn = 0
      return { open: async () => {}, runTurn: async () => ++turn === 1
        ? { operation: execute(faultyCode) } : { messages: ['An isOn TypeError stopped the operation.'] }, close: async () => {} }
    } })
    diagnosticAgent.codexRuntime = diagnosticRuntime
    assert.equal(await diagnosticRuntime.run('operator', () => true, 'failed-diagnostic-task'), true)
    const storedDiagnostic = JSON.parse(await fs.readFile(path.join(root, 'bots/Diagnostics/memory.json'), 'utf8')).task_diagnostics
    assert.equal(storedDiagnostic.scope.bot, 'Diagnostics')
    assert.equal(storedDiagnostic.scope.worldId, 'fixture-world-a')
    assert.equal(storedDiagnostic.status, 'completed')
    assert.equal(storedDiagnostic.operations[0].success, false, 'task reporting is distinct from operation failure')
    assert.equal(storedDiagnostic.lastFailure.code, faultyCode)
    assert.match(storedDiagnostic.lastFailure.error, /TypeError[\s\S]*isOn/)
    assert.match(storedDiagnostic.lastFailure.output, /partial before error/)
    assert.equal(storedDiagnostic.lastFailure.observed.health, 19, 'state after partial raw mutation survives the error')
    assert.ok(Number.isFinite(Date.parse(storedDiagnostic.lastFailure.observedAt)))
    const incidentRoot = path.join(root, 'diagnostic-incidents')
    const incidentAgent = makeAgent('IncidentRing')
    const incidentRuntime = new CodexRuntime(incidentAgent, { diagnostics: {
      root: incidentRoot, limitBytes: 32 * 1024 * 1024, incidentLimitBytes: 32 * 1024 * 1024,
      identity: { sourceSha: 'fixture-source', versionId: 'fixture-version', bundleId: 'fixture-bundle' },
      processRunId: 'fixture-process-run',
    } })
    assert.equal(incidentRuntime.diagnosticTimers.length, 3, 'diagnostic sampling schedules detail, persistent snapshot, and wait intervals')
    incidentAgent.actions = { currentAction: { id: 'action-1', label: 'mode:self_defense', phase: 'navigation' },
      getCurrentWaitSnapshot: () => ({ actionId: 'action-1', actionLabel: 'mode:self_defense', actionPhase: 'navigation',
        waitId: 'wait-1', phase: 'pathfinder', status: 'waiting', progressCount: 3, condition: 'reach target' }) }
    incidentRuntime._recordDetailedObservation()
    incidentRuntime._recordPersistentObservation()
    incidentRuntime._recordWaitCheckpoint()
    assert.ok(incidentRuntime.diagnosticRing.some(item => item.event.type === 'bot_observation_detail'), incidentRuntime.diagnosticsWriteError || 'detail observation absent')
    incidentRuntime.diagnosticRecorder('operation_start', { taskId: 'incident-task', actionId: 'action-1', code: 'await bot.dig(block)' })
    incidentRuntime.diagnosticRecorder('mode_action_triggered', { taskId: 'incident-task', actionId: 'action-1',
      decisionId: 'decision-1', sourceMode: 'self_defense', reason: 'nearby_threat', evidence: { health: 8 } })
    incidentRuntime.diagnosticRecorder('sdk_call_error', { taskId: 'incident-task', actionId: 'action-1', callId: 'call-1', error: 'fixture failure' })
    const captureResult = incidentRuntime.captureIncident('capture-1')
    assert.equal(captureResult.accepted, true)
    const incidentSegment = (await fs.readdir(path.join(incidentRoot, 'incident/segments'))).find(name => name.endsWith('.jsonl'))
    const incidentEvents = (await fs.readFile(path.join(incidentRoot, 'incident/segments', incidentSegment), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line))
    const streamSegment = (await fs.readdir(path.join(incidentRoot, 'stream/segments'))).find(name => name.endsWith('.jsonl'))
    const streamEvents = (await fs.readFile(path.join(incidentRoot, 'stream/segments', streamSegment), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line))
    assert.equal(incidentEvents[0].type, 'incident_started')
    assert.ok(incidentEvents.some(event => event.type === 'incident_ring_event' && event.detail.event.type === 'operation_start'))
    assert.ok(incidentEvents.some(event => event.type === 'incident_ring_event' && event.detail.event.type === 'bot_observation_detail'))
    assert.ok(streamEvents.some(event => event.type === 'wait_periodic_checkpoint' && event.detail.waitId === 'wait-1'))
    assert.ok(streamEvents.some(event => event.type === 'bot_observation_snapshot'))
    assert.ok(incidentEvents.some(event => event.type === 'incident_capture_started' && event.detail.requestId === 'capture-1'))
    assert.ok(new Set(incidentEvents.map(event => event.eventId)).size === incidentEvents.length,
      'stream and incident events have unique common event IDs')
    incidentRuntime.diagnosticsWriter.close()
    incidentRuntime.incidentWriter.close()
    incidentRuntime.stopDiagnosticSampling()
    // Loading the copied memory simulates the existing bundle handoff format.
    diagnosticAgent.history = new History(diagnosticAgent)
    diagnosticAgent.history.load()
    let diagnosticInput
    const explanationRuntime = new CodexRuntime(diagnosticAgent, { makeSession: ({ execute }) => {
      let turn = 0
      return { open: async () => {}, runTurn: async input => {
        if (++turn === 1) {
          diagnosticInput = input
          return { operation: execute('await Promise.resolve();\nlog(bot, JSON.stringify(diagnostics.lastTask()));') }
        }
        assert.match(input, /TypeError[\s\S]*isOn/)
        assert.match(input, /bot\.modes\.missing\.isOn/)
        return { messages: ['The previous operation failed while calling bot.modes.missing.isOn().'] }
      }, close: async () => {} }
    } })
    diagnosticAgent.codexRuntime = explanationRuntime
    assert.equal(await explanationRuntime.run('operator', () => true, 'explain-diagnostic-task'), true)
    assert.match(diagnosticInput, /failed-diagnostic-task/)
    assert.doesNotMatch(diagnosticInput, /partial before error/, 'initial input provides an index rather than injecting all traces')
    assert.equal(diagnosticAgent.bot.health, 19, 'diagnostic lookup never replays the earlier mutation')
    const explanationFiles = await fs.readdir(path.join(root, 'bots/Diagnostics/histories'))
    const diagnosticEvents = (await Promise.all(explanationFiles.filter(file => file.startsWith('codex-')).map(file =>
      fs.readFile(path.join(root, 'bots/Diagnostics/histories', file), 'utf8')))).join('\n').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const lookupResult = diagnosticEvents.find(event => event.taskId === 'explain-diagnostic-task' && event.type === 'operation_result')
    assert.equal(lookupResult.result.success, true, 'SDK is available through real Coder/SES/linter/ActionManager')
    assert.match(lookupResult.result.message, /failed-diagnostic-task/)
    assert.doesNotMatch(lookupResult.result.message, /\"taskId\":\"explain-diagnostic-task\"/, 'lookup returns prior task even after the current task begins')
    const otherBot = makeAgent('OtherDiagnosticBot')
    otherBot.history = new History(otherBot)
    otherBot.history.memory_fp = diagnosticAgent.history.memory_fp
    otherBot.history.load()
    assert.match(otherBot.history.getTaskDiagnostics().reason, /different bot\/world/)
    settings.place_world_id = 'fixture-world-b'
    assert.match(diagnosticAgent.history.getTaskDiagnostics().reason, /different bot\/world/)
    settings.place_world_id = null
    assert.match(diagnosticAgent.history.getTaskDiagnostics().reason, /scope unavailable/)
    settings.place_world_id = 'fixture-world-a'
    const { createTaskDiagnostics, appendOperationDiagnostic, readTaskDiagnostics } = await load('src/agent/task_diagnostics.js')
    const boundedDiagnostic = createTaskDiagnostics(diagnosticAgent, 'bounded-task')
    for (let index = 0; index < 20; index++) appendOperationDiagnostic(boundedDiagnostic, 'x'.repeat(10000), {
      success: index !== 0, message: 'y'.repeat(10000), executionStatus: index === 0 ? 'error' : 'completed',
      sdkFailure: index === 0 ? { method: 'skills.breakBlockAt', result: false } : undefined,
      executionYield: index !== 0 ? { reason: 'execution-window', windowMs: 45000 } : undefined,
      skillResults: Array.from({ length: 100 }, () => ({ skill: 'example', status: 'returned', error: 'z'.repeat(10000) })),
      confirmedChanges: [{ quantity: 3, target: { x: 1, y: 64, z: 2 }, observedAt: new Date().toISOString() }],
      unconfirmedChanges: [{ reason: 'cancelled after partial mutation', confirmedQuantity: 1 }],
    })
    assert.equal(boundedDiagnostic.operations.length, 6)
    assert.equal(boundedDiagnostic.operationsTruncated, true)
    assert.equal(boundedDiagnostic.lastFailure.success, false, 'latest failure remains available after later successful operations')
    assert.equal(boundedDiagnostic.lastFailure.sdkFailure.result, false)
    assert.equal(boundedDiagnostic.operations[0].executionYield.windowMs, 45000)
    assert.equal(boundedDiagnostic.operations[0].codeTruncated, true)
    assert.equal(boundedDiagnostic.operations[0].skillResultsTruncated, true)
    assert.equal(boundedDiagnostic.operations[0].confirmedChanges[0].quantity, 3)
    assert.equal(boundedDiagnostic.operations[0].unconfirmedChanges[0].confirmedQuantity, 1)
    assert.ok(JSON.stringify(boundedDiagnostic).length < 256000)
    assert.equal(readTaskDiagnostics(diagnosticAgent, boundedDiagnostic).available, true)
    assert.equal(readTaskDiagnostics(diagnosticAgent, null).available, false)
    const legacyMemoryAgent = makeAgent('LegacyDiagnosticMemory')
    legacyMemoryAgent.history = new History(legacyMemoryAgent)
    await fs.writeFile(legacyMemoryAgent.history.memory_fp, JSON.stringify({ memory: 'old format', turns: [] }))
    legacyMemoryAgent.history.load()
    assert.match(legacyMemoryAgent.history.getTaskDiagnostics().reason, /no previous/)

    // A draining replaced task cannot overwrite a newer task's checkpoint.
    const replacementAgent = makeAgent('DiagnosticReplacement')
    replacementAgent.history = new History(replacementAgent)
    const replacementBody = deferred(), replacementStarted = deferred()
    replacementAgent.coder.executeCode = async () => { replacementStarted.resolve(); await replacementBody.promise }
    replacementAgent.interrupt = () => {}
    let oldCurrent = true
    const oldRuntime = new CodexRuntime(replacementAgent, { makeSession: ({ execute }) => ({
      open: async () => {}, runTurn: async () => ({ operation: execute('old mutation') }), close: async () => {}
    }) })
    replacementAgent.codexRuntime = oldRuntime
    const oldRun = oldRuntime.run('operator', () => oldCurrent, 'replaced-diagnostic-task')
    await replacementStarted.promise
    oldCurrent = false
    await oldRuntime.cancel('superseded')
    const newerRuntime = new CodexRuntime(replacementAgent, { makeSession: () => ({
      open: async () => {}, runTurn: async () => ({ messages: ['newer response'] }), close: async () => {}
    }) })
    replacementAgent.codexRuntime = newerRuntime
    assert.equal(await newerRuntime.run('operator', () => true, 'replacement-diagnostic-task'), true)
    replacementBody.resolve()
    assert.equal(await oldRun, false)
    const replacementMemory = JSON.parse(await fs.readFile(replacementAgent.history.memory_fp, 'utf8'))
    assert.equal(replacementMemory.task_diagnostics.taskId, 'replacement-diagnostic-task')
    assert.equal(replacementMemory.task_diagnostics.status, 'completed')
    settings.place_world_id = null

    const eventsFor = async name => {
      const files = await fs.readdir(path.join(root, `bots/${name}/histories`))
      return (await fs.readFile(path.join(root, `bots/${name}/histories`, files[0]), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    }
    // Default tasks survive the previous elapsed/operation/decision caps. Advance only
    // the elapsed clock after a settled operation; real action timers remain exercised below.
    const unlimitedSettings = { ...settings.codex_session }
    settings.codex_session = {}
    const longAgent = makeAgent('LongTask')
    longAgent.coder.executeCode = async () => { longAgent.bot.entity.position.x++; return true }
    const originalNow = Date.now
    let clockOffset = 0
    const longInputs = []
    const longRuntime = new NativeCodexRuntime(longAgent, { makeSession: ({ execute, prepareResult }) => ({
      open: async () => {}, close: async () => {}, runTurn: async input => {
        longInputs.push(input)
        for (let index = 0; index < 48; index++) {
          const result = await execute('observe and advance')
          assert.equal(result.success, true)
          clockOffset = 301000
          const resumed = await prepareResult(result)
          longInputs.push(resumed.contentItems[0].text)
          const doc = await prepareResult({ documentation: 'fixture SDK documentation' })
          assert.equal(doc.contentItems[0].text, 'fixture SDK documentation')
        }
        return { messages: ['long task completed'] }
      }
    }) })
    longAgent.codexRuntime = longRuntime
    try {
      Date.now = () => originalNow() + clockOffset
      assert.equal(await longRuntime.run('operator', () => true, 'long-task'), true)
    } finally { Date.now = originalNow }
    const longTerminal = (await eventsFor('LongTask')).find(event => event.type === 'finished')
    assert.equal(longTerminal.terminationReason, 'reported')
    assert.ok(longTerminal.taskBudget.elapsedMs > 300000)
    assert.equal(longTerminal.taskBudget.acceptedOperations, 48)
    assert.equal(longTerminal.taskBudget.threadTurns, 97)
    for (const input of longInputs) {
      const budget = JSON.parse(input.split('CURRENT TASK:\n')[1].split('\n')[0]).budget
      assert.equal(budget.remainingMs, null)
      assert.equal(budget.remainingOperations, null)
      assert.equal(budget.remainingHostDecisions, null)
    }
    // A settled operation timeout permits a corrected operation in the same task.
    settings.codex_session = { ...unlimitedSettings, action_timeout_ms: 30 }
    const timeoutAgent = makeAgent('TimeoutRepair')
    const timeoutBody = deferred()
    timeoutAgent.interrupt = () => timeoutBody.resolve()
    timeoutAgent.coder.executeCode = async code => {
      if (code === 'first slow operation') await timeoutBody.promise
      else timeoutAgent.bot.entity.position.x++
      return true
    }
    const timeoutRuntime = new NativeCodexRuntime(timeoutAgent, { makeSession: ({ execute, prepareResult }) => ({
      open: async () => {}, close: async () => {}, runTurn: async () => {
        const first = await execute('first slow operation')
        assert.equal(first.reason, 'timeout')
        assert.equal(timeoutAgent.actions.executing, false)
        await prepareResult(first)
        const repaired = await execute('corrected operation')
        assert.equal(repaired.success, true)
        await prepareResult(repaired)
        return { messages: ['repaired in the same task'] }
      }
    }) })
    timeoutAgent.codexRuntime = timeoutRuntime
    assert.equal(await timeoutRuntime.run('operator', () => true, 'timeout-repair'), true)
    assert.equal((await eventsFor('TimeoutRepair')).filter(event => event.type === 'operation_result').length, 2)
    // Unchanged failures are blocked even when read-only inspections separate attempts.
    settings.codex_session = unlimitedSettings
    for (const kind of ['error', 'false']) {
      const failureAgent = makeAgent('RepeatedFailure' + kind)
      let attempts = 0
      failureAgent.coder.executeCode = async code => {
        await delay(25) // Keep this distinct from the existing 20 ms rapid-action guard.
        if (code === 'inspect') return true
        attempts++
        if (kind === 'error') throw new Error('unchanged prerequisite')
        return false
      }
      const failureRuntime = new NativeCodexRuntime(failureAgent, { makeSession: ({ execute, prepareResult }) => ({
        open: async () => {}, close: async () => {}, runTurn: async () => {
          for (let index = 0; index < 4; index++) {
            await prepareResult(await execute('same failing operation'))
            if (index < 2) await prepareResult(await execute('inspect'))
          }
          return { messages: ['must not reach'] }
        }
      }) })
      failureAgent.codexRuntime = failureRuntime
      assert.equal(await failureRuntime.run('operator', () => true, 'repeated-failure-' + kind), false)
      assert.equal(attempts, 3)
      assert.match(failureRuntime.terminalOutcome.error, /Repeated unchanged operation failure/)
      assert.equal(failureAgent.actions.executing, false)
    }
    // Successful queries are useful, but repeated observation is not gameplay
    // progress. Feedback preserves the task and resets after actual movement.
    const observationAgent = makeAgent('ObservationProgress')
    observationAgent.coder.executeCode = async code => {
      await delay(25)
      if (code === 'advance') observationAgent.bot.entity.position.x++
      return true
    }
    const observationRuntime = new NativeCodexRuntime(observationAgent, { makeSession: ({ execute, prepareResult }) => ({
      open: async () => {}, close: async () => {}, runTurn: async () => {
        for (let index = 1; index <= 4; index++) {
          const result = await execute('observe')
          assert.equal(result.success, true)
          assert.equal(result.operationsWithoutProgress, index)
          const feedback = (await prepareResult(result)).contentItems[0].text
          assert.equal(feedback.includes('PROGRESS REVIEW:'), index >= 3)
        }
        const progress = await execute('advance')
        assert.equal(progress.operationsWithoutProgress, 0)
        assert.doesNotMatch((await prepareResult(progress)).contentItems[0].text, /PROGRESS REVIEW:/)
        return { messages: ['verified after progress'] }
      }
    }) })
    observationAgent.codexRuntime = observationRuntime
    assert.equal(await observationRuntime.run('operator', () => true, 'observation-progress'), true)

    // Distinct repairs and observed progress do not exhaust the unchanged-failure guard.
    const repairAgent = makeAgent('DistinctRepairs')
    repairAgent.coder.executeCode = async code => {
      await delay(25)
      if (code === 'make progress') { repairAgent.bot.entity.position.x++; return true }
      throw new Error('prerequisite missing')
    }
    const repairRuntime = new NativeCodexRuntime(repairAgent, { makeSession: ({ execute, prepareResult }) => ({
      open: async () => {}, close: async () => {}, runTurn: async () => {
        for (const code of ['attempt A', 'attempt A', 'attempt B', 'attempt B', 'make progress', 'attempt B', 'attempt B']) {
          await prepareResult(await execute(code))
        }
        return { messages: ['different repairs remain possible'] }
      }
    }) })
    repairAgent.codexRuntime = repairRuntime
    assert.equal(await repairRuntime.run('operator', () => true, 'distinct-repairs'), true)

    // A standalone successful wait does not bypass the normal Goal judgment.
    settings.codex_session = { ...unlimitedSettings, goals: true }
    const waitGoalAgent = makeAgent('StandaloneWaitGoal')
    waitGoalAgent.actions.runAction = async () => ({ success: true, progressObserved: false, confirmedChanges: [], skillResults: [
      { id: 'generated-stay', skill: 'generated_code', parentCallId: null, status: 'returned' },
      { id: 'stay-call', skill: 'skills.stay', parentCallId: 'generated-stay', status: 'returned_true' }
    ] })
    const waitGoalRuntime = new CodexRuntime(waitGoalAgent, { makeSession: ({ execute }) => {
      return { open: async () => {}, close: async () => {},
        runTurn: async () => {
          await execute('await skills.stay({seconds:30});')
          return { messages: ['待機状態を一度報告しました'] }
        } }
    } })
    waitGoalAgent.codexRuntime = waitGoalRuntime
    assert.equal(await waitGoalRuntime.run('operator', () => true, 'standalone-wait-goal'), true)
    assert.equal((await eventsFor('StandaloneWaitGoal')).filter(event => event.type === 'goal_wait_completed').length, 0)

    // Operator context arriving during an owned operation preserves the active Goal, task, thread and operation.
    const contextDuringOperationAgent = makeAgent('ContextDuringOperation')
    const operationProxyState = { socket: serverProxy.socket, managementReady: serverProxy.managementReady,
      connectionGeneration: serverProxy.connectionGeneration, serverGeneration: serverProxy.serverGeneration }
    serverProxy.socket = { connected: true }
    serverProxy.managementReady = true
    serverProxy.connectionGeneration = 5
    serverProxy.serverGeneration = 'synthetic-hub-generation'
    contextDuringOperationAgent.currentTaskId = 'context-operation-task'
    const operationInputs = [], goalObjectives = []
    const actionEntered = deferred(), releaseAction = deferred()
    contextDuringOperationAgent.coder.executeCode = async () => { actionEntered.resolve(); await releaseAction.promise; return true }
    contextDuringOperationAgent.actions.runAction = async (_label, run) => {
      contextDuringOperationAgent.actions.currentAction = { id: 'context-held-operation', controller: new AbortController() }
      try {
        await run()
        return { success: true, progressObserved: false, confirmedChanges: [], skillResults: [] }
      } finally { contextDuringOperationAgent.actions.currentAction = null }
    }
    let operationSession
    const contextDuringOperationRuntime = new CodexRuntime(contextDuringOperationAgent, { makeSession: opts => {
      let decisions = 0
      operationSession = { threadId: 'context-operation-thread', open: async () => {}, close: async () => {},
        runTurn: async (input, turnOptions) => {
          operationInputs.push(input)
          goalObjectives.push(turnOptions.goalObjective)
          if (decisions++ === 0) return { operation: opts.execute('await skills.wait({milliseconds:200}); log(bot, "wait completed");') }
          return { operation: null, messages: ['original task complete'] }
        } }
      return operationSession
    } })
    contextDuringOperationAgent.codexRuntime = contextDuringOperationRuntime
    const contextDuringOperationRun = contextDuringOperationRuntime.run('operator', () => true, 'context-operation-task')
    await actionEntered.promise
    const heldOperationId = contextDuringOperationAgent.actions.currentAction.id
    const contextDuringOperationAck = contextDuringOperationRuntime.acceptOperatorContext('shared base inventory changed', {
      taskId: 'context-operation-task', messageId: 'operation-facts', receiverConnectionGeneration: 5,
      connectionGeneration: 5, serverGeneration: 'synthetic-hub-generation', hubGeneration: 'synthetic-hub-generation'
    })
    assert.equal(contextDuringOperationAck.accepted, true)
    assert.equal(contextDuringOperationAgent.actions.currentAction.id, heldOperationId,
      'context admission leaves the in-flight Minecraft operation running')
    assert.equal(contextDuringOperationAgent.currentTaskId, 'context-operation-task')
    releaseAction.resolve()
    assert.equal(await contextDuringOperationRun, true)
    assert.equal(operationSession.threadId, 'context-operation-thread')
    assert.equal(goalObjectives.length, 2)
    assert.equal(goalObjectives[0], goalObjectives[1], 'the original Goal remains active after context delivery')
    assert.match(operationInputs[1], /shared base inventory changed/)
    assert.equal(contextDuringOperationAgent.currentTaskId, 'context-operation-task')
    Object.assign(serverProxy, operationProxyState)

    // A stay embedded in a compound operation does not complete the task Goal.
    const compoundStayAgent = makeAgent('CompoundStayGoal')
    compoundStayAgent.actions.runAction = async () => ({ success: true, progressObserved: false, confirmedChanges: [], skillResults: [
      { id: 'generated-compound', skill: 'generated_code', parentCallId: null, status: 'returned' },
      { id: 'stay-compound', skill: 'skills.stay', parentCallId: 'generated-compound', status: 'returned_true' },
      { id: 'observe-after-stay', skill: 'world.getPosition', parentCallId: 'generated-compound', status: 'returned' }
    ] })
    const compoundStayRuntime = new CodexRuntime(compoundStayAgent, { makeSession: ({ execute }) => ({
      open: async () => {}, close: async () => {},
      runTurn: async () => {
        await execute('await skills.stay({seconds:30}); world.getPosition();')
        return { messages: ['compound operation completed'] }
      }
    }) })
    compoundStayAgent.codexRuntime = compoundStayRuntime
    assert.equal(await compoundStayRuntime.run('operator', () => true, 'compound-stay-goal'), true)
    settings.codex_session = unlimitedSettings

    const taskBudgets = { ...settings.codex_session, task_budget_ms: 30, max_operations: 24, max_turns: 30 }
    settings.codex_session = taskBudgets
    // Elapsed limits cancel model waits and produce exactly one terminal.
    const modelWaitAgent = makeAgent('ModelWaitBudget')
    await until(() => modelWaitAgent.coder.code_template && modelWaitAgent.coder.code_lint_template)
    let modelWaitClosed = false
    const modelWaitRuntime = new CodexRuntime(modelWaitAgent, { makeSession: () => ({
      open: async signal => { signal.addEventListener('abort', () => {}, { once: true }) },
      runTurn: async () => new Promise((resolve, reject) => {
        const abort = () => reject(new Error('model wait aborted'))
        modelWaitRuntime.abort.signal.addEventListener('abort', abort, { once: true })
      }), close: async () => { modelWaitClosed = true }
    }) })
    modelWaitAgent.codexRuntime = modelWaitRuntime
    assert.equal(await modelWaitRuntime.run('operator', () => true, 'model-wait-budget'), false)
    const modelWaitEvents = await eventsFor('ModelWaitBudget')
    const modelWaitTerminals = modelWaitEvents.filter(event => event.type === 'finished')
    assert.equal(modelWaitTerminals.length, 1)
    assert.equal(modelWaitTerminals[0].terminationReason, 'task-budget:elapsed-time')
    assert.equal(modelWaitTerminals[0].taskBudget.threadTurns, 1)
    assert.equal(modelWaitClosed, true)

    // Elapsed stop request does not claim settlement while SDK work is still draining.
    const operationWaitAgent = makeAgent('OperationWaitBudget')
    await until(() => operationWaitAgent.coder.code_template && operationWaitAgent.coder.code_lint_template)
    const operationBody = deferred(), operationStarted = deferred()
    operationWaitAgent.coder.executeCode = async () => { operationStarted.resolve(); await operationBody.promise; return 'drained' }
    operationWaitAgent.interrupt = () => {}
    const operationWaitRuntime = new CodexRuntime(operationWaitAgent, { makeSession: ({ execute }) => ({
      open: async () => {}, runTurn: async () => ({ operation: execute('await skills.wait({milliseconds: 80});'), messages: [] }), close: async () => {}
    }) })
    operationWaitAgent.codexRuntime = operationWaitRuntime
    let operationRunSettled = false
    const operationRun = operationWaitRuntime.run('operator', () => true, 'operation-wait-budget').finally(() => { operationRunSettled = true })
    await operationStarted.promise
    await delay(60)
    assert.equal(operationWaitAgent.actions.executing, true)
    assert.equal(operationRunSettled, false, 'task terminal waits for the actual operation drain after stop is requested')
    assert.equal((await eventsFor('OperationWaitBudget')).some(event => event.type === 'finished'), false, 'no terminal claims a still-pending operation settled')
    operationBody.resolve()
    assert.equal(await operationRun, false)
    const operationWaitTerminals = (await eventsFor('OperationWaitBudget')).filter(event => event.type === 'finished')
    assert.equal(operationWaitTerminals.length, 1)
    assert.equal(operationWaitTerminals[0].operationSettlement, 'settled')
    assert.equal(operationWaitTerminals[0].terminationReason, 'task-budget:elapsed-time')

    // Accepted operation and thread-turn caps are counted independently.
    settings.codex_session = { ...taskBudgets, task_budget_ms: 1000, max_operations: 1, max_turns: 30 }
    const operationCapAgent = makeAgent('OperationCap')
    await until(() => operationCapAgent.coder.code_template && operationCapAgent.coder.code_lint_template)
    operationCapAgent.coder.executeCode = async () => true
    const operationCapRuntime = new CodexRuntime(operationCapAgent, { makeSession: ({ execute }) => {
      let calls = 0
      return { open: async () => {}, runTurn: async () => {
        if (++calls === 1) return { operation: execute('operation-1'), messages: [] }
        try { await execute('operation-2') } catch {}
        return { operation: null, messages: [] }
      }, close: async () => {} }
    } })
    operationCapAgent.codexRuntime = operationCapRuntime
    assert.equal(await operationCapRuntime.run('operator', () => true, 'operation-cap'), false)
    const operationCapTerminal = (await eventsFor('OperationCap')).find(event => event.type === 'finished')
    assert.equal(operationCapTerminal.terminationReason, 'task-budget:accepted-operations')
    assert.equal(operationCapTerminal.taskBudget.acceptedOperations, 1)

    settings.codex_session = { ...taskBudgets, task_budget_ms: 1000, max_operations: 24, max_turns: 1 }
    const turnCapAgent = makeAgent('TurnCap')
    await until(() => turnCapAgent.coder.code_template && turnCapAgent.coder.code_lint_template)
    turnCapAgent.coder.executeCode = async () => true
    const turnCapRuntime = new CodexRuntime(turnCapAgent, { makeSession: ({ execute }) => ({
      open: async () => {}, runTurn: async () => ({ operation: execute('one operation'), messages: [] }), close: async () => {}
    }) })
    turnCapAgent.codexRuntime = turnCapRuntime
    assert.equal(await turnCapRuntime.run('operator', () => true, 'turn-cap'), false)
    const turnCapTerminal = (await eventsFor('TurnCap')).find(event => event.type === 'finished')
    assert.equal(turnCapTerminal.terminationReason, 'task-budget:thread-turns')
    assert.equal(turnCapTerminal.taskBudget.threadTurns, 1)
    settings.codex_session = taskBudgets
    assert.equal(await mainAgent.handleMessage('operator', '!stop'), true)
    assert.equal(mainAgent.history.invalidations, 2, 'Stop also invalidates any outstanding summary epoch')
    assert.equal(mainAgent.actions.userStopped, true, 'literal Stop remains available')
    // Resumed decisions retain the accepted operator request and current budgets.
    const ruleAgent = makeAgent('RequestContext')
    ruleAgent.currentTaskId = 'request-context-task'
    let turnCount = 0
    const inputs = []
    const acceptedRequest = { role: 'user', content: 'Complete the original requested outcome.' }
    ruleAgent.history.getHistory = () => [acceptedRequest]
    const ruleRuntime = new CodexRuntime(ruleAgent, { makeSession: ({ execute, prepareResult }) => ({
      open: async () => {},
      runTurn: async input => {
        inputs.push(input)
        if (++turnCount === 1) {
          ruleAgent.history.getHistory = () => [{ role: 'system', content: 'Later operation context.' }]
          assert.equal(ruleRuntime.acceptSystemEvent('New observation during documentation read').accepted, true)
          const doc = (await prepareResult({ documentation: 'fixture documentation' })).contentItems[0].text
          assert.match(doc, /New observation during documentation read/)
          assert.doesNotMatch(doc, /CURRENT OPERATOR REQUEST|CURRENT CAPABILITIES/)
          assert.equal(JSON.parse(doc.split('CURRENT BUDGET: ')[1]).hostDecisionsUsed, 2)
          return { operation: execute('await Promise.resolve();'), messages: [] }
        }
        return { operation: null, messages: ['done'] }
      },
      close: async () => {}
    }) })
    ruleAgent.codexRuntime = ruleRuntime
    await until(() => ruleAgent.coder.code_template && ruleAgent.coder.code_lint_template)
    assert.equal(await ruleRuntime.run('operator', () => true, ruleAgent.currentTaskId), true)
    const resumedRequest = inputs[1].split('CURRENT OPERATOR REQUEST (still active):\n')[1].split('\nCURRENT CAPABILITIES:')[0]
    const readTask = text => JSON.parse(text.split('CURRENT TASK:\n')[1].split('\n')[0])
    const firstTask = readTask(inputs[0]), nextTask = readTask(inputs[1])
    assert.equal(firstTask.self.name, 'RequestContext')
    assert.equal(firstTask.budget.hostDecisionsUsed, 1)
    assert.equal(nextTask.budget.hostDecisionsUsed, 3)
    assert.doesNotMatch(inputs[1], /New observation during documentation read|Signature: world\./)
    assert.equal(nextTask.budget.remainingOperations, firstTask.budget.remainingOperations - 1)
    assert.ok(nextTask.budget.remainingMs <= firstTask.budget.remainingMs)
    assert.match(inputs[0], /"native_peer_messages":false/)
    assert.deepEqual(JSON.parse(resumedRequest), acceptedRequest, 'resumed decisions retain the accepted goal even when later history changes')
    // Capabilities follow the effective connection; legacy management also carries peer messages.
    const capabilityProxy = { socket: serverProxy.socket, managementReady: serverProxy.managementReady,
      managementCredential: serverProxy.managementCredential }
    for (const scenario of [
      { connected: true, ready: true, authenticated: false, places: true, expectedPeer: true, expectedPlaces: true, expectedContext: true },
      { connected: true, ready: true, authenticated: true, places: true, expectedPeer: true, expectedPlaces: true, expectedContext: true },
      { connected: false, ready: true, authenticated: true, places: true, expectedPeer: false, expectedPlaces: false, expectedContext: false },
      { connected: true, ready: false, authenticated: true, places: true, expectedPeer: false, expectedPlaces: false, expectedContext: false },
      { connected: true, ready: true, authenticated: true, places: false, expectedPeer: true, expectedPlaces: false, expectedContext: true }
    ]) {
      serverProxy.socket = { connected: scenario.connected }
      serverProxy.managementReady = scenario.ready
      serverProxy.managementCredential = scenario.authenticated ? { token: 'fixture' } : null
      const capabilityAgent = makeAgent('Capabilities')
      capabilityAgent.currentTaskId = 'capability-task'
      capabilityAgent.places = { isEnabled: () => scenario.places }
      let observedCapabilities
      const capabilityRuntime = new CodexRuntime(capabilityAgent, { makeSession: () => ({ open: async () => {},
        runTurn: async input => {
          observedCapabilities = JSON.parse(input.split('CURRENT CAPABILITIES:\n')[1].split('\n')[0])
          return { messages: ['capabilities checked'] }
        }, close: async () => {} }) })
      capabilityAgent.codexRuntime = capabilityRuntime
      assert.equal(await capabilityRuntime.run('operator', () => true, capabilityAgent.currentTaskId), true)
      assert.equal(observedCapabilities.native_peer_messages, scenario.expectedPeer)
      assert.equal(observedCapabilities.place_memory, scenario.expectedPlaces)
      assert.equal(observedCapabilities.operator_task_context, scenario.expectedContext)
    }
    Object.assign(serverProxy, capabilityProxy)
    // Stop/new intent/management/shutdown invalidate retained work; stale result cannot resume.
    for (const reason of ['user', 'superseded', 'management', 'shutdown']) {
      const testAgent = makeAgent('Cancel' + reason)
      const body = deferred(), started = deferred()
      testAgent.coder.executeCode = async () => { started.resolve(); await body.promise }
      testAgent.interrupt = () => body.resolve()
      let turns = 0, closed = false
      const runtime = new CodexRuntime(testAgent, { makeSession: ({ execute }) => ({
        open: async () => {}, runTurn: async () => { turns++; return { operation: execute('test'), messages: [] } }, close: async () => { closed = true }
      }) })
      testAgent.codexRuntime = runtime
      let current = true
      const running = runtime.run('operator', () => current)
      await started.promise
      current = false
      await runtime.cancel(reason)
      await testAgent.actions.stop(reason)
      assert.equal(await running, false)
      assert.equal(turns, 1)
      assert.equal(closed, true)
      assert.equal(testAgent.actions.executing, false)
      const terminals = (await eventsFor('Cancel' + reason)).filter(event => event.type === 'finished')
      assert.equal(terminals.length, 1, `${reason} cancellation writes one terminal record`)
    }
    console.log('codex session fixtures passed: compound/lint/false domain result/unawaited SDK drain/partial/stop/owned transport/tool-result wait/phases/cancellation')
  } finally {
    process.chdir(oldCwd)
    if (oldBin === undefined) delete process.env.MINDCRAFT_CODEX_BIN; else process.env.MINDCRAFT_CODEX_BIN = oldBin
    if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome
    if (oldSessionStore === undefined) delete process.env.MINDCRAFT_CODEX_SESSIONS_DIR; else process.env.MINDCRAFT_CODEX_SESSIONS_DIR = oldSessionStore
    await fs.rm(root, { recursive: true, force: true })
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
