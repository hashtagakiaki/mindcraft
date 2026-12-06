'use strict'
// Behavior the vendored mineflayer-pathfinder fork changes or absorbs.
const assert = require('node:assert/strict')
const { moduleRoot, pathfinderFork } = require('./dependency_root.cjs')
const { createRequire } = require('node:module')
const path = require('node:path')

const req = createRequire(path.join(moduleRoot(), 'package.json'))
const { Vec3 } = req('vec3')
const { trimPassedNodes } = pathfinderFork('./lib/trim')

const move = (x, y, z, edits = {}) => Object.assign(new Vec3(x, y, z), { toBreak: edits.toBreak ?? [], toPlace: edits.toPlace ?? [] })

function testTrimKeepsMoveBeforeEditNode () {
  // Manual-play loop (2026-10-30): the bot, still in column x=-60, had the move into
  // column -59 dropped because the pillar node's raw corner looked closer.
  const pillar = move(-59, 59, -9, { toPlace: [{ x: -59, y: 57, z: -9, dx: 0, dy: 1, dz: 0, jump: true }] })
  const path = [move(-58.5, 58, -8.5), pillar]
  trimPassedNodes(path, new Vec3(-59.39, 58.2, -8.5))
  assert.equal(path.length, 2, 'the move into the pillar column is kept until it is reached')

  const reached = [move(-58.5, 58, -8.5), pillar]
  trimPassedNodes(reached, new Vec3(-58.6, 58, -8.5))
  assert.equal(reached[0], pillar, 'a reached move before an edit node is dropped')

  const plain = [move(0.5, 64, 0.5), move(1.5, 64, 0.5), move(2.5, 64, 0.5)]
  trimPassedNodes(plain, new Vec3(0.9, 64, 0.5))
  assert.equal(plain[0].x, 1.5, 'between plain nodes the passed node is still dropped')

  // Replanning mid-jump: y=66 is still above the bot, and without it the next node is out of jump reach.
  const climb = [move(-144.5, 66, -109.5), move(-143.5, 67, -108.5), move(-142.5, 68, -107.5)]
  trimPassedNodes(climb, new Vec3(-144.69, 65.75, -108.53))
  assert.equal(climb[0].y, 66, 'a node above the bot is not passed')

  // Benchmark seed 42 (2026-11-10): on a leaf canopy at y=82, the swim node 19 blocks
  // below the bot was closer than the drop into the water beside it.
  const drop = [move(-27.5, 62, 2.5), move(-28.5, 63, 2.5), move(-25.5, 63, 2.5)]
  trimPassedNodes(drop, new Vec3(-28.55, 82, 2.5))
  assert.equal(drop[0].x, -27.5, 'a drop target below the bot is not passed before the drop')

  const landed = [move(-27.5, 62, 2.5), move(-28.5, 63, 2.5), move(-25.5, 63, 2.5)]
  trimPassedNodes(landed, new Vec3(-27.6, 62.4, 2.5))
  assert.equal(landed[0].x, -28.5, 'after landing, the passed drop target is dropped')

  // Scripted walk on seed 42 (2026-12-01): just after stepping off the canopy toward the
  // water below, a replan kept the ledge node, the bot stopped steering and landed beside
  // the water column.
  const ledge = [move(-27.5, 82, 2.5), move(-26.5, 62, 2.5), move(-25.5, 63, 2.5)]
  trimPassedNodes(ledge, new Vec3(-26.39, 81.77, 2.5))
  assert.equal(ledge[0].y, 62, 'the ledge a drop starts from is passed once the bot steps off it')
}

async function testLongSearchCountsTrimmedNodes () {
  // mindcraft-qa scripted walks (2026-12-01): while a slow search kept returning partial
  // routes, the bot walked past 7 to 16 nodes in 3.5 s and the route was still reset as stuck.
  const { pathfinder, Movements, goals } = pathfinderFork()
  const { performance } = require('node:perf_hooks')
  const registry = req('prismarine-registry')('1.21.1')
  const Block = req('prismarine-block')(registry)
  const { Physics } = req('prismarine-physics')
  const blockAt = position => {
    const p = position.floored()
    const block = Block.fromStateId(registry.blocksByName[p.y === 63 && Math.abs(p.z) <= 1 ? 'stone' : 'air'].defaultState, 0)
    block.position = p
    return block
  }
  const bot = Object.assign(new EventEmitter(), {
    registry, version: '1.21.1', game: { minY: -64, height: 384, dimension: 'overworld', gameMode: 'survival' },
    entity: {
      position: new Vec3(0.5, 64, 0.75), velocity: new Vec3(0, 0, 0), onGround: true, isInWater: false, isInLava: false,
      isInWeb: false, yaw: 0, pitch: 0, effects: {}, attributes: {}, height: 1.8, eyeHeight: 1.62
    },
    jumpTicks: 0, jumpQueued: false, fireworkRocketDuration: 0, entities: {}, inventory: { items: () => [], slots: [] },
    heldItem: null, supportFeature: () => false, controlState: {}, look: async () => {}, blockAt,
    setControlState (name, value) { this.controlState[name] = value }, clearControlStates () { this.controlState = {} },
    getControlState (name) { return Boolean(this.controlState[name]) }
  })
  bot.physics = Physics(registry, { getBlock: blockAt })
  pathfinder(bot)
  bot.pathfinder.setMovements(Object.assign(new Movements(bot), { allowParkour: false, canDig: false, scafoldingBlocks: [] }))
  bot.pathfinder.thinkTimeout = 1e9
  bot.pathfinder.tickTimeout = 0.05 // a couple of node expansions per tick on the clock below
  const resets = []
  const realNow = performance.now
  let clock = realNow.call(performance)
  performance.now = () => (clock += 0.01)
  try {
    bot.pathfinder.setGoal(new goals.GoalBlock(1000, 64, 0))
    bot.on('path_reset', reason => resets.push(reason))
    // 6 s of 50 ms ticks. The bot walks 0.25 blocks a tick, a quarter block off the node
    // centres: close enough for the trim to drop each node, never close enough to arrive.
    for (let tick = 0; tick < 120; tick++) {
      clock += 50
      bot.emit('physicsTick')
      bot.entity.position = new Vec3(0.5 + 0.25 * (tick + 1), 64, 0.75)
    }
    bot.removeAllListeners('path_reset')
  } finally {
    performance.now = realNow
    bot.pathfinder.setGoal(null)
  }
  assert.ok(bot.entity.position.x > 30, 'the fixture walked the bot along the route')
  assert.deepEqual(resets, [], 'a bot walking past nodes during a long search is not reset as stuck')
}

const { EventEmitter } = require('node:events')
const goto = pathfinderFork('./lib/goto')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function rejects (promise, expected) { await assert.rejects(promise, expected) }
function gotoBot () {
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0, 64, 0) }
  bot.pathfinder = {
    goal: null,
    setGoal (goal) { this.goal = goal; bot.emit('goal_updated', goal, false) },
    stop () { bot.emit('path_stop') }
  }
  return bot
}

async function testGotoContract () {
  {
    // A full-block landing at y=64 is not already at y=65. The former
    // unconditional +1 shortcut resolved collectBlock one level too early.
    const bot = gotoBot()
    bot.entity.onGround = true
    bot.pathfinder.movements = { emptyBlocks: new Set([0]) }
    bot.blockAt = () => ({ type: 0 })
    const goal = { isEnd: p => p.y === 65 }
    const moving = goto(bot, goal)
    let settled = false
    moving.then(() => { settled = true })
    await sleep(0)
    assert.equal(settled, false)
    bot.entity.position.y = 65
    bot.emit('goal_reached', goal)
    await moving

    // A grounded partial block uses the same start node as path search.
    bot.entity.position.y = 64.5
    bot.blockAt = () => ({ type: 1 })
    await goto(bot, goal)
  }
  // goto rejects failure statuses, ignores empty partial paths and stale reached events, and resolves next tick.
  {
    const bot = gotoBot()
    const goal = { reached: false, isEnd() { return this.reached } }
    const moving = goto(bot, goal)
    bot.emit('path_update', { status: 'partial', path: [] })
    bot.emit('goal_reached', { isEnd: () => true })
    let settled = false
    moving.then(() => { settled = true }, () => {})
    await sleep(0)
    assert.equal(settled, false)
    bot.emit('path_update', { status: 'noPath', path: [] })
    await rejects(moving, { name: 'NoPath' })
    for (const event of ['goal_reached', 'path_update', 'goal_updated', 'path_stop']) assert.equal(bot.listenerCount(event), 0)
  }
  for (const status of ['noPath', 'timeout']) {
    const bot = gotoBot()
    const goal = { isEnd: () => false }
    const moving = goto(bot, goal)
    bot.emit('path_update', { status, path: status === 'noPath' ? [{ x: 1 }] : [] })
    await rejects(moving, { name: status === 'timeout' ? 'Timeout' : 'NoPath' })
  }
  {
    const bot = gotoBot()
    const goal = { reached: false, isEnd() { return this.reached } }
    const moving = goto(bot, goal)
    goal.reached = true
    bot.emit('goal_reached', goal)
    await moving
    assert.equal(bot.listenerCount('goal_reached'), 0)
  }
  {
    const bot = gotoBot()
    const goal = { isEnd: () => true }
    bot.pathfinder.setGoal({ isEnd: () => false })
    await goto(bot, goal)
    assert.equal(bot.pathfinder.goal, null)
  }
  {
    const bot = gotoBot()
    const goal = { isEnd: () => false }
    const moving = goto(bot, goal)
    bot.emit('goal_reached', goal)
    bot.emit('path_stop')
    await rejects(moving, { name: 'PathStopped' })
  }
  for (const event of ['death', 'end']) {
    const bot = gotoBot()
    const goal = { isEnd: () => false }
    const moving = goto(bot, goal)
    bot.emit(event)
    await rejects(moving, { name: 'BotStopped' })
    assert.equal(bot.pathfinder.goal, null)
    assert.equal(bot.listenerCount('goal_reached'), 0)
  }
}

