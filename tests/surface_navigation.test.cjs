'use strict'
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtemp, mkdir, readFile, writeFile, symlink, rm } = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { pathToFileURL } = require('node:url')
const { createRequire } = require('node:module')
const { moduleRoot, pathfinderFork } = require('./dependency_root.cjs')
const repo = path.resolve(__dirname, '..')
const deps = moduleRoot()
const req = createRequire(path.join(deps, 'package.json'))
const registry = req('prismarine-registry')('1.21.1')
const Block = req('prismarine-block')(registry)
const Vec3 = req('vec3').Vec3
const { goals } = pathfinderFork()
const key = (x, y, z) => `${x},${y},${z}`

async function write(root, file, content) {
  const target = path.join(root, file)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, content)
}

async function setup(root) {
  await write(root, 'package.json', '{"type":"module"}')
  await symlink(deps, path.join(root, 'node_modules'))
  await write(root, 'settings.js', 'export default { navigation_stall_timeout_ms: 500, navigation_check_interval_ms: 50 };')
  for (const name of ['skills', 'block_placement', 'block_interaction', 'operation_context', 'navigation_policy', 'navigation_progress', 'crafting_sync']) {
    await write(root, `src/agent/library/${name}.js`, await readFile(path.join(repo, `src/agent/library/${name}.js`)))
  }
  require('node:fs').cpSync(path.join(repo, 'src/vendor'), path.join(root, 'src/vendor'), { recursive: true })
  await write(root, 'src/utils/mcdata.js', 'export const getBlockId = () => 1;')
  await write(root, 'src/agent/library/world.js', 'export function getNearestBlocksWhere(bot, predicate) { return [...bot.blocks.values()].filter(predicate); }')
}

function makeBot() {
  const bot = new EventEmitter()
  bot.registry = registry
  bot.output = ''
  bot.interrupt_code = false
  bot.game = { dimension: 'overworld', minY: -16, height: 48 }
  bot.entity = { position: new Vec3(0.5, 1, 0.5), height: 1.8, onGround: false }
  bot.blocks = new Map()
  bot.put = (x, y, z, name) => {
    const block = Block.fromStateId(registry.blocksByName[name].defaultState, 0)
    block.position = new Vec3(x, y, z)
    bot.blocks.set(key(x, y, z), block)
    return block
  }
  bot.blockAt = position => {
    const x = Math.floor(position.x), y = Math.floor(position.y), z = Math.floor(position.z)
    if (bot.unknown?.has(key(x, y, z))) return null
    return bot.blocks.get(key(x, y, z)) ?? bot.put(x, y, z, y < 12 ? 'air' : 'air')
  }
  bot.dig = async block => { bot.put(block.position.x, block.position.y, block.position.z, 'air') }
  bot.modes = { isOn: () => false }
  bot.pathfinder = {
    movements: null,
    setMovements(movements) { this.movements = movements },
    async goto(goal) {
      bot.lastGoal = goal
      assert.equal(this.movements.canDig, false)
      assert.equal(this.movements.canPlaceOn, false)
      assert.equal(this.movements.allow1by1towers, false)
      assert.equal(this.movements.canOpenDoors, false)
      if (bot.failNavigation) throw Object.assign(new Error('fixture path failure'), { name: bot.failNavigation })
      if (bot.leavePosition) return
      const selected = goal.goals.find(candidate => bot.reachable?.has(key(candidate.x, candidate.y, candidate.z))) ?? goal.goals[0]
      bot.entity.position = new Vec3(selected.x + 0.5, selected.y, selected.z + 0.5)
      bot.entity.onGround = true
    },
    stop() {},
  }
  bot.fillSurface = (minX = -10, maxX = 10, minZ = -10, maxZ = 10) => {
    for (let x = minX; x <= maxX; x++) for (let z = minZ; z <= maxZ; z++) bot.put(x, 12, z, 'stone')
  }
  return bot
}

