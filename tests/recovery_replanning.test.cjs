'use strict'

const assert = require('node:assert/strict')
const { mkdtemp, mkdir, readFile, rm, writeFile } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { EventEmitter } = require('node:events')

const node = '/home/akito/.cache/mindcraft-play/node-npm-cache/_npx/337e068089ca04e3/node_modules/node-linux-x64/bin/node'

function vector(x = 0, y = 64, z = 0) {
  return {
    x, y, z,
    clone() { return vector(this.x, this.y, this.z) },
    distanceTo(other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) }
  }
}

async function makeModeFixture({ narrate = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'recovery-replanning-'))
  const agentDir = path.join(root, 'src/agent')
  await mkdir(path.join(agentDir, 'library'), { recursive: true })
  await mkdir(path.join(root, 'src/utils'), { recursive: true })
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}')
  await writeFile(path.join(agentDir, 'modes.js'), await readFile(path.join(__dirname, '../src/agent/modes.js')))
  await writeFile(path.join(agentDir, 'settings.js'), `export default { narrate_behavior: ${narrate} }\n`)
  await writeFile(path.join(agentDir, 'library/skills.js'), 'export async function moveAway(bot, distance) { bot.fixtureMoves.push(distance); if (bot.fixtureMoveError) throw bot.fixtureMoveError } export async function defendSelf(bot) { bot.fixtureDefenses = (bot.fixtureDefenses ?? 0) + 1; return bot.fixtureDefenseResult ?? true } export async function avoidEnemies(bot) { return bot.fixtureRetreatResult ?? true } export function initSurfaceSwimming() {} export function surfaceSwimmingHeld() { return false } export function waterNeedsRecovery() { return true } export function observedHazard(bot) { return bot.fixtureHazard ?? null } export function ownsNavigationHazardRecovery() { return false } export async function escapeHazard(bot) { bot.fixtureEscapes.push(bot.fixtureHazard); if (bot.fixtureEscapeError) throw bot.fixtureEscapeError; return true }\n')
  await writeFile(path.join(agentDir, 'library/world.js'), 'export function getNearestBlock() { return null } export function getNearbyEntities(bot) { return bot.fixtureEnemies || [] } export async function getNearbyThreats(bot) { return getNearbyEntities(bot).filter(e => !e.blocked) } export function getNearestEntityWhere(bot, predicate) { return getNearbyEntities(bot).find(predicate) } export async function isClearPath() { return true } export function isRangedThreat(e) { return [\'skeleton\'].includes(e.name) || e.heldItem?.name === \'trident\' }\n')
  await writeFile(path.join(root, 'src/utils/mcdata.js'), 'export function isHostile(entity) { return entity.type === "hostile" }; export function isHuntable() { return false }\n')
  const { initModes } = await import(pathToFileURL(path.join(agentDir, 'modes.js')))
  const position = vector()
  const recoveryResults = []
  const automaticMessages = []
  const cleanKills = []
  const calls = { stop: [], run: [], chat: [] }
  const manager = {
    currentActionLabel: 'action:fixture-old',
    currentAction: { id: 41, phase: 'running' },
    intentEpoch: 7,
    userStopped: false,
    resume_func: null,
    async stop(reason) {
      calls.stop.push({ reason, actionId: this.currentAction?.id ?? null })
      if (this.stopGate) return this.stopGate
      const result = this.stopResult || { stopped: true, reason, actionId: this.currentAction?.id ?? null, phase: `stopped:${reason}` }
      if (result.stopped) {
        this.currentAction = null
        this.currentActionLabel = ''
      }
      return result
    },
    getCancellationContext() {
      return this.currentAction ? { actionId: this.currentAction.id } : null
    },
    setPhase(phase, actionId) { calls.phase = { phase, actionId }; return true },
    async runAction(label, fn, options) {
      calls.run.push({ label, timeout: options.timeout })
      const actionId = 42
      this.currentAction = { id: actionId, phase: 'running' }
      this.currentActionLabel = label
      try {
        await fn()
        const result = this.recoveryResult || { success: true, interrupted: false, timedout: false, reason: null, actionId, phase: 'completed' }
        return { ...result, actionId }
      } catch (error) {
        return { success: false, message: String(error), interrupted: false, timedout: false, reason: 'error', actionId, phase: 'failed' }
      } finally {
        this.currentAction = null
        this.currentActionLabel = ''
      }
    }
  }
  const agent = {
    bot: {
      entity: { position },
      isAlive: true, health: 20,
      targetDigBlock: null,
      fixtureMoves: [],
      fixtureEscapes: [],
      interrupt_code: false,
      modes: null,
      cleanKill(reason) { cleanKills.push(reason) },
      clearControlStates() {}
    },
    actions: manager,
    task: null,
    prompter: { getInitModes: () => null },
    self_prompter: { isActive: () => false, stopLoop() {} },
    isIdle: () => false,
    shut_up: !narrate,
    onRecoveryResult(result) { recoveryResults.push(result) },
    handleMessage(...args) { automaticMessages.push(args) },
    openChat(message) { calls.chat.push(message) }
  }
  Object.setPrototypeOf(agent.bot, EventEmitter.prototype)
  EventEmitter.call(agent.bot)
  initModes(agent)
  const allModesOff = Object.fromEntries(['self_preservation', 'cowardice', 'hunting', 'item_collecting', 'torch_placing', 'elbow_room', 'self_defense', 'follow_player', 'cheat'].map(name => [name, false]))
  agent.bot.modes.loadJson(allModesOff)
  return { root, agent, calls, recoveryResults, automaticMessages, cleanKills }
}