// A one-wide corridor at z=0 (walls at z=±1) whose x=2 cell is either a stone wall to dig or a floor gap to bridge.
async function testProtectedAreasForbidRouteEdits () {
  const { Movements, goals } = pathfinderFork()
  const AStar = pathfinderFork('./lib/astar')
  const Move = pathfinderFork('./lib/move')
  const registry = req('prismarine-registry')('1.21.1')
  const Block = req('prismarine-block')(registry)
  const { createNavigationProtection } = await import(require('node:url').pathToFileURL(path.join(__dirname, '../src/agent/library/protected_areas.js')))
  const corridor = obstacle => {
    const blocks = new Map()
    const key = p => `${p.x},${p.y},${p.z}`
    for (let x = 0; x <= 4; x++) {
      blocks.set(key({ x, y: 63, z: 0 }), 'stone')
      for (const z of [-1, 1]) for (const y of [63, 64, 65]) blocks.set(key({ x, y, z }), 'stone')
    }
    if (obstacle === 'wall') for (const y of [64, 65]) blocks.set(key({ x: 2, y, z: 0 }), 'stone')
    else blocks.delete(key({ x: 2, y: 63, z: 0 }))
    const dirt = registry.itemsByName.dirt.id
    const bot = {
      registry, version: '1.21.1', game: { minY: -64, height: 384, dimension: 'overworld' },
      entity: { position: new Vec3(0.5, 64, 0.5), onGround: true, effects: {} },
      inventory: { items: () => [{ type: dirt, name: 'dirt', count: 16 }], slots: [] },
      pathfinder: { bestHarvestTool: () => null },
      supportFeature: () => false,
      blockAt (position) {
        const p = position.floored()
        const block = Block.fromStateId(registry.blocksByName[blocks.get(key(p)) ?? 'air'].defaultState, 0)
        block.position = p
        return block
      }
    }
    bot.navigationProtection = createNavigationProtection(bot)
    return bot
  }
  const route = bot => {
    const movements = Object.assign(new Movements(bot), { allowParkour: false, canDig: true, scafoldingBlocks: [registry.itemsByName.dirt.id] })
    // Stay in the corridor so pillaring over or bridging around x=2 is not an alternative.
    movements.getNeighbors = function (node) { return Movements.prototype.getNeighbors.call(this, node).filter(move => move.y === 64 && move.z === 0) }
    return new AStar(new Move(0, 64, 0, movements.countScaffoldingItems(), 0), movements, new goals.GoalBlock(4, 64, 0), 2000, 1000, -1).compute()
  }
  const area = dimension => ({ id: 'base', name: 'Base', dimension, min: { x: 2, y: 60, z: -1 }, max: { x: 2, y: 70, z: 1 } })
  for (const obstacle of ['wall', 'gap']) {
    const bot = corridor(obstacle)
    const open = route(bot)
    assert.equal(open.status, 'success', `${obstacle}: an unprotected route edits through x=2`)
    assert.ok(open.path.some(node => node.toBreak.length || node.toPlace.length), `${obstacle}: the open route needs an edit`)
    bot.navigationProtection.replace([area('minecraft:the_nether')])
    assert.equal(route(bot).status, 'success', `${obstacle}: another dimension's area does not apply`)
    bot.navigationProtection.replace([area('minecraft:overworld')])
    assert.notEqual(route(bot).status, 'success', `${obstacle}: no route edits inside a protected area`)
  }

  for (const unresolved of [{ x: 1, y: 63, z: 0 }, { x: 2, y: 63, z: 0 }]) {
    const bot = corridor('gap')
    bot.pathfinder.navigationUnconfirmedAt = position =>
      position.x === unresolved.x && position.y === unresolved.y && position.z === unresolved.z
    assert.notEqual(route(bot).status, 'success',
      `an unresolved scaffold reference/target at ${unresolved.x},${unresolved.y},${unresolved.z} is excluded from A*`)
  }
}

// Routes wade and swim at the surface but never plan a node whose head cell is
// water-filled (2026-11-06 drowning: collectBlock routed through a flooded tunnel).
function testRoutesDoNotDive () {
  const { Movements, goals } = pathfinderFork()
  const AStar = pathfinderFork('./lib/astar')
  const Move = pathfinderFork('./lib/move')
  const registry = req('prismarine-registry')('1.21.1')
  const Block = req('prismarine-block')(registry)
  const key = p => `${p.x},${p.y},${p.z}`
  const world = blocks => ({
    registry, version: '1.21.1', game: { minY: -64, height: 384, dimension: 'overworld' },
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true, effects: {} },
    inventory: { items: () => [], slots: [] },
    pathfinder: { bestHarvestTool: () => null },
    supportFeature: () => false,
    blockAt (position) {
      const p = position.floored()
      const block = Block.fromStateId(registry.blocksByName[blocks.get(key(p)) ?? 'air'].defaultState, 0)
      block.position = p
      return block
    }
  })
  // One-wide corridor at z=0 from x=0..6 under a stone ceiling at y=66; x=2..4 holds `fill` at y=64 and y=65.
  const corridor = (fill, { detour = false } = {}) => {
    const blocks = new Map()
    for (let x = 0; x <= 6; x++) {
      for (const y of [63, 66]) blocks.set(key({ x, y, z: 0 }), 'stone')
      for (const z of [-1, 1]) for (const y of [63, 64, 65, 66]) blocks.set(key({ x, y, z }), 'stone')
    }
    for (let x = 2; x <= 4; x++) for (const y of [64, 65]) blocks.set(key({ x, y, z: 0 }), fill[y])
    if (detour) {
      // A dry loop through z=1..2 around the flooded cells.
      for (let x = 1; x <= 5; x++) for (const z of [1, 2]) {
        blocks.set(key({ x, y: 63, z }), 'stone')
        for (const y of [64, 65]) blocks.delete(key({ x, y, z }))
        blocks.set(key({ x, y: 66, z }), 'stone')
      }
    }
    return world(blocks)
  }
  const route = (bot, configure = () => {}, goal = new goals.GoalBlock(6, 64, 0), start = new Move(0, 64, 0, 0, 0)) => {
    const movements = Object.assign(new Movements(bot), { allowParkour: false, canDig: false })
    configure(movements)
    return new AStar(start, movements, goal, 2000, 1000, -1).compute()
  }
  const flooded = { 64: 'water', 65: 'water' }

  // Parkour across a 3-wide gap: allowed over a shallow pit, not over a ravine (qa obstacle-recovery, 2026-11-21).
  const gap = depth => {
    const blocks = new Map()
    for (const x of [0, 1, 5, 6]) blocks.set(key({ x, y: 63, z: 0 }), 'stone')
    if (depth != null) for (let x = 2; x <= 4; x++) blocks.set(key({ x, y: 63 - depth, z: 0 }), 'stone')
    return world(blocks)
  }
  const jump = movements => Object.assign(movements, { allowParkour: true, allowSprinting: true, scafoldingBlocks: [] })
  assert.equal(route(gap(2), jump, new goals.GoalBlock(6, 64, 0)).status, 'success', 'a gap with footing two blocks down can be jumped')
  assert.notEqual(route(gap(null), jump, new goals.GoalBlock(6, 64, 0)).status, 'success', 'a bottomless gap is not jumped')

  assert.notEqual(route(corridor(flooded)).status, 'success', 'the default movements plan no route through a flooded tunnel')
  assert.equal(route(corridor(flooded), m => { m.allowSubmerged = true }).status, 'success', 'allowSubmerged=true still dives')
  const around = route(corridor(flooded, { detour: true }))
  assert.equal(around.status, 'success', 'a dry detour is found')
  assert.ok(!around.path.some(node => node.z === 0 && node.x >= 2 && node.x <= 4), 'the route avoids the flooded cells')
  for (const plant of ['kelp', 'seagrass']) {
    assert.notEqual(route(corridor({ 64: 'water', 65: plant })).status, 'success', `${plant} at head height is water-filled`)
  }
  assert.equal(route(corridor({ 64: 'water', 65: 'air' })).status, 'success', 'wading with the head in air is allowed')
  assert.equal(Movements.isWaterFilled(Block.fromStateId(registry.blocksByName.oak_slab.minStateId, 0)), true,
    'a waterlogged block is water-filled')

  // From a submerged start only rising moves stay: two underwater steps up to air.
  const steps = new Map()
  for (const [x, y, name] of [[0, 63, 'stone'], [0, 64, 'water'], [0, 65, 'water'], [0, 66, 'water'], [1, 64, 'stone'],
    [1, 65, 'water'], [1, 66, 'water'], [2, 64, 'stone'], [2, 65, 'stone'], [-1, 63, 'stone'], [-1, 64, 'water'], [-1, 65, 'water']]) {
    steps.set(key({ x, y, z: 0 }), name)
  }
  const rising = route(world(steps), () => {}, new goals.GoalBlock(2, 66, 0))
  assert.equal(rising.status, 'success', `a submerged start can climb out: ${rising.status}`)
  const swimUp = route(world(steps), m => { m.allowSubmerged = true }, new goals.GoalBlock(0, 66, 0))
  assert.equal(swimUp.status, 'success', `a submerged start can swim straight up: ${swimUp.status}`)
  assert.ok(swimUp.path.some(node => node.x === 0 && node.z === 0 && node.y > 64 && node.toPlace.length === 0),
    'swim-up is a vertical movement and does not require a scaffold')
  const sideways = route(world(steps), () => {}, new goals.GoalBlock(-1, 64, 0))
  assert.notEqual(sideways.status, 'success', 'a submerged start does not travel further under water')
  assert.equal(route(world(steps), m => { m.allowSubmerged = true }, new goals.GoalBlock(-1, 64, 0)).status, 'success',
    'the sideways cell is reachable when diving is allowed')

  const unresolved = corridor({ 64: 'air', 65: 'air' })
  let cellUnconfirmed = true
  unresolved.pathfinder.navigationUnconfirmedAt = position => cellUnconfirmed &&
    position.x === 3 && position.y === 64 && position.z === 0
  assert.notEqual(route(unresolved).status, 'success', 'an unresolved placement cell is treated as unknown during A* previews')
  cellUnconfirmed = false
  assert.equal(route(unresolved).status, 'success', 'an authoritative observation can make the same cell usable again')
}

