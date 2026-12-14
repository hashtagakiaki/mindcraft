'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtemp, mkdir, readFile, rm, symlink, writeFile } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createRequire } = require('node:module')
const { moduleRoot, pathfinderFork } = require('./dependency_root.cjs')
const { withAcceleratedClock } = require('./accelerated_clock.cjs')

// Shortens unconfirmed-edit and chunk waits; pathfinder search budgets use
// performance.now() and stay real, so a modest factor keeps searches intact.
const withShortWaits = callback => withAcceleratedClock(callback, 10)

const repo = path.resolve(__dirname, '..')
const deps = moduleRoot()
const req = createRequire(path.join(deps, 'package.json'))
const registry = req('prismarine-registry')('1.21.1')
const Block = req('prismarine-block')(registry)
const WorldSync = req('prismarine-world/src/worldsync')
const Vec3 = req('vec3').Vec3
const AStar = pathfinderFork('./lib/astar')
const Move = pathfinderFork('./lib/move')
const pathfinder = pathfinderFork()

const key = p => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
let installNavigationEditGate

async function write(root, relative, content) {
  const target = path.join(root, relative)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, content)
}

async function setup(root) {
  await write(root, 'package.json', '{"type":"module"}')
  await symlink(deps, path.join(root, 'node_modules'))
  await write(root, 'settings.js', 'export default { navigation_stall_timeout_ms: 500, navigation_check_interval_ms: 25 };')
  for (const name of ['skills', 'block_placement', 'block_interaction', 'operation_context', 'navigation_policy', 'navigation_progress', 'crafting_sync', 'native_sdk']) {
    await write(root, `src/agent/library/${name}.js`, await readFile(path.join(repo, `src/agent/library/${name}.js`)))
  }
  require('node:fs').cpSync(path.join(repo, 'src/vendor'), path.join(root, 'src/vendor'), { recursive: true })
  await write(root, 'src/agent/library/world.js', `
export function getNearestBlocksWhere() { return []; }
export function getNearestBlock() { return null; }
export function getNearestBlocks() { return []; }
export function getNearestEntityWhere() { return null; }
export function getNearbyEntities() { return []; }
export function getPosition(bot) { return bot.entity.position; }
export function inspectBlockAt() { return { loaded: false }; }
export function shouldPlaceTorch() { return false; }
export function getInventoryCounts(bot) { return Object.fromEntries(bot.inventory.items().map(item => [item.name, item.count])); }
`)
  await write(root, 'src/utils/mcdata.js', `
export function getBlockId(name) { return globalThis.mcRegistry.blocksByName[name]?.id ?? null; }
export function getItemId(name) { return globalThis.mcRegistry.itemsByName[name]?.id ?? null; }
export function getItemCraftingRecipes() { return []; }
export function ingredientsFromPrismarineRecipe() { return {}; }
export function calculateLimitingResource() { return { num: 0, limitingResource: null }; }
export function mustCollectManually() { return false; }
`)
}

function makeBot({ gap = [], wall = [], hazards = [], unknown = [], solidBlocks = [], platform = false, corridor = false,
  loadedMaxX = 16, floorY = 63, startY = floorY + 1, rejectScaffoldRemoval = false, navigationDelay = 0,
  airborneArrival = false, arrivalTickPositions = null, scaffoldInventory = { dirt: 16, cobblestone: 16 } } = {}) {
  const bot = new EventEmitter()
  const eventOn = bot.on.bind(bot)
  bot.on = (event, listener) => {
    eventOn(event, listener)
    if (event === 'physicsTick' && listener.isArrivalConfirmationObserver) {
      const sequence = arrivalTickPositions ?? [null, null]
      sequence.forEach((point, index) => setTimeout(() => {
        if (point) bot.entity.position = new Vec3(point.x, point.y, point.z)
        bot.emit('physicsTick')
      }, index * 5))
    }
    return bot
  }
  const world = new EventEmitter()
  const states = new Map()
  const inventory = { ...scaffoldInventory }
  const edits = []
  const placementPreparation = []
  let loadedThroughX = loadedMaxX
  let placementMode = 'accept'
  let placementDelay = 0
  let placementAttempts = 0
  let pendingPlacementActions = 0
  let pathAdvancedWhilePlacementPending = false
  const paths = []
  bot.testState = { edits, inventory, paths, equippedForBlocks: [], setBlock(position, name) { states.set(key(position), { name }) }, get placementMode() { return placementMode }, set placementMode(value) { placementMode = value }, set placementDelay(value) { placementDelay = value }, get placementAttempts() { return placementAttempts }, get pendingPlacementActions() { return pendingPlacementActions }, get pathAdvancedWhilePlacementPending() { return pathAdvancedWhilePlacementPending } }
  bot.testState.placementPreparation = placementPreparation
  bot.registry = registry
  bot.version = '1.21.1'
  bot.output = ''
  bot.interrupt_code = false
  bot.game = { minY: 60, height: 60, dimension: 'overworld', gameMode: 'survival' }
  bot.entity = { id: 1, position: new Vec3(0.5, startY, 0.5), onGround: true, eyeHeight: 1.62, effects: {}, velocity: { x: 0, z: 0 } }
  bot.waitForTicks = async count => { for (let tick = 0; tick < count; tick++) bot.emit('physicsTick') }
  bot.health = 20
  bot.oxygenLevel = 20
  bot.entities = {}
  bot.world = world
  const loaded = (x, z) => x >= -8 && x <= loadedThroughX && z >= -4 && z <= 4
  bot.testState.loadThrough = x => { loadedThroughX = x; world.emit('chunkColumnLoad', new Vec3(x, 0, 0)) }
  const getName = p => {
    const cell = p.floored()
    if (!loaded(cell.x, cell.z) || cell.y < 60 || cell.y > 110) return null
    if (unknown.some(point => point.x === cell.x && point.y === cell.y && point.z === cell.z)) return null
    const explicit = states.get(key(cell))
    if (explicit) return explicit.name
    const hazard = hazards.find(point => point.x === cell.x && point.y === cell.y && point.z === cell.z)
    if (hazard) return hazard.name
    const solid = solidBlocks.find(point => point.x === cell.x && point.y === cell.y && point.z === cell.z)
    if (solid) return solid.name ?? 'stone'
    if (corridor && cell.z !== 0 && cell.y >= floorY + 1 && cell.y <= Math.max(floorY + 2, startY + 4)) return 'stone'
    if (platform && cell.x >= 4 && cell.x <= 10 && cell.y === floorY + 2) return 'stone'
    if (gap.includes(cell.x) && cell.y <= floorY) return 'air'
    if (cell.y < floorY) return 'stone'
    if (cell.y === floorY) return 'stone'
    const obstruction = wall.find(point => point.x === cell.x && point.y === cell.y && point.z === cell.z)
    if (obstruction) return obstruction.name ?? 'stone'
    return 'air'
  }
  const blockAt = position => {
    const p = position.floored()
    const name = getName(p)
    if (!name) return null
    const block = Block.fromStateId(registry.blocksByName[name].defaultState, 0)
    block.position = p
    return block
  }
  bot.blockAt = blockAt
  bot.canDigBlock = block => !!block?.diggable
  bot.canSeeBlock = block => {
    const origin = bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
    const delta = block.position.offset(0.5, 0.5, 0.5).minus(origin)
    const hit = world.raycast(origin, delta.scaled(1 / delta.norm()), delta.norm() + 0.01)
    return !!hit && key(hit.position) === key(block.position)
  }
  bot.world.getBlock = blockAt
  bot.world.raycast = WorldSync.prototype.raycast
  bot.inventory = { slots: [], items: () => Object.entries(inventory).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count, type: registry.itemsByName[name].id })) }
  bot.tool = { equipForBlock: async block => { bot.testState.equippedForBlocks.push(block.name) } }
  bot.heldItem = null
  bot.equip = async item => { bot.heldItem = item }
  bot.lookAt = async point => { placementPreparation.push({ kind: 'aim', point: { ...point } }) }
  const controls = new Map()
  bot.setControlState = (name, value) => {
    controls.set(name, value)
    if (name === 'jump' && value) setTimeout(() => {
      if (controls.get('jump')) bot.entity.position = bot.entity.position.offset(0, 1.2, 0)
    }, 30)
  }
  bot.clearControlStates = () => {}
  bot.getControlState = name => !!controls.get(name)
  bot.dig = async block => {
    const p = block.position.floored()
    const oldBlock = blockAt(p)
    if (rejectScaffoldRemoval && oldBlock?.name === 'dirt') return false
    states.set(key(p), { name: 'air' })
    const newBlock = blockAt(p)
    edits.push({ kind: 'server_dig', block: oldBlock.name, position: { x: p.x, y: p.y, z: p.z } })
    bot.emit('blockUpdate', oldBlock, newBlock)
    bot.emit(`blockUpdate:${p}`, oldBlock, newBlock)
    return true
  }
  bot.placeBlock = async (support, face) => {
    placementPreparation.push({ kind: 'place', point: { ...support.position.offset(
      0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5) } })
    const p = support.position.plus(face).floored()
    placementAttempts++
    if (placementDelay) await delay(placementDelay)
    if (placementMode === 'reject') return
    if (placementMode === 'no-ack') return
    const oldBlock = blockAt(p)
    if (oldBlock?.type !== 0 && !['water', 'flowing_water'].includes(oldBlock?.name)) return
    if (placementMode === 'late-confirm') {
      return new Promise(resolve => {
        let resolved = false
        const resolveOnStaleAir = (_old, current) => {
          if (current?.position && key(current.position) === key(p) && current.name === 'air' && !resolved) {
            resolved = true
            bot.removeListener('blockUpdate', resolveOnStaleAir)
            resolve()
          }
        }
        bot.on('blockUpdate', resolveOnStaleAir)
        states.set(key(p), { name: 'stone' })
        const predictedStone = blockAt(p)
        states.set(key(p), { name: 'air' })
        const staleAir = blockAt(p)
        bot.emit('blockUpdate', predictedStone, staleAir)
        bot.emit(`blockUpdate:${p}`, predictedStone, staleAir)
        setTimeout(() => {
          const stale = blockAt(p)
          states.set(key(p), { name: bot.heldItem.name })
          inventory[bot.heldItem.name]--
          const confirmed = blockAt(p)
          edits.push({ kind: 'server_place', block: bot.heldItem.name, position: { x: p.x, y: p.y, z: p.z } })
          bot.emit('blockUpdate', stale, confirmed)
          bot.emit(`blockUpdate:${p}`, stale, confirmed)
        }, 80)
      })
    }
    if (placementMode === 'late-confirm-delayed-reject') {
      pendingPlacementActions++
      return new Promise((_resolve, reject) => {
        states.set(key(p), { name: 'stone' })
        const predictedStone = blockAt(p)
        states.set(key(p), { name: 'air' })
        const staleAir = blockAt(p)
        bot.emit('blockUpdate', predictedStone, staleAir)
        bot.emit(`blockUpdate:${p}`, predictedStone, staleAir)
        setTimeout(() => {
          const stale = blockAt(p)
          states.set(key(p), { name: bot.heldItem.name })
          inventory[bot.heldItem.name]--
          const confirmed = blockAt(p)
          edits.push({ kind: 'server_place', block: bot.heldItem.name, position: { x: p.x, y: p.y, z: p.z } })
          bot.emit('blockUpdate', stale, confirmed)
          bot.emit(`blockUpdate:${p}`, stale, confirmed)
          setTimeout(() => {
            pendingPlacementActions--
            reject(new Error('Place promise rejected after the authoritative block update.'))
          }, 120)
        }, 80)
      })
    }
    states.set(key(p), { name: bot.heldItem.name })
    inventory[bot.heldItem.name]--
    const newBlock = blockAt(p)
    edits.push({ kind: 'server_place', block: bot.heldItem.name, position: { x: p.x, y: p.y, z: p.z } })
    bot.emit('blockUpdate', oldBlock, newBlock)
    bot.emit(`blockUpdate:${p}`, oldBlock, newBlock)
  }
  bot.pathfinder = {
    movements: { original: true }, goal: null,
    bestHarvestTool: () => null,
    setMovements(value) { this.movements = value },
    stop() { const goal = this.goal; this.goal = null; bot.emit('path_stop', goal) },
    setGoal(goal) { this.goal = goal },
    _route(movements, goal, timeout = 1200, tickTimeout = 1000, searchRadius = -1) {
      movements.allowEntityDetection = false
      const p = bot.entity.position.floored()
      const start = new Move(p.x, p.y, p.z, movements.countScaffoldingItems(), 0)
      const astar = new AStar(start, movements, goal, timeout, tickTimeout, searchRadius)
      let result = astar.compute()
      while (result.status === 'partial') result = astar.compute()
      paths.push({ status: result.status, path: result.path.map(node => ({ x: node.x, y: node.y, z: node.z, toPlace: node.toPlace })) })
      return result
    },
    *getPathFromTo(movements, startPosition, goal, options = {}) {
      movements.allowEntityDetection = false
      const p = startPosition.floored()
      const start = new Move(p.x, p.y, p.z, movements.countScaffoldingItems(), 0)
      const astar = new AStar(start, movements, goal, options.timeout ?? 1200, options.tickTimeout ?? 60, options.searchRadius ?? 64)
      let result = astar.compute()
      yield { result, astarContext: astar }
      while (result.status === 'partial') { result = astar.compute(); yield { result, astarContext: astar } }
    },
    getPathTo(movements, goal, timeout) { return this._route(movements, goal, timeout ?? 1200, 1000, -1) },
    async goto(goal) {
      this.goal = goal
      const waterEscape = goal.observedEscape && ['water', 'kelp', 'kelp_plant'].includes(blockAt(bot.entity.position.offset(0, 1.62, 0))?.name)
      if (navigationDelay) await delay(navigationDelay)
      const result = this._route(this.movements, goal, 1200, 1000, -1)
      bot.emit('path_update', result)
      if (result.status !== 'success') throw Object.assign(new Error(`No path to the goal (${result.status})`), { name: result.status === 'timeout' ? 'Timeout' : 'NoPath' })
      for (const node of result.path) {
        if (bot.interrupt_code) throw new Error('Action cancelled')
        if (pendingPlacementActions > 0) pathAdvancedWhilePlacementPending = true
        for (const point of node.toBreak ?? []) {
          const block = blockAt(point)
          if (!block) throw new Error('Unknown block in dig route')
          await bot.dig(block)
        }
        for (const placement of node.toPlace ?? []) {
          if (placement.useOne) throw new Error('Unexpected door activation in route')
          const item = this.movements.getScaffoldingItem()
          if (!item) throw new Error('Missing scaffold item')
          await bot.equip(item)
          const reference = blockAt(new Vec3(placement.x, placement.y, placement.z))
          if (!reference) throw new Error('Unknown scaffold support')
          await bot.placeBlock(reference, new Vec3(placement.dx, placement.dy, placement.dz))
        }
        bot.entity.position = new Vec3(node.x + 0.5, node.y, node.z + 0.5)
      }
      if (airborneArrival) {
        bot.entity.position = bot.entity.position.offset(0, 0.25, 0)
        bot.entity.onGround = false
      } else {
        bot.entity.onGround = true
      }
      if (goal.observedEscape) {
        bot.emit('physicsTick')
        if (waterEscape) assert.equal(goal.observedEscape(), false, 'one safe tick does not finish a water escape')
        bot.emit('physicsTick')
        if (waterEscape) assert.equal(goal.observedEscape(), true, 'two safe ticks finish a water escape')
      }
      bot.emit('goal_reached', goal)
    },
  }
  bot.pathfinder.isWaterFilled = pathfinder.Movements.isWaterFilled
  installNavigationEditGate?.(bot)
  return bot
}