async function updateUntil(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error('fixture condition did not become true')
}

async function testDeathStopsModesUntilRespawn() {
  const fixture = await makeModeFixture()
  try {
    const { agent, calls } = fixture
    const bot = agent.bot
    bot.blockAt = () => ({ name: 'air' })
    bot.entity.position.offset = () => bot.entity.position
    bot.fixtureEnemies = [{ id: 1, name: 'zombie', type: 'hostile', position: vector(2) }]
    bot.modes.loadJson({ self_preservation: true, cowardice: true, self_defense: true })
    bot.lastDamageTime = Date.now()
    bot.lastDamageTaken = 20
    bot.health = 0
    bot.isAlive = false
    bot.emit('death')
    for (const enabled of [
      { self_preservation: true, cowardice: false, self_defense: false },
      { self_preservation: false, cowardice: true, self_defense: false },
      { self_preservation: false, cowardice: false, self_defense: true }
    ]) {
      bot.modes.loadJson(enabled)
      await bot.modes.update()
      assert.equal(calls.run.length, 0, 'no danger mode starts while dead')
    }
    bot.modes.loadJson({ self_preservation: true, cowardice: true, self_defense: true })
    assert.equal(bot.lastDamageTime, 0, 'fatal damage does not carry into the next life')
    bot.isAlive = true
    await bot.modes.update()
    assert.equal(calls.run.length, 0, 'zero health still blocks modes during respawn')
    bot.health = 20
    bot.food = 20
    await bot.modes.update()
    assert.equal(calls.run[0].label, 'mode:self_defense', 'defense resumes for a real threat after respawn')
    assert.deepEqual(bot.fixtureMoves, [], 'fatal damage does not start a flight after respawn')
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
}

async function testQueuedReflexDoesNotCrossDeath() {
  const fixture = await makeModeFixture()
  try {
    const { agent, calls } = fixture
    const bot = agent.bot
    bot.blockAt = () => ({ name: 'air' })
    bot.entity.position.offset = () => bot.entity.position
    bot.lastDamageTime = Date.now()
    bot.lastDamageTaken = 4
    bot.health = 4
    bot.modes.loadJson({ self_preservation: true })
    let start
    agent.actions.runAction = async (label, fn) => {
      calls.run.push({ label })
      await new Promise(resolve => { start = resolve })
      await fn()
      return { success: true, message: 'ok', interrupted: false }
    }
    await bot.modes.update()
    assert.equal(calls.run.length, 1)
    bot.isAlive = false
    bot.health = 0
    bot.emit('death')
    bot.isAlive = true
    bot.health = 20
    start()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(bot.fixtureMoves, [], 'queued flight from the prior life never runs')
    assert.deepEqual(fixture.automaticMessages, [], 'an obsolete flight does not request replanning')
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
}

async function testStationaryActionIsNotInterrupted() {
  const fixture = await makeModeFixture()
  try {
    const { modes } = fixture.agent.bot
    assert.equal(modes.exists('unstuck'), false)
    modes.loadJson({ unstuck: true }) // old profiles and saved memory remain readable
    assert.equal(Object.hasOwn(modes.getJson(), 'unstuck'), false)
    assert.doesNotMatch(modes.getDocs(), /unstuck/)
    assert.doesNotMatch(modes.getMiniDocs(), /unstuck/)
    const oldNow = Date.now
    let now = oldNow()
    Date.now = () => now
    try {
      await modes.update()
      now += 60000
      await modes.update()
    } finally { Date.now = oldNow }
    assert.deepEqual(fixture.calls.stop, [])
    assert.deepEqual(fixture.calls.run, [])
    assert.deepEqual(fixture.agent.bot.fixtureMoves, [])
    assert.deepEqual(fixture.recoveryResults, [])
    assert.deepEqual(fixture.automaticMessages, [])
    assert.equal(fixture.agent.actions.currentAction.id, 41)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
}

async function testSingleMeleeDefenseBeforeFlight() {
  const zombie = { id: 1, name: 'zombie', type: 'hostile', position: vector(2), metadata: { 16: false } }
  const scenarios = [
    { name: 'unarmed adult zombie', expected: 'self_defense' },
    { name: 'blocked skeleton does not force escape from reachable melee', enemies: [{ ...zombie, id: 2, name: 'skeleton', blocked: true }, zombie], expected: 'self_defense' },
    { name: 'blocked nearest enemy does not mask a reachable threat', enemies: [{ ...zombie, blocked: true }, { ...zombie, id: 2, name: 'skeleton' }], damaged: true, expected: 'cowardice' },
    { name: 'low health', health: 9.5, expected: 'cowardice' },
    { name: 'cannot sprint', food: 6, expected: 'cowardice' },
    { name: 'baby zombie', enemies: [{ ...zombie, metadata: { 16: true } }], expected: 'self_defense' },
    { name: 'adult flag omitted at its protocol default', enemies: [{ ...zombie, metadata: {} }], expected: 'self_defense' },
    { name: 'age metadata is not required', enemies: [{ ...zombie, metadata: undefined }], expected: 'self_defense' },
    ...['husk', 'zombie_villager', 'drowned', 'spider'].map(name => ({ name, enemies: [{ ...zombie, name }], expected: 'self_defense' })),
    { name: 'ranged drowned', enemies: [{ ...zombie, name: 'drowned', heldItem: { name: 'trident' } }], damaged: true, expected: 'cowardice' },
    { name: 'armed zombie', enemies: [{ ...zombie, heldItem: { name: 'iron_sword' } }], expected: 'cowardice' },
    { name: 'swimming bot', swimming: true, expected: 'cowardice' },
    { name: 'enemy in water', block: { name: 'water' }, expected: 'cowardice' },
    { name: 'target terrain unknown', block: null, expected: 'cowardice' },
    { name: 'ranged skeleton after recent damage', enemies: [{ ...zombie, name: 'skeleton' }], damaged: true, expected: 'cowardice' },
    { name: 'ranged skeleton at low health', health: 9.5, enemies: [{ ...zombie, name: 'skeleton' }], expected: 'cowardice' },
    { name: 'undamaged bot fights a close ranged mob instead of fleeing', enemies: [{ ...zombie, name: 'skeleton' }], expected: 'self_defense' },
    { name: 'creeper', enemies: [{ ...zombie, name: 'creeper' }], expected: 'self_defense' },
    { name: 'creeper at low health', health: 9.5, enemies: [{ ...zombie, name: 'creeper' }], expected: 'cowardice' },
    { name: 'multiple enemies', enemies: [zombie, { ...zombie, id: 2 }], expected: 'cowardice' },
    { name: 'healthy pair', health: 20, enemies: [zombie, { ...zombie, id: 2 }], expected: 'self_defense' },
    { name: 'healthy group of three', health: 20, enemies: [zombie, { ...zombie, id: 2 }, { ...zombie, id: 3 }], expected: 'self_defense' },
    { name: 'four opponents', health: 20, enemies: [1, 2, 3, 4].map(id => ({ ...zombie, id })), expected: 'cowardice' },
    { name: 'mixed melee pair', health: 20, enemies: [zombie, { ...zombie, id: 2, name: 'spider' }], expected: 'self_defense' },
    { name: 'poison mixed into a group', health: 20, enemies: [zombie, { ...zombie, id: 2, name: 'cave_spider' }], expected: 'cowardice' },
    { name: 'ranged mixed into a group after recent damage', health: 20, enemies: [zombie, { ...zombie, id: 2, name: 'skeleton' }], damaged: true, expected: 'cowardice' },
    { name: 'undamaged ranged mob does not stop defense against melee', health: 20, enemies: [zombie, { ...zombie, id: 2, name: 'skeleton' }], expected: 'self_defense' },
    { name: 'defense off', defense: false, expected: 'cowardice' },
    { name: 'defense paused by a skill', paused: true, expected: 'cowardice' }
  ]
  for (const scenario of scenarios) {
    const fixture = await makeModeFixture()
    try {
      const { agent } = fixture
      Object.assign(agent.bot, { health: scenario.health ?? 10, food: scenario.food ?? 7,
        fixtureEnemies: scenario.enemies ?? [zombie], lastDamageTime: scenario.damaged ? Date.now() : 0 })
      agent.bot.entity.isInWater = scenario.swimming ?? false
      agent.bot.blockAt = () => Object.hasOwn(scenario, 'block') ? scenario.block : { name: 'air' }
      agent.bot.modes.loadJson({ cowardice: true, self_defense: scenario.defense ?? true })
      if (scenario.paused) agent.bot.modes.pause('self_defense')
      await agent.bot.modes.update()
      await updateUntil(() => fixture.calls.run.length > 0 && agent.actions.currentAction === null)
      assert.equal(fixture.calls.run[0].label, `mode:${scenario.expected}`, scenario.name)
      assert.equal(fixture.calls.run.length, 1, 'one behavior owns the encounter')
    } finally { await rm(fixture.root, { recursive: true, force: true }) }
  }
}

async function testFailedRetreatWaitsForChangedEncounter() {
  const fixture = await makeModeFixture()
  try {
    const { agent, calls } = fixture
    const enemy = { id: 1, name: 'zombie', type: 'hostile', position: vector(5) }
    Object.assign(agent.bot, { health: 1, food: 5, fixtureEnemies: [enemy], fixtureRetreatResult: false })
    agent.bot.blockAt = () => ({ name: 'air' })
    agent.bot.modes.loadJson({ cowardice: true, self_defense: true })
    await agent.bot.modes.update()
    await updateUntil(() => calls.run.length === 1 && agent.actions.currentAction === null)
    for (let i = 0; i < 3; i++) await agent.bot.modes.update()
    assert.equal(calls.run.length, 1, 'unchanged failed escape neither repeats nor starts fighting')
    assert.deepEqual(fixture.automaticMessages, [], 'failed escape does not report successful recovery')
    agent.bot.emit('blockUpdate', null, { position: vector(1) })
    await agent.bot.modes.update()
    await updateUntil(() => calls.run.length === 2 && agent.actions.currentAction === null)
    enemy.position = vector(6)
    for (let i = 0; i < 3; i++) await agent.bot.modes.update()
    assert.equal(calls.run.length, 2, 'a chasing enemy changing cells does not restart a failed escape')
    agent.bot.fixtureEnemies = [enemy, { ...enemy, id: 2, position: vector(7) }]
    await agent.bot.modes.update()
    await updateUntil(() => calls.run.length === 3 && agent.actions.currentAction === null)
    agent.bot.fixtureEnemies = [enemy]
    enemy.blocked = true
    await agent.bot.modes.update()
    assert.equal(calls.run.length, 3, 'wall-separated enemy does not interrupt work')
    // An enemy that catches up after a failed escape is fought, not ignored.
    agent.bot.fixtureRetreatResult = false
    enemy.blocked = false
    enemy.position = vector(6)
    await agent.bot.modes.update()
    await updateUntil(() => calls.run.length === 4 && agent.actions.currentAction === null)
    enemy.position = vector(2)
    await agent.bot.modes.update()
    await updateUntil(() => calls.run.length === 5 && agent.actions.currentAction === null)
    assert.equal(calls.run[4].label, 'mode:self_defense', 'a cornered bot fights an enemy within attack range')
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
}

// mindcraft-qa seeded-night-bones, 2026-11-29: defendSelf stalled against a
// spider wedged below the bot. A failed defense is not restarted against the
// same unmoved enemy, but one that moves, attacks or is joined by another is
// fought again, and an interrupted defense is not treated as a failure.
async function testFailedDefenseWaitsForChangedEnemy() {
  const fixture = await makeModeFixture()
  try {
    const { agent, calls } = fixture
    const spider = { id: 463, name: 'spider', type: 'hostile', position: vector(2.7, 62.1, 2.7) }
    Object.assign(agent.bot, { health: 20, food: 20, lastDamageTime: 0, fixtureEnemies: [spider], fixtureDefenseResult: false })
    agent.bot.blockAt = () => ({ name: 'air' })
    agent.bot.modes.loadJson({ cowardice: true, self_defense: true })
    const settle = count => updateUntil(() => agent.bot.fixtureDefenses === count && agent.actions.currentAction === null)
    await agent.bot.modes.update()
    await settle(1)
    for (let i = 0; i < 3; i++) await agent.bot.modes.update()
    assert.equal(agent.bot.fixtureDefenses, 1, 'a failed defense against the same unmoved enemy is not restarted')
    assert.deepEqual(calls.run.map(run => run.label), ['mode:self_defense'], 'cowardice does not take over the suppressed encounter')

    spider.position = vector(2.9, 62.4, 2.6)
    await agent.bot.modes.update()
    assert.equal(agent.bot.fixtureDefenses, 1, 'movement within the same block is not a changed enemy')
    spider.position = vector(1.5, 62, 2.5)
    await agent.bot.modes.update()
    await settle(2)
    agent.bot.lastDamageTime = Date.now()
    await agent.bot.modes.update()
    await settle(3)
    agent.bot.fixtureEnemies = [spider, { id: 464, name: 'zombie', type: 'hostile', position: vector(6, 64, 0) }]
    await agent.bot.modes.update()
    await settle(4)
    agent.bot.emit('blockUpdate', null, { position: vector(1, 63, 1) })
    await agent.bot.modes.update()
    await settle(5)
    agent.bot.entity.position = vector(1, 64, 0)
    await agent.bot.modes.update()
    await settle(6)
    for (let i = 0; i < 3; i++) await agent.bot.modes.update()
    assert.equal(agent.bot.fixtureDefenses, 6, 'an attack, a new enemy, terrain or a bot move each allow one retry')

    agent.bot.fixtureEnemies = []
    await agent.bot.modes.update()
    agent.bot.fixtureEnemies = [spider]
    await agent.bot.modes.update()
    await settle(7)

    // A defense that is interrupted rather than failed stays eligible.
    agent.bot.fixtureEnemies = [{ ...spider, id: 465 }]
    agent.bot.interrupt_code = true
    await agent.bot.modes.update()
    await settle(8)
    agent.bot.interrupt_code = false
    await agent.bot.modes.update()
    await settle(9)
    await agent.bot.modes.update()
    assert.equal(agent.bot.fixtureDefenses, 9, 'the uninterrupted failure is suppressed again')
    agent.bot.fixtureDefenseResult = true
    agent.bot.lastDamageTime = Date.now() + 1
    await agent.bot.modes.update()
    await settle(10)
    await agent.bot.modes.update()
    await settle(11)
    assert.equal(agent.bot.fixtureDefenses, 11, 'a successful defense leaves the next encounter eligible')
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
}

// mindcraft-qa seeded-glass, 2026-11-28: with its head frozen into ice the bot
// took damage at critical health, and the flight failed in about 50 ms and
// re-fired on every mode update (18-28 times in 60 s).
async function testCriticalHealthFlightAndSuffocation() {
  const fixture = await makeModeFixture()
  try {
    const { agent, calls } = fixture
    const cell = vector(11.3, 61, 49.5)
    cell.offset = (x, y, z) => vector(cell.x + x, cell.y + y, cell.z + z)
    agent.bot.entity.position = cell
    Object.assign(agent.bot, { health: 4.7, lastDamageTaken: 2, lastDamageTime: Date.now(), fixtureHazard: 'suffocation',
      fixtureMoveError: new Error('No reachable surface aim point found.') })
    agent.bot.blockAt = point => ({ name: point.y >= 62 ? 'ice' : 'water' })
    agent.bot.modes.loadJson({ self_preservation: true })
    await agent.bot.modes.update()
    await updateUntil(() => calls.run.length === 1 && agent.actions.currentAction === null)
    assert.deepEqual(agent.bot.fixtureEscapes, ['suffocation'], 'eyes inside a block start hazard egress')
    assert.deepEqual(agent.bot.fixtureMoves, [], 'not the critical-health flight')

    agent.bot.fixtureHazard = null
    for (let i = 0; i < 5; i++) {
      agent.bot.lastDamageTime = Date.now()
      await agent.bot.modes.update()
      await updateUntil(() => agent.actions.currentAction === null)
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.deepEqual(agent.bot.fixtureMoves, [20], 'a flight that failed from this cell is not re-fired by new damage')
    agent.bot.emit('blockUpdate', null, { position: vector(12, 62, 49) })
    await agent.bot.modes.update()
    await updateUntil(() => agent.bot.fixtureMoves.length === 2 && agent.actions.currentAction === null)
    await new Promise(resolve => setImmediate(resolve))
    agent.bot.entity.position = Object.assign(vector(14.5, 61, 49.5), { offset: (x, y, z) => vector(14.5 + x, 61 + y, 49.5 + z) })
    agent.bot.fixtureMoveError = null
    await agent.bot.modes.update()
    await updateUntil(() => agent.bot.fixtureMoves.length === 3 && agent.actions.currentAction === null)
    await new Promise(resolve => setImmediate(resolve))
    await agent.bot.modes.update()
    await updateUntil(() => agent.bot.fixtureMoves.length === 4 && agent.actions.currentAction === null)
    assert.deepEqual(agent.bot.fixtureMoves, [20, 20, 20, 20], 'changed terrain or cell retries, and a working flight keeps fleeing')
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
}

// A reflex that fails at once re-fires on every 300 ms mode update. Its
// narration once reached chat 25 times in 4 s and the server kicked the bot for
// spam (mindcraft-qa seeded-glass, 2026-11-28).
async function testReflexNarrationCannotFloodChat() {
  const fixture = await makeModeFixture({ narrate: true })
  const oldNow = Date.now
  let now = oldNow()
  Date.now = () => now
  try {
    const { agent, calls } = fixture
    Object.assign(agent.bot, { health: 20, food: 20, lastDamageTime: 0, fixtureHazard: 'lava',
      fixtureEscapeError: new Error('fixture egress fails at once'), inventory: { findInventoryItem: () => null } })
    agent.bot.entity.position = Object.assign(vector(), { offset: () => vector(0, 65, 0) })
    agent.bot.blockAt = () => ({ name: 'lava', position: vector() })
    agent.bot.modes.loadJson({ self_preservation: true })
    for (let i = 0; i < 25; i++) {
      await agent.bot.modes.update()
      await updateUntil(() => calls.run.length === i + 1 && agent.actions.currentAction === null)
      await new Promise(resolve => setImmediate(resolve))
      now += 160
    }
    assert.equal(agent.bot.fixtureEscapes.length, 25, 'the reflex itself still retries')
    assert.deepEqual(calls.chat, ["I'm on fire!"], 'a repeated reflex line reaches chat once')
    assert.equal(agent.bot.modes.flushBehaviorLog().split('\n').filter(line => line === "I'm on fire!").length, 25,
      'the behavior log keeps every narration line')
    now += 30000
    await agent.bot.modes.update()
    await updateUntil(() => calls.run.length === 26 && agent.actions.currentAction === null)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.chat.length, 2, 'the same line returns after its repeat window')
    agent.bot.fixtureHazard = null
    agent.bot.modes.loadJson({ self_preservation: false, cowardice: true })
    agent.bot.fixtureEnemies = [{ id: 1, name: 'zombie', type: 'hostile', position: vector(2) }]
    agent.bot.fixtureRetreatResult = true
    await agent.bot.modes.update()
    await updateUntil(() => calls.run.length === 27 && agent.actions.currentAction === null)
    assert.equal(calls.chat.length, 2, 'a different line inside the minimum interval is held back')
    now += 2000
    agent.bot.fixtureEnemies = [{ id: 2, name: 'zombie', type: 'hostile', position: vector(2) }]
    await new Promise(resolve => setImmediate(resolve))
    await agent.bot.modes.update()
    await updateUntil(() => calls.run.length === 28 && agent.actions.currentAction === null)
    assert.deepEqual(calls.chat, ["I'm on fire!", "I'm on fire!", 'Aaa! A zombie!'], 'narration resumes after the interval')
  } finally {
    Date.now = oldNow
    await rm(fixture.root, { recursive: true, force: true })
  }
}

async function makeAgentFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'recovery-agent-'))
  const put = async (relative, content) => {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  await put('package.json', '{"type":"module"}')
  await put('src/agent/agent.js', await readFile(path.join(__dirname, '../src/agent/agent.js')))
  await put('src/agent/library/observation_scope.js', await readFile(path.join(__dirname, '../src/agent/library/observation_scope.js')))
  await put('src/utils/message_targets.js', await readFile(path.join(__dirname, '../src/utils/message_targets.js')))
  await put('src/agent/action_manager.js', await readFile(path.join(__dirname, '../src/agent/action_manager.js')))
  await put('src/agent/library/operation_context.js', await readFile(path.join(__dirname, '../src/agent/library/operation_context.js')))
  await put('src/agent/library/protected_areas.js', await readFile(path.join(__dirname, '../src/agent/library/protected_areas.js')))
  await put('src/agent/self_prompter.js', await readFile(path.join(__dirname, '../src/agent/self_prompter.js')))
  const stubs = {
    'src/agent/history.js': 'export class History {}',
    'src/agent/coder.js': 'export class Coder {}',
    'src/agent/vision/vision_interpreter.js': 'export class VisionInterpreter {}',
    'src/models/prompter.js': 'export class Prompter {}',
    'src/agent/modes.js': 'export function initModes() {}',
    'src/utils/mcdata.js': 'export function initBot() {}',
    'src/agent/commands/index.js': `
export function containsCommand(message) { return String(message || '').match(/![A-Za-z]+/)?.[0] || null }
export function commandExists(name) { return ['!stats', '!go', '!stall', '!stop', '!restart'].includes(name) }
export function isAction(name) { return name === '!go' || name === '!stall' || name === '!stop' || name === '!restart' }
export function truncCommandMessage(message) { return message }
export function blacklistCommands() {}
export async function executeCommand(agent, message) {
  if (message.startsWith('!stats')) { agent.fixtureStats++; return 'fixture stats' }
  if (message.startsWith('!stop')) { await agent.actions.stop('user'); return 'stopped' }
  if (message.startsWith('!restart')) { agent.cleanKill('restart'); return 'restarted' }
  if (message.startsWith('!go') || message.startsWith('!stall')) {
    return agent.actions.runAction('action:go', async () => {
      agent.fixtureActionStarts++
      if (agent.fixtureActionGate) await agent.fixtureActionGate
      if (message.startsWith('!go')) agent.bot.inventory.fixtureItems.push({ type: 1, name: 'stone', metadata: 0, count: 1 })
    }, { timeout: 0 })
  }
  return null
}
`,
    'src/agent/npc/controller.js': 'export class NPCContoller {}',
    'src/agent/memory_bank.js': 'export class MemoryBank {}',
    'src/agent/places.js': 'export function createPlacesFacade() { return {} }',
    'src/agent/conversation.js': `export default { isOtherAgent() { return false }, responseScheduledFor() { return false }, initAgent() {}, endAllConversations() {} }`,
    'src/utils/translator.js': 'export async function handleTranslation(text) { return text }; export async function handleEnglishTranslation(text) { return text }',
    'src/agent/vision/browser_viewer.js': 'export function addBrowserViewer() {}',
    'src/agent/mindserver_proxy.js': 'export const serverProxy = { shutdown() {}, login() {}, getNumOtherAgents() { return 0 } }; export function sendOutputToServer() {}',
    'src/agent/settings.js': 'export default { max_commands: 4, profile: {}, task: null, blocked_actions: [], show_command_syntax: "full", only_chat_with: [], speak: false, chat_ingame: false }',
    'src/agent/tasks/tasks.js': 'export class Task {}',
    'src/agent/speak.js': 'export function speak() {}',
    'src/agent/connection_handler.js': 'export function log() {}; export function validateNameFormat() { return { success: true } }; export function handleDisconnection() { return { msg: "" } }',
  }
  for (const [relative, content] of Object.entries(stubs)) await put(relative, content)
  const { Agent } = await import(pathToFileURL(path.join(root, 'src/agent/agent.js')))
  const { ActionManager } = await import(pathToFileURL(path.join(root, 'src/agent/action_manager.js')))
  const { SelfPrompter } = await import(pathToFileURL(path.join(root, 'src/agent/self_prompter.js')))
  const agent = Object.create(Agent.prototype)
  Object.assign(agent, {
    name: 'fixture-bot', shut_up: false, _userIntentGeneration: 0, _messageGeneration: 0,
    _recoverySeen: new Set(), _activeRecoveryId: null, _recoveryPromptCommand: false, _recoveryAdmissionId: null,
    fixtureStats: 0, fixtureActionStarts: 0, cleanKills: 0,
    bot: Object.assign(new EventEmitter(), {
      output: '', interrupt_code: false, inventoryUnconfirmed: false,
      entity: { position: { x: 0, y: 64, z: 0 } },
      inventory: { fixtureItems: [], items() { return [...this.fixtureItems] } },
      modes: { flushBehaviorLog() { return '' } },
    }),
    history: { add() { return true }, save() {}, getHistory() { return [] } },
    prompter: { responses: [], calls: 0, async promptConvo() { this.calls++; const response = this.responses.shift(); return await (typeof response === 'function' ? response() : response) } },
    routeResponse() {}, async openChat() {}, checkTaskDone: async () => {},
    cleanKill() { this.cleanKills++ },
    requestInterrupt() { this.bot.interrupt_code = true },
    clearBotLogs() { this.bot.output = ''; this.bot.interrupt_code = false },
    isIdle() { return !this.actions.executing },
  })
  agent.actions = new ActionManager(agent)
  agent.self_prompter = new SelfPrompter(agent)
  return { root, agent }
}

async function testAgentIntentAndRecoveryAdmission() {
  const fixture = await makeAgentFixture()
  try {
    const { agent } = fixture
    let releaseAction
    const actionTail = new Promise(resolve => { releaseAction = resolve })
    const existing = agent.actions.runAction('action:existing', async () => { await actionTail }, { timeout: 0 })
    await updateUntil(() => agent.actions.executing)
    const epoch = agent.actions.intentEpoch
    const generation = agent._messageGeneration
    await agent.handleMessage('player', '!stats')
    assert.equal(agent.fixtureStats, 1)
    assert.equal(agent.actions.executing, true, 'read-only query leaves the active action running')
    assert.equal(agent.actions.intentEpoch, epoch, 'read-only query does not create a user intent')
    assert.equal(agent._messageGeneration, generation, 'read-only query does not invalidate in-flight replies')
    releaseAction()
    await existing

    let releaseOldResponse
    agent.prompter.responses.push(() => new Promise(resolve => { releaseOldResponse = resolve }))
    agent.prompter.responses.push('I am considering this request without issuing a command.')
    const oldResponse = agent.handleMessage('player', 'do the older task')
    await updateUntil(() => typeof releaseOldResponse === 'function')
    const latestResponse = agent.handleMessage('player', 'do the newer task')
    await latestResponse
    releaseOldResponse('!go')
    assert.equal(await oldResponse, false, 'late LLM response is invalidated by a newer explicit human instruction')
    assert.equal(agent.fixtureActionStarts, 0, 'stale response cannot start an action')

    const recoveryId = 'fixture-recovery-1'
    agent._activeRecoveryId = recoveryId
    agent.actions.pauseForRecovery()
    let releaseRecoveryResponse
    agent.prompter.responses.push(() => new Promise(resolve => { releaseRecoveryResponse = resolve }))
    const recoveryPrompt = agent.handleMessage('system', 'bounded recovery request', 1, { recoveryId, generation: agent._messageGeneration })
    await updateUntil(() => typeof releaseRecoveryResponse === 'function')
    assert.equal((await agent.actions.runAction('mode:ambient', async () => {}, { timeout: 0 })).reason, 'recovery-paused')
    assert.equal((await agent.actions.runAction('npc:move', async () => {}, { timeout: 0 })).reason, 'recovery-paused')
    assert.equal((await agent.actions.resumeAction()).reason, 'recovery-paused')
    assert.equal((await agent.actions.runAction('action:parallel', async () => {}, { timeout: 0 })).reason, 'recovery-paused', 'command admission is closed while the recovery LLM is still waiting')
    const queryGeneration = agent._messageGeneration
    await agent.handleMessage('player', '!stats')
    assert.equal(agent._messageGeneration, queryGeneration, 'read-only query does not invalidate or unlock a recovery prompt')

    let releaseAdmittedAction
    agent.fixtureActionGate = new Promise(resolve => { releaseAdmittedAction = resolve })
    agent.actions.last_action_time = Date.now()
    agent.actions.recent_action_counter = 6
    releaseRecoveryResponse('!go')
    await updateUntil(() => agent.fixtureActionStarts === 1)
    assert.equal(agent._recoveryPromptCommand, true)
    assert.equal(agent._recoveryAdmissionId, recoveryId)
    assert.equal((await agent.actions.runAction('mode:parallel', async () => {}, { timeout: 0 })).reason, 'recovery-paused', 'mode actions remain blocked while a recovery action runs')
    assert.equal((await agent.actions.runAction('npc:parallel', async () => {}, { timeout: 0 })).reason, 'recovery-paused', 'NPC actions remain blocked while a recovery action runs')
    assert.equal((await agent.actions.resumeAction()).reason, 'recovery-paused', 'resume remains blocked while a recovery action runs')
    releaseAdmittedAction()
    await recoveryPrompt
    await updateUntil(() => !agent.actions.recoveryPaused)
    assert.equal(agent._activeRecoveryId, null, 'observed normal inventory progress clears the recovery gate')
    assert.equal(agent.fixtureActionStarts, 1, 'the admitted recovery plan bypasses stale rapid-repeat counters for one real action')
    agent.actions.recoveryAttempts = 1
    agent.bot.inventory.fixtureItems = [{ type: 1, metadata: 0, name: 'stone', count: 2 }]
    await agent.actions.runAction('action:stack-rearrangement', async () => {
      agent.bot.inventory.fixtureItems = [
        { type: 1, metadata: 0, name: 'stone', count: 1 },
        { type: 1, metadata: 0, name: 'stone', count: 1 },
      ]
      agent.bot.entity.position.x += 0.1
    }, { timeout: 0 })
    assert.equal(agent.actions.recoveryAttempts, 1, 'stack splitting and sub-threshold position jitter do not reset recovery budget')
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
}

async function testRecoveryDedupAndUserStopRace() {
  const duplicate = await makeAgentFixture()
  try {
    const { agent } = duplicate
    agent._messageGeneration = 1
    agent.prompter.responses.push('No action available.')
    const event = { eventId: 77, kind: 'timeout', reason: 'timeout', interruptedAction: 'long-task', interruptedActionId: 12, stopResult: { stopped: true, reason: 'timeout', actionId: 12 } }
    assert.equal(agent.onRecoveryResult(event), true)
    assert.equal(agent.onRecoveryResult(event), false, 'duplicate stop callback is ignored')
    for (const [eventId, reason] of [[78, 'death'], [79, 'management'], [80, 'superseded'], [81, 'user']]) {
      assert.equal(agent.onRecoveryResult({ eventId, kind: reason, reason, stopResult: { stopped: true, reason } }), false, `${reason} does not start autonomous replanning`)
    }
    await updateUntil(() => agent.prompter.calls === 1)
    await updateUntil(() => agent._recoveryReportId === 'recovery-77')
    assert.equal(agent.prompter.calls, 1, 'one settled failure produces one internal recovery prompt')
    assert.equal(agent.actions.recoveryPaused, true, 'no-action recovery response leaves admission paused')
  } finally { await rm(duplicate.root, { recursive: true, force: true }) }

  const stopped = await makeAgentFixture()
  try {
    const { agent } = stopped
    agent._messageGeneration = 4
    agent._activeRecoveryId = 'recovery-stop-race'
    agent.actions.pauseForRecovery()
    let releaseLate
    agent.prompter.responses.push(() => new Promise(resolve => { releaseLate = resolve }))
    const pending = agent.handleMessage('system', 'replan', 1, { recoveryId: agent._activeRecoveryId, generation: agent._messageGeneration })
    await updateUntil(() => typeof releaseLate === 'function')
    await agent.handleMessage('player', '!stop')
    releaseLate('!go')
    assert.equal(await pending, false, 'user stop invalidates a late recovery model response')
    assert.equal(agent.fixtureActionStarts, 0, 'late recovery command cannot run after user stop')
    assert.equal(agent.actions.userStopped, true)
  } finally { await rm(stopped.root, { recursive: true, force: true }) }
}

async function testActionTimeoutHasSingleRecoveryOwner() {
  const fixture = await makeAgentFixture()
  try {
    const { agent } = fixture
    const results = []
    agent.onRecoveryResult = result => results.push(result)
    agent.actions._startTimeout = () => {
      setImmediate(() => { void agent.actions.stop('timeout') })
      return null
    }
    const waitForAbort = async () => {
      const { signal } = agent.actions.getCancellationContext()
      await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cooperatively stopped')), { once: true }))
    }

    const normalResult = await agent.actions.runAction('action:ordinary', waitForAbort, { timeout: 1 })
    await updateUntil(() => results.length === 1)
    assert.equal(normalResult.reason, 'timeout')
    assert.equal(results[0].interruptedAction, 'action:ordinary', 'ordinary action timeout still belongs to ActionManager')
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
}

async function testRapidRepeatRunsOneBoundedPlan() {
  const fixture = await makeAgentFixture()
  try {
    const { agent } = fixture
    agent.prompter.responses.push('!go')
    agent.actions.last_action_time = Date.now()
    agent.actions.recent_action_counter = 5
    let repeatedBodyCalls = 0
    const fastLoop = await agent.actions.runAction('action:repeat', async () => { repeatedBodyCalls++ }, { timeout: 0 })
    assert.equal(fastLoop.reason, 'rapid-repeat')
    await updateUntil(() => agent.fixtureActionStarts === 1 && !agent.actions.executing)
    assert.equal(repeatedBodyCalls, 0, 'the over-limit repeated body does not run')
    assert.equal(agent.fixtureActionStarts, 1, 'one new plan runs after the loop is stopped')
    assert.equal(agent.actions.recoveryPaused, false, 'observed inventory progress reopens admission')
    assert.equal(agent.actions.recoveryAttempts, 0, 'budget resets on observed normal progress')
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
}

async function testRecoveryBudgetExhaustionStaysConnected() {
  const fixture = await makeAgentFixture()
  try {
    const { agent } = fixture
    agent.prompter.responses.push('!stall', '!stall')
    const event = { eventId: 88, kind: 'timeout', reason: 'timeout', interruptedAction: 'stalled-goal', interruptedActionId: 14, stopResult: { stopped: true, reason: 'timeout', actionId: 14 } }
    agent.onRecoveryResult(event)
    await updateUntil(() => agent.prompter.calls === 2 && agent._recoveryReportId === 'recovery-88')
    assert.equal(agent.fixtureActionStarts, 2, 'the small plan budget permits two distinct attempts')
    assert.equal(agent.actions.recoveryAttempts, 3)
    assert.equal(agent.actions.recoveryPaused, true)
    assert.equal(agent.actions.executing, false)
    assert.equal(agent.cleanKills, 0, 'budget exhaustion keeps the agent process connected')
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
}

async function testModelCannotRestartButHumanCommandCan() {
  const fixture = await makeAgentFixture()
  try {
    const { agent } = fixture
    agent.prompter.responses.push('!restart', '!restart')
    await agent.handleMessage('player', 'Should you restart now?', 1)
    await agent.handleMessage('system', 'Continue and decide what to do.', 1)
    assert.equal(agent.cleanKills, 0, 'neither human-request LLM output nor system LLM output may restart the process')
    await agent.handleMessage('player', '!restart', 1)
    assert.equal(agent.cleanKills, 1, 'the literal forced human restart command remains available')
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
}

async function main() {
  const source = await readFile(path.join(__dirname, '../src/agent/modes.js'), 'utf8')
  assert.doesNotMatch(source, /agent\.cleanKill\(/, 'modes do not kill the bot from a detached timer')
  assert.match(source, /finally \{\s*mode\.active = false;/, 'all recovery outcomes clear mode.active')
  assert.match(source, /agent\.handleMessage\('system'/, 'mode-generated replanning stays an internal message')
  await testDeathStopsModesUntilRespawn()
  await testQueuedReflexDoesNotCrossDeath()
  await testStationaryActionIsNotInterrupted()
  await testSingleMeleeDefenseBeforeFlight()
  await testFailedRetreatWaitsForChangedEncounter()
  await testFailedDefenseWaitsForChangedEnemy()
  await testReflexNarrationCannotFloodChat()
  await testCriticalHealthFlightAndSuffocation()
  await testAgentIntentAndRecoveryAdmission()
  await testRecoveryDedupAndUserStopRace()
  await testActionTimeoutHasSingleRecoveryOwner()
  await testRapidRepeatRunsOneBoundedPlan()
  await testRecoveryBudgetExhaustionStaysConnected()
  await testModelCannotRestartButHumanCommandCan()
  console.log('recovery replanning tests passed')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