function testLookAtBlockReachIsMeasuredFromTheEyes () {
  // obstacle-recovery qa run (2026-11-21): standing under the trunk at y=72, the log at y=75
  // was rejected before its ray was cast, so collectBlock path-searched until timeout 5 times.
  const { goals } = pathfinderFork('./index.js')
  const target = new Vec3(787, 75, -123)
  const world = { raycast: (from, direction, range) => {
    for (let t = 0; t <= range; t += 0.05) {
      const point = from.plus(direction.scaled(t)).floored()
      if (point.equals(target)) return { position: point, face: 0 }
    }
    return null
  } }
  const goal = new goals.GoalLookAtBlock(target, world)
  assert.equal(goal.isEnd(new Vec3(787, 72, -123)), true, 'a block three above the feet is within reach of the eyes')
  assert.equal(goal.isEnd(new Vec3(787, 66, -123)), false, 'a block nine above the feet is out of reach')
  assert.equal(goal.isEnd(new Vec3(787, 79, -123)), false, 'a block four below the feet is out of reach of the eyes')
}

function testFullStopDoesNotRecenterOverAir () {
  // obstacle-recovery qa runs (2026-11-21): sneaking mid-bridge at x=825.07, a path reset's
  // fullStop moved the bot to x=825.5 over the ravine three times.
  const { recenterTarget } = pathfinderFork('./lib/recenter')
  const solid = new Set(['824,68,-123'])
  const blockAt = p => ({ boundingBox: solid.has(`${p.x},${p.y},${p.z}`) ? 'block' : 'empty' })
  assert.equal(recenterTarget(blockAt, new Vec3(825.07, 69, -122.5), true), null, 'no recentring onto an unsupported column')
  assert.deepEqual(recenterTarget(blockAt, new Vec3(825.07, 69, -122.5), false), { x: 825.5, z: -122.5 }, 'airborne recentring is unchanged')
  solid.add('825,68,-123')
  assert.deepEqual(recenterTarget(blockAt, new Vec3(825.07, 69, -122.5), true), { x: 825.5, z: -122.5 }, 'a supported column is recentred')

  // The helper alone does not cover fullStop's use of it.
  solid.delete('825,68,-123')
  const bot = Object.assign(new EventEmitter(), {
    registry: req('prismarine-registry')('1.21.1'), version: '1.21.1', game: { minY: -64, height: 384 },
    entity: { position: new Vec3(825.07, 69, -122.5), velocity: new Vec3(0, 0, 0), onGround: true },
    entities: {}, inventory: { items: () => [], slots: [] }, clearControlStates () {}, blockAt: position => blockAt(position.floored())
  })
  pathfinderFork().pathfinder(bot)
  bot.pathfinder.stop()
  bot.pathfinder.setGoal(null)
  assert.equal(bot.entity.position.x, 825.07, 'fullStop leaves a grounded bot off the unsupported column')
}

async function testDeathEndsRouteDig () {
  // qa regress-underwater-exit (2026-11-22): mineflayer drops the diggingAborted listeners on death,
  // so a route dig cut short by drowning left the respawned bot unable to take a step.
  const { pathfinder, Movements, goals } = pathfinderFork()
  const registry = req('prismarine-registry')('1.21.1')
  const Block = req('prismarine-block')(registry)
  const bot = new EventEmitter()
  Object.assign(bot, {
    registry, version: '1.21.1', game: { minY: -64, height: 384, dimension: 'overworld', gameMode: 'survival' },
    entity: { position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), onGround: true, effects: {}, height: 1.8, eyeHeight: 1.62, yaw: 0, pitch: 0 },
    entities: {}, inventory: { items: () => [], slots: [] }, heldItem: null, getEquipmentDestSlot: () => 5,
    controlState: {}, clearControlStates () {}, setControlState () {}, getControlState: () => false,
    supportFeature: () => false, _client: { write () {} }, swingArm () {}, lookAt: async () => {}, _updateBlockState () {},
    blockAt (position) {
      const p = position.floored()
      const wall = p.x === -1 || p.x === 1 || p.z !== 0
      const solid = p.y === 63 || (wall && (p.y === 64 || p.y === 65))
      const block = Block.fromStateId(registry.blocksByName[solid ? 'stone' : 'air'].defaultState, 0)
      block.position = p
      return block
    }
  })
  req('mineflayer/lib/plugins/digging')(bot)
  pathfinder(bot)
  bot.pathfinder.setMovements(Object.assign(new Movements(bot), { maxMoveCost: Infinity, allowParkour: false, scafoldingBlocks: [] }))
  bot.pathfinder.setGoal(new goals.GoalBlock(2, 64, 0))
  for (let tick = 0; tick < 50 && !bot.targetDigBlock; tick++) {
    bot.emit('physicsTick')
    await sleep(0)
  }
  assert.ok(bot.targetDigBlock, 'the route starts digging the wall')
  bot.emit('death')
  bot.pathfinder.setGoal(null)
  await sleep(0)
  assert.equal(bot.pathfinder.isMining(), false, 'a death ends the route dig, so the respawned bot can move')
}

function testWaterExitPredictionHoldsJump () {
  // seed 42 (2026-11-10): predicted without the jump the controller holds, a water exit looked unreachable.
  const Physics = pathfinderFork('./lib/physics')
  const state = { pos: new Vec3(0, 63, 0), control: {}, isInWater: true }
  Physics.prototype.getController(new Vec3(1, 64, 1), false, false)(state, 0)
  assert.equal(state.control.jump, true, 'a simulated step out of water holds jump')
}

// A diagonal move crosses the corner over both side columns, so both must be clear at the
// body's height without digging. With one side blocked the bot pressed into the corner and
// stalled: a jump up between a grass step and a log at head height, and a flat move past a
// leaf block (mindcraft-qa scripted walks on seed 42, 2026-12-01).
function testDiagonalNeedsBothSides () {
  const { Movements } = pathfinderFork()
  const Move = pathfinderFork('./lib/move')
  const registry = req('prismarine-registry')('1.21.1')
  const Block = req('prismarine-block')(registry)
  const key = p => `${p.x},${p.y},${p.z}`
  const diagonalJumps = (extra, canDig = false) => {
    const blocks = new Map([
      ...[[0, 0], [1, 0], [0, -1], [1, -1], [0, 1], [-1, 0]].map(([x, z]) => [key({ x, y: 63, z }), 'stone']),
      [key({ x: 1, y: 64, z: -1 }), 'grass_block'], // the step the jump lands on
      ...extra
    ])
    const bot = {
      registry, version: '1.21.1', game: { minY: -64, height: 384, dimension: 'overworld' },
      entity: { position: new Vec3(0.5, 64, 0.5), onGround: true, effects: {} },
      inventory: { items: () => [], slots: [] },
      pathfinder: { bestHarvestTool: () => null },
      supportFeature: () => false,
      blockAt (position) {
        const p = position.floored()
        const block = Block.fromStateId(registry.blocksByName[blocks.get(key(p)) ?? 'air'].defaultState, 0)
        block.position = p
        return block
      }
    }
    const movements = Object.assign(new Movements(bot), { allowParkour: false, canDig })
    const neighbors = []
    movements.getMoveDiagonal(new Move(0, 64, 0, 0, 0), { x: 1, z: -1 }, neighbors)
    return neighbors.filter(n => n.x === 1 && n.z === -1).length
  }
  assert.equal(diagonalJumps([]), 1, 'an open corner allows the diagonal jump up')
  assert.equal(diagonalJumps([[key({ x: 1, y: 64, z: 0 }), 'grass_block']]), 1,
    'a step under the jumping body on one side keeps the diagonal jump')
  assert.equal(diagonalJumps([[key({ x: 1, y: 64, z: 0 }), 'grass_block'], [key({ x: 0, y: 66, z: -1 }), 'dark_oak_log']]), 0,
    'a step on one side and a log at head height on the other block the diagonal jump')
  assert.equal(diagonalJumps([[key({ x: 0, y: 66, z: -1 }), 'dark_oak_log']]), 0,
    'a log at head height on one side blocks the diagonal jump')
  const flat = [[key({ x: 1, y: 64, z: -1 }), 'air'], [key({ x: 1, y: 63, z: -1 }), 'stone']]
  assert.equal(diagonalJumps(flat), 1, 'an open corner allows the flat diagonal move')
  assert.equal(diagonalJumps([...flat, [key({ x: 0, y: 64, z: -1 }), 'dark_oak_leaves']]), 0,
    'a leaf block at the feet on one side blocks the flat diagonal move')
  assert.equal(diagonalJumps([...flat, [key({ x: 0, y: 64, z: -1 }), 'dirt']], true), 0,
    'a diggable side is not dug for the corner; straight moves reach the cell')
}