async function main() {
  // run-tests runs parts 1-3 as parallel fixtures; with no argument every part runs.
  const part = process.argv[2]
  if (part !== undefined && !['1', '2', '3'].includes(part)) throw new Error(`Unknown reach_position part: ${part}`)
  const runPart = number => part === undefined || part === String(number)
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-reach-position-'))
  try {
    await setup(root)
    globalThis.mcRegistry = registry
    const skills = await import(pathToFileURL(path.join(root, 'src/agent/library/skills.js')))
    const { reachPosition } = skills
    const { createNativeSdk } = await import(pathToFileURL(path.join(root, 'src/agent/library/native_sdk.js')))
    const { runWithNavigationPolicy } = await import(pathToFileURL(path.join(root, 'src/agent/library/navigation_policy.js')))
    const { placeAndConfirmNavigationScaffold } = await import(pathToFileURL(path.join(root, 'src/agent/library/navigation_policy.js')))
    const { beginNavigationEdit, navigationScaffoldPlacementPending, navigationEditGatePlugin } = await import(pathToFileURL(path.join(root, 'src/agent/library/navigation_policy.js')))
    installNavigationEditGate = navigationEditGatePlugin
    const wall = []
    for (let z = -4; z <= 4; z++) for (const y of [64, 65]) wall.push({ x: 3, y, z, name: 'dirt' })

    if (runPart(1)) {
      const digOnlyRoute = makeBot({ wall, scaffoldInventory: {} })
      const dugThrough = await createNativeSdk({ bot: digOnlyRoute, skills }).skills.goToPosition({
        position: { x: 6.5, y: 64, z: 0.5 },
      })
      assert.equal(dugThrough.ok, true, JSON.stringify(dugThrough))
      assert.ok(digOnlyRoute.testState.edits.some(edit => edit.kind === 'server_dig'), 'native goToPosition digs through a wall')
      assert.equal(dugThrough.routeDigging?.blocks, digOnlyRoute.testState.edits.filter(edit => edit.kind === 'server_dig').length, JSON.stringify(dugThrough))
      assert.deepEqual(dugThrough.routeDigging.slowBlocks, [], 'fast dirt digs count without being listed as slow')

      // qa cooked-mutton (2026-11-28): bare-hand stone tunnels spent the navigation's time without
      // getting closer, and the result named no digging, so the model blamed the search and repeated
      // the move. Each dig here advances the clock by 200 s, past the 90 s goal-progress deadline.
      const stoneWall = wall.map(block => ({ ...block, name: 'stone' }))
      const slowDigs = async (inventory, run) => {
        const bot = makeBot({ wall: stoneWall, scaffoldInventory: inventory })
        const realNow = Date.now
        let offset = 0
        const dig = bot.dig
        // Navigation checks run before and during the dig, so the walk up to the wall is goal progress
        // and the deadline is judged while the bot digs in place.
        const checks = () => new Promise(resolve => setTimeout(resolve, 150))
        bot.dig = async block => { await checks(); offset += 200_000; await checks(); return dig(block) }
        Date.now = () => realNow() + offset
        try { return await run(bot) } finally { Date.now = realNow }
      }
      const bareHand = await slowDigs({}, bot => createNativeSdk({ bot, skills }).skills.goToPosition({ position: { x: 6.5, y: 64, z: 0.5 } }))
      assert.equal(bareHand.code, 'no_progress', JSON.stringify(bareHand))
      assert.equal(bareHand.diagnostics.lastSearch.deadline, 'goal_progress', JSON.stringify(bareHand))
      assert.match(bareHand.reason, /^The goal came no closer for 90 s\. Digging 1 route block took 200 of 200 s: stone took 200 s per block with no pickaxe in inventory\.$/, bareHand.reason)
      assert.equal(bareHand.routeDigging.blocks, 1)
      assert.ok(bareHand.routeDigging.digMs >= 200_000, JSON.stringify(bareHand.routeDigging))
      assert.deepEqual(bareHand.routeDigging.slowBlocks.map(({ msPerBlock, ...kind }) => kind), [{ block: 'stone', count: 1, missingTool: 'pickaxe' }])
      const carried = await slowDigs({ wooden_pickaxe: 1 }, bot => createNativeSdk({ bot, skills }).skills.goToPosition({ position: { x: 6.5, y: 64, z: 0.5 } }))
      assert.match(carried.reason, /stone took 200 s per block\.$/, 'a carried pickaxe is not reported missing')
      assert.equal(carried.routeDigging.slowBlocks[0].missingTool, undefined)

      // Goal progress, not elapsed time, ends a static navigation. Each route node here advances the
      // clock by 40 s; the navigation checks run after the bot reaches the node.
      const walkRoute = async ({ status, nodes, goal }) => {
        const bot = makeBot()
        const realNow = Date.now
        let offset = 0
        Date.now = () => realNow() + offset
        bot.pathfinder.goto = async function (target) {
          this.goal = target
          // Cell centres, so a position matches only its own node.
          bot.emit('path_update', { status, path: nodes.map(([x, y, z]) => ({ x: x + 0.5, y, z: z + 0.5 })) })
          for (const [x, y, z] of nodes) {
            if (this.goal !== target) break
            bot.entity.position = new Vec3(x + 0.5, y, z + 0.5)
            await delay(100)
            offset += 40_000
          }
          while (this.goal === target && !target.isEnd(bot.entity.position.floored())) await delay(10)
          if (this.goal !== target) throw Object.assign(new Error('Goal changed'), { name: 'GoalChanged' })
          bot.emit('goal_reached', target)
        }
        try { return await skills.goToGoal(bot, goal) } finally { Date.now = realNow }
      }
      // A complete route that first leads away from the goal: 13 nodes, 520 s, never closer until the end.
      const detour = [[0, 64, 1], [0, 64, 2], [0, 64, 3], [0, 64, 4], [0, 64, 5], [0, 64, 6], [1, 64, 6], [2, 64, 6],
        [3, 64, 6], [3, 64, 5], [3, 64, 4], [3, 64, 3], [3, 64, 2]]
      assert.equal(await walkRoute({ status: 'success', nodes: detour, goal: new pathfinder.goals.GoalBlock(3, 64, 2) }), true,
        'a complete route continues past the old 180 s budget while it reaches new nodes')
      // Walking an unfinished route away from the goal is not goal progress.
      await assert.rejects(walkRoute({ status: 'timeout', nodes: detour.slice(0, 6), goal: new pathfinder.goals.GoalBlock(0, 64, -6) }),
        error => error.navigation?.code === 'no_progress' && error.navigation?.deadline === 'goal_progress',
        'an unfinished route that never gets closer ends at the goal-progress deadline')
      // An unfinished route that keeps getting closer has no time limit.
      const approach = Array.from({ length: 8 }, (_, index) => [0, 64, -index - 1])
      assert.equal(await walkRoute({ status: 'timeout', nodes: approach, goal: new pathfinder.goals.GoalBlock(0, 64, -8) }), true,
        'a route that keeps getting closer continues for 320 s')

      // Bedrock reaches down to the world floor so no route can tunnel under it.
      const bedrockBelowWall = []
      for (let z = -4; z <= 4; z++) for (let y = 60; y <= 63; y++) bedrockBelowWall.push({ x: 3, y, z, name: 'bedrock' })
      const unbreakableRoute = makeBot({ wall: wall.map(block => ({ ...block, name: 'bedrock' })), solidBlocks: bedrockBelowWall, scaffoldInventory: {} })
      const unbreakable = await createNativeSdk({ bot: unbreakableRoute, skills }).skills.goToPosition({
        position: { x: 6.5, y: 64, z: 0.5 },
      })
      // Digging searches have no cost cap, so the search may also end on its time limit.
      assert.ok(['route_not_found', 'search_limit'].includes(unbreakable.code), JSON.stringify(unbreakable))
      // With scaffolding allowed but none carried, the cause names the missing blocks (qa chest-search, 2026-11-21).
      assert.match(unbreakable.reason, /No scaffold blocks \(dirt\/cobblestone\) are in inventory/, unbreakable.reason)
      assert.deepEqual(unbreakableRoute.testState.edits, [])

      // Use the installed pathfinder plugin here so its default postProcessPath
      // (including half-block/shape-aware feet positions) is part of the check.
      const processedPathBot = makeBot()
      // A stuck real pathfinder cannot reach the next node at which stop()
      // takes effect. An owned abort must still drain goto and its listeners.
      const stuckBot = makeBot()
      pathfinder.pathfinder(stuckBot)
      const controller = new AbortController()
      const stuckEvents = []
      const stuckOwner = { taskId: 'stuck-task', actionId: 42, taskRecord: (type, detail) => stuckEvents.push({ type, ...detail }), bot: stuckBot, signal: controller.signal, nativeNavigationNoEdits: true,
        root: { id: null, activeChild: null, closed: false, phase: 'main' }, pending: new Set(),
        accepting: true, calls: [], facts: [], uncertain: [], diagnostics: [], sequence: 0, waitSequence: 0 }
      const { runOwnedOperation: runStuckOperation } = await import(pathToFileURL(path.join(root, 'src/agent/library/operation_context.js')))
      const stuckNavigation = runStuckOperation(stuckOwner, () => skills.goToGoal(stuckBot,
        new pathfinder.goals.GoalBlock(6, 64, 0)))
      await new Promise(resolve => setImmediate(resolve))
      assert.ok(stuckBot.pathfinder.goal, 'the real route is active without physics progress')
      const plannedStep = { x: 1, y: 65, z: 0, toBreak: [], toPlace: [{ x: 0, y: 63, z: 0, dx: 0, dy: 1, dz: 0, jump: true }] }
      stuckBot.emit('path_update', { status: 'success', path: [plannedStep] })
      plannedStep.toPlace.shift()
      controller.abort('superseded')
      const drained = await Promise.race([
        stuckNavigation.then(() => 'arrived', () => 'cancelled'),
        delay(250).then(() => 'still-running'),
      ])
      // Drain the old implementation too, so a failed check leaves no timer/route.
      stuckBot.pathfinder.setGoal(null)
      await stuckNavigation.catch(() => {})
      assert.equal(drained, 'cancelled', 'abort settles a blocked route without a watchdog restart')
      assert.equal(stuckBot.listenerCount('path_stop'), 0)
      assert.equal(stuckBot.listenerCount('goal_updated'), 0)
      assert.equal(stuckOwner.pending.size, 0)
      const stoppedStep = stuckEvents.find(event => event.type === 'navigation_step' && event.reason === 'stop_requested')
      assert.equal(stoppedStep.taskId, 'stuck-task')
      assert.equal(stoppedStep.actionId, 42)
      assert.equal(stoppedStep.lastPlan.toPlace[0].jump, true, 'consumed placement remains visible at cancellation')
      assert.equal(stuckBot.listenerCount('physicsTick'), 1, 'diagnostic listener is removed')
      pathfinder.pathfinder(processedPathBot)
      const processedPathMovements = new pathfinder.Movements(processedPathBot)
      const processedPathGoal = new pathfinder.goals.GoalBlock(-3, 64, -2)
      const processedPath = processedPathBot.pathfinder.getPathFromTo(processedPathMovements,
        processedPathBot.entity.position, processedPathGoal, { timeout: 1200, tickTimeout: 60, searchRadius: 64 }).next().value.result
      assert.equal(processedPath.status, 'success', JSON.stringify(processedPath))
      assert.ok(processedPath.path.some(node => node.x % 1 !== 0 || node.z % 1 !== 0),
        'default postProcessPath returns feet positions rather than integer A* nodes')
      const processedEndpoint = processedPath.path.at(-1)
      assert.deepEqual([Math.floor(processedEndpoint.x), Math.floor(processedEndpoint.y), Math.floor(processedEndpoint.z)], [-3, 64, -2])
      assert.equal(processedEndpoint.hash, '-3,64,-2', 'Move identity preserves negative A* coordinates')

      // Exercise the real pathfinder's shape post-processing and checkpoint search.
      // Simulate only physical travel; do not replace its search with integer paths.
      for (const name of ['white_bed', 'oak_slab', 'chest']) {
        const shapeBot = makeBot({ scaffoldInventory: {}, solidBlocks: [{ x: -3, y: 64, z: -2, name }] })
        pathfinder.pathfinder(shapeBot)
        const block = shapeBot.blockAt(new Vec3(-3, 64, -2))
        const height = Math.max(...block.shapes.map(shape => shape[4]))
        const searches = []
        const getPathFromTo = shapeBot.pathfinder.getPathFromTo.bind(shapeBot.pathfinder)
        shapeBot.pathfinder.getPathFromTo = function* (...args) {
          for (const value of getPathFromTo(...args)) {
            searches.push({ status: value.result.status, endpoint: value.result.path.at(-1) })
            yield value
          }
        }
        const visitedGoals = []
        shapeBot.pathfinder.goto = async function (goal) {
          this.setGoal(goal)
          const generator = this.getPathFromTo(this.movements, shapeBot.entity.position, goal,
            { timeout: 1200, tickTimeout: 60, searchRadius: 64 })
          let result
          for (const value of generator) { result = value.result; if (result.status !== 'partial') break }
          visitedGoals.push({ goal, status: result.status })
          shapeBot.emit('path_update', result)
          if (result.status !== 'success') {
            this.setGoal(null)
            throw Object.assign(new Error(`Shape checkpoint search: ${result.status}`), { name: 'NoPath' })
          }
          const endpoint = result.path.at(-1)
          if (endpoint) shapeBot.entity.position = new Vec3(endpoint.x, endpoint.y, endpoint.z)
          shapeBot.entity.onGround = true
          this.setGoal(null)
        }
        const shapeResult = await reachPosition(shapeBot, {
          position: { x: -2.5, y: 64 + height, z: -1.5 }, allowDig: false, allowScaffold: false,
        })
        assert.equal(shapeResult.ok, true, `${name}: ${JSON.stringify(shapeResult)}`)
        assert.equal(shapeBot.entity.position.y, 64 + height)
        assert.equal(visitedGoals.length, 1, `${name}: one successful physical route`)
        assert.equal(visitedGoals[0].status, 'success')
        if (name !== 'chest') {
          assert.ok(searches.some(search => search.status === 'noPath' && search.endpoint?.hash === '-3,65,-2'),
            `${name}: incomplete route ends at the partial block`)
          assert.equal(visitedGoals[0].goal.y, 65, `${name}: checkpoint stays above the support block`)
        }
        assert.deepEqual(shapeBot.testState.edits, [], `${name}: no terrain edits`)
      }

      const nativeDefault = makeBot({ wall })
      const nativeDefaultResult = await skills.goToPosition(nativeDefault, {
        position: { x: 6.5, y: 64, z: 0.5 },
      })
      assert.equal(nativeDefaultResult.status, 'blocked', JSON.stringify(nativeDefaultResult))
      assert.equal(nativeDefaultResult.ok, false)
      assert.deepEqual(nativeDefault.testState.edits, [], 'native ordinary movement defaults to no route edits')

      const nativeExplicit = makeBot({ gap: [2, 3, 4], corridor: true })
      const navigationEvents = []
      nativeExplicit._mindcraftDiagnosticRecord = (type, event) => { navigationEvents.push({ type, ...event }); return true }
      const nativeExplicitResult = await skills.goToPosition(nativeExplicit, {
        position: { x: 6.5, y: 64, z: 0.5 }, scaffold: 'leave', scaffoldBlocks: ['dirt'],
      })
      assert.equal(nativeExplicitResult.status, 'reached', JSON.stringify(nativeExplicitResult))
      assert.equal(nativeExplicitResult.ok, true)
      assert.ok(nativeExplicitResult.cleanupRequired.length > 0)
      assert.ok(nativeExplicitResult.edits.some(edit => edit.kind === 'scaffold_placed'))
      assert.equal(nativeExplicitResult.edits.some(edit => edit.kind === 'dug'), false)
      assert.ok(navigationEvents.some(event => event.type === 'navigation_route_started' && event.routeId))
      assert.ok(navigationEvents.some(event => event.type === 'navigation_route_arrived' && event.routeId))

      const sdkTemporary = makeBot({ gap: [2, 3, 4], corridor: true })
      const sdk = createNativeSdk({ bot: sdkTemporary, skills })
      const sdkRouteResult = await sdk.skills.goToPosition({ position: { x: 6.5, y: 64, z: 0.5 } })
      assert.equal(sdkRouteResult.ok, true, JSON.stringify(sdkRouteResult))
      assert.equal(sdkRouteResult.status, 'reached')
      assert.equal(Object.hasOwn(sdkRouteResult, 'edits'), false)
      assert.equal(Object.hasOwn(sdkRouteResult, 'cleanupRequired'), false)
      assert.ok(sdkTemporary.testState.edits.some(edit => edit.kind === 'server_place'), 'native goToPosition may place route scaffolds')

      const inTargetBlock = makeBot()
      const sameBlock = await createNativeSdk({ bot: inTargetBlock, skills }).skills.goToPosition({
        position: { x: 5.01, y: 64, z: 0.01 },
      })
      assert.equal(sameBlock.ok, true, JSON.stringify(sameBlock))
      assert.equal(Math.floor(sameBlock.finalPosition.x), 5)
      assert.equal(sameBlock.code, 'arrived')

      const alreadyAtTargetBlock = makeBot()
      alreadyAtTargetBlock.entity.position = new Vec3(5.99, 64, 0.99)
      const alreadyThere = await createNativeSdk({ bot: alreadyAtTargetBlock, skills }).skills.goToPosition({
        position: { x: 5.01, y: 64, z: 0.01 },
      })
      assert.equal(alreadyThere.ok, true, JSON.stringify(alreadyThere))
      assert.equal(alreadyThere.code, 'already_at_goal')
      assert.equal(alreadyAtTargetBlock.testState.paths.length, 0, 'same-block arrival does not require movement')
      assert.equal(alreadyThere.diagnostics.physicsTicks, 2, 'arrival is observed on two consecutive physics ticks')
      assert.deepEqual(alreadyThere.diagnostics.finalPosition, alreadyThere.finalPosition,
        'the public final position is the same snapshot used by arrival diagnostics')

      const leavesAndReturns = makeBot({ arrivalTickPositions: [
        { x: 1.5, y: 64, z: 0.5 }, { x: 0.5, y: 64, z: 0.5 },
      ] })
      const listenersBeforeSettle = leavesAndReturns.listenerCount('physicsTick')
      const oneTickDeparture = await createNativeSdk({ bot: leavesAndReturns, skills }).skills.goToPosition({
        position: { x: 0.5, y: 64, z: 0.5 },
      })
      assert.equal(oneTickDeparture.ok, false, 'one tick outside the requested block breaks consecutive arrival confirmation')
      assert.equal(leavesAndReturns.listenerCount('physicsTick'), listenersBeforeSettle,
        'settle removes its physicsTick observer after an early failure')
      await delay(15)
      assert.equal(Math.floor(leavesAndReturns.entity.position.x), 0, 'the fixture returned to the target block after the excursion')

      const cancelledArrival = makeBot({ arrivalTickPositions: [] })
      const arrivalListenerCount = cancelledArrival.listenerCount('physicsTick')
      const pendingArrival = createNativeSdk({ bot: cancelledArrival, skills }).skills.goToPosition({
        position: { x: 0.5, y: 64, z: 0.5 },
      })
      await delay(40)
      cancelledArrival.interrupt_code = true
      const cancelledArrivalResult = await pendingArrival
      assert.equal(cancelledArrivalResult.status, 'cancelled')
      assert.equal(cancelledArrival.listenerCount('physicsTick'), arrivalListenerCount,
        'cancellation removes the pending physicsTick observer')

      const timedOutArrival = makeBot({ arrivalTickPositions: [] })
      const timeoutListenerCount = timedOutArrival.listenerCount('physicsTick')
      const timedOutArrivalResult = await createNativeSdk({ bot: timedOutArrival, skills }).skills.goToPosition({
        position: { x: 0.5, y: 64, z: 0.5 },
      })
      assert.equal(timedOutArrivalResult.status, 'blocked', 'missing physics ticks time out without confirming arrival')
      assert.equal(timedOutArrival.listenerCount('physicsTick'), timeoutListenerCount,
        'timeout removes the pending physicsTick observer')

      const adjacentBlockTarget = makeBot()
      const adjacentBlockResult = await createNativeSdk({ bot: adjacentBlockTarget, skills }).skills.goToPosition({
        position: { x: 1.001, y: 64, z: 0.5 },
      })
      assert.equal(adjacentBlockResult.ok, true, JSON.stringify(adjacentBlockResult))
      assert.equal(Math.floor(adjacentBlockResult.finalPosition.x), 1,
        'a target one millimeter across the block boundary requires entering that block')

      const negativeBoundary = makeBot()
      const negativeBoundaryResult = await createNativeSdk({ bot: negativeBoundary, skills }).skills.goToPosition({
        position: { x: -0.001, y: 64, z: 0.5 },
      })
      assert.equal(negativeBoundaryResult.ok, true, JSON.stringify(negativeBoundaryResult))
      assert.equal(Math.floor(negativeBoundaryResult.finalPosition.x), -1,
        'a negative coordinate just below zero belongs to block -1')

      const halfBlockStanding = makeBot()
      halfBlockStanding.testState.setBlock(new Vec3(5, 64, 0), 'stone_slab')
      halfBlockStanding.entity.position = new Vec3(5.5, 64.5, 0.5)
      const halfBlockArrival = await createNativeSdk({ bot: halfBlockStanding, skills }).skills.goToPosition({
        position: { x: 5.9, y: 64.9, z: 0.1 },
      })
      assert.equal(halfBlockArrival.ok, true, JSON.stringify(halfBlockArrival))
      assert.equal(halfBlockArrival.code, 'already_at_goal')
      assert.equal(Math.floor(halfBlockArrival.finalPosition.y), 64)

      const stairStanding = makeBot()
      stairStanding.testState.setBlock(new Vec3(5, 64, 0), 'stone_brick_stairs')
      stairStanding.entity.position = new Vec3(5.5, 64.5, 0.8)
      const stairArrival = await createNativeSdk({ bot: stairStanding, skills }).skills.goToPosition({
        position: { x: 5.9, y: 64.1, z: 0.1 },
      })
      assert.equal(stairArrival.ok, true, JSON.stringify(stairArrival))
      assert.equal(stairArrival.code, 'already_at_goal')

      const nativeLeave = makeBot({ gap: [2, 3, 4], corridor: true })
      const nativeReachSdk = createNativeSdk({ bot: nativeLeave, skills })
      const nativeLeaveResult = await nativeReachSdk.skills.goToPosition({ position: { x: 6.5, y: 64, z: 0.5 } })
      assert.equal(nativeLeaveResult.status, 'reached', JSON.stringify(nativeLeaveResult))
      assert.equal(nativeLeaveResult.ok, true)
      assert.equal(nativeLeaveResult.arrivalReached, true)
      assert.equal(Object.hasOwn(nativeLeaveResult, 'cleanupRequired'), false)
      assert.ok(nativeLeave.testState.edits.some(edit => edit.kind === 'server_place'), 'native goToPosition leaves confirmed scaffolds in place')
      assert.equal(nativeLeave.testState.edits.some(edit => edit.kind === 'server_dig'), false, 'native goToPosition does no route cleanup')
      assert.ok(nativeLeave.testState.inventory.dirt < 16, 'left scaffolds remain in the world and consume only the blocks actually placed')
      assert.deepEqual(nativeLeave.testState.placementPreparation,
        nativeLeave.testState.placementPreparation.filter(event => event.kind === 'place')
          .flatMap(event => [{ kind: 'aim', point: event.point }, event]),
        'reachPosition prepares each exact support face before placing')

      const noScaffoldMaterials = makeBot()
      noScaffoldMaterials.testState.inventory.dirt = 0
      noScaffoldMaterials.testState.inventory.cobblestone = 0
      const noMaterialSdk = createNativeSdk({ bot: noScaffoldMaterials, skills })
      assert.equal((await noMaterialSdk.skills.goToPosition({ position: { x: 5.5, y: 64, z: 0.5 } })).ok, true,
        'editable movement succeeds on a clear route without scaffold materials')

      // Dirt dug from a lid on the way up arrives after the first search; later segments must place it.
      const scaffoldGainedMidRoute = makeBot({ gap: [2, 3, 4], corridor: true })
      scaffoldGainedMidRoute.testState.inventory.dirt = 0
      scaffoldGainedMidRoute.testState.inventory.cobblestone = 0
      for (const method of ['getPathFromTo', 'getPathTo']) {
        const search = scaffoldGainedMidRoute.pathfinder[method].bind(scaffoldGainedMidRoute.pathfinder)
        scaffoldGainedMidRoute.pathfinder[method] = (...args) => {
          if (scaffoldGainedMidRoute.testState.paths.length > 0) scaffoldGainedMidRoute.testState.inventory.dirt = 4
          return search(...args)
        }
      }
      const gainedResult = await skills.goToPosition(scaffoldGainedMidRoute, {
        position: { x: 6.5, y: 64, z: 0.5 }, allowDig: false, scaffold: 'leave', scaffoldBlocks: ['dirt'],
      })
      assert.equal(gainedResult.ok, true, JSON.stringify({ gainedResult, paths: scaffoldGainedMidRoute.testState.paths }))
      assert.ok(scaffoldGainedMidRoute.testState.edits.some(edit => edit.kind === 'server_place'),
        'a later route segment places scaffold picked up after the call started')

      const nativeTemporaryIncomplete = makeBot({ gap: [2, 3, 4], corridor: true, rejectScaffoldRemoval: true })
      const nativeTemporaryIncompleteResult = await skills.goToPosition(nativeTemporaryIncomplete, {
        position: { x: 6.5, y: 64, z: 0.5 }, scaffold: 'temporary', scaffoldBlocks: ['dirt'],
      })
      assert.equal(nativeTemporaryIncompleteResult.status, 'blocked', JSON.stringify(nativeTemporaryIncompleteResult))
      assert.equal(nativeTemporaryIncompleteResult.ok, false)
      assert.deepEqual(nativeTemporaryIncomplete.testState.edits, [])

      const open = makeBot()
      const openMovements = open.pathfinder.movements
      const openResult = await reachPosition(open, { position: { x: 5.5, y: 64, z: 0.5 } })
      assert.equal(openResult.status, 'reached', JSON.stringify(openResult))
      assert.equal(openResult.ok, true)
      assert.deepEqual(openResult.edits, [])
      assert.match(open.output, /\[reachPosition-route\].*"searchStatus":"success"/)
      assert.equal(open.pathfinder.movements, openMovements, 'original movements are restored')

      const serialized = makeBot({ navigationDelay: 50 })
      const firstNavigation = reachPosition(serialized, { position: { x: 5.5, y: 64, z: 0.5 } })
      await delay(5)
      const overlapping = await reachPosition(serialized, { position: { x: 4.5, y: 64, z: 0.5 } })
      assert.equal(overlapping.status, 'blocked', JSON.stringify(overlapping))
      assert.match(overlapping.reason, /already owns this pathfinder/)
      assert.equal((await firstNavigation).status, 'reached')
      assert.equal(serialized.pathfinder.movements.original, true, 'the owning navigation restores the original movements')

      const blocked = makeBot({ wall })
      const blockedMovements = blocked.pathfinder.movements
      const blockedResult = await reachPosition(blocked, { position: { x: 6.5, y: 64, z: 0.5 }, allowDig: false, allowScaffold: false })
      assert.equal(blockedResult.status, 'blocked', JSON.stringify(blockedResult))
      assert.match(blocked.output, /\[reachPosition-route\].*"searchStatus":/)
      assert.equal(blocked.testState.edits.length, 0, 'explicitly disabled edits leave the wall untouched')
      assert.equal(blocked.pathfinder.movements, blockedMovements)

      const mined = makeBot({ wall })
      const minedResult = await reachPosition(mined, { position: { x: 6.5, y: 64, z: 0.5 }, allowDig: true, allowScaffold: false })
      assert.equal(minedResult.status, 'reached', JSON.stringify(minedResult))
      assert.ok(minedResult.edits.some(edit => edit.kind === 'dug'))
      assert.ok(mined.testState.edits.some(edit => edit.kind === 'server_dig'))

      // A mode takeover (requestInterrupt) during a route dig lets that dig settle, ends the
      // route as cancelled and starts no further edit or route.
      const takenOverDig = makeBot({ wall })
      const serverDig = takenOverDig.dig
      let releaseDig, digStarted = false
      takenOverDig.dig = async block => {
        digStarted = true
        await new Promise(resolve => { releaseDig = resolve })
        return serverDig(block)
      }
      const takenOver = reachPosition(takenOverDig, { position: { x: 6.5, y: 64, z: 0.5 }, allowDig: true, allowScaffold: false })
      for (const until = Date.now() + 3000; !digStarted && Date.now() < until;) await delay(5)
      assert.equal(digStarted, true, 'the route started digging')
      takenOverDig.interrupt_code = true
      releaseDig()
      const takenOverResult = await takenOver
      assert.equal(takenOverResult.status, 'cancelled', JSON.stringify(takenOverResult))
      assert.deepEqual(takenOverResult.edits.map(edit => edit.kind), ['dug'], 'the in-flight dig settles and is reported')
      const editsAtTakeover = takenOverDig.testState.edits.length
      await delay(50)
      assert.equal(takenOverDig.testState.edits.length, editsAtTakeover, 'no edit starts after the takeover')
      assert.equal(takenOverDig.pathfinder.goal, null, 'the cancelled route leaves no goal to resume')

      const defaultMined = makeBot({ wall })
      const defaultMinedResult = await reachPosition(defaultMined, { position: { x: 6.5, y: 64, z: 0.5 }, allowScaffold: false })
      assert.equal(defaultMinedResult.status, 'reached', JSON.stringify(defaultMinedResult))
      assert.ok(defaultMinedResult.edits.some(edit => edit.kind === 'dug'))

      const bridge = makeBot({ gap: [2, 3, 4], corridor: true })
      const bridgeResult = await reachPosition(bridge, {
        position: { x: 6.5, y: 64, z: 0.5 }, allowScaffold: true, scaffoldBlocks: ['dirt'],
      })
      assert.equal(bridgeResult.status, 'reached', JSON.stringify(bridgeResult))
      assert.ok(bridgeResult.edits.filter(edit => edit.kind === 'scaffold_placed').length >= 2, JSON.stringify({ bridgeResult, paths: bridge.testState.paths }))
      assert.equal(bridgeResult.edits.some(edit => edit.kind === 'dug'), false, JSON.stringify(bridgeResult))
      assert.ok(bridge.testState.edits.filter(edit => edit.kind === 'server_place').length >= 2)
      assert.ok(bridgeResult.cleanupRequired.length >= 2)
      assert.equal(bridge.pathfinder.movements.original, true)

      const defaultBridge = makeBot({ gap: [2, 3, 4], corridor: true })
      const defaultBridgeResult = await reachPosition(defaultBridge, { position: { x: 6.5, y: 64, z: 0.5 } })
      assert.equal(defaultBridgeResult.status, 'reached', JSON.stringify(defaultBridgeResult))
      assert.ok(defaultBridgeResult.edits.some(edit => edit.kind === 'scaffold_placed'))

      const partialInventory = makeBot({ gap: [2, 3, 4], corridor: true })
      partialInventory.testState.inventory.cobblestone = 0
      const partialInventoryResult = await reachPosition(partialInventory, {
        position: { x: 6.5, y: 64, z: 0.5 }, allowScaffold: true, scaffoldBlocks: ['dirt', 'cobblestone'],
      })
      assert.equal(partialInventoryResult.status, 'reached', JSON.stringify(partialInventoryResult))
      assert.ok(partialInventoryResult.edits.filter(edit => edit.kind === 'scaffold_placed').every(edit => edit.block === 'dirt'))

      const climbWall = []
      for (const y of [64, 65]) for (let z = -4; z <= 4; z++) climbWall.push({ x: 3, y, z })
      const pillar = makeBot({ platform: true, wall: climbWall, corridor: true })
      const climbed = await reachPosition(pillar, {
        position: { x: 6.5, y: 66, z: 0.5 }, allowScaffold: true, scaffoldBlocks: ['cobblestone'],
      })
      assert.equal(climbed.status, 'reached', JSON.stringify(climbed))
      assert.equal(climbed.ok, true)
      assert.ok(climbed.finalPosition && Math.hypot(climbed.finalPosition.x - 6.5, climbed.finalPosition.y - 66, climbed.finalPosition.z - 0.5) <= 1,
        'the climb reaches the requested tolerance')
      assert.ok(climbed.edits.filter(edit => edit.kind === 'scaffold_placed').length > 0, JSON.stringify(climbed))
      assert.ok(climbed.cleanupRequired.length > 0, JSON.stringify(climbed))

      const threeBlockWall = []
      for (const y of [81, 82, 83]) threeBlockWall.push({ x: 3, y, z: 0, name: 'dirt' })
      const safeThreeBlockDrop = makeBot({ wall: threeBlockWall, corridor: true, floorY: 80, startY: 81 })
      const safeThreeBlockDropResult = await reachPosition(safeThreeBlockDrop, {
        position: { x: 6.5, y: 81, z: 0.5 }, allowDig: false, allowScaffold: true, scaffoldBlocks: ['dirt'],
      })
      assert.equal(safeThreeBlockDropResult.status, 'reached', JSON.stringify({ result: safeThreeBlockDropResult, paths: safeThreeBlockDrop.testState.paths }))
      assert.ok(Math.abs(safeThreeBlockDrop.entity.position.y - 81) <= 1, JSON.stringify(safeThreeBlockDropResult))
      assert.ok(safeThreeBlockDropResult.edits.some(edit => edit.kind === 'scaffold_placed'))
      assert.ok(safeThreeBlockDropResult.cleanupRequired.length > 0, 'safe arrival remains distinct from unreachable optional scaffold cleanup')

      const fourBlockDrop = makeBot({ corridor: true, floorY: 80, startY: 85,
        solidBlocks: [0, 1, 2].map(x => ({ x, y: 84, z: 0, name: 'stone' })) })
      const fourBlockDropResult = await reachPosition(fourBlockDrop, {
        position: { x: 6.5, y: 81, z: 0.5 }, allowDig: false, allowScaffold: false,
      })
      assert.notEqual(fourBlockDropResult.status, 'reached', JSON.stringify(fourBlockDropResult))
      assert.equal(fourBlockDrop.testState.edits.length, 0, 'four-block fall remains refused without route edits')

      for (const [label, blockedCell, safeWater] of [
        ['unknown', null, false], ['water', { x: 6, y: 80, z: 0, name: 'water' }, true],
        ['lava', { x: 6, y: 80, z: 0, name: 'lava' }, true],
        ['magma', { x: 6, y: 80, z: 0, name: 'magma_block' }, true],
      ]) {
        const options = { wall: threeBlockWall, corridor: true, floorY: 80, startY: 81, safeWater }
        if (label === 'unknown') options.unknown = [{ x: 6, y: 80, z: 0 }]
        else options.hazards = [blockedCell]
        const blockedLanding = makeBot(options)
        const blockedLandingResult = await reachPosition(blockedLanding, {
          position: { x: 6.5, y: 81, z: 0.5 }, tolerance: 0.75, allowDig: false, allowScaffold: true, scaffoldBlocks: ['dirt'],
        })
        assert.notEqual(blockedLandingResult.status, 'reached', `${label}: ${JSON.stringify(blockedLandingResult)}`)
      }

      const finalSupport = makeBot({ gap: [6], corridor: true })
      const supportedArrival = await reachPosition(finalSupport, {
        position: { x: 6.5, y: 64, z: 0.5 }, allowScaffold: true, scaffoldBlocks: ['dirt'],
      })
      assert.equal(supportedArrival.status, 'reached', JSON.stringify(supportedArrival))
      assert.equal(supportedArrival.ok, true)
      assert.ok(supportedArrival.cleanupRequired.length > 0, JSON.stringify(supportedArrival))
      assert.ok(supportedArrival.cleanupRequired.every(item => item.reason === 'Confirmed scaffold was left in place.'), JSON.stringify(supportedArrival))

      const makeRepeatedScaffoldBot = () => {
        const bot = makeBot()
        bot.entity.position = new Vec3(-1.5, 64, 0.5)
        bot.pathfinder.getPathFromTo = function* () {
          yield { result: { status: 'success', path: [{ x: 0, y: 64, z: 0 }] } }
        }
        bot.pathfinder.goto = async function (goal) {
          this.goal = goal
          const support = bot.blockAt(new Vec3(0, 63, 0))
          const dirt = bot.inventory.items().find(item => item.name === 'dirt')
          await bot.equip(dirt)
          await bot.placeBlock(support, new Vec3(0, 1, 0))
          await bot.dig(bot.blockAt(new Vec3(0, 64, 0)))
          await bot.equip(dirt)
          await bot.placeBlock(support, new Vec3(0, 1, 0))
          bot.entity.position = new Vec3(0.5, 64.25, 0.5)
          bot.entity.onGround = false
          this.goal = null
          return true
        }
        return bot
      }
      const repeatedScaffold = makeRepeatedScaffoldBot()
      const repeatedScaffoldResult = await reachPosition(repeatedScaffold, {
        position: { x: 0.5, y: 64, z: 0.5 }, allowScaffold: true, scaffoldBlocks: ['dirt'],
      })
      assert.equal(repeatedScaffoldResult.status, 'reached', JSON.stringify(repeatedScaffoldResult))
      assert.equal(repeatedScaffoldResult.edits.filter(edit => edit.kind === 'scaffold_placed').length, 2,
        'placement edit history retains both confirmed placements at one position')
      assert.equal(repeatedScaffoldResult.cleanupRequired.filter(item => item.x === 0 && item.y === 64 && item.z === 0).length, 1,
        `confirmed scaffold state is upserted by coordinate: ${JSON.stringify(repeatedScaffoldResult)}`)
    }

    if (runPart(2)) {
      // Only a completed search edits (pathfinder fork). A search that ran out of budget with its
      // target loaded continues in the route's own search generation, so the route goes to the goal
      // rather than to the best node; walking there first met the stone wall head-on (movement
      // bench stone-wall-detour). With the target unloaded the bot walks the prefix before the first
      // edit node, where more terrain may load.
      const node = (x, edit = false) => ({ x, y: 64, z: 0, hash: `${x},64,0`,
        toBreak: edit ? [{ x, y: 64, z: 0 }] : [], toPlace: [] })
      const budgetOut = async options => {
        const bot = makeBot(options.bot)
        bot.pathfinder.getPathFromTo = function* () {
          yield { result: { status: 'partial', path: [node(1), node(2), node(3, true)], costCapped: false } }
        }
        const goals = []
        bot.pathfinder.goto = async function (goal) {
          goals.push(goal)
          throw Object.assign(new Error('fixture stops after the first segment'), { name: 'NoPath' })
        }
        const result = await reachPosition(bot, { position: options.position })
        return { goals, result }
      }
      const loadedTarget = await budgetOut({ bot: { wall }, position: { x: 6.5, y: 64, z: 0.5 } })
      assert.equal(loadedTarget.result.diagnostics.lastSearch.status, 'partial', JSON.stringify(loadedTarget.result))
      assert.ok(loadedTarget.goals[0].isEnd(new Vec3(6, 64, 0)) && !loadedTarget.goals[0].isEnd(new Vec3(2, 64, 0)),
        'a loaded target is searched for again by the route itself')
      const unloadedTarget = await budgetOut({ bot: { loadedMaxX: 8 }, position: { x: 24.5, y: 64, z: 0.5 } })
      assert.ok(unloadedTarget.goals[0].isEnd(new Vec3(2, 64, 0)) && !unloadedTarget.goals[0].isEnd(new Vec3(3, 64, 0)),
        'toward an unloaded target the checkpoint is the last node before the first edit')

      const missingScaffold = makeBot({ scaffoldInventory: {} })
      missingScaffold.pathfinder.getPathFromTo = function* () { yield { result: { status: 'partial', path: [] } } }
      missingScaffold.pathfinder.goto = async () => { throw Object.assign(new Error('No path to the goal'), { name: 'NoPath' }) }
      const missingScaffoldResult = await reachPosition(missingScaffold, { position: { x: 6.5, y: 64, z: 0.5 } })
      assert.equal(missingScaffoldResult.code, 'route_not_found')
      assert.match(missingScaffoldResult.reason, /No scaffold blocks \(dirt\/cobblestone\) are in inventory/)
      assert.deepEqual(missingScaffoldResult.diagnostics.lastSearch.scaffold, { allowed: ['dirt', 'cobblestone'], inInventory: 0 })

      // With no next move, an exhausted search is route_not_found only if the cost cap cut nothing.
      for (const [costCapped, code] of [[true, 'search_limit'], [false, 'route_not_found']]) {
        const bot = makeBot()
        bot.pathfinder.getPathFromTo = function* () { yield { result: { status: 'noPath', path: [], costCapped } } }
        const exhausted = await reachPosition(bot, { position: { x: 6.5, y: 64, z: 0.5 }, allowDig: false, allowScaffold: false })
        assert.equal(exhausted.code, code, JSON.stringify(exhausted))
      }

      // A search still in progress pauses the stall clock: its edits wait for it to complete.
      // The route records its search generations and confirmed edits with its own route ID.
      for (const searching of [true, false]) {
        const bot = makeBot()
        const events = []
        bot._mindcraftDiagnosticRecord = (type, event) => { events.push({ type, ...event }); return true }
        let inProgress = searching
        bot.pathfinder.isSearching = () => inProgress
        const route = bot.pathfinder.goto
        bot.pathfinder.goto = async function (goal) {
          this.goal = goal
          bot.emit('path_search_started', { generation: 1, reason: 'goal_updated', start: { x: 0.5, y: 64, z: 0.5 } })
          bot.emit('path_update', { status: 'partial', generation: 1, withheldNodes: 2, path: [] })
          await delay(900)
          inProgress = false
          bot.emit('path_search_discarded', { generation: 1, reason: 'block_updated', status: 'partial' })
          bot.emit('diggingCompleted', { position: new Vec3(3, 64, 0) })
          return route.call(this, goal)
        }
        const run = skills.goToGoal(bot, new pathfinder.goals.GoalBlock(4, 64, 0))
        if (!searching) {
          await assert.rejects(run, error => error.navigation?.code === 'no_progress', 'without a search the wait is a stall')
          continue
        }
        assert.equal(await run, true, 'waiting 900 ms for a search outlasts the 500 ms stall timeout')
        const routeId = events.find(event => event.type === 'navigation_route_started').routeId
        const scoped = type => events.filter(event => event.type === type && event.routeId === routeId)
        assert.deepEqual(scoped('navigation_search_started').map(event => [event.generation, event.reason]), [[1, 'goal_updated']])
        assert.deepEqual(scoped('navigation_search_discarded').map(event => [event.generation, event.reason, event.status]), [[1, 'block_updated', 'partial']])
        assert.deepEqual(scoped('navigation_path_update')[0].withheldNodes, 2)
        assert.deepEqual(scoped('navigation_edit_confirmed').map(event => [event.kind, event.first, event.position]),
          [['dig', true, { x: 3, y: 64, z: 0 }]])
      }

      // Digging a cell and then placing the first scaffold there are distinct
      // progress events; a second dig/place cycle is still a repeated edit.
      {
        const bot = makeBot()
        const events = []
        bot._mindcraftDiagnosticRecord = (type, event) => { events.push({ type, ...event }); return true }
        const cell = new Vec3(3, 64, 0)
        bot.testState.setBlock(cell, 'stone')
        bot.pathfinder.goto = async function (goal) {
          this.goal = goal
          const dug = bot.blockAt(cell)
          await bot.dig(dug)
          bot.emit('diggingCompleted', dug)
          await bot.equip(bot.inventory.items().find(item => item.name === 'dirt'))
          await bot.placeBlock(bot.blockAt(cell.offset(0, -1, 0)), new Vec3(0, 1, 0))
          const scaffold = bot.blockAt(cell)
          await bot.dig(scaffold)
          bot.emit('diggingCompleted', scaffold)
          await bot.placeBlock(bot.blockAt(cell.offset(0, -1, 0)), new Vec3(0, 1, 0))
          bot.entity.position = new Vec3(4.5, 64, 0.5)
        }
        await runWithNavigationPolicy(bot, { allowDig: true, scaffold: 'leave', scaffoldBlocks: ['dirt'] },
          () => skills.goToGoal(bot, new pathfinder.goals.GoalBlock(4, 64, 0)))
        assert.deepEqual(events.filter(event => event.type === 'navigation_edit_confirmed').map(event => [event.kind, event.first]),
          [['dig', true], ['place', true], ['dig', false], ['place', false]])
      }

      const airborneSupport = makeBot({ gap: [2, 3, 4], corridor: true, airborneArrival: true })
      const airborneSupportResult = await reachPosition(airborneSupport, {
        position: { x: 4.5, y: 64, z: 0.5 }, allowScaffold: true, scaffoldBlocks: ['dirt'],
      })
      assert.equal(airborneSupportResult.status, 'reached', JSON.stringify(airborneSupportResult))
      assert.equal(airborneSupport.entity.onGround, false)
      assert.ok(airborneSupportResult.cleanupRequired.some(item => item.reason === 'Confirmed scaffold was left in place.'), JSON.stringify(airborneSupportResult))
      assert.equal(airborneSupport.blockAt(new Vec3(4, 63, 0)).name, 'dirt', 'cleanup leaves the airborne bot’s owned support block intact')

      const streaming = makeBot({ loadedMaxX: 16 })
      setTimeout(() => streaming.testState.loadThrough(32), 50)
      const streamed = await reachPosition(streaming, { position: { x: 24.5, y: 64, z: 0.5 } })
      assert.equal(streamed.status, 'reached', JSON.stringify(streamed))
      const unloaded = makeBot({ loadedMaxX: 16 })
      const timedOut = await withShortWaits(() => reachPosition(unloaded, { position: { x: 24.5, y: 64, z: 0.5 } }))
      assert.equal(timedOut.status, 'blocked', JSON.stringify(timedOut))
      assert.ok(timedOut.finalPosition.x > 0.5, 'moves through the loaded segment before refusing the unloaded continuation')

      const native = makeBot({ wall })
      const { createOperationContext, runOwnedOperation } = await import(pathToFileURL(path.join(root, 'src/agent/library/operation_context.js')))
      const owner = createOperationContext({ id: 'reach-position-native-scope', controller: new AbortController() }, { bot: native }, { intentEpoch: 1 })
      owner.nativeNavigationNoEdits = true
      const scopedResult = await runOwnedOperation(owner, async () => {
        const result = await skills.reachPosition(native, { position: { x: 6.5, y: 64, z: 0.5 }, allowDig: true })
        assert.equal(result.status, 'reached', JSON.stringify(result))
        await skills.goToGoal(native, new pathfinder.goals.GoalNear(8, 64, 0, 1), new pathfinder.Movements(native))
        return result
      })
      assert.equal(scopedResult.ok, true)
      const ordinaryMovement = native.pathfinder.movements
      assert.equal(ordinaryMovement.canDig, false, 'explicit edits do not leak to a later native navigation call')
      assert.equal(ordinaryMovement.allow1by1towers, false)
      assert.deepEqual(ordinaryMovement.scafoldingBlocks, [])

      const { operationResult } = await import(pathToFileURL(path.join(root, 'src/agent/library/operation_context.js')))
      const diagnosticBot = makeBot({ wall })
      const diagnosticOwner = createOperationContext({ id: 'reach-position-diagnostics', controller: new AbortController() },
        { bot: diagnosticBot }, { intentEpoch: 1 })
      diagnosticOwner.nativeNavigationNoEdits = true
      await runOwnedOperation(diagnosticOwner, () => skills.reachPosition(diagnosticBot, {
        position: { x: 6.5, y: 64, z: 0.5 }, allowDig: false, allowScaffold: false,
      }))
      const diagnosticOperation = operationResult(diagnosticOwner)
      assert.equal(diagnosticOperation.skillResults[0].result.code, 'route_not_found')
      assert.equal(diagnosticOperation.skillResults[0].result.diagnostics.lastSearch.status, 'noPath')
      assert.equal(Object.hasOwn(diagnosticOperation.skillResults[0].result.diagnostics.lastSearch, 'path'), false,
        'public diagnostics omit the full search path')

      const blockedTarget = makeBot({ solidBlocks: [{ x: 2, y: 64, z: 0 }] })
      const obstructed = await skills.reachPosition(blockedTarget, {
        position: { x: 2.5, y: 64, z: 0.5 }, arrivalMode: 'block', allowDig: false, allowScaffold: false,
      })
      assert.equal(obstructed.code, 'target_obstructed', JSON.stringify(obstructed))
      assert.equal(obstructed.diagnostics.phase, 'target')
      assert.equal(obstructed.diagnostics.lastSearch.targetBlocker.code, 'target_obstructed')
      // Digging is allowed, but the route may not break sand: the target cell cannot be entered, so
      // the call ends before any search instead of tunneling toward it.
      const sandTarget = makeBot({ solidBlocks: [{ x: 4, y: 64, z: 0, name: 'sand' }, { x: 4, y: 65, z: 0, name: 'sand' }] })
      const sandSearches = []
      const sandGetPath = sandTarget.pathfinder.getPathFromTo
      sandTarget.pathfinder.getPathFromTo = function (...args) { sandSearches.push(args); return sandGetPath.apply(this, args) }
      const sand = await skills.reachPosition(sandTarget, { position: { x: 4.5, y: 64, z: 0.5 }, arrivalMode: 'block', allowDig: true })
      assert.equal(sand.code, 'target_obstructed', JSON.stringify(sand))
      assert.equal(sand.status, 'blocked')
      assert.deepEqual(sand.diagnostics.lastSearch.targetBlocker, { code: 'target_obstructed', feet: 'sand', head: 'sand' })
      assert.equal(sandSearches.length, 0, 'no route search ran toward the sealed cell')
      assert.deepEqual(sandTarget.testState.edits, [])
      assert.doesNotMatch(sand.reason, /No scaffold blocks/)
      const stoneTarget = makeBot({ solidBlocks: [{ x: 4, y: 64, z: 0 }] })
      const stone = await skills.reachPosition(stoneTarget, { position: { x: 4.5, y: 64, z: 0.5 }, arrivalMode: 'block', allowDig: true })
      assert.equal(stone.status, 'reached', `a breakable target block is still dug into: ${JSON.stringify(stone)}`)
      const rangeLimited = await skills.reachPosition(makeBot(), {
        position: { x: 600, y: 64, z: 0.5 }, allowScaffold: false,
      })
      assert.equal(rangeLimited.code, 'invalid_target', 'the explicit search distance limit is an invalid target')

      const policyMovement = makeBot({ wall })
      const policyOwner = createOperationContext({ id: 'route-policy-owner', controller: new AbortController() }, { bot: policyMovement }, { intentEpoch: 1 })
      policyOwner.nativeNavigationNoEdits = true
      const { trackNavigationSegment } = await import(pathToFileURL(path.join(root, 'src/agent/library/navigation_policy.js')))
      const policyResult = await runOwnedOperation(policyOwner, () => runWithNavigationPolicy(policyMovement,
        { allowDig: true, scaffold: 'forbid', scaffoldBlocks: ['dirt', 'cobblestone'] },
        () => skills.goToGoal(policyMovement, new pathfinder.goals.GoalNear(6, 64, 0, 1))));
      assert.equal(policyResult, true, 'navigation scope preserves the skill return value')
      assert.ok(policyMovement.testState.edits.some(edit => edit.kind === 'server_dig'))
      assert.equal(policyMovement.testState.edits.some(edit => edit.kind === 'server_place'), false)

      const goalOwnerBot = makeBot()
      let finishOldBody
      const ownedGoal = new pathfinder.goals.GoalBlock(2, 64, 0)
      const replacementGoal = new pathfinder.goals.GoalBlock(8, 64, 0)
      const oldPolicy = runWithNavigationPolicy(goalOwnerBot,
        { allowDig: false, scaffold: 'forbid', scaffoldBlocks: [] }, async () => {
          goalOwnerBot.pathfinder.setGoal(ownedGoal)
          await new Promise(resolve => { finishOldBody = resolve })
          return true
        })
      await new Promise(resolve => setImmediate(resolve))
      goalOwnerBot.pathfinder.setGoal(replacementGoal)
      finishOldBody()
      await oldPolicy
      assert.equal(goalOwnerBot.pathfinder.goal, replacementGoal,
        'a settled old navigation policy cannot clear a replacement goal it does not own')

      const emptyNoPath = makeBot()
      emptyNoPath.pathfinder.getPathTo = async () => ({ status: 'noPath', path: [] })
      emptyNoPath.pathfinder.goto = async goal => {
        emptyNoPath.pathfinder.goal = goal
        emptyNoPath.emit('path_update', { status: 'noPath', path: [] })
      }
      await assert.rejects(() => skills.goToGoal(emptyNoPath, new pathfinder.goals.GoalBlock(6, 64, 0)),
        error => error.name === 'NavigationArrivalUnconfirmedError'
          && error.navigation?.code === 'route_not_found' && error.navigation?.phase === 'search')
      assert.equal(emptyNoPath.pathfinder.goal, null, 'goToGoal clears its own rejected NoPath goal')

      const replacementNoPath = makeBot()
      const replacementNoPathGoal = new pathfinder.goals.GoalBlock(9, 64, 0)
      replacementNoPath.pathfinder.getPathTo = async () => ({ status: 'noPath', path: [] })
      replacementNoPath.pathfinder.goto = async goal => {
        replacementNoPath.pathfinder.goal = goal
        replacementNoPath.pathfinder.goal = replacementNoPathGoal
        replacementNoPath.emit('path_update', { status: 'noPath', path: [] })
      }
      await assert.rejects(() => skills.goToGoal(replacementNoPath, new pathfinder.goals.GoalBlock(6, 64, 0)))
      assert.equal(replacementNoPath.pathfinder.goal, replacementNoPathGoal, 'failure cleanup preserves a replacement goal')

      const emptyPathAlreadyThere = makeBot()
      emptyPathAlreadyThere.pathfinder.getPathTo = async () => ({ status: 'noPath', path: [] })
      emptyPathAlreadyThere.pathfinder.goto = async () => {
        emptyPathAlreadyThere.emit('path_update', { status: 'noPath', path: [] })
      }
      assert.equal(await skills.goToGoal(emptyPathAlreadyThere, new pathfinder.goals.GoalBlock(0, 64, 0)), true,
        'empty route can resolve successfully only when the current position already satisfies its goal')

      const restrictions = makeBot()
      const supplied = new pathfinder.Movements(restrictions)
      supplied.dontCreateFlow = false
      supplied.dontMineUnderFallingBlock = false
      for (const key of ['exclusionAreasStep', 'exclusionAreasBreak', 'exclusionAreasPlace']) supplied[key].push(() => 0)
      const execute = restrictions.pathfinder.goto
      restrictions.pathfinder.goto = function (goal) {
        assert.equal(this.movements.dontCreateFlow, false)
        assert.equal(this.movements.dontMineUnderFallingBlock, false)
        for (const key of ['exclusionAreasStep', 'exclusionAreasBreak', 'exclusionAreasPlace']) {
          assert.deepEqual(this.movements[key], supplied[key])
          assert.equal(this.movements[key].length, 1)
        }
        return execute.call(this, goal)
      }
      assert.equal(await runWithNavigationPolicy(restrictions, { allowDig: true, scaffold: 'leave', scaffoldBlocks: ['dirt'] },
        () => skills.goToGoal(restrictions, new pathfinder.goals.GoalBlock(4, 64, 0), supplied)), true)

      const outerScaffoldBot = makeBot({ gap: [2, 3, 4], corridor: true })
      const outerScaffoldResult = await runWithNavigationPolicy(outerScaffoldBot,
        { allowDig: false, scaffold: 'leave', scaffoldBlocks: ['dirt'] },
        () => trackNavigationSegment(outerScaffoldBot, () => trackNavigationSegment(outerScaffoldBot, async () => {
          await outerScaffoldBot.equip(outerScaffoldBot.inventory.items().find(item => item.name === 'dirt'))
          await outerScaffoldBot.placeBlock(outerScaffoldBot.blockAt(new Vec3(1, 63, 0)), new Vec3(0, 1, 0))
          return true
        })))
      assert.equal(outerScaffoldResult, true, 'navigation scope preserves its existing boolean result')
      assert.ok(outerScaffoldBot.testState.edits.some(edit => edit.kind === 'server_place'))
      assert.equal(outerScaffoldBot.testState.edits.some(edit => edit.kind === 'server_dig'), false)
      assert.deepEqual(outerScaffoldBot.testState.placementPreparation, [
        { kind: 'aim', point: { x: 1.5, y: 64, z: 0.5 } },
        { kind: 'place', point: { x: 1.5, y: 64, z: 0.5 } },
      ], 'the ordinary navigation wrapper prepares the same support face as reachPosition')

      const occupiedScaffoldBot = makeBot({ hazards: [{ x: 1, y: 64, z: 0, name: 'powder_snow' }] })
      await assert.rejects(() => runWithNavigationPolicy(occupiedScaffoldBot,
        { allowDig: true, scaffold: 'leave', scaffoldBlocks: ['dirt'] },
        () => trackNavigationSegment(occupiedScaffoldBot, async () => {
          await occupiedScaffoldBot.equip(occupiedScaffoldBot.inventory.items().find(item => item.name === 'dirt'))
          await occupiedScaffoldBot.placeBlock(occupiedScaffoldBot.blockAt(new Vec3(1, 63, 0)), new Vec3(0, 1, 0))
        })), /Scaffold target 1,64,0 is no longer replaceable/)
      assert.equal(occupiedScaffoldBot.testState.placementAttempts, 0)

      const earlyNoPathBot = makeBot()
      earlyNoPathBot.testState.placementDelay = 80
      await assert.rejects(() => runWithNavigationPolicy(earlyNoPathBot,
        { allowDig: false, scaffold: 'leave', scaffoldBlocks: ['dirt'] },
        () => trackNavigationSegment(earlyNoPathBot, async () => {
          await earlyNoPathBot.equip(earlyNoPathBot.inventory.items().find(item => item.name === 'dirt'))
          void earlyNoPathBot.placeBlock(earlyNoPathBot.blockAt(new Vec3(1, 63, 0)), new Vec3(0, 1, 0))
          throw new Error('Pathfinder returned NoPath before the pending scaffold call settled.')
        })), /NoPath/)
      assert.ok(earlyNoPathBot.testState.edits.some(edit => edit.kind === 'server_place'))
      assert.equal(earlyNoPathBot.testState.edits.some(edit => edit.kind === 'server_dig'), false)

      const latePolicyBot = makeBot({ gap: [2, 3, 4], corridor: true })
      latePolicyBot.testState.placementMode = 'late-confirm'
      const latePolicyMovements = new pathfinder.Movements(latePolicyBot)
      latePolicyMovements.allowParkour = false
      latePolicyMovements.allowFreeMotion = false
      const latePolicyResult = await runWithNavigationPolicy(latePolicyBot,
        { allowDig: false, scaffold: 'leave', scaffoldBlocks: ['dirt'] },
        () => skills.goToGoal(latePolicyBot, new pathfinder.goals.GoalBlock(6, 64, 0), latePolicyMovements))
      assert.equal(latePolicyResult, true, 'a successful movement keeps its boolean result')
      assert.ok(latePolicyBot.testState.edits.some(edit => edit.kind === 'server_place'))
      assert.equal(latePolicyBot.testState.edits.some(edit => edit.kind === 'server_dig'), false)

      const noAckPolicyBot = makeBot({ gap: [2], corridor: true, scaffoldInventory: { dirt: 1 } })
      noAckPolicyBot.testState.placementMode = 'no-ack'
      const noAckPolicyMovements = new pathfinder.Movements(noAckPolicyBot)
      noAckPolicyMovements.allowParkour = false
      noAckPolicyMovements.allowFreeMotion = false
      await assert.rejects(() => withShortWaits(() => runWithNavigationPolicy(noAckPolicyBot,
        { allowDig: false, scaffold: 'leave', scaffoldBlocks: ['dirt'] },
        () => skills.goToGoal(noAckPolicyBot, new pathfinder.goals.GoalBlock(6, 64, 0), noAckPolicyMovements))),
        error => error.navigation?.code === 'no_progress')
      assert.equal(noAckPolicyBot.testState.edits.some(edit => edit.kind === 'server_place'), false)

      const workTargetPolicyBot = makeBot({ wall: [{ x: 2, y: 64, z: 0, name: 'dirt' }] })
      const workTarget = { x: 2, y: 64, z: 0 }
      const workTargetPolicy = await runWithNavigationPolicy(workTargetPolicyBot,
        { allowDig: false, scaffold: 'forbid', scaffoldBlocks: ['dirt', 'cobblestone'] },
        () => trackNavigationSegment(workTargetPolicyBot, async () => {
          await workTargetPolicyBot.dig(workTargetPolicyBot.blockAt(new Vec3(workTarget.x, workTarget.y, workTarget.z)))
          await assert.rejects(() => workTargetPolicyBot.dig(workTargetPolicyBot.blockAt(new Vec3(3, 64, 0))), /forbids digging route blocks/)
          return true
        }, { workTarget }))
      assert.equal(workTargetPolicy, true, 'the selected work target keeps its own permission and return type')
      assert.equal(workTargetPolicyBot.testState.edits.filter(edit => edit.kind === 'server_dig').length, 1)

      const cancelledPolicyBot = makeBot()
      await assert.rejects(() => runWithNavigationPolicy(cancelledPolicyBot,
        { allowDig: false, scaffold: 'forbid', scaffoldBlocks: ['dirt'] }, async () => {
          cancelledPolicyBot.interrupt_code = true
          return true
        }), /cancelled/)

      const rejectedPlacement = makeBot({ gap: [2, 3, 4], corridor: true })
      rejectedPlacement.testState.placementMode = 'reject'
      const rejected = await withShortWaits(() => reachPosition(rejectedPlacement, {
        position: { x: 6.5, y: 64, z: 0.5 }, allowDig: false, allowScaffold: true, scaffoldBlocks: ['dirt'],
      }))
      assert.notEqual(rejected.status, 'reached', JSON.stringify(rejected))
      assert.equal(rejected.ok, false)
      assert.equal(rejected.edits.some(edit => edit.kind === 'scaffold_placed'), false, 'optimistic pathfinder state is not counted as a server placement')
      assert.equal(rejectedPlacement.pathfinder.movements.original, true)

      const delayedPlacement = makeBot({ gap: [2, 3, 4], corridor: true })
      delayedPlacement.testState.placementDelay = 30
      const delayed = await reachPosition(delayedPlacement, {
        position: { x: 6.5, y: 64, z: 0.5 }, allowScaffold: true, scaffoldBlocks: ['dirt'],
      })
      assert.equal(delayed.status, 'reached', JSON.stringify(delayed))
      assert.ok(delayed.edits.some(edit => edit.kind === 'scaffold_placed'))

      const latePlacement = makeBot({ gap: [2, 3, 4], corridor: true })
      latePlacement.testState.placementMode = 'late-confirm'
      const lateConfirmed = await reachPosition(latePlacement, {
        position: { x: 6.5, y: 64, z: 0.5 }, scaffoldBlocks: ['dirt'],
      })
      assert.equal(lateConfirmed.status, 'reached', JSON.stringify(lateConfirmed))
      assert.ok(lateConfirmed.edits.some(edit => edit.kind === 'scaffold_placed'), JSON.stringify(lateConfirmed))
      assert.ok(lateConfirmed.cleanupRequired.length > 0)

      const confirmationBeforeReject = makeBot({ gap: [2, 3, 4], corridor: true })
      confirmationBeforeReject.testState.placementMode = 'late-confirm-delayed-reject'
      const confirmedBeforeRejectResult = await reachPosition(confirmationBeforeReject, {
        position: { x: 6.5, y: 64, z: 0.5 }, scaffoldBlocks: ['dirt'],
      })
      assert.equal(confirmedBeforeRejectResult.status, 'reached', JSON.stringify(confirmedBeforeRejectResult))
      assert.equal(confirmationBeforeReject.testState.pendingPlacementActions, 0, 'the raw place promise settles before the navigation caller resumes')
      assert.equal(confirmationBeforeReject.testState.pathAdvancedWhilePlacementPending, false, 'pathfinder never advances while the raw place promise is pending')

      const noAckPlacement = makeBot({ gap: [2], corridor: true, scaffoldInventory: { dirt: 1 } })
      noAckPlacement.testState.placementMode = 'no-ack'
      const noAck = await withShortWaits(() => reachPosition(noAckPlacement, {
        position: { x: 6.5, y: 64, z: 0.5 }, allowDig: false, scaffoldBlocks: ['dirt'],
      }))
      assert.equal(noAck.code, 'no_progress', JSON.stringify(noAck))
      assert.ok(noAck.cleanupRequired.some(item => item.reason.includes('confirmation was not observed')), JSON.stringify(noAck))
      assert.equal(noAck.cleanupRequired.filter(item => item.reason.includes('confirmation was not observed')).length, 1)
      assert.equal(noAckPlacement.testState.placementAttempts, 1, 'an unconfirmed placement stops further route edits and replans')
      assert.equal(noAck.edits.some(edit => edit.kind === 'scaffold_placed'), false)

      const alternate = makeBot({ gap: [2], scaffoldInventory: { dirt: 3 } })
      const rawPlace = alternate.placeBlock
      let missing
      alternate.placeBlock = async function (reference, face) {
        if (!missing) {
          missing = reference.position.plus(face).floored()
          alternate.testState.placementMode = 'no-ack'
          try { return await rawPlace.call(this, reference, face) }
          finally { alternate.testState.placementMode = 'accept' }
        }
        return rawPlace.call(this, reference, face)
      }
      const aroundUnknown = await withShortWaits(() => createNativeSdk({ bot: alternate, skills }).skills.goToPosition({
        position: { x: 4.5, y: 64, z: 0.5 },
      }))
      assert.equal(aroundUnknown.ok, true, JSON.stringify(aroundUnknown))
      assert.ok(missing, 'the first path attempted a scaffold')
      assert.equal(alternate.pathfinder.navigationUnconfirmedAt(missing), true)
      assert.equal(alternate.testState.edits.some(edit => key(new Vec3(edit.position.x, edit.position.y, edit.position.z)) === key(missing)), false,
        'the unconfirmed cell was never counted as an edit')
      assert.ok(alternate.testState.edits.some(edit => edit.kind === 'server_place'), 'the second path bridges another cell')

      const serializedPlacement = makeBot()
      serializedPlacement.entity.position = new Vec3(1.5, 64, 0.5)
      const placementTrace = []
      const firstSupport = serializedPlacement.blockAt(new Vec3(0, 63, 0))
      const firstTarget = firstSupport.position.offset(0, 1, 0)
      const secondTarget = firstTarget.offset(0, 1, 0)
      serializedPlacement.heldItem = serializedPlacement.inventory.items().find(item => item.name === 'dirt')
      const firstQueuedPlacement = placeAndConfirmNavigationScaffold(serializedPlacement, firstTarget, 'dirt', async () => {
        placementTrace.push({ event: 'raw-start', target: key(firstTarget), reference: firstSupport.name })
        setTimeout(() => serializedPlacement.placeBlock(firstSupport, new Vec3(0, 1, 0)), 60)
        return 'raw-promise-settled-before-server-update'
      })
      const secondQueuedPlacement = placeAndConfirmNavigationScaffold(serializedPlacement, secondTarget, 'dirt', async () => {
        const freshReference = serializedPlacement.blockAt(firstTarget)
        placementTrace.push({ event: 'raw-start', target: key(secondTarget), reference: freshReference?.name })
        assert.equal(freshReference?.name, 'dirt', 'a later placement starts only after the prior support is server-confirmed and is re-read')
        return serializedPlacement.placeBlock(freshReference, new Vec3(0, 1, 0))
      })
      await Promise.all([firstQueuedPlacement, secondQueuedPlacement])
      assert.deepEqual(placementTrace.map(entry => entry.event), ['raw-start', 'raw-start'])
      assert.equal(placementTrace[1].reference, 'dirt')

      const clearancePlacement = makeBot()
      const clearanceSupport = clearancePlacement.blockAt(new Vec3(0, 63, 0))
      const clearanceTarget = clearanceSupport.position.offset(0, 1, 0)
      clearancePlacement.entity.position.y = clearanceTarget.y + 1.2
      clearancePlacement.heldItem = clearancePlacement.inventory.items().find(item => item.name === 'dirt')
      const preparationOrder = []
      let pathfinderJumpResets = 0
      clearancePlacement.on('physicsTick', () => {
        pathfinderJumpResets++
        clearancePlacement.setControlState('jump', false)
      })
      const resetJumpTimer = setTimeout(() => clearancePlacement.emit('physicsTick'), 10)
      const clearedPlacement = await placeAndConfirmNavigationScaffold(clearancePlacement, clearanceTarget, 'dirt', async () => {
        preparationOrder.push('action')
        assert.ok(clearancePlacement.entity.position.y >= clearanceTarget.y + 1.1,
          'a tower placement waits until the player clears the target block top')
        assert.equal(clearancePlacement.getControlState('jump'), false, 'the helper restores the prior jump state after clearance')
        return clearancePlacement.placeBlock(clearanceSupport, new Vec3(0, 1, 0))
      }, async () => {
        preparationOrder.push('prepare-start')
        await delay(20)
        // Turning outlasts the first jump; clearance must be measured again.
        clearancePlacement.entity.position.y = clearanceTarget.y
        preparationOrder.push('prepare-end')
      })
      clearTimeout(resetJumpTimer)
      assert.equal(pathfinderJumpResets, 1, 'the fixture simulates pathfinder clearing jump on physicsTick')
      assert.equal(clearedPlacement.block.name, 'dirt')
      assert.deepEqual(preparationOrder, ['prepare-start', 'prepare-end', 'action'])

      // Clearance follows the player's 0.6-wide bounding box, not the column of its centre.
      // A bridge placement leans over the target column with the feet on its top face
      // (2026-12-14 manual play: every bridge block was placed mid-jump).
      for (const [label, feet, expectJump] of [
        ['standing on the top face over the target column', new Vec3(0.3, 65, 0.5), false],
        ['a box edge inside the cell at feet height', new Vec3(1.2, 64, 0.5), true],
        ['a box edge just outside the cell', new Vec3(1.31, 64, 0.5), false]
      ]) {
        const boxBot = makeBot()
        const boxSupport = boxBot.blockAt(new Vec3(0, 63, 0))
        const boxTarget = boxSupport.position.offset(0, 1, 0)
        boxBot.entity.position = feet
        boxBot.heldItem = boxBot.inventory.items().find(item => item.name === 'dirt')
        let jumped = false
        const setControl = boxBot.setControlState
        boxBot.setControlState = (name, value) => {
          if (name === 'jump' && value) jumped = true
          return setControl(name, value)
        }
        await placeAndConfirmNavigationScaffold(boxBot, boxTarget, 'dirt', async () => {
          if (expectJump) assert.ok(boxBot.entity.position.y >= boxTarget.y + 1.1, `${label}: placed after rising out of the cell`)
          return boxBot.placeBlock(boxSupport, new Vec3(0, 1, 0))
        })
        assert.equal(jumped, expectJump, `${label}: jump ${expectJump ? 'clears the overlap' : 'is not needed'}`)
      }

      const cancelledQueuedPlacement = makeBot()
      cancelledQueuedPlacement.entity.position = new Vec3(1.5, 64, 0.5)
      const cancelSupport = cancelledQueuedPlacement.blockAt(new Vec3(0, 63, 0))
      const cancelTarget = cancelSupport.position.offset(0, 1, 0)
      cancelledQueuedPlacement.heldItem = cancelledQueuedPlacement.inventory.items().find(item => item.name === 'dirt')
      let queuedRawStarts = 0
      const firstCancelPlacement = placeAndConfirmNavigationScaffold(cancelledQueuedPlacement, cancelTarget, 'dirt', async () => {
        setTimeout(() => cancelledQueuedPlacement.placeBlock(cancelSupport, new Vec3(0, 1, 0)), 60)
        return true
      })
      const secondCancelPlacement = placeAndConfirmNavigationScaffold(cancelledQueuedPlacement, cancelTarget.offset(0, 1, 0), 'dirt', async () => {
        queuedRawStarts++
        return true
      })
      setTimeout(() => { cancelledQueuedPlacement.interrupt_code = true }, 10)
      const cancellationOutcomes = await Promise.allSettled([firstCancelPlacement, secondCancelPlacement])
      assert.equal(cancellationOutcomes[0].status, 'fulfilled')
      assert.equal(cancellationOutcomes[1].status, 'rejected')
      assert.equal(queuedRawStarts, 0, 'a queued placement rechecks cancellation before starting its raw edit')

      const unknownQueuedPlacement = makeBot()
      unknownQueuedPlacement.entity.position = new Vec3(1.5, 64, 0.5)
      const unknownSupport = unknownQueuedPlacement.blockAt(new Vec3(0, 63, 0))
      const unknownTarget = unknownSupport.position.offset(0, 1, 0)
      let afterUnknownRawStarts = 0
      const unknownOutcomes = await withShortWaits(() => {
        const unconfirmedFirst = placeAndConfirmNavigationScaffold(unknownQueuedPlacement, unknownTarget, 'dirt', async () => true)
        const afterUnknown = placeAndConfirmNavigationScaffold(unknownQueuedPlacement, unknownTarget.offset(0, 1, 0), 'dirt', async () => {
          afterUnknownRawStarts++
          return true
        })
        return Promise.allSettled([unconfirmedFirst, afterUnknown])
      })
      assert.equal(unknownOutcomes[0].status, 'rejected')
      assert.equal(unknownOutcomes[1].status, 'rejected')
      assert.equal(afterUnknownRawStarts, 1, 'an unconfirmed cell does not block an independent placement')

      // The real fork plugin skips its movement loop while the gate reports a pending edit.
      const gatedPathfinderBot = makeBot()
      gatedPathfinderBot.entity.position = new Vec3(2.5, 64, 0.5)
      let pathfinderPhysicsTicks = 0
      let worldPhysicsTicks = 0
      pathfinder.pathfinder(gatedPathfinderBot)
      navigationEditGatePlugin(gatedPathfinderBot)
      gatedPathfinderBot.pathfinder.getPathFromTo = function* () {
        pathfinderPhysicsTicks++
        yield { result: { status: 'noPath', path: [] }, astarContext: { visitedChunks: new Set() } }
      }
      gatedPathfinderBot.pathfinder.setGoal(new pathfinder.goals.GoalBlock(9, 64, 0))
      gatedPathfinderBot.on('physicsTick', () => worldPhysicsTicks++)
      const gateSupport = gatedPathfinderBot.blockAt(new Vec3(0, 63, 0))
      const gateTarget = gateSupport.position.offset(0, 1, 0)
      gatedPathfinderBot.heldItem = gatedPathfinderBot.inventory.items().find(item => item.name === 'dirt')
      const gatedPlacement = placeAndConfirmNavigationScaffold(gatedPathfinderBot, gateTarget, 'dirt', () => new Promise(resolve => {
        setTimeout(async () => resolve(await gatedPathfinderBot.placeBlock(gateSupport, new Vec3(0, 1, 0))), 40)
      }))
      await delay(5)
      assert.equal(navigationScaffoldPlacementPending(gatedPathfinderBot), true)
      gatedPathfinderBot.emit('physicsTick')
      assert.equal(pathfinderPhysicsTicks, 0, 'pathfinder physics listener is gated while a scaffold attempt is pending')
      assert.equal(worldPhysicsTicks, 1, 'other physics listeners and Minecraft physics remain active')
      await gatedPlacement
      assert.equal(navigationScaffoldPlacementPending(gatedPathfinderBot), false)
      gatedPathfinderBot.emit('physicsTick')
      assert.equal(pathfinderPhysicsTicks, 1, 'pathfinder resumes after authoritative placement settlement')
      assert.equal(worldPhysicsTicks, 2)
      gatedPathfinderBot.pathfinder.setGoal(null)

      const pendingRouteEditBot = makeBot()
      pendingRouteEditBot.pathfinder = {}
      navigationEditGatePlugin(pendingRouteEditBot)
      const releaseRouteEdit = beginNavigationEdit(pendingRouteEditBot)
      assert.equal(pendingRouteEditBot.pathfinder.tickPaused(), true, 'pathfinder route planning pauses while an owned route edit is unsettled')
      releaseRouteEdit()
      assert.equal(pendingRouteEditBot.pathfinder.tickPaused(), false, 'pathfinder resumes after the owned route edit settles')

      // Use the real plugin: its equip rejection handler otherwise keeps the
      // equip lock and placing=true forever, without rejecting goto.
      const failedEquipBot = makeBot()
      failedEquipBot.entity.position.y = 64.2
      failedEquipBot.clearControlStates = () => {
        for (const control of ['jump', 'sneak', 'forward']) failedEquipBot.setControlState(control, false)
      }
      const equipFailure = new Error('Navigation stopped after an unconfirmed scaffold placement.')
      let rejectedEquipCalls = 0
      const rejectedEquip = failedEquipBot.equip = async () => { rejectedEquipCalls++; throw equipFailure }
      pathfinder.pathfinder(failedEquipBot)
      navigationEditGatePlugin(failedEquipBot)
      failedEquipBot.pathfinder.getPathFromTo = function* () {
        yield { result: { status: 'success', path: [{
          x: 0, y: 66, z: 0, toBreak: [],
          toPlace: [{ x: 0, y: 63, z: 0, dx: 0, dy: 1, dz: 0, jump: true }],
        }] } }
      }
      const equipFailureGoal = new pathfinder.goals.GoalBlock(0, 66, 0)
      const failedEquipNavigation = assert.rejects(skills.goToGoal(failedEquipBot, equipFailureGoal), error => error === equipFailure)
      await delay(5)
      failedEquipBot.emit('physicsTick')
      await failedEquipNavigation
      assert.equal(rejectedEquipCalls, 1)
      assert.equal(failedEquipBot.pathfinder.goal, null, 'the failed navigation releases only its owned goal')
      assert.equal(failedEquipBot.pathfinder.isBuilding(), false, 'equip failure clears the plugin building state immediately')
      assert.equal(failedEquipBot.getControlState('jump'), false, 'equip failure releases held jump')
      assert.equal(failedEquipBot.equip, rejectedEquip, 'navigation restores the original edit methods')

      const routeDigGateBot = makeBot()
      routeDigGateBot.pathfinder = {}
      navigationEditGatePlugin(routeDigGateBot)
      let settleRouteDig
      routeDigGateBot.dig = () => new Promise(resolve => { settleRouteDig = resolve })
      const routeDigPolicy = runWithNavigationPolicy(routeDigGateBot,
        { allowDig: true, scaffold: 'forbid', scaffoldBlocks: ['dirt'] },
        () => trackNavigationSegment(routeDigGateBot, () => routeDigGateBot.dig(routeDigGateBot.blockAt(new Vec3(2, 64, 0)))))
      await delay(1)
      assert.equal(routeDigGateBot.pathfinder.tickPaused(), true, 'an owned route dig suppresses competing pathfinder replans')
      settleRouteDig()
      await routeDigPolicy
      assert.equal(routeDigGateBot.pathfinder.tickPaused(), false, 'pathfinder route planning resumes after route dig settlement')

      const workDigGateBot = makeBot()
      workDigGateBot.pathfinder = {}
      navigationEditGatePlugin(workDigGateBot)
      let settleWorkDig
      const workTargetBlock = workDigGateBot.blockAt(new Vec3(2, 63, 0))
      workDigGateBot.dig = () => new Promise(resolve => { settleWorkDig = resolve })
      const workDigPolicy = runWithNavigationPolicy(workDigGateBot,
        { allowDig: false, scaffold: 'forbid', scaffoldBlocks: ['dirt'] },
        () => trackNavigationSegment(workDigGateBot, () => workDigGateBot.dig(workTargetBlock), { workTarget: workTargetBlock.position }))
      await delay(1)
      assert.equal(workDigGateBot.pathfinder.tickPaused(), false, 'a selected work-target dig keeps its separate non-route permission and does not gate navigation')
      settleWorkDig()
      await workDigPolicy

      const cancelledLatePlacement = makeBot({ gap: [2, 3, 4], corridor: true })
      cancelledLatePlacement.testState.placementMode = 'late-confirm'
      const cancelledLatePromise = reachPosition(cancelledLatePlacement, {
        position: { x: 6.5, y: 64, z: 0.5 }, scaffoldBlocks: ['dirt'],
      })
      await delay(20)
      cancelledLatePlacement.interrupt_code = true
      const cancelledLate = await cancelledLatePromise
      assert.equal(cancelledLate.status, 'cancelled', JSON.stringify(cancelledLate))
      assert.ok(cancelledLate.edits.some(edit => edit.kind === 'scaffold_placed'), JSON.stringify(cancelledLate))
      assert.ok(cancelledLate.cleanupRequired.length > 0, JSON.stringify(cancelledLate))
      const editCountAfterCancellation = cancelledLatePlacement.testState.edits.length
      await delay(100)
      assert.equal(cancelledLatePlacement.testState.edits.length, editCountAfterCancellation, 'no cleanup or new route edit starts after cancellation')

      const cancelledPlacement = makeBot({ gap: [2, 3, 4], corridor: true })
      cancelledPlacement.testState.placementDelay = 100
      const cancelPromise = reachPosition(cancelledPlacement, {
        position: { x: 6.5, y: 64, z: 0.5 }, allowScaffold: true, scaffoldBlocks: ['dirt'],
      })
      await delay(20)
      cancelledPlacement.interrupt_code = true
      const cancelled = await cancelPromise
      assert.equal(cancelled.status, 'cancelled', JSON.stringify(cancelled))
      assert.equal(cancelledPlacement.pathfinder.movements.original, true)
      assert.ok(cancelled.cleanupRequired.length > 0, 'a placement confirmed after cancellation is reported for cleanup')

      const noInventory = makeBot({ gap: [2, 3, 4], corridor: true })
      noInventory.testState.inventory.dirt = 0
      // Without the digging cost cap a dig route through the pit wall exists;
      // forbid digging so only the scaffold requirement is under test.
      const noMaterial = await reachPosition(noInventory, {
        position: { x: 6.5, y: 64, z: 0.5 }, allowDig: false, allowScaffold: true, scaffoldBlocks: ['dirt'],
      })
      assert.equal(noMaterial.status, 'blocked')
      assert.equal(noInventory.testState.edits.length, 0, 'missing scaffold materials fail before edits')

      const unsupportedDrop = makeBot({ gap: [2, 3, 4], corridor: true })
      const dropResult = await reachPosition(unsupportedDrop, { position: { x: 6.5, y: 64, z: 0.5 }, allowDig: false, allowScaffold: false })
      assert.equal(dropResult.status, 'blocked', JSON.stringify(dropResult))
      assert.equal(unsupportedDrop.testState.edits.length, 0)

      const unsafeWater = makeBot({ corridor: true, hazards: [{ x: 2, y: 64, z: 0, name: 'water' }] })
      const waterBlocked = await reachPosition(unsafeWater, { position: { x: 6.5, y: 64, z: 0.5 } })
      assert.equal(unsafeWater.testState.paths.flatMap(path => path.path ?? []).some(node => node.x === 2 && node.y === 64 && node.z === 0), false,
        `safeWater:false does not enter the water cell: ${JSON.stringify(waterBlocked)}`)
      const shallowWater = makeBot({ corridor: true, hazards: [{ x: 2, y: 64, z: 0, name: 'water' }] })
      const waterCrossed = await reachPosition(shallowWater, { position: { x: 6.5, y: 64, z: 0.5 }, safeWater: true })
      assert.equal(waterCrossed.status, 'reached', JSON.stringify(waterCrossed))
      const wadingStart = makeBot({ corridor: true, scaffoldInventory: {}, hazards: [0, 1, 2].map(x => ({ x, y: 64, z: 0, name: 'water' })) })
      const wadedOut = await reachPosition(wadingStart, { position: { x: 6.5, y: 64, z: 0.5 }, allowDig: false, allowScaffold: false })
      assert.equal(wadedOut.status, 'reached', `a route starting in one-deep water wades out: ${JSON.stringify(wadedOut)}`)
      const deepWater = makeBot({ corridor: true, hazards: [
        { x: 2, y: 64, z: 0, name: 'water' }, { x: 2, y: 63, z: 0, name: 'water' },
      ] })
      const deepWaterBlocked = await reachPosition(deepWater, { position: { x: 6.5, y: 64, z: 0.5 }, safeWater: true, allowScaffold: false, allowDig: false })
      assert.notEqual(deepWaterBlocked.status, 'reached', JSON.stringify(deepWaterBlocked))

      const wideWaterHazard = makeBot({ floorY: 63, startY: 64, corridor: true, scaffoldInventory: {},
        wall: [{ x: -1, y: 64, z: 0 }, { x: -1, y: 65, z: 0 }],
        solidBlocks: [{ x: 9, y: 63, z: 0, name: 'gravel' }],
        hazards: Array.from({ length: 9 }, (_, x) => ({ x, y: 64, z: 0, name: 'water' })) })
      const wideWaterWade = await skills.goToGoal(wideWaterHazard, new pathfinder.goals.GoalBlock(12, 64, 0))
      assert.equal(wideWaterWade, true, JSON.stringify({ output: wideWaterHazard.output, paths: wideWaterHazard.testState.paths }))
      // Water at the feet only (head, eyes and floor dry) is wading, not a hazard:
      // the route starts directly instead of searching for an egress first.
      assert.doesNotMatch(wideWaterHazard.output, /navigation-recovery/, 'wading starts no hazard recovery')
      assert.ok(wideWaterHazard.testState.paths.some(path => path.path.at(-1)?.x === 12),
        'ordinary navigation reaches the requested goal through the shallow water')

      // The physics watcher interrupts for falling air and preserves its
      // observation on an egress failure. Steady air (a surface bob) does not.
      const sinking = (oxygenStep, { staleStart = false } = {}) => {
        const bot = makeBot({ hazards: [{ x: 3, y: 64, z: 0, name: 'water' }, { x: 3, y: 65, z: 0, name: 'water' },
          { x: 3, y: 66, z: 0, name: 'stone' }] })
        bot.oxygenLevel = 20
        let staleTicks = staleStart ? 3 : 0
        bot.pathfinder.goto = async function (goal) {
          if (goal.observedEscape) throw Object.assign(new Error('No path to air'), { name: 'NoPath' })
          this.goal = goal
          bot.entity.position = new Vec3(3.5, 64.2, 0.5)
          bot.entity.onGround = false
          const startedAt = Date.now()
          while (this.goal === goal) {
            if (Date.now() - startedAt > 1500) { bot.emit('goal_reached', goal); return }
            // Mineflayer reports -1 until the first air update after entering water.
            if (staleTicks > 0) { staleTicks--; bot.oxygenLevel = staleTicks ? -1 : 20 }
            else bot.oxygenLevel = Math.max(0, bot.oxygenLevel - oxygenStep)
            bot.emit('physicsTick')
            await delay(50)
          }
          throw Object.assign(new Error('Goal changed'), { name: 'GoalChanged' })
        }
        return bot
      }
      const drowning = sinking(0.5)
      await assert.rejects(() => skills.goToGoal(drowning, new pathfinder.goals.GoalBlock(6, 64, 0)), error => {
        assert.equal(error.name, 'NoPath', String(error))
        assert.equal(error.navigation.code, 'route_not_found')
        assert.equal(error.navigation.hazard.kind, 'water')
        assert.equal(error.navigation.hazard.aboveEyeBlock, 'stone')
        assert.ok(error.navigation.hazard.oxygenLevel <= 18, JSON.stringify(error.navigation.hazard))
        return true
      })
      assert.equal(drowning.pathfinder.goal, null, 'the stopped route clears its goal')
      await assert.rejects(() => skills.goToGoal(sinking(0.5, { staleStart: true }), new pathfinder.goals.GoalBlock(6, 64, 0)),
        error => error.navigation?.hazard?.kind === 'water', 'a stale -1 air reading on entering water does not hide the fall')
      const steadyAir = sinking(0)
      await assert.rejects(() => skills.goToGoal(steadyAir, new pathfinder.goals.GoalBlock(6, 64, 0)),
        error => !error.navigation?.hazard, 'eyes under water with steady air do not stop the route')

    }

    if (runPart(3)) {
      const waterColumn = [
        { x: 0, y: 64, z: 0, name: 'water' }, { x: 0, y: 65, z: 0, name: 'water' },
      ]
      const roof = { x: 0, y: 66, z: 0, name: 'stone' }
      {
        const bot = makeBot({ hazards: [
          { x: 3, y: 64, z: 0, name: 'water' }, { x: 3, y: 65, z: 0, name: 'water' },
        ] })
        let normalStarts = 0, egressStarts = 0
        bot.pathfinder.goto = async function (goal) {
          this.goal = goal
          if (goal.observedEscape) {
            egressStarts++
            bot.entity.position = new Vec3(.5, 64, .5)
            bot.entity.onGround = true
            bot.emit('physicsTick'); bot.emit('physicsTick')
            return
          }
          normalStarts++
          if (normalStarts === 1) {
            bot.entity.position = new Vec3(3.5, 64.2, .5)
            bot.emit('physicsTick')
            bot.oxygenLevel = 18
            bot.emit('physicsTick')
            throw Object.assign(new Error('goal changed for egress'), { name: 'GoalChanged' })
          }
          bot.entity.position = new Vec3(4.5, 64, .5)
        }
        assert.equal(await skills.goToGoal(bot, new pathfinder.goals.GoalBlock(4, 64, 0)), true)
        assert.equal(egressStarts, 1, 'one interrupted static movement runs one egress')
        assert.equal(normalStarts, 2, 'static movement resumes after the egress')
      }
      const sideExit = makeBot({ hazards: waterColumn, solidBlocks: [roof] })
      sideExit.entity.onGround = false
      const egressEvents = []
      sideExit._mindcraftDiagnosticRecord = (type, event) => { egressEvents.push({ type, ...event }); return true }
      assert.equal(await skills.escapeHazard(sideExit), true)
      assert.deepEqual(egressEvents.filter(event => event.type.startsWith('hazard_egress_')).map(event => [event.type, event.hazard, event.result ?? null]),
        [['hazard_egress_started', 'water', null], ['hazard_egress_finished', 'water', 'escaped']], 'egress start and outcome are recorded')
      assert.ok(egressEvents.some(event => event.type === 'navigation_step' && event.reason === 'path_update' && typeof event.status === 'string'),
        'a path update records its search status')
      assert.equal(sideExit.testState.edits.length, 0,
        'an open exit beside a lidded column is taken instead of a bare-hand ceiling dig that drowns the bot')

      {
        // An interaction route targets a block beside which the bot stands, so a target that is itself
        // under water (a waterlogged chest) does not decide the egress: the route resumes after it.
        const submergedTarget = makeBot({ hazards: [...waterColumn, { x: 3, y: 64, z: 0, name: 'seagrass' }], solidBlocks: [roof] })
        submergedTarget.entity.onGround = false
        const targetCell = new Vec3(3, 64, 0)
        const route = interaction => ({ target: targetCell, interaction, onSearch: () => {}, arrived: () => submergedTarget.entity.position.x >= 2,
          policy: { allowDig: true, allowScaffold: true, scaffoldBlocks: ['dirt'], safeWater: true, surfaceSwimming: false } })
        assert.equal(await skills.goToGoal(submergedTarget, new pathfinder.goals.GoalNear(3, 64, 0, 1), null,
          { positionRoute: route(true) }), true)
        assert.ok(submergedTarget.entity.position.x >= 2, 'the interaction route resumed and reached the target after the egress')
        const standingTarget = makeBot({ hazards: [...waterColumn, { x: 3, y: 64, z: 0, name: 'seagrass' }], solidBlocks: [roof] })
        standingTarget.entity.onGround = false
        await assert.rejects(() => skills.goToGoal(standingTarget, new pathfinder.goals.GoalNear(3, 64, 0, 1), null,
          { positionRoute: { ...route(false), arrived: () => standingTarget.entity.position.x >= 2 } }),
          error => error.navigation?.code === 'unsafe_state', 'a submerged standing cell still ends as unsafe_state')
      }

      const enclosure = [-1, 0, 1].flatMap(x => [-1, 0, 1].flatMap(z => x || z ?
        [64, 65, 66].map(y => ({ x, y, z, name: 'bedrock' })) : []))
      const submerged = makeBot({ hazards: waterColumn, solidBlocks: [roof], wall: enclosure })
      submerged.entity.onGround = false
      const setSubmergedGoal = submerged.pathfinder.setGoal
      submerged.pathfinder.setGoal = function (goal) {
        setSubmergedGoal.call(this, goal)
        if (!goal) submerged.setControlState('jump', false)
      }
      assert.equal(await skills.escapeHazard(submerged), true)
      assert.match(submerged.output, /"mode":"local-search"/)
      assert.equal(submerged.blockAt(new Vec3(0, 66, 0)).name, 'air',
        'a submerged bare-hand dig costs more than 32 and still plans and confirms the ceiling edit')
      assert.equal(skills.isWaterFilled(skills.eyeLevelBlock(submerged)), false)

      const openWater = makeBot({ hazards: waterColumn })
      await skills.escapeHazard(openWater)
      assert.equal(openWater.testState.edits.length, 0)
      assert.match(openWater.output, /"mode":"water-column"/)

      const protectedWater = makeBot({ hazards: waterColumn, solidBlocks: [roof], wall: enclosure })
      protectedWater.navigationProtection = { contains: () => true }
      await assert.rejects(() => skills.escapeHazard(protectedWater),
        error => error.navigation?.code === 'route_not_found' && error.navigation.hazard.eyeBlock === 'water')
      assert.equal(protectedWater.testState.edits.length, 0)

      const searchLimit = makeBot({ hazards: waterColumn })
      searchLimit.pathfinder.goto = async () => {
        throw Object.assign(new Error('Path search timed out'), { name: 'Timeout' })
      }
      await assert.rejects(() => skills.escapeHazard(searchLimit), error => error.navigation?.code === 'search_limit')

      const failedStatic = makeBot({ hazards: waterColumn })
      let resumedStatic = 0
      failedStatic.pathfinder.goto = async goal => {
        if (!goal.observedEscape) { resumedStatic++; return }
        throw Object.assign(new Error('Path search timed out'), { name: 'Timeout' })
      }
      await assert.rejects(() => skills.goToGoal(failedStatic, new pathfinder.goals.GoalBlock(4, 64, 0)),
        error => error.navigation?.code === 'search_limit', 'static movement keeps the egress failure code')
      assert.equal(resumedStatic, 0, 'failed egress never resumes static movement')

      const cancelledWater = makeBot({ hazards: waterColumn, solidBlocks: [roof], navigationDelay: 100 })
      const pendingEscape = skills.escapeHazard(cancelledWater)
      cancelledWater.interrupt_code = true
      await assert.rejects(pendingEscape, error => error.name === 'ReachCancelledError')
      assert.equal(cancelledWater.testState.edits.length, 0)
      assert.equal(cancelledWater.pathfinder.movements.original, true, 'cancellation restores movement policy')

      for (const cause of ['user', 'new-instruction', 'mode', 'death']) {
        const bot = makeBot({ hazards: waterColumn, solidBlocks: [roof] })
        const controller = new AbortController()
        bot.getActionCancellationContext = () => ({ signal: controller.signal })
        let release, started = false, normalStarts = 0
        bot.pathfinder.goto = async function (goal) {
          if (!goal.observedEscape) { normalStarts++; return }
          this.goal = goal
          started = true
          await new Promise(resolve => { release = resolve })
          // The pathfinder fork rejects an active goto on death.
          if (cause === 'death') throw Object.assign(new Error('Bot died'), { name: 'BotStopped' })
          bot.entity.position = new Vec3(2.5, 64, .5)
          bot.emit('physicsTick'); bot.emit('physicsTick')
        }
        const move = skills.goToGoal(bot, new pathfinder.goals.GoalBlock(4, 64, 0))
        const until = Date.now() + 3000
        while (!started && Date.now() < until) await delay(10)
        assert.equal(started, true, `${cause}: static recovery started`)
        // agent.js stops the running action on death, which aborts it like the other causes.
        if (cause === 'death') bot.emit('death')
        controller.abort(cause)
        release()
        await assert.rejects(move, error => error.name === 'ReachCancelledError', `${cause}: static recovery cancelled`)
        assert.equal(normalStarts, 0, `${cause}: static route is not resumed by the old recovery`)
      }

      {
        // Water froze around the head of a bot standing in it, leaving the eyes inside ice rather than
        // water; every route failed on "No reachable surface aim point found." while the bot took
        // suffocation damage (mindcraft-qa seeded-glass, 2026-11-28).
        const pond = [{ x: 0, y: 64, z: 0, name: 'water' }]
        const iceAtEyes = [{ x: 0, y: 65, z: 0, name: 'ice' }]
        const frozen = makeBot({ hazards: pond, solidBlocks: iceAtEyes })
        assert.equal(skills.observedHazard(frozen), 'suffocation')
        assert.equal(await skills.escapeHazard(frozen), true)
        assert.deepEqual(frozen.testState.edits, [{ kind: 'server_dig', block: 'ice', position: { x: 0, y: 65, z: 0 } }],
          'egress digs the block holding the eyes, the only surface reachable from inside it')
        assert.equal(skills.observedHazard(frozen), null)
        assert.match(frozen.output, /"policy":"eye-block-dug"/)

        // Ice over water turns into water; egress continues by leaving that water.
        const melting = makeBot({ hazards: pond, solidBlocks: iceAtEyes })
        const digIce = melting.dig
        melting.dig = async block => {
          const result = await digIce(block)
          if (block.name === 'ice') {
            const air = melting.blockAt(block.position)
            melting.testState.setBlock(block.position, 'water')
            melting.emit('blockUpdate', air, melting.blockAt(block.position))
          }
          return result
        }
        assert.equal(await skills.escapeHazard(melting), true)
        assert.match(melting.output, /"remaining":"water"/)
        assert.match(melting.output, /"mode":"water-column"/)
        assert.equal(skills.observedHazard(melting), null)

        // A flight route started at the frozen cell clears the eyes before it moves.
        const fleeing = makeBot({ hazards: pond, solidBlocks: iceAtEyes })
        assert.equal(await skills.goToGoal(fleeing, new pathfinder.goals.GoalInvert(new pathfinder.goals.GoalNear(0.5, 64, 0.5, 3))), true)
        assert.equal(fleeing.testState.edits[0].block, 'ice')
        assert.ok(fleeing.entity.position.distanceTo(new Vec3(0.5, 64, 0.5)) >= 3)

        for (const [name, setup] of [['bedrock', bot => bot], ['ice', bot => { bot.navigationProtection = { contains: () => true }; return bot }]]) {
          const stuck = setup(makeBot({ hazards: pond, solidBlocks: [{ ...iceAtEyes[0], name }] }))
          await assert.rejects(() => skills.escapeHazard(stuck), error => error.navigation?.code === 'unsafe_state' &&
            error.navigation.hazard.kind === 'suffocation' && error.navigation.hazard.eyeBlock === name, name)
          assert.equal(stuck.testState.edits.length, 0, `${name}: nothing is dug`)
        }
      }

      const contactHazardStart = makeBot({ floorY: 63, startY: 64, corridor: true,
        hazards: [{ x: 0, y: 63, z: 0, name: 'magma_block' }] })
      const contactHazardResult = await reachPosition(contactHazardStart, {
        position: { x: 3.5, y: 64, z: 0.5 }, tolerance: 0.75, allowScaffold: false,
      })
      assert.equal(contactHazardResult.status, 'reached', JSON.stringify({ result: contactHazardResult, output: contactHazardStart.output }))
      assert.equal(contactHazardStart.testState.edits.length, 0, 'direct contact-hazard departure requires no edits')
      assert.match(contactHazardStart.output, /"kind":"contact"/)
      assert.equal(contactHazardStart.testState.paths[0]?.path.length, 1, 'the first planned transition steps directly onto a safe surface')
      assert.equal(contactHazardStart.testState.paths.flatMap(path => path.path).some(node => node.x === 0 && node.y === 64), false,
        'the executed route does not remain on the starting hazard')

      const multiCellContactHazard = makeBot({ floorY: 63, startY: 64, corridor: true, hazards: [
        { x: 0, y: 63, z: 0, name: 'magma_block' }, { x: 1, y: 63, z: 0, name: 'magma_block' },
      ] })
      const multiCellContactResult = await reachPosition(multiCellContactHazard, {
        position: { x: 4.5, y: 64, z: 0.5 }, allowScaffold: false,
      })
      assert.equal(multiCellContactResult.status, 'reached', JSON.stringify({ result: multiCellContactResult, output: multiCellContactHazard.output }))
      assert.match(multiCellContactHazard.output, /"policy":"escape-observed"/,
        'egress confirms a safe landing outside the connected magma support region')
      assert.equal(multiCellContactHazard.testState.paths.slice(1).flatMap(path => path.path)
        .some(node => node.x >= 0 && node.x <= 1 && node.y === 64 && node.z === 0), false,
        `normal navigation cannot reenter the departed hazard region: ${JSON.stringify({ paths: multiCellContactHazard.testState.paths, output: multiCellContactHazard.output })}`)

      const directHazardNavigation = makeBot({ floorY: 63, startY: 64, corridor: true,
        hazards: [{ x: 0, y: 63, z: 0, name: 'magma_block' }] })
      await skills.goToGoal(directHazardNavigation, new pathfinder.goals.GoalBlock(4, 64, 0))
      assert.match(directHazardNavigation.output, /"policy":"escape-observed"/,
        'direct goToGoal callers share the same bounded egress before their requested goal')

      const lowHealthHazardStart = makeBot({ floorY: 63, startY: 64, corridor: true,
        hazards: [{ x: 0, y: 63, z: 0, name: 'magma_block' }] })
      lowHealthHazardStart.health = 4
      const lowHealthHazardResult = await reachPosition(lowHealthHazardStart, {
        position: { x: 3.5, y: 64, z: 0.5 }, tolerance: 0.75, allowScaffold: false,
      })
      assert.equal(lowHealthHazardResult.status, 'reached', JSON.stringify({ result: lowHealthHazardResult, output: lowHealthHazardStart.output }))
      assert.equal(lowHealthHazardStart.testState.edits.length, 0)
      assert.match(lowHealthHazardStart.output, /"policy":"escape-observed"/)

      const lavaStart = makeBot({ floorY: 63, startY: 64, hazards: [{ x: 0, y: 64, z: 0, name: 'lava' }] })
      const lavaStartResult = await reachPosition(lavaStart, { position: { x: 3.5, y: 64, z: 0.5 } })
      assert.equal(lavaStartResult.status, 'reached', JSON.stringify({ result: lavaStartResult, output: lavaStart.output }))
      assert.equal(lavaStart.testState.edits.length, 0)
      assert.match(lavaStart.output, /"kind":"lava"/)
      assert.match(lavaStart.output, /"policy":"escape-observed"/)

      const multiCellLavaStart = makeBot({ floorY: 63, startY: 64, corridor: true, hazards: [
        { x: 0, y: 64, z: 0, name: 'lava' }, { x: 1, y: 64, z: 0, name: 'lava' },
      ] })
      const multiCellLavaResult = await reachPosition(multiCellLavaStart, {
        position: { x: 4.5, y: 64, z: 0.5 }, allowScaffold: false,
      })
      assert.equal(multiCellLavaResult.status, 'reached', JSON.stringify({ result: multiCellLavaResult, output: multiCellLavaStart.output }))

      // A fall is waited out, not routed: no recovery egress starts mid-air.
      const fallingStart = makeBot({ floorY: 62, startY: 66, corridor: true })
      fallingStart.entity.onGround = false
      fallingStart.entity.velocity.y = -0.2
      setTimeout(() => {
        fallingStart.entity.position = new Vec3(0.5, 63, 0.5)
        fallingStart.entity.velocity.y = -0.0784
        fallingStart.entity.onGround = true
      }, 120)
      const fallingResult = await reachPosition(fallingStart, {
        position: { x: 4.5, y: 63, z: 0.5 }, allowScaffold: false,
      })
      assert.equal(fallingResult.status, 'reached', JSON.stringify({ result: fallingResult, output: fallingStart.output }))
      assert.doesNotMatch(fallingStart.output, /navigation-recovery/)

      const lava = makeBot({ corridor: true, hazards: [{ x: 2, y: 64, z: 0, name: 'lava' }] })
      const lavaBlocked = await reachPosition(lava, { position: { x: 6.5, y: 64, z: 0.5 },
        allowDig: false, allowScaffold: false, safeWater: true })
      assert.notEqual(lavaBlocked.status, 'reached', JSON.stringify(lavaBlocked))
      assert.equal(lava.testState.edits.some(edit => edit.block === 'lava'), false, 'hazard blocks are never excavated')
    }


    console.log(`reachPosition real pathfinder movement/A* fixtures passed${part ? ` (part ${part})` : ''} (open, mining, scaffolded routes, hazards, server confirmation, cancellation, chunk progression, native scope and restoration)`)
  } finally {
    delete globalThis.mcRegistry
    await rm(root, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
