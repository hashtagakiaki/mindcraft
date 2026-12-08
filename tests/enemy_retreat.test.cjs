'use strict'
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtemp, mkdir, readFile, writeFile, symlink, rm } = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { pathToFileURL } = require('node:url')
const { createRequire } = require('node:module')
const { moduleRoot, pathfinderFork } = require('./dependency_root.cjs')
const deps = moduleRoot(), req = createRequire(path.join(deps, 'package.json'))
const { goals, Movements } = pathfinderFork()
const AStar = pathfinderFork('./lib/astar'), Move = pathfinderFork('./lib/move')
const registry = req('prismarine-registry')('1.21.1'), Block = req('prismarine-block')(registry), Vec3 = req('vec3').Vec3
const WorldSync = req('prismarine-world/src/worldsync')
async function setup(root) {
  await mkdir(path.join(root, 'src/agent/library'), { recursive: true })
  await mkdir(path.join(root, 'src/utils'), { recursive: true })
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}')
  await symlink(deps, path.join(root, 'node_modules'))
  await writeFile(path.join(root, 'settings.js'), 'export default {}')
  await writeFile(path.join(root, 'src/agent/settings.js'), 'export default {narrate_behavior:false}')
  await writeFile(path.join(root, 'src/utils/mcdata.js'), 'export const isHostile=e=>e.type==="hostile"; export const isHuntable=()=>false; export const getBlockId=()=>1;')
  for (const name of ['skills', 'world', 'block_placement', 'block_interaction', 'operation_context', 'navigation_policy', 'navigation_progress', 'crafting_sync'])
    await writeFile(path.join(root, `src/agent/library/${name}.js`), await readFile(path.join(__dirname, `../src/agent/library/${name}.js`)))
  await writeFile(path.join(root, 'src/agent/modes.js'), await readFile(path.join(__dirname, '../src/agent/modes.js')))
  require('node:fs').cpSync(path.join(__dirname, '../src/vendor'), path.join(root, 'src/vendor'), { recursive: true })
}
function makeBot({ enclosed = false, raised = false, gap = false } = {}) {
  const bot = new EventEmitter()
  Object.assign(bot, { isAlive: true, health: 20, registry, game: { minY: 62 }, output: '', entities: {}, interrupt_code: false,
    entity: { id: 1, position: new Vec3(.5, raised ? 68 : 64, .5), height: 1.8, onGround: true },
    inventory: { items: () => [{ type: registry.itemsByName.dirt.id, name: 'dirt', count: 64 }] },
    modes: { pause() {} }, mutations: [], installed: [] })
  bot.blockAt = p => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
    if (Math.abs(x) > 40 || Math.abs(z) > 40 || y < 62 || y > 72) return null
    const wall = enclosed && (Math.abs(x) === 1 || Math.abs(z) === 1) && y < 67 && Math.abs(x) <= 1 && Math.abs(z) <= 1
    const name = y < 64 && !(gap && x === 2) || wall || raised && x === 0 && z === 0 && y < 68 ? 'stone' : 'air'
    const b = Block.fromStateId(registry.blocksByName[name].defaultState)
    b.position = new Vec3(x, y, z)
    return b
  }
  bot.world = { getBlock: p => bot.blockAt(p), raycast: WorldSync.prototype.raycast }
  const route = (m, start, goal, timeout = 100) => {
    m.allowEntityDetection = false
    const p = start.floored(), a = new AStar(new Move(p.x, p.y, p.z, m.countScaffoldingItems(), 0), m, goal, timeout, timeout, 35)
    let r = a.compute(); while (r.status === 'partial') r = a.compute()
    return r
  }
  bot.pathfinder = {
    getPathTo: (m, goal, timeout) => route(m, bot.entity.position, goal, timeout),
    *getPathFromTo(m, start, goal, options) { yield { result: route(m, start, goal, options.timeout) } },
    setMovements(m) { this.movements = m },
    setGoal(goal) { this.goal = goal; if (goal) bot.installed.push(goal) }, stop() { this.goal = null }
  }
  return bot
}
const enemy = (id, x, name = 'zombie') => ({ id, name, type: 'hostile', height: 1.8, position: new Vec3(x, 64, .5) })
async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-enemy-retreat-'))
  try {
    await setup(root)
    const world = await import(pathToFileURL(path.join(root, 'src/agent/library/world.js')))
    const skills = await import(pathToFileURL(path.join(root, 'src/agent/library/skills.js')))
    const { createOperationContext, runOwnedOperation } = await import(pathToFileURL(path.join(root, 'src/agent/library/operation_context.js')))
    const boxed = makeBot({ enclosed: true }), zombie = enemy(2, 4.5)
    const pausedModes = []
    boxed.modes.pause = mode => pausedModes.push(mode)
    boxed.entities[2] = zombie
    // This is the original admission rule, exercised with the real pathfinder.
    const old = new Movements(boxed); Object.assign(old, { canDig: false, canPlaceOn: false, canOpenDoors: false })
    const original = boxed.pathfinder.getPathTo(old, new goals.GoalNear(4, 64, 0, 1), 100)
    assert.equal(original.status, 'success')
    assert.ok(original.path.some(n => n.toPlace.length))
    assert.equal(await world.isClearPath(boxed, zombie), false)
    assert.deepEqual(await world.getNearbyThreats(boxed), [])
    assert.equal(await skills.avoidEnemies(boxed, 8), true)
    assert.ok(!pausedModes.includes('self_preservation'), 'retreat keeps survival responses enabled')
    assert.equal(await skills.attackNearest(boxed, 'squid'), false)
    assert.ok(!pausedModes.includes('self_preservation'), 'aquatic target search keeps survival responses enabled')
    assert.equal(boxed.installed.length, 0, 'wall-separated enemies never start retreat')
    const ledge = makeBot({ raised: true }); ledge.entities[2] = zombie
    assert.deepEqual(await world.getNearbyThreats(ledge), [], 'a downhill route does not let the mob climb a four-block ledge')
    const ranged = makeBot({ gap: true }); ranged.entities[2] = enemy(2, 4.5, 'skeleton')
    assert.equal((await world.getNearbyThreats(ranged)).length, 1, 'clear ranged attacks across a gap remain threats')
    const blockedRanged = makeBot({ enclosed: true }); blockedRanged.entities[2] = enemy(2, 4.5, 'skeleton')
    assert.deepEqual(await world.getNearbyThreats(blockedRanged), [], 'solid wall blocks ranged threats')
    const crowd = makeBot(); crowd.entities = { 2: enemy(2, -3.5), 3: enemy(3, 4.5) }
    crowd.pathfinder.setGoal = function (goal) {
      this.goal = goal
      if (!goal) return
      crowd.installed.push(goal)
      assert.equal(goal.goals.length, 2, 'one goal accounts for both opposing enemies')
      assert.ok(goal.heuristic(new Vec3(0, 64, 12)) < goal.heuristic(new Vec3(0, 64, 0)), 'escape heuristic points away from the group')
      assert.equal(goal.isEnd(new Vec3(-5, 64, 0)), false, 'escaping one enemy into the other is not a destination')
      const route = this.getPathTo(this.movements, goal, 100)
      assert.equal(route.status, 'success', 'real search finds a route away from the group')
      assert.ok(goal.isEnd(route.path.at(-1)))
      const end = route.path.at(-1)
      crowd.entity.position = new Vec3(end.x + .5, end.y, end.z + .5)
    }
    assert.equal(await skills.avoidEnemies(crowd, 8), true)
    assert.equal(crowd.installed.length, 1)
    assert.equal(crowd.pathfinder.goal, null)
    assert.equal(crowd.listenerCount('path_update'), 0)
    const stuck = makeBot(); stuck.entities[2] = zombie
    stuck.pathfinder.setGoal = function (goal) { this.goal = goal; if (goal) stuck.emit('path_update', { status: 'noPath' }) }
    assert.equal(await skills.avoidEnemies(stuck, 8), false, 'no retreat route fails explicitly')
    assert.equal(stuck.pathfinder.goal, null)
    const circling = makeBot(); circling.entities[2] = zombie
    const now = Date.now; let elapsed = 0
    Date.now = () => now() + elapsed
    circling.pathfinder.setGoal = function (goal) { this.goal = goal; if (goal) elapsed += 5100 }
    try { assert.equal(await skills.avoidEnemies(circling, 8), false, 'no distance progress terminates retreat') }
    finally { Date.now = now }
    const cancelled = makeBot(); cancelled.entities[2] = zombie; cancelled.interrupt_code = true
    assert.equal(await skills.avoidEnemies(cancelled, 8), false)
    assert.equal(cancelled.installed.length, 0)
    const { initModes } = await import(pathToFileURL(path.join(root, 'src/agent/modes.js')))
    const modeBot = makeBot(), threat = enemy(9, 4.5)
    modeBot.entities[9] = threat
    modeBot.health = 8
    modeBot.food = 14
    const modeEvents = [], runOptions = []
    const modeAgent = { bot: modeBot, name: 'FixtureBot', shut_up: true,
      prompter: { getInitModes: () => ({ self_preservation: false, cowardice: false, self_defense: true,
        hunting: false, item_collecting: false, torch_placing: false, elbow_room: false, idle_staring: false }) },
      self_prompter: { isActive: () => false, stopLoop() {} }, isIdle: () => true,
      actions: { currentActionLabel: '', currentAction: null, runAction: async (label, fn, options) => {
        runOptions.push({ label, options }); return { success: false, message: 'fixture' }
      } },
      openChat() {} }
    modeBot._mindcraftDiagnosticRecord = (type, detail) => modeEvents.push({ type, detail })
    initModes(modeAgent)
    await modeBot.modes.update()
    const modeDecisionEvent = modeEvents.find(event => event.type === 'mode_action_triggered')
    assert.equal(modeDecisionEvent.detail.sourceMode, 'self_defense')
    assert.equal(modeDecisionEvent.detail.reason, 'nearby_threat')
    assert.equal(modeDecisionEvent.detail.evidence.target.name, 'zombie')
    assert.equal(modeDecisionEvent.detail.evidence.observed.health, 8)
    assert.equal(runOptions[0].options.interruptionContext.decisionId, modeDecisionEvent.detail.decisionId)
    assert.equal(runOptions[0].options.interruptionContext.evidence.target.id, 9,
      'the mode decision ID and captured enemy/health evidence enter ActionManager together')
    // cowardice retreats only from imminent threats; the rest is left to the running action or self-defense.
    const triggeredMode = async ({ enemies, health = 20, food = 20, damagedAgoMs = null }) => {
      const bot = makeBot()
      for (const item of enemies) bot.entities[item.id] = item
      Object.assign(bot, { health, food, lastDamageTime: damagedAgoMs === null ? 0 : Date.now() - damagedAgoMs })
      const events = []
      bot._mindcraftDiagnosticRecord = (type, detail) => events.push({ type, detail })
      initModes({ ...modeAgent, bot, prompter: { getInitModes: () => ({ self_preservation: false, cowardice: true, self_defense: true,
        hunting: false, item_collecting: false, torch_placing: false, elbow_room: false, idle_staring: false }) } })
      await bot.modes.update()
      const event = events.find(item => item.type === 'mode_action_triggered')
      return event ? `${event.detail.sourceMode}:${event.detail.reason}` : null
    }
    assert.equal(await triggeredMode({ enemies: [enemy(20, 15.5, 'skeleton')] }), null,
      'a visible distant skeleton does not interrupt a healthy undamaged bot')
    assert.equal(await triggeredMode({ enemies: [enemy(20, 15.5, 'skeleton')], damagedAgoMs: 500 }), 'cowardice:dangerous_encounter',
      'recent damage makes a visible ranged mob a retreat threat')
    assert.equal(await triggeredMode({ enemies: [enemy(20, 15.5, 'skeleton')], health: 8 }), 'cowardice:dangerous_encounter',
      'low health makes a visible ranged mob a retreat threat')
    assert.equal(await triggeredMode({ enemies: [enemy(21, 4.5), enemy(22, 15.5, 'creeper')] }), 'self_defense:nearby_threat',
      'a distant creeper does not stop self-defense against a nearby zombie')
    assert.equal(await triggeredMode({ enemies: [enemy(22, 5.5, 'creeper')] }), 'self_defense:nearby_threat',
      'a healthy bot fights a lone creeper within the retreat distance')
    assert.equal(await triggeredMode({ enemies: [enemy(22, 5.5, 'creeper')], health: 8 }), 'cowardice:dangerous_encounter',
      'a low-health bot still retreats from a creeper within the retreat distance')
    // A navigation-owned egress suppresses both overhead and bucket reflexes.
    for (const [name, y, reason] of [['sand', 65, 'falling_block_overhead'], ['fire', 64, 'fire_or_lava_with_bucket']]) {
      for (const owned of [false, true]) {
        const bot = makeBot(), base = bot.blockAt, events = []
        if (name === 'sand') bot.entity.eyeHeight = 0.5
        bot.blockAt = p => {
          if (Math.floor(p.x) !== 0 || Math.floor(p.y) !== y || Math.floor(p.z) !== 0) return base(p)
          const block = Block.fromStateId(registry.blocksByName[name].defaultState)
          block.position = p.floored(); return block
        }
        bot.inventory.findInventoryItem = () => ({ name: 'water_bucket' })
        bot.pathfinder.goal = owned ? { observedEscape: () => false } : null
        if (name === 'fire' && !owned) {
          bot.pathfinder.goal = {}
          bot.pathfinder.movements = { allowSubmerged: true }
        }
        bot._mindcraftDiagnosticRecord = (type, detail) => events.push({ type, detail })
        initModes({ ...modeAgent, bot, isIdle: () => false,
          prompter: { getInitModes: () => ({ self_preservation: true, cowardice: false, self_defense: false,
            hunting: false, item_collecting: false, torch_placing: false, elbow_room: false, idle_staring: false }) },
          actions: { currentActionLabel: 'fixture', currentAction: null,
            runAction: async () => ({ success: false, message: 'fixture' }) } })
        await bot.modes.update()
        assert.equal(events.find(event => event.type === 'mode_action_triggered')?.detail.reason ?? null,
          owned ? null : reason, `${name}: only navigation or the mode handles the hazard`)
      }
    }
    // While retreat owns its route, the mode must not start a second egress.
    // The route watcher handles the falling oxygen and then resumes the retreat.
    {
      const bot = makeBot(), base = bot.blockAt, events = [], controls = new Map()
      bot.entities[2] = enemy(2, 4.5)
      bot.oxygenLevel = 20
      let underwater = false, modeHazard = null
      bot.blockAt = p => {
        const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
        if (x === 0 && z === 0 && ((modeHazard === 'sand' && y === 65) || (modeHazard === 'fire' && y === 64))) {
          const block = Block.fromStateId(registry.blocksByName[modeHazard].defaultState)
          block.position = p.floored(); return block
        }
        if (!underwater || x !== 0 || z !== 0 || (y !== 64 && y !== 65)) return base(p)
        const block = Block.fromStateId(registry.blocksByName.water.defaultState)
        block.position = p.floored(); return block
      }
      bot.setControlState = (key, value) => controls.set(key, value)
      bot.getControlState = key => controls.get(key) === true
      bot.inventory.findInventoryItem = () => ({ name: 'water_bucket' })
      bot._mindcraftDiagnosticRecord = (type, detail) => events.push({ type, detail })
      bot.pathfinder.goto = async function (goal) {
        assert.equal(typeof goal.observedEscape, 'function')
        this.goal = goal
        bot.entity.position = new Vec3(-2.5, 64, .5)
        bot.entity.onGround = true
        bot.emit('physicsTick'); bot.emit('physicsTick')
      }
      initModes({ ...modeAgent, bot, isIdle: () => false,
        prompter: { getInitModes: () => ({ self_preservation: true, cowardice: false, self_defense: false,
          hunting: false, item_collecting: false, torch_placing: false, elbow_room: false, idle_staring: false }) },
        actions: { currentActionLabel: 'avoidEnemies', currentAction: null,
          runAction: async () => { throw new Error('mode must not duplicate the route egress') } } })
      const retreat = skills.avoidEnemies(bot, 8)
      const waitFor = async predicate => {
        const deadline = Date.now() + 3000
        while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
        assert.ok(predicate(), 'retreat did not reach the expected state')
      }
      try {
        await waitFor(() => bot.installed.length > 0)
        bot.entity.eyeHeight = 0.5
        modeHazard = 'sand'
        await bot.modes.update()
        modeHazard = 'fire'
        bot.entity.eyeHeight = 1.62
        await bot.modes.update()
        assert.ok(!events.some(event => event.type === 'mode_action_triggered'), 'mode defers during moving retreat')
        modeHazard = null
        underwater = true
        bot.entity.position.y = 64.2
        bot.emit('physicsTick')
        bot.oxygenLevel = 18
        await bot.modes.update()
        assert.ok(!events.some(event => event.type === 'mode_action_triggered'), 'mode defers to retreat navigation')
        bot.emit('physicsTick')
        await waitFor(() => events.some(event => event.type === 'hazard_egress_finished' && event.detail.result === 'escaped'))
        assert.ok(events.some(event => event.type === 'hazard_egress_started' && event.detail.hazard === 'water'))
        await waitFor(() => bot.installed.length >= 2)
      } finally {
        bot.interrupt_code = true
        await retreat
      }
    }
    // self_preservation in a submerged column (feet and head in water) under the given block.
    const submerged = async (ceilingName, { feetY = 64.2, column = { 64: 'water', 65: 'water' } } = {}) => {
      const bot = makeBot(), base = bot.blockAt
      bot.entity.position = new Vec3(.5, feetY, .5)
      bot.entity.onGround = false
      bot.blockAt = p => {
        const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
        if (x !== 0 || z !== 0 || y < 64 || y > 66) return base(p)
        const b = Block.fromStateId(registry.blocksByName[y === 66 ? ceilingName : column[y]].defaultState)
        b.position = new Vec3(x, y, z)
        return b
      }
      const events = [], chat = [], controls = []
      let digging = null
      Object.assign(bot, { _mindcraftDiagnosticRecord: (type, detail) => events.push({ type, detail }),
        chat: message => chat.push(message), setControlState: (control, state) => controls.push(`${control}:${state}`),
        clearControlStates: () => controls.push('clear') })
      bot.pathfinder.goto = async goal => {
        assert.equal(typeof goal.observedEscape, 'function', 'self_preservation uses the shared escape goal')
        bot.entity.position = new Vec3(2.5, 64, 0.5)
        bot.entity.onGround = true
        bot.emit('physicsTick'); bot.emit('physicsTick')
      }
      initModes({ ...modeAgent, bot, prompter: { getInitModes: () => ({ self_preservation: true, cowardice: false, self_defense: false,
        hunting: false, item_collecting: false, torch_placing: false, elbow_room: false, idle_staring: false, cheat: true }) },
        actions: { currentActionLabel: '', currentAction: null, getCancellationContext: () => null,
          runAction: async (label, fn) => { digging = fn(); await digging; return { success: true, message: 'fixture' } } } })
      await bot.modes.update()
      await digging
      const event = events.find(item => item.type === 'mode_action_triggered')
      return { reason: event?.detail.reason ?? null, target: event?.detail.evidence.position ?? null, chat, controls }
    }
    for (const name of ['stone', 'air', 'water', 'bedrock']) {
      const result = await submerged(name)
      assert.equal(result.reason, 'submerged', `${name} over the head is passed to the shared egress`)
      assert.ok(result.controls.includes('jump:true'), 'egress maintains the swim-up input')
    }
    const inKelp = await submerged('stone', { column: { 64: 'kelp_plant', 65: 'kelp' } })
    assert.equal(inKelp.reason, 'submerged', 'kelp at the eyes counts as water')
    // Floating at the surface: the feet+1 cell is water but the eyes are in the air.
    const surface = await submerged('air', { feetY: 64.5, column: { 64: 'water', 65: 'water' } })
    assert.equal(surface.reason, null, 'eyes above the surface do not start a dig')
    assert.ok(!surface.controls.includes('jump:true'), 'eyes above the surface do not need the swim-up jump')
    {
      const bot = makeBot(), base = bot.blockAt
      bot.entity.position = new Vec3(.5, 64.2, .5)
      bot.entity.onGround = false
      let roof = false, jump = false, clears = 0
      bot.blockAt = p => {
        const y = Math.floor(p.y)
        if (Math.floor(p.x) || Math.floor(p.z) || y < 64 || y > 66) return base(p)
        const b = Block.fromStateId(registry.blocksByName[y < 66 ? 'water' : roof ? 'stone' : 'air'].defaultState)
        b.position = p.floored(); return b
      }
      bot.oxygenLevel = 20
      bot.setControlState = (key, value) => { if (key === 'jump') jump = value }
      bot.getControlState = key => key === 'jump' && jump
      bot.clearControlStates = () => { clears++; jump = false }
      initModes({ ...modeAgent, bot, isIdle: () => true, prompter: { getInitModes: () => ({ self_preservation: true,
        cowardice: false, self_defense: false, hunting: false, item_collecting: false, torch_placing: false,
        elbow_room: false, idle_staring: false }) } })
      bot.emit('physicsTick')
      assert.equal(jump, true, 'water holds swim input')
      assert.equal(skills.waterNeedsRecovery(bot), false, 'open water with steady oxygen does not trigger recovery')
      bot.oxygenLevel = 18
      assert.equal(skills.waterNeedsRecovery(bot), true, 'oxygen falling by two triggers recovery')
      bot.oxygenLevel = -1
      assert.equal(skills.waterNeedsRecovery(bot), true, 'unknown oxygen triggers recovery')
      bot.oxygenLevel = 20; roof = true
      assert.equal(skills.waterNeedsRecovery(bot), true, 'a lid triggers recovery before oxygen falls')
      roof = false
      bot.pathfinder.goal = {}; bot.pathfinder.movements = { allowSubmerged: true }
      bot.emit('physicsTick')
      assert.equal(jump, false, 'intentional diving does not hold jump')
      assert.equal(skills.waterNeedsRecovery(bot), false, 'intentional diving does not trigger water recovery')
      bot.pathfinder.goal = null; bot.entity.position.y = 64.5
      bot.emit('physicsTick'); await bot.modes.update()
      assert.equal(clears, 0, 'idle preserves the navigation swim input')
      assert.equal(jump, true)
      bot.entity.position = new Vec3(2.5, 64, .5)
      bot.emit('physicsTick'); await bot.modes.update()
      assert.equal(clears, 1, 'idle clears inputs again after returning to land')
    }
    // Exercise the same pending recovery against each action cancellation source.
    for (const cause of ['success', 'failure', 'user', 'new-instruction', 'mode', 'death']) {
      const bot = makeBot(), base = bot.blockAt, controls = new Map(), events = []
      const controller = new AbortController()
      bot.getActionCancellationContext = () => ({ signal: controller.signal })
      bot.modes = { pause() {}, unpause() {}, isOn: () => false }
      const player = { position: new Vec3(1.5, 64, .5) }
      bot.players = { Steve: { entity: player } }
      bot.oxygenLevel = 20
      bot.setControlState = (key, value) => controls.set(key, value)
      bot.getControlState = key => controls.get(key) === true
      bot._mindcraftDiagnosticRecord = (type, detail) => events.push({ type, detail })
      let underwater = false, fluid = 'water', releaseEscape, enteredEscape = false
      bot.blockAt = p => {
        if (!underwater || Math.floor(p.x) !== 0 || Math.floor(p.z) !== 0 || ![64, 65].includes(Math.floor(p.y))) return base(p)
        const block = Block.fromStateId(registry.blocksByName[fluid].defaultState)
        block.position = p.floored(); return block
      }
      bot.pathfinder.goto = async function (goal) {
        assert.equal(typeof goal.observedEscape, 'function')
        this.goal = goal
        enteredEscape = true
        await new Promise(resolve => { releaseEscape = resolve })
        // The pathfinder fork rejects an active goto on death.
        if (cause === 'death') throw Object.assign(new Error('Bot died'), { name: 'BotStopped' })
        if (cause === 'failure') throw Object.assign(new Error('fixture search limit'), { name: 'Timeout' })
        bot.entity.position = new Vec3(-2.5, 64, .5)
        bot.emit('physicsTick'); bot.emit('physicsTick')
      }
      const until = async predicate => {
        const end = Date.now() + 4000
        while (!predicate() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10))
        assert.ok(predicate(), `follow did not reach expected state: ${cause}`)
      }
      const operation = cause === 'failure'
        ? createOperationContext({ id: 'follow-failure', controller },
          { bot, codexRuntime: { diagnosticRecorder: (type, detail) => events.push({ type, detail }) } }, { intentEpoch: 0 }) : null
      const following = operation
        ? runOwnedOperation(operation, () => skills.followPlayer(bot, 'Steve', 4))
        : skills.followPlayer(bot, 'Steve', 4)
      try {
      await until(() => bot.installed.length === 1)
      const followGoal = bot.installed[0]
      assert.equal(followGoal.isEnd(bot.entity.position.floored()), true, 'follow waits in range')
      player.position = new Vec3(8.5, 64, .5)
      assert.equal(followGoal.hasChanged(), true, 'moving player refreshes the follow goal')
      underwater = true
      bot.entity.position.y = 64.2
      bot.emit('physicsTick')
      bot.oxygenLevel = 18
      bot.emit('physicsTick')
      await until(() => enteredEscape)
      fluid = 'lava'
      bot.emit('physicsTick')
      fluid = 'water'
      assert.equal(events.filter(event => event.type === 'hazard_egress_started').length, 1,
        'a second hazard does not start a nested egress')
      // agent.js stops the running action on death, which aborts it like the other causes.
      if (cause === 'death') bot.emit('death')
      if (!['success', 'failure'].includes(cause)) controller.abort(cause)
      releaseEscape()
      if (cause === 'success') {
        await until(() => bot.installed.length === 2)
        controller.abort('user')
      }
      assert.equal(await following, false)
      if (cause === 'failure') {
        const outcome = events.find(event => event.type === 'hazard_egress_finished')
        assert.equal(outcome.detail.code, 'search_limit', 'egress failure keeps its code')
        assert.equal(operation.calls[0].outcome.code, 'search_limit', 'the follow action reports the egress failure code')
      }
      assert.equal(bot.installed.length, cause === 'success' ? 2 : 1, `${cause}: no stale follow goal is installed`)
      } finally {
        controller.abort('fixture-cleanup')
        releaseEscape?.()
        await following
      }
    }
    // A skeleton fires from any distance, so combat never backs away from one:
    // it closes on a skeleton standing inside the retreat distance.
    {
      const bot = makeBot(), target = enemy(32, 3.3, 'skeleton')
      bot.entities[32] = target
      bot.nearestEntity = predicate => Object.values(bot.entities).find(predicate) ?? null
      bot.inventory.slots = []
      bot.getEquipmentDestSlot = slot => ({ hand: 36, 'off-hand': 45 })[slot]
      bot.equip = async () => {}
      bot.lookAt = async () => {}
      bot.attack = async () => {}
      bot.deactivateItem = () => {}
      bot.setControlState = () => {}
      bot.getControlState = () => false
      const fight = skills.defendSelf(bot, 8)
      try {
        const end = Date.now() + 3000
        while (bot.installed.length < 1 && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10))
        assert.equal(bot.installed.length, 1, 'combat sets a goal against a close skeleton')
        assert.equal(bot.installed.at(-1).constructor.name, 'GoalFollow', 'a close skeleton is approached, not retreated from')
      } finally {
        bot.interrupt_code = true
        await fight
      }
    }
    // A knocked-back enemy can stop between melee reach and the old retreat
    // threshold. Combat must pursue again instead of waiting out of reach.
    {
      const bot = makeBot(), target = enemy(31, 2.5)
      bot.entities[31] = target
      bot.nearestEntity = predicate => Object.values(bot.entities).find(predicate) ?? null
      bot.inventory.slots = []
      bot.getEquipmentDestSlot = slot => ({ hand: 36, 'off-hand': 45 })[slot]
      bot.equip = async () => {}
      bot.lookAt = async () => {}
      bot.attack = async () => {}
      bot.deactivateItem = () => {}
      bot.setControlState = () => {}
      bot.getControlState = () => false
      const until = async predicate => {
        const end = Date.now() + 3000
        while (!predicate() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10))
        return predicate()
      }
      const fight = skills.defendSelf(bot, 8)
      try {
        assert.ok(await until(() => bot.installed.length === 1), 'combat starts its retreat')
        target.position.x = 4.7
        assert.ok(await until(() => bot.installed.length >= 2), 'enemy outside melee reach causes pursuit')
        assert.equal(bot.installed.at(-1).constructor.name, 'GoalFollow')
      } finally {
        bot.interrupt_code = true
        await fight
      }
    }
    // A hazard during combat: the strikes stop at once, the shared egress runs,
    // and the fight then reinstalls its own goal and strikes again.
    {
      const bot = makeBot(), base = bot.blockAt, controls = new Map(), events = [], strikes = []
      const zombie = enemy(30, 2.5)
      bot.entities[30] = zombie
      bot.nearestEntity = predicate => Object.values(bot.entities).find(predicate) ?? null
      bot.oxygenLevel = 20
      bot.inventory.slots = []
      bot.getEquipmentDestSlot = slot => ({ hand: 36, 'off-hand': 45 })[slot]
      bot.equip = async () => {}
      bot.lookAt = async () => {}
      bot.deactivateItem = () => {}
      let underwater = false, escaping = false, releaseEscape
      bot.attack = async target => {
        strikes.push({ escaping, x: bot.entity.position.x })
        if (bot.entity.position.x < 0) { bot.emit('entityDead', target); delete bot.entities[30] }
      }
      bot.blockAt = p => {
        if (!underwater || Math.floor(p.x) !== 0 || Math.floor(p.z) !== 0 || ![64, 65].includes(Math.floor(p.y))) return base(p)
        const block = Block.fromStateId(registry.blocksByName.water.defaultState)
        block.position = p.floored(); return block
      }
      bot.setControlState = (key, value) => controls.set(key, value)
      bot.getControlState = key => controls.get(key) === true
      bot._mindcraftDiagnosticRecord = (type, detail) => events.push({ type, detail })
      bot.pathfinder.goto = async function (goal) {
        assert.equal(typeof goal.observedEscape, 'function')
        this.goal = goal
        escaping = true
        await new Promise(resolve => { releaseEscape = resolve })
        underwater = false
        bot.entity.position = new Vec3(-2.5, 64, .5)
        bot.emit('physicsTick'); bot.emit('physicsTick')
        escaping = false
      }
      const until = async (predicate, label) => {
        const end = Date.now() + 4000
        while (!predicate() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10))
        assert.ok(predicate(), label)
      }
      const fight = skills.defendSelf(bot, 8)
      try {
        await until(() => bot.installed.length === 1 && strikes.length === 1, 'the fight installs its goal and strikes')
        const combatGoal = bot.installed[0]
        underwater = true
        bot.entity.position.y = 64.2
        bot.emit('physicsTick')
        bot.oxygenLevel = 18
        bot.emit('physicsTick')
        await until(() => escaping, 'the egress starts')
        await new Promise(resolve => setTimeout(resolve, 400))
        assert.equal(strikes.length, 1, 'no strike while the egress runs')
        zombie.position = new Vec3(-1.5, 64, .5)
        releaseEscape()
        assert.equal(await fight, true, bot.output)
        assert.ok(events.some(event => event.type === 'hazard_egress_finished' && event.detail.result === 'escaped'))
        assert.equal(bot.installed[1], combatGoal, 'the fight resumes its own goal after the egress')
        assert.deepEqual(strikes.map(strike => strike.escaping), [false, false], 'strikes resume after the egress')
        assert.equal(bot.pathfinder.goal, null, 'the combat goal is cleared at the end')
      } finally {
        bot.interrupt_code = true
        releaseEscape?.()
        await fight
      }
    }
    console.log('enemy retreat: real wall/scaffold and directional reachability, ranged sight, group escape, failure, progress, cancellation and imminent-threat retreat passed; combat egress and resume passed; submerged ceiling digging and eye-level water passed')
  } finally { await rm(root, { recursive: true, force: true }) }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