// A fork pathfinder on a stone floor at y=63 whose blocks come from `names` ('x,y,z' -> block name).
// The bot never moves; the fake clock below lets each tick expand a handful of A* nodes.
function searchBot (names, start, { dirt = 0 } = {}) {
  const { pathfinder, Movements } = pathfinderFork()
  const registry = req('prismarine-registry')('1.21.1')
  const Block = req('prismarine-block')(registry)
  const { Physics } = req('prismarine-physics')
  const blockAt = position => {
    const p = position.floored()
    const name = names.get(`${p.x},${p.y},${p.z}`) ?? (p.y <= 63 ? 'stone' : 'air')
    const block = Block.fromStateId(registry.blocksByName[name].defaultState, 0)
    block.position = p
    return block
  }
  const digs = []
  const bot = Object.assign(new EventEmitter(), {
    registry, version: '1.21.1', game: { minY: -64, height: 384, dimension: 'overworld', gameMode: 'survival' },
    entity: {
      position: start.clone(), velocity: new Vec3(0, 0, 0), onGround: true, isInWater: false, isInLava: false,
      isInWeb: false, yaw: 0, pitch: 0, effects: {}, attributes: {}, height: 1.8, eyeHeight: 1.62
    },
    jumpTicks: 0, jumpQueued: false, fireworkRocketDuration: 0, entities: {},
    inventory: { items: () => dirt ? [{ type: registry.itemsByName.dirt.id, name: 'dirt', count: dirt }] : [], slots: [] },
    heldItem: null, supportFeature: () => false, controlState: {}, look: async () => {}, lookAt: async () => {}, blockAt,
    equip: async () => {}, dig: async block => { digs.push(block.position) }, placeBlock: async () => {},
    setControlState (name, value) { this.controlState[name] = value }, clearControlStates () { this.controlState = {} },
    getControlState (name) { return Boolean(this.controlState[name]) }
  })
  bot.physics = Physics(registry, { getBlock: blockAt })
  pathfinder(bot)
  bot.pathfinder.setMovements(Object.assign(new Movements(bot), { allowParkour: false, canDig: true, maxDropDown: 4,
    scafoldingBlocks: dirt ? [registry.itemsByName.dirt.id] : [] }))
  bot.pathfinder.thinkTimeout = 1e9
  bot.pathfinder.tickTimeout = 0.2
  const updates = []
  const generations = []
  bot.on('path_update', result => updates.push({ status: result.status, generation: result.generation,
    withheldNodes: result.withheldNodes ?? 0, edits: result.path.filter(node => node.toBreak.length || node.toPlace.length).length,
    end: result.path.at(-1) && { x: Math.floor(result.path.at(-1).x), z: Math.floor(result.path.at(-1).z) } }))
  bot.on('path_search_started', event => generations.push({ event: 'started', ...event }))
  bot.on('path_search_discarded', event => generations.push({ event: 'discarded', ...event }))
  return { bot, digs, updates, generations }
}

// Runs `ticks` physics ticks of 50 ms on a clock where each performance.now() call costs 0.01 ms.
function tickWithClock (bot, ticks, each = () => {}) {
  const { performance } = require('node:perf_hooks')
  const realNow = performance.now
  let clock = realNow.call(performance)
  performance.now = () => (clock += 0.01)
  try {
    for (let tick = 0; tick < ticks; tick++) {
      clock += 50
      bot.emit('physicsTick')
      if (each(tick) === false) break
    }
  } finally {
    performance.now = realNow
  }
}

// A bedrock-floored field from x=-4..10, z=-9..15 split by a stone wall at x=3 (y 64-66) that is open
// only at z=13..14; the walls around it are bedrock.
function detourWorld () {
  const names = new Map()
  for (let x = -5; x <= 11; x++) for (let z = -10; z <= 16; z++) {
    names.set(`${x},63,${z}`, 'bedrock')
    const edge = x === -5 || x === 11 || z === -10 || z === 16
    for (let y = 64; y <= 66; y++) if (edge || x === 3 && z <= 12) names.set(`${x},${y},${z}`, edge ? 'bedrock' : 'stone')
  }
  return names
}

// A complete walking detour takes precedence even over a cheaper route through the wall.
function testSearchPrefersWalkingDetour () {
  const { goals } = pathfinderFork()
  const { bot, digs, updates, generations } = searchBot(detourWorld(), new Vec3(2.5, 64, 0.5))
  bot.pathfinder.movements.digCost = 0
  bot.pathfinder.tickTimeout = 0.05
  const resets = []
  bot.on('path_reset', reason => resets.push(reason))
  bot.pathfinder.setGoal(new goals.GoalBlock(6, 64, 0))
  // The walk initially leads away from the goal, so there is no partial progress to execute.
  let waitedWhileSearching = 0
  tickWithClock(bot, 600, () => {
    if (bot.pathfinder.isSearching() && !bot.pathfinder.isMoving()) waitedWhileSearching++
    if (updates.at(-1)?.status === 'success') return false
  })
  bot.pathfinder.setGoal(null)
  const partial = updates.filter(update => update.status === 'partial')
  assert.ok(waitedWhileSearching > 70, `the bot waited longer than the 3.5 s stuck timeout: ${waitedWhileSearching} ticks`)
  assert.ok(partial.every(update => update.edits === 0 && update.end === undefined), 'the unfinished search does not install a walking prefix')
  assert.equal(updates.at(-1).status, 'success')
  assert.equal(updates.at(-1).edits, 0, 'the completed search walks around the wall')
  assert.deepEqual(digs, [], 'no block was dug')
  assert.ok(!resets.includes('stuck'), 'waiting for the search is not stuck')
  assert.deepEqual(generations.map(({ event, generation, reason }) => [event, generation, reason]),
    [['started', 1, 'goal_updated'], ['discarded', 1, 'goal_updated']], 'one generation from start to cancellation')
  assert.ok(updates.every(update => update.generation === 1))
}

// A timed-out search continues toward the sooner estimated arrival. Bare-handed
// stone costs 23.5 per block, so the unexplored walking frontier wins over the
// wall. A wall that digs as fast as walking is the sooner arrival: the search
// then switches to cost order with digs and settles the route through it in
// the same generation instead of committing to the unsettled dig.
function testBudgetOutPrefersTheSoonerArrival () {
  const { goals } = pathfinderFork()
  for (const digCost of [1, 0]) {
    const { bot, updates, generations } = searchBot(detourWorld(), new Vec3(1.5, 64, 0.5))
    bot.pathfinder.movements.digCost = digCost
    bot.pathfinder.thinkTimeout = 25
    bot.pathfinder.setGoal(new goals.GoalFollow({ position: new Vec3(6.5, 64, 0.5) }, 1))
    tickWithClock(bot, 4, () => updates.at(-1)?.status === 'partial')
    if (digCost) {
      assert.equal(updates.at(-1).status, 'timeout')
      assert.equal(updates.at(-1).edits, 0, 'a slow wall loses to the walking frontier')
      assert.equal(updates.at(-1).end.x, 2)
    } else {
      assert.equal(updates.at(-1).status, 'success')
      assert.ok(!updates.some(update => update.status === 'timeout'), 'the timed-out dig was not committed')
      assert.equal(generations.filter(event => event.event === 'started').length, 1, 'the same search continued')
      assert.ok(updates.at(-1).end.x > 3, 'the settled route goes through the wall')
      assert.ok(updates.at(-1).edits > 0)
    }
    bot.pathfinder.setGoal(null)
  }
}

// The sight check stops at any full-cube shape, so a log wrapped in leaves is
// as enclosed as one in stone (white-bed oak, 2026-12-04).
function testEnclosedInteractionGoal () {
  const { goals } = pathfinderFork()
  const goal = new goals.GoalLookAtBlock(new Vec3(0, 60, 0), {})
  const cube = { transparent: false, shapes: [[0, 0, 0, 1, 1, 1]] }
  let block = cube
  const movements = { bot: { blockAt: () => block } }
  for (const candidate of [cube, { ...cube, transparent: true }]) {
    block = candidate
    assert.equal(goal.requiresTerrainEdit(movements, Infinity), true)
  }
  for (const candidate of [null, { transparent: false, shapes: [] }]) {
    block = candidate
    assert.equal(goal.requiresTerrainEdit(movements, Infinity), false)
  }
}