async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-surface-navigation-'))
  try {
    await setup(root)
    const { goToSurface } = await import(pathToFileURL(path.join(root, 'src/agent/library/skills.js')))
    const { runOwnedOperation } = await import(pathToFileURL(path.join(root, 'src/agent/library/operation_context.js')))
    const runSurface = bot => {
      const operation = { bot, nativeNavigationNoEdits: true, signal: new AbortController().signal,
        root: { id: null, activeChild: null, closed: false, phase: 'main' }, pending: new Set(), accepting: true,
        calls: [], facts: [], uncertain: [], diagnostics: [], sequence: 0, waitSequence: 0 }
      bot.operation = operation
      return runOwnedOperation(operation, () => goToSurface(bot))
    }

    let bot = makeBot()
    bot.fillSurface()
    bot.failNavigation = 'Timeout'
    assert.equal(await runSurface(bot), false, 'path failure does not become a surface success')
    const surfaceFailure = bot.operation.calls.find(call => call.skill === 'skills.goToSurface').result
    assert.equal(surfaceFailure.code, 'search_limit', 'surface navigation preserves the search failure')
    assert.equal(surfaceFailure.navigation.code, 'search_limit')

    // A nearby ridge must not turn an exposed lowland surface into an underground
    // ascent. The bot should keep the ordinary, no-edit path to its local surface.
    bot = makeBot()
    bot.fillSurface()
    for (let x = 5; x <= 7; x++) for (let z = -1; z <= 1; z++) bot.put(x, 40, z, 'stone')
    bot.entity.position = new Vec3(0.5, 13, 0.5)
    bot.entity.onGround = true
    assert.equal(await runSurface(bot), true, `lowland surface is reached without ascent: ${bot.output}`)
    assert.equal(bot.lastGoal.constructor.name, 'GoalCompositeAny', 'a distant high candidate does not select segmented ascent')
    assert.equal(bot.pathfinder.movements.canDig, false, 'surface navigation retains its normal no-edit policy')

    // A high ridge over the overworld surface band is ordinary surface navigation,
    // even when the current column itself has no candidate near the bot's height.
    bot = makeBot()
    bot.fillSurface()
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) bot.put(x, 144, z, 'stone')
    bot.game.height = 240
    bot.entity.position = new Vec3(0.5, 70, 0.5)
    bot.entity.onGround = true
    assert.equal(await runSurface(bot), true, `surface-band position does not enter segmented ascent: ${bot.output}`)
    assert.equal(bot.lastGoal.constructor.name, 'GoalCompositeAny')

    bot = makeBot()
    bot.fillSurface()
    for (let x = -10; x <= 10; x++) for (let z = -10; z <= 10; z++) bot.put(x, 64, z, 'stone')
    bot.game.height = 104
    bot.entity.position = new Vec3(0.5, 8, 0.5)
    bot.entity.onGround = true
    bot.put(0, 9, 0, 'stone')
    bot.inventory = { items: () => [] }
    let ascentSteps = 0
    bot.pathfinder.goto = async goal => {
      assert.equal(goal.constructor.name, 'GoalY')
      assert.equal(bot.pathfinder.movements.canDig, true, 'underground ascent may dig')
      assert.equal(bot.pathfinder.movements.allow1by1towers, true, 'underground ascent may place scaffold')
      bot.put(0, goal.y + 1, 0, 'air')
      bot.put(0, goal.y - 1, 0, 'dirt')
      bot.entity.position = new Vec3(0.5, goal.y, 0.5)
      ascentSteps++
      if (ascentSteps === 1) throw Object.assign(new Error('segment made progress before timing out'),
        { name: 'Timeout' })
    }
    assert.equal(await runSurface(bot), true, `underground ascent reaches confirmed surface: ${bot.output}`)
    assert.equal(bot.entity.position.y, 65)
    assert.equal(ascentSteps, 4, 'an upward-progressing timed-out segment is continued')

    bot = makeBot()
    bot.fillSurface()
    bot.game.minY = -64
    bot.game.height = 96
    bot.entity.position = new Vec3(0.5, -40, 0.5)
    bot.entity.onGround = true
    bot.put(0, -36, 0, 'stone')
    bot.inventory = { items: () => [] }
    bot.pathfinder.goto = async () => { throw Object.assign(new Error('stalled'), { name: 'NavigationStallTimeoutError' }) }
    assert.equal(await runSurface(bot), false)
    assert.equal(bot.operation.calls.find(call => call.skill === 'skills.goToSurface').result.code, 'no_progress', bot.output)

    bot = makeBot()
    bot.fillSurface()
    bot.game.minY = -64
    bot.game.height = 96
    bot.entity.position = new Vec3(0.5, -40, 0.5)
    bot.entity.onGround = true
    bot.put(0, -36, 0, 'stone')
    bot.inventory = { items: () => [] }
    bot.pathfinder.goto = async () => { throw new Error('fixture dig failed') }
    assert.equal(await runSurface(bot), false)
    assert.equal(bot.operation.calls.find(call => call.skill === 'skills.goToSurface').result.code, 'runtime_error', bot.output)

    bot = makeBot()
    bot.fillSurface()
    bot.leavePosition = true
    assert.equal(await runSurface(bot), false, 'a settled path without actual arrival is not success')
    assert.match(bot.output, /Surface navigation ended without confirmed arrival.*Diagnostic:/)
    assert.match(bot.output, /"sameColumn":true/)
    assert.match(bot.output, /"onGround":false/)

    bot = makeBot()
    bot.fillSurface()
    const center = bot.entity.position
    bot.unknown = new Set([key(0, 31, 0)])
    assert.equal(await runSurface(bot), true, `unknown space in one column falls back to a loaded neighbor: ${bot.output} at ${bot.entity.position}`)
    assert.notDeepEqual([Math.floor(bot.entity.position.x), Math.floor(bot.entity.position.z)], [Math.floor(center.x), Math.floor(center.z)])

    bot = makeBot()
    bot.fillSurface()
    bot.put(0, 13, 0, 'water')
    bot.put(1, 13, 0, 'oak_leaves')
    bot.put(2, 13, 0, 'stone')
    bot.put(2, 14, 0, 'stone')
    bot.reachable = new Set([key(0, 13, 0), key(1, 13, 0), key(2, 13, 0)])
    assert.equal(await runSurface(bot), true)
    assert.equal(bot.lastGoal.goals.some(candidate => candidate.x === 2 && candidate.y === 13 && candidate.z === 0), false, 'a roof removes cave-floor candidates below it')
    assert.notDeepEqual([Math.floor(bot.entity.position.x), bot.entity.position.y, Math.floor(bot.entity.position.z)], [0, 13, 0], 'liquid standing space is rejected')
    assert.notDeepEqual([Math.floor(bot.entity.position.x), bot.entity.position.y, Math.floor(bot.entity.position.z)], [1, 13, 0], 'leaf canopy is rejected as a support surface')
    assert.notDeepEqual([Math.floor(bot.entity.position.x), bot.entity.position.y, Math.floor(bot.entity.position.z)], [2, 13, 0], 'blocked head space is rejected')

    bot = makeBot()
    bot.fillSurface()
    bot.put(0, 13, 0, 'cobweb')
    bot.put(1, 13, 0, 'sweet_berry_bush')
    bot.reachable = new Set([key(0, 13, 0), key(1, 13, 0)])
    assert.equal(await runSurface(bot), true)
    assert.notDeepEqual([Math.floor(bot.entity.position.x), bot.entity.position.y, Math.floor(bot.entity.position.z)], [0, 13, 0], 'a collision-free avoided block is not standing space')
    assert.notDeepEqual([Math.floor(bot.entity.position.x), bot.entity.position.y, Math.floor(bot.entity.position.z)], [1, 13, 0], 'unsafe vegetation is not standing space')

    // In water, a search that settles without a complete path fails at once instead of
    // following a partial path toward an unreachable surface (qa chest-search, 2026-11-21).
    bot = makeBot()
    bot.fillSurface()
    bot.entity.isInWater = true
    let previewSteps = 0
    let swimming = false
    bot.entity.onGround = false
    bot.setControlState = (control, state) => { if (control === 'jump') swimming = state }
    bot.pathfinder.getPathFromTo = function * () {
      previewSteps++
      assert.equal(swimming, true, 'the swim-up input is held while the water search runs')
      yield { result: { status: 'partial', path: [] } }
      yield { result: { status: 'noPath', path: [] } }
    }
    bot.pathfinder.goto = async () => { throw new Error('navigation must not start without a complete path') }
    assert.equal(await runSurface(bot), false)
    assert.equal(previewSteps, 1)
    assert.equal(swimming, false, 'the swim-up input is released when the search settles')
    assert.match(bot.output, /No complete path from the water.*search noPath/, bot.output)

    bot = makeBot()
    bot.fillSurface()
    bot.entity.isInWater = true
    bot.pathfinder.getPathFromTo = function * () { yield { result: { status: 'success', path: [] } } }
    assert.equal(await runSurface(bot), true, 'a complete path from the water is followed')

    // On a ledge above a ravine floor, the floor far below is not chosen as the surface.
    bot = makeBot()
    bot.fillSurface()
    for (let x = 0; x <= 3; x++) for (let z = -1; z <= 1; z++) bot.put(x, 29, z, 'stone')
    bot.entity.position = new Vec3(0.5, 30, 0.5)
    assert.equal(await runSurface(bot), true)
    assert.equal(bot.lastGoal.goals.some(candidate => candidate.y < 27), false, 'ravine-floor candidates far below are excluded')
    assert.equal(bot.entity.position.y, 30, 'the bot stays on the ledge surface')

    bot = makeBot()
    bot.fillSurface()
    bot.interrupt_code = true
    await assert.rejects(goToSurface(bot), /Action cancelled/, 'an already cancelled action follows the existing cancellation contract')

    bot = makeBot()
    bot.game.height = 0
    assert.equal(await runSurface(bot), false, 'missing dimension bounds are reported as a finite search failure')

    bot = makeBot()
    bot.fillSurface()
    bot.reachable = new Set([key(1, 13, 0)])
    assert.equal(await runSurface(bot), true, 'composite goals may choose a reachable neighboring surface')
    assert.equal(bot.lastGoal.constructor.name, 'GoalCompositeAny')
    assert.equal(bot.entity.position.x, 1.5)

    bot = makeBot()
    bot.fillSurface(8, 10, -1, 1)
    bot.reachable = new Set([key(8, 13, 0)])
    assert.equal(await runSurface(bot), true, 'a loaded surface beyond six blocks remains discoverable')
    assert.equal(bot.entity.position.x, 8.5)

    bot = makeBot()
    bot.fillSurface()
    for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) {
      for (let y = 13; y <= 17; y++) bot.put(x, y, z, 'stone')
    }
    for (let y = 13; y <= 17; y++) bot.put(0, y, 0, 'air')
    bot.reachable = new Set([key(1, 18, 0)])
    assert.equal(await runSurface(bot), true, 'an open vertical shaft does not make its low floor the surface')
    assert.equal(bot.lastGoal.goals.some(candidate => candidate.x === 0 && candidate.y === 13 && candidate.z === 0), false)
    assert.equal(bot.entity.position.y, 18)

    bot = makeBot()
    bot.fillSurface()
    for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) {
      if (Math.abs(x) <= 3 && Math.abs(z) <= 3) bot.put(x, 12, z, 'grass_block')
      else for (let y = 13; y <= 17; y++) bot.put(x, y, z, 'stone')
    }
    bot.reachable = new Set([key(1, 13, 0)])
    assert.equal(await runSurface(bot), true, 'connected lower ground remains a surface beside a nearby high roof')
    assert.equal(bot.lastGoal.goals.some(candidate => candidate.x === 1 && candidate.y === 13 && candidate.z === 0), true,
      'connected low candidates are not discarded based on nearby maximum height')

    bot = makeBot()
    bot.fillSurface()
    for (let x = -16; x <= 16; x++) for (let z = -16; z <= 16; z++) {
      for (let y = -16; y <= 12; y++) bot.put(x, y, z, 'air')
    }
    assert.equal(await runSurface(bot), false, 'no local loaded surface is not reported as impossible or successful')

    console.log('surface navigation focused fixture passed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