// A route that breaks the leaves around a log sees it from where it stands.
function testLookAtBlockSeesThroughPlannedBreaks () {
  const { goals } = pathfinderFork()
  const target = new Vec3(0, 64, 0)
  const leaves = new Set(['1,64,0', '1,65,0'])
  const world = { raycast: (from, direction, range, matcher) => {
    for (let t = 0; t <= range; t += 0.01) {
      const position = from.plus(direction.scaled(t)).floored()
      const key = `${position.x},${position.y},${position.z}`
      if (!position.equals(target) && !leaves.has(key)) continue
      const block = { position, shapes: [[0, 0, 0, 1, 1, 1]] }
      const iter = { intersect: () => ({ face: 1, pos: position }) }
      if (!matcher) return block
      if (matcher(block, iter)) return block
    }
    return null
  } }
  const goal = new goals.GoalLookAtBlock(target, world)
  const stand = new Vec3(1, 64, 0)
  const route = { data: { toBreak: [] }, parent: { data: { toBreak: [new Vec3(1, 64, 0), new Vec3(1, 65, 0)] }, parent: null } }
  assert.equal(goal.isEnd(stand), false, 'the current leaves hide the log')
  assert.equal(goal.isEnd(stand, route), true, 'the route clears its own line of sight')
  leaves.add('0,65,0')
  assert.equal(goal.isEnd(stand, route), false, 'leaves the route keeps still hide the log')
}

// A cell whose head is a full cube cannot be stood in without editing.
function testHeadBlockedGoalCellNeedsEditing () {
  const { goals } = pathfinderFork()
  const cube = { shapes: [[0, 0, 0, 1, 1, 1]] }
  for (const [head, expected] of [[cube, true], [{ shapes: [] }, false]]) {
    const movements = { bot: { blockAt: position => position.y === 65 ? head : { shapes: [] } } }
    assert.equal(new goals.GoalBlock(0, 64, 0).requiresTerrainEdit(movements, Infinity), expected)
  }
}

function testGoalRecheckedBeforeNextRouteEdit () {
  const { goals } = pathfinderFork()
  const { bot, digs, generations } = searchBot(detourWorld(), new Vec3(1.5, 64, 0.5))
  bot.pathfinder.thinkTimeout = 25
  const goal = new goals.GoalFollow({ position: new Vec3(6.5, 64, 0.5) }, 1)
  // Exercise a timed-out edit route for a goal known to require editing.
  goal.requiresTerrainEdit = () => true
  let exposed = false
  goal.isEnd = node => exposed && node.x === 2
  let reached = false
  bot.on('goal_reached', () => { reached = true })
  bot.pathfinder.setGoal(goal)
  tickWithClock(bot, 2)
  exposed = true
  bot.entity.position = new Vec3(2.5, 64, 0.5)
  tickWithClock(bot, 1)
  assert.equal(reached, true, 'a goal exposed along the route ends navigation')
  assert.deepEqual(digs, [], 'the following wall edit is not started')
  assert.equal(generations.at(-1).reason, 'goal_reached', 'reaching the goal ends the search generation')
}

function testPillarSearchDoesNotExhaustTheGround () {
  const { goals } = pathfinderFork()
  const names = new Map()
  for (let y = 64; y <= 67; y++) names.set(`2,${y},0`, 'stone')
  const { bot, digs, updates } = searchBot(names, new Vec3(0.5, 64, 0.5), { dirt: 8 })
  bot.pathfinder.thinkTimeout = 500
  bot.pathfinder.tickTimeout = 1
  bot.pathfinder.setGoal(new goals.GoalBlock(2, 68, 0))
  tickWithClock(bot, 15, () => updates.at(-1).status === 'partial')
  bot.pathfinder.setGoal(null)
  assert.equal(updates.at(-1).status, 'success', 'a scaffold route can finish while the plain still has walking candidates')
  assert.ok(updates.at(-1).edits > 0, 'the complete route places scaffolds')
  assert.ok(updates.filter(update => update.status === 'partial').every(update => update.edits === 0))
  assert.deepEqual(digs, [])
}

async function testBudgetOutCanEnterASolidGoalRegion (goal) {
  const names = new Map([['0,64,0', 'short_grass']])
  const { bot, digs, updates, generations } = searchBot(names, new Vec3(0.5, 64, 0.5))
  // The goal's radius lies wholly in stone under an open plain. Searching the
  // plain first spends the budget on cells that cannot reach the goal.
  bot.pathfinder.thinkTimeout = 25
  bot.pathfinder.tickTimeout = 1
  bot.pathfinder.setGoal(goal)
  tickWithClock(bot, 2)
  assert.equal(updates.at(-1).status, 'timeout')
  assert.ok(updates.at(-1).edits > 0)
  assert.equal(digs[0]?.y, 63, 'the route starts entering the goal region')

  // In vanilla the short grass falls when its support is dug. The
  // confirmation event can precede that update in the same server tick.
  bot.stopDigging = () => {}
  const grass = bot.blockAt(new Vec3(0, 64, 0))
  bot.emit('diggingCompleted', bot.blockAt(digs[0]))
  names.set('0,64,0', 'air')
  bot.emit('blockUpdate', grass, bot.blockAt(grass.position))
  assert.equal(generations.at(-1).reason, 'block_updated')
  assert.equal(bot.pathfinder.isMining(), false, 'reset releases the settled dig before replanning')
  await sleep(0)
  bot.pathfinder.setGoal(null)
}

function testRouteBrakesWhenItsNextStepCannotRun () {
  const { goals } = pathfinderFork()
  const Move = pathfinderFork('./lib/move')
  for (const { status, onGround, inWater } of [
    { status: 'partial', onGround: true, inWater: false },
    { status: 'partial', onGround: false, inWater: false },
    { status: 'partial', onGround: false, inWater: true },
    { status: 'success', onGround: false, inWater: false }
  ]) {
    const { bot, digs, updates } = searchBot(new Map(), new Vec3(0.5, 64, 0.5))
    const edit = new Move(0, 64, 1, 0, 1, [new Vec3(0, 64, 1)])
    const context = { compute: () => ({ status, path: [edit], time: 0, visitedNodes: 2 }) }
    bot.pathfinder.getPathFromTo = function * () {
      yield { result: { status: 'partial', path: [new Move(1, 64, 0, 0, 1)], time: 0, visitedNodes: 1 },
        astarContext: context }
    }
    bot.pathfinder.setGoal(new goals.GoalBlock(2, 64, 0))
    tickWithClock(bot, 1)
    assert.equal(bot.pathfinder.isMoving(), false, 'the first partial result remains uncommitted')
    // Start the next tick with the inputs and momentum of the previous route.
    Object.assign(bot.entity, { onGround, isInWater: inWater })
    bot.entity.velocity.set(0.2, -0.1, -0.1)
    bot.setControlState('forward', true)
    bot.setControlState('sprint', true)
    bot.setControlState('jump', true)
    bot.jumpQueued = true

    tickWithClock(bot, 1)
    assert.equal(updates.at(-1).generation, 1)
    assert.equal(updates.at(-1).withheldNodes, status === 'partial' ? 1 : 0)
    assert.equal(bot.getControlState('forward'), false, 'the previous route must stop steering')
    assert.equal(bot.getControlState('sprint'), false)
    assert.equal(bot.getControlState('jump'), inWater, 'keep buoyancy while waiting in water')
    assert.equal(bot.jumpQueued, inWater)
    assert.deepEqual(bot.entity.velocity.toArray(), [0, -0.1, 0], 'brake only horizontal movement')
    assert.deepEqual(digs, [])
  }
}

// An unfinished best route can enter a one-way dead end before A* discovers the detour.
// Neither walking nor edits may commit that provisional route.
function testPartialRouteWaitsForTheSettledDetour () {
  const { goals } = pathfinderFork()
  const Move = pathfinderFork('./lib/move')
  const { bot, updates } = searchBot(new Map(), new Vec3(0.5, 64, 0.5))
  const provisional = new Move(1, 62, 0, 0, 1)
  const detour = new Move(0, 64, 1, 0, 1)
  const context = { compute: () => ({ status: 'success', path: [detour], time: 1, visitedNodes: 2 }) }
  bot.pathfinder.getPathFromTo = function * () {
    yield { result: { status: 'partial', path: [provisional], time: 0, visitedNodes: 1 }, astarContext: context }
  }
  bot.pathfinder.setGoal(new goals.GoalBlock(0, 64, 2))
  tickWithClock(bot, 1)
  assert.equal(bot.pathfinder.isMoving(), false)
  assert.equal(updates.at(-1).withheldNodes, 1)
  assert.deepEqual(bot.entity.position.toArray(), [0.5, 64, 0.5])
  tickWithClock(bot, 1)
  assert.equal(updates.at(-1).status, 'success')
  assert.deepEqual(updates.at(-1).end, { x: 0, z: 1 })
  assert.equal(bot.pathfinder.isMoving(), true)
  bot.pathfinder.setGoal(null)
}

// A moving goal may change before the search settles. Keep pursuit responsive,
// while withholding the first edit and everything after it.
function testDynamicPartialWalksWithoutEditing () {
  const { goals } = pathfinderFork()
  const Move = pathfinderFork('./lib/move')
  const { bot, digs, updates } = searchBot(new Map(), new Vec3(0.5, 64, 0.5))
  const walk = new Move(1, 64, 0, 0, 1)
  const edit = new Move(2, 64, 0, 0, 1, [new Vec3(2, 64, 0)])
  bot.pathfinder.getPathFromTo = function * () {
    yield { result: { status: 'partial', path: [walk, edit], time: 0, visitedNodes: 1 },
      astarContext: { compute: () => ({ status: 'partial', path: [walk, edit], time: 1, visitedNodes: 2 }) } }
  }
  bot.pathfinder.setGoal(new goals.GoalBlock(3, 64, 0), true)
  tickWithClock(bot, 1)
  assert.equal(bot.pathfinder.isMoving(), true)
  assert.equal(updates.at(-1).withheldNodes, 1)
  assert.deepEqual(updates.at(-1).end, { x: 1, z: 0 })
  assert.deepEqual(digs, [])
  bot.pathfinder.setGoal(null)
}

function testExtendedSearchMovesAndYieldsToThreats () {
  const { goals } = pathfinderFork()
  const Move = pathfinderFork('./lib/move')
  for (const mode of ['ordinary', 'dynamic', 'retreat', 'threat', 'threat-arrives']) {
    const { bot, digs, updates } = searchBot(new Map(), new Vec3(0.5, 64, 0.5))
    let urgent = mode === 'threat'
    let switched = false
    bot.pathfinder.movements.navigationUrgent = () => urgent
    const walk = new Move(1, 64, 0, 0, 1)
    const edit = new Move(2, 64, 0, 0, 1, [new Vec3(2, 64, 0)])
    const context = {
      preferNoDig: true, timeout: 10,
      openHeap: { peek: () => ({ requiresDig: false }) },
      includeDigs () { this.preferNoDig = false; switched = true },
      compute () { return { status: this.timeout === 0 ? 'timeout' : 'partial', path: [walk, edit], time: 11, visitedNodes: 2 } }
    }
    bot.pathfinder.getPathFromTo = function * () {
      yield { result: { status: 'timeout', path: [walk, edit], time: 10, visitedNodes: 1 }, astarContext: context }
    }
    const goal = mode === 'retreat' ? new goals.GoalInvert(new goals.GoalNear(0, 64, 0, 5)) : new goals.GoalBlock(3, 64, 0)
    bot.pathfinder.setGoal(goal, mode === 'dynamic')
    tickWithClock(bot, 1)
    if (mode === 'ordinary' || mode === 'threat-arrives') {
      assert.equal(switched, true)
      assert.equal(updates.at(-1).status, 'partial')
      assert.deepEqual(updates.at(-1).end, { x: 1, z: 0 })
      assert.deepEqual(digs, [])
      if (mode === 'threat-arrives') {
        urgent = true
        tickWithClock(bot, 1)
        assert.equal(updates.at(-1).status, 'timeout')
      }
    } else {
      assert.equal(switched, false, `${mode} must not extend a timed-out search`)
      assert.equal(updates.at(-1).status, 'timeout')
    }
    bot.pathfinder.setGoal(null)
  }
}

function testEnclosedInteractionContinuesEmptySearch () {
  const { goals } = pathfinderFork()
  const Move = pathfinderFork('./lib/move')
  for (const urgent of [false, true]) {
    const { bot, updates } = searchBot(new Map(), new Vec3(0.5, 64, 0.5))
    bot.pathfinder.movements.navigationUrgent = () => urgent
    const walk = new Move(0, 64, 1, 0, 1)
    const context = { targetNeedsEdit: true, preferNoDig: false, timeout: 10,
      openHeap: { peek: () => ({ requiresDig: false }) },
      compute: () => ({ status: 'success', path: [walk], time: 11, visitedNodes: 2 }) }
    bot.pathfinder.getPathFromTo = function * () {
      yield { result: { status: 'timeout', path: [], time: 10, visitedNodes: 1 }, astarContext: context }
    }
    const goal = new goals.GoalLookAtBlock(new Vec3(3, 64, 0), {})
    goal.isEnd = () => false
    bot.pathfinder.setGoal(goal)
    tickWithClock(bot, 1)
    assert.equal(updates.at(-1).status, urgent ? 'timeout' : 'partial')
    if (!urgent) {
      assert.ok(context.timeout > 10, 'the existing search gets more time')
      tickWithClock(bot, 1)
      assert.equal(updates.at(-1).status, 'success', 'the same search settles the detour')
    }
    bot.pathfinder.setGoal(null)
  }
}

// A drop deeper than maxDropDown lands only in water and cannot be walked back up.
// A settled route takes it; pursuit on an unfinished route stops before it, as before an edit.
function testDeepWaterDropWaitsForASettledRoute () {
  const { goals } = pathfinderFork()
  const Move = pathfinderFork('./lib/move')
  for (const dynamic of [true, false]) {
    const { bot, updates } = searchBot(new Map(), new Vec3(0.5, 64, 0.5))
    const walk = new Move(1, 64, 0, 0, 1)
    const shallow = new Move(2, 60, 0, 0, 1)
    const deep = new Move(3, 50, 0, 0, 1)
    let computed = 0
    bot.pathfinder.getPathFromTo = function * () {
      yield { result: { status: 'partial', path: [walk, shallow, deep], time: 0, visitedNodes: 1 },
        astarContext: { compute: () => ({ status: computed++ ? 'success' : 'partial', path: [walk, shallow, deep], time: 1, visitedNodes: 2 }) } }
    }
    bot.pathfinder.setGoal(new goals.GoalBlock(3, 50, 0), dynamic)
    tickWithClock(bot, 1)
    assert.equal(updates.at(-1).status, 'partial')
    assert.equal(updates.at(-1).withheldNodes, dynamic ? 1 : 3)
    assert.deepEqual(updates.at(-1).end, dynamic ? { x: 2, z: 0 } : undefined,
      dynamic ? 'pursuit walks the drop within maxDropDown and stops at the deep one' : 'a static goal waits')
    tickWithClock(bot, 2)
    assert.equal(updates.at(-1).status, 'success')
    assert.equal(updates.at(-1).withheldNodes, 0)
    assert.deepEqual(updates.at(-1).end, { x: 3, z: 0 }, 'the settled route keeps the deep drop')
    bot.pathfinder.setGoal(null)
  }
}

// A timed-out route keeps its edits until the bot walks it: its own dug cells
// turning into air keep the route. Any other change near it starts a new
// search, which withholds edits again until that search completes or times out.
async function testBudgetOutExecutesEdits () {
  const { goals } = pathfinderFork()
  const names = detourWorld()
  // Make the starting cell a closed pocket with the stone wall as its exit.
  for (let y = 64; y <= 66; y++) {
    for (const [x, z] of [[1, 0], [2, -1], [2, 1]]) names.set(`${x},${y},${z}`, 'bedrock')
  }
  const { bot, digs, updates, generations } = searchBot(names, new Vec3(2.5, 64, 0.5))
  bot.pathfinder.thinkTimeout = 25
  bot.pathfinder.tickTimeout = 0.05
  const goal = new goals.GoalBlock(6, 64, 0)
  const moving = bot.pathfinder.goto(goal)
  moving.catch(() => {})
  tickWithClock(bot, 2, tick => {
    if (tick !== 0) return
    assert.equal(updates.at(-1).status, 'partial')
    assert.ok(updates.at(-1).withheldNodes > 0)
    assert.deepEqual(digs, [], 'the in-progress route digs nothing')
  })
  assert.equal(updates.at(-1).status, 'timeout')
  assert.equal(bot.pathfinder.isSearching(), false, 'a timed-out generation is not searching')
  assert.equal(updates.at(-1).withheldNodes, 0)
  assert.ok(updates.at(-1).edits > 0)
  assert.equal(digs[0]?.x, 3, 'goto starts digging the budget-out route')
  await sleep(0)

  const update = (position, name) => {
    const oldBlock = bot.blockAt(position)
    names.set(`${position.x},${position.y},${position.z}`, name)
    bot.emit('blockUpdate', oldBlock, bot.blockAt(position))
  }
  update(digs[0], 'air')
  tickWithClock(bot, 1)
  assert.equal(generations.length, 1, 'the dug cell clearing keeps the timed-out route')
  assert.equal(updates.at(-1).status, 'timeout')
  assert.equal(digs.length, 2, 'the route digs its next block without another search')
  assert.notDeepEqual(digs[1], digs[0])
  await sleep(0)

  // A dug cell the route planned as air fills with water instead.
  update(digs[1], 'water')
  tickWithClock(bot, 1)
  assert.deepEqual(generations.slice(1), [
    { event: 'discarded', generation: 1, reason: 'block_updated', status: 'timeout' },
    { event: 'started', generation: 2, reason: 'block_updated', start: { x: 2.5, y: 64, z: 0.5 } }
  ])
  assert.equal(updates.at(-1).generation, 2)
  assert.equal(updates.at(-1).edits, 0, 'the new search plans through the water')
  assert.equal(digs.length, 2)
  bot.pathfinder.setGoal(null)
  await assert.rejects(moving, { name: 'GoalChanged' })
}

async function testBudgetOutAfterWalking () {
  const { goals } = pathfinderFork()
  const { bot, updates, generations } = searchBot(new Map(), new Vec3(0.5, 64, 0.5))
  bot.pathfinder.tickTimeout = 0.025
  bot.pathfinder.thinkTimeout = 75
  bot.pathfinder.movements.exclusionAreasStep.push(block => block.position.x > 1 ? Infinity : 0)
  const goal = new goals.GoalBlock(3, 64, 0)
  const moving = bot.pathfinder.goto(goal)
  moving.catch(() => {})
  tickWithClock(bot, 3)
  assert.equal(updates.at(-1).status, 'timeout')
  const end = updates.at(-1).end
  assert.equal(end.x, 1, 'the settled timeout executes walking progress')
  assert.equal(updates.at(-1).edits, 0)
  bot.entity.position = new Vec3(end.x + 0.5, 64, end.z + 0.5)
  tickWithClock(bot, 1)
  bot.pathfinder.thinkTimeout = 5000
  bot.pathfinder.tickTimeout = 40
  bot.pathfinder.movements.exclusionAreasStep.pop()
  tickWithClock(bot, 4, tick => { bot.entity.position = new Vec3(2.5 + tick, 64, 0.5) })
  assert.equal(bot.pathfinder.goal, null, 'the restarted search reached the original goal')
  await moving
  assert.deepEqual(generations.filter(event => event.event === 'started').map(({ generation, reason }) => [generation, reason]),
    [[1, 'goal_updated'], [2, 'timeout_path_complete']])
}

async function testBudgetOutWithoutProgress () {
  const { goals } = pathfinderFork()
  const { bot, updates, generations } = searchBot(new Map(), new Vec3(0.5, 64, 0.5))
  // Allow exploring sideways and backwards, but forbid moves toward the goal.
  bot.pathfinder.movements.exclusionAreasStep.push(block => block.position.x > 0 ? Infinity : 0)
  bot.pathfinder.thinkTimeout = 75
  const moving = bot.pathfinder.goto(new goals.GoalBlock(3, 64, 0))
  moving.catch(() => {})
  tickWithClock(bot, 5)
  assert.equal(bot.pathfinder.goal, null, 'an empty timeout without progress cleared the goal')
  await assert.rejects(moving, { name: 'Timeout', message: 'Path search timed out' })
  assert.equal(updates.at(-1).status, 'timeout')
  assert.equal(updates.at(-1).end, undefined)
  assert.equal(generations.filter(event => event.event === 'started').length, 1)
}

async function testBudgetOutAfterBobbingInPlace () {
  const { goals } = pathfinderFork()
  const names = new Map([['0,63,0', 'water'], ['0,64,0', 'water']])
  const { bot, updates, generations } = searchBot(names, new Vec3(0.5, 63.95, 0.5))
  bot.entity.onGround = false
  bot.entity.isInWater = true
  bot.pathfinder.movements.exclusionAreasStep.push(block => block.position.x > 0 ? Infinity : 0)
  bot.pathfinder.thinkTimeout = 75
  const moving = bot.pathfinder.goto(new goals.GoalBlock(3, 64, 0))
  moving.catch(() => {})
  tickWithClock(bot, 2)
  assert.equal(updates.at(-1).status, 'partial')
  assert.equal(updates.at(-1).end, undefined, 'the unfinished water route is withheld')
  assert.equal(bot.pathfinder.isMoving(), false, 'the partial route is withheld while the bot floats')
  tickWithClock(bot, 4)
  assert.equal(bot.pathfinder.goal, null, 'arriving within the starting spot does not earn a new search')
  await assert.rejects(moving, { name: 'Timeout' })
  assert.equal(generations.filter(event => event.event === 'started').length, 1)
}

function testLiquidDropLimitAppliesToBothDirections () {
  const Move = pathfinderFork('./lib/move')
  const names = new Map([['0,64,0', 'water'], ['1,64,0', 'water'], ['2,70,0', 'water'], ['2,73,0', 'stone']])
  const { bot } = searchBot(names, new Vec3(0.5, 74, 0.5))
  const movements = bot.pathfinder.movements
  const start = new Move(0, 74, 0, 0, 0)
  const towardWater = { x: 1, z: 0 }
  const hasDeepDrop = () => {
    const forward = [], down = []
    movements.getMoveDropDown(start, towardWater, forward)
    movements.getMoveDown(start, down)
    return [forward.some(node => node.y === 64), down.some(node => node.y === 64)]
  }
  movements.infiniteLiquidDropdownDistance = false
  assert.deepEqual(hasDeepDrop(), [false, false])
  const shallow = []
  movements.getMoveDown(new Move(2, 74, 0, 0, 0), shallow)
  assert.equal(shallow[0]?.y, 70, 'a drop within the limit still reaches water')
  movements.infiniteLiquidDropdownDistance = true
  assert.deepEqual(hasDeepDrop(), [true, true], 'unrestricted movement can use both drops')
}

// A listener that ends the generation while its result is being reported (goto clears its goal on a
// failed search) leaves that result uninstalled; upstream still executed it with no goal set.
// The public getPathTo searches on its own and does not take over the running generation.
function testStaleResultsAreDiscarded () {
  const { goals, Movements } = pathfinderFork()
  {
    const { bot, updates, generations } = searchBot(detourWorld(), new Vec3(-2.5, 64, 0.5))
    bot.pathfinder.thinkTimeout = 50
    bot.on('path_update', result => { if (result.status === 'timeout') bot.pathfinder.setGoal(null) })
    bot.pathfinder.setGoal(new goals.GoalBlock(6, 64, 0), true)
    tickWithClock(bot, 40)
    assert.equal(updates.at(-1).status, 'timeout')
    assert.ok(updates.at(-1).end, 'the reported result had a walkable prefix')
    assert.equal(bot.pathfinder.isMoving(), false, 'the result of the ended generation is not executed')
    assert.equal(generations.at(-1).event, 'discarded')
    assert.equal(generations.at(-1).status, 'timeout', 'the discard reports the result the listener ended it on')
  }
  {
    const { bot, updates, generations } = searchBot(detourWorld(), new Vec3(2.5, 64, 0.5))
    bot.pathfinder.setGoal(new goals.GoalBlock(6, 64, 0))
    tickWithClock(bot, 3)
    assert.equal(bot.pathfinder.isSearching(), true)
    const other = bot.pathfinder.getPathTo(Object.assign(new Movements(bot), { canDig: false }), new goals.GoalBlock(-2, 64, -6))
    assert.ok(other.status, 'getPathTo returns its own result')
    tickWithClock(bot, 120, () => updates.at(-1)?.status !== 'success')
    assert.equal(updates.at(-1).status, 'success')
    assert.deepEqual(updates.at(-1).end, { x: 6, z: 0 }, 'the running generation still searches for its own goal')
    assert.ok(updates.every(update => update.generation === 1))
    assert.equal(generations.filter(event => event.event === 'started').length, 1)
    bot.pathfinder.setGoal(null)
  }
}

// A block update next to the route discards the generation and starts the next one with that reason.
// An unconfirmed scaffold target does the same, and the next generation treats the cell as unknown.
function testGenerationsEndOnChangeAndUnconfirmedScaffold () {
  const { goals } = pathfinderFork()
  const registry = req('prismarine-registry')('1.21.1')
  const Block = req('prismarine-block')(registry)
  {
    const { bot, generations } = searchBot(new Map(), new Vec3(0.5, 64, 0.5))
    bot.pathfinder.setGoal(new goals.GoalBlock(6, 64, 0))
    tickWithClock(bot, 1)
    const old = Block.fromStateId(registry.blocksByName.air.defaultState, 0)
    old.position = new Vec3(2, 64, 0)
    const now = Block.fromStateId(registry.blocksByName.stone.defaultState, 0)
    now.position = old.position
    bot.emit('blockUpdate', old, now)
    tickWithClock(bot, 1)
    bot.pathfinder.setGoal(null)
    assert.deepEqual(generations.map(({ event, generation, reason }) => [event, generation, reason]), [
      ['started', 1, 'goal_updated'], ['discarded', 1, 'block_updated'], ['started', 2, 'block_updated'], ['discarded', 2, 'goal_updated']])
  }
  {
    // A one-wide, two-high corridor at z=0 with a floor gap at x=2..3; the only route bridges it with dirt.
    const names = new Map()
    for (let x = -1; x <= 7; x++) for (const z of [-1, 1]) for (let y = 64; y <= 65; y++) names.set(`${x},${y},${z}`, 'bedrock')
    for (let x = -1; x <= 7; x++) names.set(`${x},66,0`, 'bedrock')
    for (let x = -1; x <= 7; x++) for (const z of [-1, 0, 1]) names.set(`${x},63,${z}`, 'bedrock')
    for (const x of [-1, 7]) names.set(`${x},64,0`, 'bedrock')
    for (const x of [2, 3]) for (let y = 40; y <= 63; y++) names.set(`${x},${y},0`, 'air')
    const { bot, generations, updates } = searchBot(names, new Vec3(1.5, 64, 0.5), { dirt: 8 })
    const unconfirmed = new Set()
    bot.pathfinder.navigationUnconfirmedAt = p => unconfirmed.has(`${p.x},${p.y},${p.z}`)
    bot.pathfinder.setGoal(new goals.GoalBlock(5, 64, 0))
    tickWithClock(bot, 1)
    assert.equal(updates.at(-1).status, 'success')
    assert.ok(updates.at(-1).edits > 0, 'the completed route bridges the gap')
    unconfirmed.add('2,63,0')
    tickWithClock(bot, 3)
    assert.deepEqual(generations.slice(0, 3).map(({ event, generation, reason }) => [event, generation, reason]), [
      ['started', 1, 'goal_updated'], ['discarded', 1, 'unconfirmed_scaffold_target'], ['started', 2, 'unconfirmed_scaffold_target']])
    assert.notEqual(updates.at(-1).status, 'success', 'the next generation does not build on the unconfirmed cell')
    bot.pathfinder.setGoal(null)
    assert.deepEqual(generations.at(-1), { event: 'discarded', generation: 2, reason: 'goal_updated', status: updates.at(-1).status },
      'cancelling ends the re-search')
  }
}

async function testScaffoldDigClearsItsTarget () {
  const { goals } = pathfinderFork()
  const target = new Vec3(1, 63, 0)
  for (const name of ['powder_snow', 'short_grass', 'air']) {
    const names = new Map([['1,63,0', name === 'air' ? 'powder_snow' : name]])
    const { bot, digs } = searchBot(names, new Vec3(0.5, 64, 0.5), { dirt: 1 })
    bot.pathfinder.movements.exclusionAreasStep.push(block =>
      block.position.z !== 0 || block.position.x < 0 || block.position.x > 1 ? Infinity : 0)
    bot.once('path_update', result => {
      assert.equal(result.status, 'success')
      assert.deepEqual(result.path[0].toBreak, [target], 'the route clears the cell reserved for the scaffold')
      assert.equal(result.path[0].toPlace.length, 1)
      if (name === 'air') names.set('1,63,0', 'air')
    })
    bot.pathfinder.setGoal(new goals.GoalBlock(1, 64, 0))
    tickWithClock(bot, 1)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(digs, name === 'air' ? [] : [target], `scaffold excavation with ${name} at execution`)
    bot.pathfinder.setGoal(null)
  }
}

function testWaterScaffoldMatchesRoutePolicy () {
  const Move = pathfinderFork('./lib/move')
  const { bot } = searchBot(new Map([['1,63,0', 'water']]), new Vec3(0.5, 64, 0.5), { dirt: 1 })
  const movements = bot.pathfinder.movements
  const start = new Move(0, 64, 0, 1, 0)
  const waterEdit = next => next.toPlace.some(edit => !edit.useOne && edit.x + edit.dx === 1 && edit.y + edit.dy === 63 && edit.z + edit.dz === 0)
  assert.equal(movements.getNeighbors(start).some(waterEdit), false, 'normal route does not plan a forbidden scaffold into water')
  movements.allowWaterScaffold = true
  assert.equal(movements.getNeighbors(start).some(waterEdit), true, 'water scaffold remains available when explicitly allowed')
}

function testPowderSnowPassageNeedsDigging () {
  const { goals } = pathfinderFork()
  const target = new Vec3(1, 64, 0)
  const { bot } = searchBot(new Map([['1,64,0', 'powder_snow']]), new Vec3(0.5, 64, 0.5))
  const movements = bot.pathfinder.movements
  const goal = new goals.GoalBlock(target.x, target.y, target.z)
  const search = () => bot.pathfinder.getPathFromTo(movements, bot.entity.position, goal,
    { tickTimeout: 1000, searchRadius: 6 }).next().value.result
  const route = search()
  assert.equal(route.status, 'success')
  assert.deepEqual(route.path[0].toBreak, [target])
  movements.canDig = false
  assert.equal(search().status, 'noPath')
}

// An exhausted search reports whether the cost cap dropped any neighbor: only an uncapped exhaustion
// shows that the loaded terrain holds no route.
function testCostCappedExhaustion () {
  const { Movements, goals } = pathfinderFork()
  const AStar = pathfinderFork('./lib/astar')
  const Move = pathfinderFork('./lib/move')
  const { bot } = searchBot(detourWorld(), new Vec3(0.5, 64, 0.5))
  const movements = Object.assign(new Movements(bot), { allowParkour: false, canDig: false })
  const search = (goal, radius) => new AStar(new Move(0, 64, 0, 0, 0), movements, goal, 2000, 1000, radius).compute()
  const enclosed = new goals.GoalBlock(3, 64, 0) // inside the wall, unreachable without digging
  assert.deepEqual([search(enclosed, -1).status, search(enclosed, -1).costCapped], ['noPath', false])
  assert.deepEqual([search(enclosed, 4).status, search(enclosed, 4).costCapped], ['noPath', true])
  assert.equal(search(new goals.GoalBlock(6, 64, 0), -1).costCapped, false)
}

// A timed-out route walks only its edit-free prefix when that prefix ends
// closer to the goal than the search start; the next generation searches from
// there before any edit. A prefix that gets no closer keeps the whole route.
function testBudgetOutWalksBeforeItsFirstEdit () {
  const { goals } = pathfinderFork()
  const Move = pathfinderFork('./lib/move')
  for (const closer of [true, false]) {
    const { bot, digs, updates, generations } = searchBot(new Map(), new Vec3(0.5, 64, 0.5))
    const walk = closer ? new Move(1, 64, 0, 0, 1) : new Move(0, 64, -1, 0, 1)
    const edit = new Move(closer ? 2 : 1, 64, closer ? 0 : -1, 0, 1, [new Vec3(closer ? 2 : 1, 64, closer ? 0 : -1)])
    const context = { preferNoDig: false, startNode: { h: 3 }, openHeap: { peek: () => ({ requiresDig: false }) } }
    let searches = 0
    bot.pathfinder.getPathFromTo = function * () {
      searches++
      yield { result: { status: 'timeout', path: [walk, edit], time: 10, visitedNodes: 1 }, astarContext: context }
    }
    bot.pathfinder.setGoal(new goals.GoalBlock(3, 64, 0))
    tickWithClock(bot, 1)
    assert.equal(updates.at(-1).status, 'timeout')
    assert.equal(updates.at(-1).withheldNodes, closer ? 1 : 0)
    assert.equal(updates.at(-1).edits, closer ? 0 : 1)
    if (closer) {
      bot.entity.position = new Vec3(1.5, 64, 0.5)
      tickWithClock(bot, 2)
      assert.deepEqual(digs, [], 'nothing was dug before searching again')
      assert.equal(searches, 2, 'the walked prefix started the next generation')
      assert.deepEqual(generations.filter(event => event.event === 'discarded').map(event => event.reason), ['timeout_path_complete'])
    }
    bot.pathfinder.setGoal(null)
  }
}

async function main () {
  testWaterExitPredictionHoldsJump()
  testTrimKeepsMoveBeforeEditNode()
  testFullStopDoesNotRecenterOverAir()
  testLookAtBlockReachIsMeasuredFromTheEyes()
  testRoutesDoNotDive()
  testDiagonalNeedsBothSides()
  testSearchPrefersWalkingDetour()
  testBudgetOutPrefersTheSoonerArrival()
  testEnclosedInteractionGoal()
  testLookAtBlockSeesThroughPlannedBreaks()
  testHeadBlockedGoalCellNeedsEditing()
  testGoalRecheckedBeforeNextRouteEdit()
  testPillarSearchDoesNotExhaustTheGround()
  const { goals } = pathfinderFork()
  await testBudgetOutCanEnterASolidGoalRegion(new goals.GoalNear(0, 60, 0, 1))
  await testBudgetOutCanEnterASolidGoalRegion(new goals.GoalFollow({ position: new Vec3(0.5, 60.5, 0.5) }, 1))
  testRouteBrakesWhenItsNextStepCannotRun()
  testPartialRouteWaitsForTheSettledDetour()
  testDynamicPartialWalksWithoutEditing()
  testExtendedSearchMovesAndYieldsToThreats()
  testEnclosedInteractionContinuesEmptySearch()
  testBudgetOutWalksBeforeItsFirstEdit()
  testDeepWaterDropWaitsForASettledRoute()
  await testBudgetOutExecutesEdits()
  await testBudgetOutAfterWalking()
  await testBudgetOutWithoutProgress()
  await testBudgetOutAfterBobbingInPlace()
  testLiquidDropLimitAppliesToBothDirections()
  testStaleResultsAreDiscarded()
  testGenerationsEndOnChangeAndUnconfirmedScaffold()
  await testScaffoldDigClearsItsTarget()
  testWaterScaffoldMatchesRoutePolicy()
  testPowderSnowPassageNeedsDigging()
  testCostCappedExhaustion()
  await testLongSearchCountsTrimmedNodes()
  await testGotoContract()
  await testProtectedAreasForbidRouteEdits()
  await testDeathEndsRouteDig()
}

main().then(() => console.log('pathfinder fork tests passed')).catch(error => { console.error(error); process.exit(1) })
