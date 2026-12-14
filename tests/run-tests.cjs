'use strict'

const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { closeSync, mkdtempSync, openSync, readFileSync, rmSync } = require('node:fs')
const { mkdtemp, mkdir, readFile, rm, symlink, writeFile } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { withAcceleratedClock } = require('./accelerated_clock.cjs')
const { moduleRoot } = require('./dependency_root.cjs')

const repo = path.resolve(__dirname, '..')
const node = process.execPath
const FIXTURE_CONCURRENCY = 6

function runFixture(executable, script, args = [], label = path.basename(script)) {
  const captureDir = mkdtempSync(path.join(os.tmpdir(), 'mindcraft-fixture-output-'))
  const capturePath = path.join(captureDir, 'combined.log')
  let captureFd
  try {
    captureFd = openSync(capturePath, 'w')
    try {
      execFileSync(executable, [script, ...args], { stdio: ['inherit', captureFd, captureFd] })
      process.stdout.write(`[ok] ${label}\n`)
    } catch (error) {
      const status = error.signal ? `signal ${error.signal}` : `exit ${error.status ?? 'unknown'}`
      process.stderr.write(`\n[failed] ${label} (${status})\n`)
      const output = readFileSync(capturePath)
      if (output.length > 0) {
        process.stderr.write(output)
        if (output.at(-1) !== 0x0a) process.stderr.write('\n')
      }
      process.stderr.write(`[end failed fixture: ${label}]\n`)
      throw new Error(`Fixture ${label} failed (${status})`, { cause: error })
    }
  } finally {
    if (captureFd !== undefined) closeSync(captureFd)
    rmSync(captureDir, { recursive: true, force: true })
  }
}

async function runFixtureAsync(executable, script, args = [], label = path.basename(script)) {
  const captureDir = mkdtempSync(path.join(os.tmpdir(), 'mindcraft-fixture-output-'))
  const capturePath = path.join(captureDir, 'combined.log')
  let captureFd
  try {
    captureFd = openSync(capturePath, 'w')
    const child = spawn(executable, [script, ...args], { stdio: ['inherit', captureFd, captureFd] })
    const outcome = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    if (outcome.code === 0 && !outcome.signal) {
      process.stdout.write(`[ok] ${label}\n`)
      return
    }
    const status = outcome.signal ? `signal ${outcome.signal}` : `exit ${outcome.code ?? 'unknown'}`
    process.stderr.write(`\n[failed] ${label} (${status})\n`)
    const output = readFileSync(capturePath)
    if (output.length > 0) {
      process.stderr.write(output)
      if (output.at(-1) !== 0x0a) process.stderr.write('\n')
    }
    process.stderr.write(`[end failed fixture: ${label}]\n`)
    throw new Error(`Fixture ${label} failed (${status})`)
  } finally {
    if (captureFd !== undefined) closeSync(captureFd)
    rmSync(captureDir, { recursive: true, force: true })
  }
}

async function runFixturesInParallel(fixtures) {
  const errors = []
  let nextFixture = 0
  const worker = async () => {
    while (nextFixture < fixtures.length && errors.length === 0) {
      const fixture = fixtures[nextFixture++]
      try {
        const script = typeof fixture === 'string' ? fixture : fixture.script
        const args = typeof fixture === 'string' ? [] : fixture.args
        await runFixtureAsync(node, path.join(__dirname, script), args, fixture.label)
      } catch (error) {
        errors.push(error)
      }
    }
  }
  await Promise.all(Array.from(
    { length: Math.min(FIXTURE_CONCURRENCY, fixtures.length) },
    () => worker()
  ))
  if (errors.length > 0) throw new AggregateError(errors, 'Parallel Mindcraft fixtures failed')
}

async function write(root, relative, content) {
  const target = path.join(root, relative)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, content)
}

// These fixtures model sight through their world.js stub, not block shapes or a
// world raycast. Keep the real resolver, and let an interaction goal count the
// stub pathfinder's resolved goto as arrival, as its GoalLookAtBlock stub does.
// block_interaction.test.cjs covers the goal against real shapes.
async function writeStubbedSightBlockInteraction(root) {
  await write(root, 'src/agent/library/block_interaction_impl.js', await readFile(path.join(repo, 'src/agent/library/block_interaction.js')))
  await write(root, 'src/agent/library/block_interaction.js', `export * from './block_interaction_impl.js';
import pf from '../../vendor/mineflayer-pathfinder/index.js';
export function makeBlockInteractionGoal(bot, position, options = {}) { return new pf.goals.GoalLookAtBlock(position, bot.world, options); }
`)
}

async function setupFarmFixture(root) {
  await write(root, 'package.json', '{"type":"module"}')
  await write(root, 'settings.js', 'export default { block_place_delay: 0 };')
  await write(root, 'src/agent/library/skills.js', await readFile(path.join(repo, 'src/agent/library/skills.js')))
  await writeStubbedSightBlockInteraction(root)
  await write(root, 'src/agent/library/block_placement.js', await readFile(path.join(repo, 'src/agent/library/block_placement.js')))
  await write(root, 'src/agent/library/operation_context.js', await readFile(path.join(repo, 'src/agent/library/operation_context.js')))
  await write(root, 'src/agent/library/navigation_policy.js', await readFile(path.join(repo, 'src/agent/library/navigation_policy.js')))
  await write(root, 'src/agent/library/navigation_progress.js', await readFile(path.join(repo, 'src/agent/library/navigation_progress.js')))
  await write(root, 'src/agent/library/mining_sync.js', await readFile(path.join(repo, 'src/agent/library/mining_sync.js')))
  await write(root, 'src/agent/library/crafting_sync.js', await readFile(path.join(repo, 'src/agent/library/crafting_sync.js')))
  await write(root, 'src/agent/library/index.js', await readFile(path.join(repo, 'src/agent/library/index.js')))
  await write(root, 'src/agent/library/skill_library.js', await readFile(path.join(repo, 'src/agent/library/skill_library.js')))
  await write(root, 'src/agent/library/native_sdk.js', await readFile(path.join(repo, 'src/agent/library/native_sdk.js')))
  await write(root, 'src/agent/library/sdk_capabilities.js', await readFile(path.join(repo, 'src/agent/library/sdk_capabilities.js')))
  await write(root, 'src/agent/settings.js', 'export default {};')
  await write(root, 'src/agent/modes.js', await readFile(path.join(repo, 'src/agent/modes.js')))
  await write(root, 'src/agent/conversation.js', 'export default {};')
  await write(root, 'src/utils/mcdata.js', 'export function mustCollectManually(name) { return name === "wheat"; } export function getBlockId() { return 1; }')
  await write(root, 'src/utils/math.js', 'export function cosineSimilarity() { return 0; }')
  await write(root, 'src/utils/text.js', 'export function wordOverlapScore() { return 0; }')
  await write(root, 'src/agent/library/world.js', `
export function getNearestBlocks(bot, types, distance) {
  const scenario = globalThis.farmScenario;
  const soil = scenario.plot || [...scenario.farmland, ...scenario.crops.map(crop => ({ name: 'farmland', position: crop.position.offset(0, -1, 0) }))];
  return Array.isArray(types) ? scenario.crops : types === 'farmland' ? soil.filter(block => Math.hypot(block.position.x, block.position.y, block.position.z) <= distance) : [];
}
export function getNearestBlocksWhere(bot, predicate) {
  return (globalThis.farmScenario.collectBlocks || []).filter(predicate);
}
export function getNearestBlock(bot, type, distance) {
  const scenario = globalThis.farmScenario;
  if (type === 'chest') { scenario.nearestChestLookups = (scenario.nearestChestLookups || 0) + 1; return scenario.nearestChest; }
  const soil = getNearestBlocks(bot, type, distance);
  return soil.sort((a, b) => Math.hypot(a.position.x, a.position.y, a.position.z) - Math.hypot(b.position.x, b.position.y, b.position.z))[0] || null;
}
export function getInventoryCounts() { return {}; }
export function getNearestFreeSpace() { return { x: 0, y: 0, z: 0 }; }
export function getPosition(bot) { return bot.entity.position; }
export function shouldPlaceTorch() { return false; }
`)
  await write(root, 'node_modules/vec3/package.json', '{"type":"module","exports":"./index.js"}')
  await write(root, 'node_modules/vec3/index.js', `
export default function Vec3(x, y, z) {
  return { x, y, z, plus(v) { return Vec3(x + v.x, y + v.y, z + v.z); }, offset(dx, dy, dz) { return Vec3(x + dx, y + dy, z + dz); }, toString() { return '(' + x + ', ' + y + ', ' + z + ')'; } };
}
`)
  await write(root, 'src/vendor/mineflayer-pathfinder/package.json', '{"type":"module","exports":"./index.js"}')
  await write(root, 'src/vendor/mineflayer-pathfinder/index.js', `export default {
    goals: { GoalNear: class { constructor(x,y,z,range) { Object.assign(this,{x,y,z,range}) }
      heuristic(p) { return Math.max(Math.abs(p.x-this.x),Math.abs(p.y-this.y),Math.abs(p.z-this.z))-this.range }
      isEnd(p) { return (p.x-this.x)**2+(p.y-this.y)**2+(p.z-this.z)**2 <= this.range**2 }
    }, GoalCompositeAny: class { constructor(goals) { this.goals = goals }
      heuristic(p) { return Math.min(...this.goals.map(goal => goal.heuristic(p))) }
      isEnd(p, route) { return this.goals.some(goal => goal.isEnd(p, route)) }
    }, GoalFollow: class { constructor(entity, range) { (globalThis.farmScenario.followRanges ??= []).push(range); (globalThis.farmScenario.followYs ??= []).push(entity.position.y); Object.assign(this,{entity,rangeSq:range*range}); if (globalThis.farmScenario.scaffolds || globalThis.farmScenario.routableFollow) this.heuristic = p => Math.max(Math.abs(p.x-entity.position.x),Math.abs(p.y-entity.position.y),Math.abs(p.z-entity.position.z)) } }, GoalLookAtBlock: class { constructor(position, world) { Object.assign(this,{position,world}) }
      heuristic(p) { return Math.max(Math.abs(p.x-this.position.x),Math.abs(p.y-this.position.y),Math.abs(p.z-this.position.z)) }
      isEnd(p) { return Math.hypot(p.x-this.position.x,p.y-this.position.y,p.z-this.position.z) <= 4.5 }
    } }, Movements: class { constructor() { this.blocksCantBreak=new Set(); this.maxDropDown=4; if (globalThis.farmScenario?.scaffolds) this.scafoldingBlocks=[...globalThis.farmScenario.scaffolds] }
      static isWaterFilled(block) { return block?.name === 'water' }
      safeToBreak() { return true }
    }
  };`)
}

async function setupNavigationFixture(root) {
  await write(root, 'package.json', '{"type":"module"}')
  // Combat strikes keep mineflayer-pvp's attack timing.
  await mkdir(path.join(root, 'node_modules'), { recursive: true })
  await symlink(path.join(moduleRoot(), 'mineflayer-pvp'), path.join(root, 'node_modules/mineflayer-pvp'))
  await write(root, 'settings.js', 'export default { block_place_delay: 0 };')
  await write(root, 'src/agent/library/skills.js', await readFile(path.join(repo, 'src/agent/library/skills.js')))
  await writeStubbedSightBlockInteraction(root)
  await write(root, 'src/agent/library/block_placement.js', await readFile(path.join(repo, 'src/agent/library/block_placement.js')))
  await write(root, 'src/agent/library/operation_context.js', await readFile(path.join(repo, 'src/agent/library/operation_context.js')))
  await write(root, 'src/agent/library/navigation_policy.js', await readFile(path.join(repo, 'src/agent/library/navigation_policy.js')))
  await write(root, 'src/agent/library/navigation_progress.js', await readFile(path.join(repo, 'src/agent/library/navigation_progress.js')))
  await write(root, 'src/agent/library/operation_context.js', await readFile(path.join(repo, 'src/agent/library/operation_context.js')))
  await write(root, 'src/agent/library/crafting_sync.js', await readFile(path.join(repo, 'src/agent/library/crafting_sync.js')))
  await write(root, 'src/agent/library/native_sdk.js', await readFile(path.join(repo, 'src/agent/library/native_sdk.js')))
  await write(root, 'src/agent/library/item_handoff.js', await readFile(path.join(repo, 'src/agent/library/item_handoff.js')))
  await write(root, 'src/utils/mcdata.js', 'export function mustCollectManually(name) { return name === "wheat"; } export function isHostile(entity) { return entity?.type === "hostile"; } export function getBlockId() { return 1; } export function getEntityId(name) { return name === "not_an_entity" ? null : 1; } export function getItemId(name) { return globalThis.craftItemIds?.[name] ?? ({ oak_log: 1, oak_planks: 36, crafting_table: 300, wooden_pickaxe: 820, stone_pickaxe: 825, stick: 848 })[name] ?? null; } export function getItemCraftingRecipes(name) { return globalThis.craftRecipesFixture?.[name] ?? (name === "oak_planks" || name === "stone_pickaxe" ? [[{}, { craftedCount: 1, requiresTable: false }]] : []); } export function isLoopingItem() { return false; } export function ingredientsFromPrismarineRecipe(recipe) { return recipe.requiredItems || {}; } export function calculateLimitingResource(available, required) { let num = Infinity, limitingResource = null; for (const [name, count] of Object.entries(required)) { const fit = Math.floor((available[name] ?? 0) / count); if (fit < num) { num = fit; limitingResource = name; } } return { num, limitingResource }; }')
  await write(root, 'src/agent/library/world.js', `
export function getNearestBlock(bot) { return bot.navigation.block || null; }
export function inspectBlockAt(bot, x, y, z) {
  bot.navigation.inspectCount = (bot.navigation.inspectCount || 0) + 1;
  const block = bot.blockAt({ x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) });
  const interaction = bot.navigation.interaction || { status: 'ready', aim: { x, y, z }, face: { x: 0, y: 1, z: 0 }, distance: 1 };
  return { loaded: block != null, position: { x, y, z }, name: block?.name ?? null,
    interaction: { status: interaction.status, aim: interaction.aim ?? null, face: interaction.face ?? null,
      distance: interaction.distance ?? null, reason: interaction.reason ?? null } };
}
export function getNearestBlocksWhere(bot, predicate) { return (bot.navigation.blocks || []).filter(predicate); }
export function getNearestBlocks(bot, types) { return (bot.navigation.blocks || []).filter(block => types.includes(block.name)); }
export function getNearestEntityWhere(bot, predicate) { return (bot.navigation.entities || []).find(predicate) || null; }
export function isSleepableNight(bot) { return bot.time?.timeOfDay >= 12541 && bot.time?.timeOfDay <= 23458; }
export function isEntityType(name) { return name === 'cow'; }
export function shouldPlaceTorch() { return false; }
export function getNearbyEntities(bot) { return bot.navigation.entities || []; }
export function isRangedThreat(enemy) { return enemy?.name === 'skeleton'; }
export function getPosition(bot) { return bot.entity.position; }
export function getInventoryCounts(bot) { return bot.navigation.inventory || {}; }
export function getNearestFreeSpace(bot) { return bot.navigation.freeSpace || { x: 0, y: 0, z: 0 }; }
`)
  await write(root, 'node_modules/vec3/package.json', '{"type":"module","exports":"./index.js"}')
  await write(root, 'node_modules/vec3/index.js', 'export default function Vec3(x, y, z) { return { x, y, z, floored() { return Vec3(Math.floor(x), Math.floor(y), Math.floor(z)); }, plus(v) { return Vec3(x + v.x, y + v.y, z + v.z); }, offset(dx, dy, dz) { return Vec3(x + dx, y + dy, z + dz); }, distanceTo(v) { return Math.hypot(x - v.x, y - v.y, z - v.z); }, equals(v) { return x === v.x && y === v.y && z === v.z; }, toString() { return `(${x}, ${y}, ${z})`; } }; }')
  await write(root, 'src/vendor/mineflayer-pathfinder/package.json', '{"type":"module","exports":"./index.js"}')
  await write(root, 'src/vendor/mineflayer-pathfinder/index.js', `
class GoalNear {
  constructor(x, y, z, range) { this.x = Math.floor(x); this.y = Math.floor(y); this.z = Math.floor(z); this.rangeSq = range * range; }
  heuristic(node) { const dx = this.x - node.x; const dy = this.y - node.y; const dz = this.z - node.z; return Math.hypot(dx, dz) + Math.abs(dy); }
}
class GoalNearXZ {
  constructor(x, z, range) { this.x = Math.floor(x); this.z = Math.floor(z); this.rangeSq = range * range; }
  heuristic(node) { return Math.hypot(this.x - node.x, this.z - node.z); }
}
class GoalFollow {
  constructor(entity, range) { this.entity = entity; this.x = Math.floor(entity.position.x); this.y = Math.floor(entity.position.y); this.z = Math.floor(entity.position.z); this.rangeSq = range * range; }
  heuristic(node) { const dx = this.x - node.x; const dy = this.y - node.y; const dz = this.z - node.z; return Math.hypot(dx, dz) + Math.abs(dy); }
}
class GoalInvert {
  constructor(goal) { this.goal = goal; }
  heuristic(node) { return -this.goal.heuristic(node); }
}
class GoalCompositeAll {
  constructor(goals) { this.goals = goals; }
  heuristic(node) { return Math.max(...this.goals.map(goal => goal.heuristic(node))); }
}
class GoalCompositeAny {
  constructor(goals) { this.goals = goals; }
  heuristic(node) { return Math.min(...this.goals.map(goal => goal.heuristic(node))); }
  isEnd(node, route) { return this.goals.some(goal => goal.isEnd(node, route)); }
}
class GoalLookAtBlock { constructor(position, world, options) { this.position = position; this.world = world; this.options = options; } heuristic(node) { return Math.hypot(this.position.x - node.x, this.position.z - node.z) + Math.abs(this.position.y - node.y); } isEnd(node) { return Math.hypot(this.position.x - node.x, this.position.y - node.y, this.position.z - node.z) <= 4.5; } }
export default { goals: { GoalNear, GoalNearXZ, GoalFollow, GoalInvert, GoalCompositeAll, GoalCompositeAny, GoalLookAtBlock }, Movements: class { constructor() { this.blocksCantBreak = new Set(); } safeToBreak() { return true; } static isWaterFilled(block) { return block?.name === 'water'; } } };
`)
}

async function testNavigation(root) {
  await setupNavigationFixture(root)
  const skills = await import(pathToFileURL(path.join(root, 'src/agent/library/skills.js')))
  const { default: runtimeSettings } = await import(pathToFileURL(path.join(root, 'settings.js')))
  const { createOperationContext, operationResult, runOwnedOperation } = await import(pathToFileURL(path.join(root, 'src/agent/library/operation_context.js')))
  const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
  Object.assign(runtimeSettings, { navigation_stall_timeout_ms: 20, navigation_check_interval_ms: 5 })
  const targetBlock = { name: 'chest', position: { x: 4, y: 0, z: 0, toString() { return '4,0,0' }, offset() { return this } } }
  const targetEntity = { name: 'cow', position: { x: 4, y: 0, z: 0, floored() { return { x: Math.floor(this.x), y: Math.floor(this.y), z: Math.floor(this.z) } } } }
  const makeBot = ({ result = true, reject = false, rejectAfter = 0, distance = 0 } = {}) => {
    const listeners = new Map()
    const bot = {
      output: '', username: 'bot', game: { gameMode: 'survival' }, players: {}, navigation: { block: targetBlock, blocks: [], entities: [targetEntity] },
      entity: { position: { x: 0, y: 0, z: 0, clone() { return this }, floored() { return { x: Math.floor(this.x), y: Math.floor(this.y), z: Math.floor(this.z) } }, offset() { return this }, distanceTo: () => result === false ? 10 : distance }, height: 1 },
      modes: { isOn: () => false, pause() {}, unpause() {} }, inventory: { slots: [], items: () => [], findInventoryItem: () => null },
      on(event, listener) { const set = listeners.get(event) || new Set(); set.add(listener); listeners.set(event, set); return this },
      removeListener(event, listener) { listeners.get(event)?.delete(listener); return this },
      emit(event, ...args) { for (const listener of listeners.get(event) || []) listener(...args); return true },
      pathfinder: { async getPathTo() { return { status: 'noPath' } }, setMovements() {}, async goto() {} },
      findBlocks: () => [{ x: 4, y: 0, z: 0 }], blockAt: () => targetBlock,
      async openContainer() { bot.navigation.opened = true; return { containerItems: () => [], async close() {}, async deposit() {}, async withdraw() {} } },
      async lookAt() {}, async activateBlock() { bot.navigation.activated = true }, async useOn() { bot.navigation.used = true },
      async equip() {}, async unequip() {}, blockAtCursor: () => null, chat() {}, tossCalls: 0,
      async toss() { this.tossCalls++ }
    }
    let gotoCalls = 0
    bot.pathfinder.goto = async () => {
      gotoCalls++
      if (reject && (!rejectAfter || gotoCalls >= rejectAfter)) throw new Error('navigation rejected')
    }
    return bot
  }

  let bot = makeBot({ result: false })
  assert.equal(await skills.goToNearestBlock(bot, 'chest'), false, 'nearest block propagates failed navigation')
  assert.equal(await skills.goToNearestEntity(bot, 'cow'), false, 'nearest entity propagates failed navigation')
  bot.navigation.block = null
  assert.equal(await skills.goToNearestBlock(bot, 'chest'), false, 'missing target returns false')

  bot = makeBot()
  assert.equal(await skills.goToPlayer(bot, 'missing'), false, 'unknown player returns false')
  bot.players.player = { entity: targetEntity }
  assert.equal(await skills.goToPlayer(bot, 'player'), true, 'successful player navigation returns true')
  bot = makeBot({ reject: true })
  bot.players.player = { entity: targetEntity }
  assert.equal(await skills.goToPlayer(bot, 'player'), false, 'pathfinding rejection maps to false')

  bot = makeBot({ result: false })
  bot.inventory.findInventoryItem = () => ({ count: 1 })
  assert.equal(await skills.putInChest(bot, 'log'), false)
  assert.equal(bot.navigation.opened, undefined, 'chest is not opened after failed navigation')
  assert.equal(await skills.takeFromChest(bot, 'log'), false)
  assert.equal(await skills.viewChest(bot), false)
  assert.equal(await skills.useToolOn(bot, 'hand', 'cow'), false)
  assert.equal(bot.navigation.used, undefined, 'entity use does not continue after failed navigation')
  assert.equal(await skills.useToolOnBlock(bot, 'hand', targetBlock), false)
  assert.equal(bot.navigation.activated, undefined, 'block use does not continue after failed navigation')

  bot = makeBot({ reject: true })
  bot.players.player = { entity: targetEntity }
  bot.inventory.findInventoryItem = () => ({ type: 1, count: 1 })
  assert.equal(await skills.giveToPlayer(bot, 'log', 'player'), false)
  assert.equal(bot.tossCalls, 0, 'item is not tossed after player navigation rejection')
  bot = makeBot({ reject: true, rejectAfter: 2, distance: 1 })
  bot.players.player = { entity: targetEntity }
  bot.inventory.findInventoryItem = () => ({ type: 1, count: 1 })
  assert.equal(await skills.giveToPlayer(bot, 'log', 'player'), false)
  assert.equal(bot.tossCalls, 0, 'item is not tossed after moving away is rejected')

  // Bot-to-bot handoff: both sides negotiate timing over linked handoff channels.
  const { createItemHandoff } = await import(pathToFileURL(path.join(root, 'src/agent/library/item_handoff.js')))
  const makeHandoffPair = () => {
    const channels = {}
    for (const [self, peer] of [['giver', 'receiver'], ['receiver', 'giver']])
      channels[self] = createItemHandoff({ isPeer: name => name === peer,
        send: (to, signal) => setTimeout(() => channels[to].deliver(self, structuredClone(signal)), 1) })
    return channels
  }
  const makeHandoffBot = (name, peer, count, channel) => {
    const items = count ? [{ name: 'oak_log', type: 1, count }] : []
    const position = { x: name === 'giver' ? 0 : 3, y: 0, z: 0 }
    Object.assign(position, { offset: () => position, distanceTo: other => Math.abs(position.x - other.x) })
    return { username: name, output: '', itemHandoff: channel, interrupt_code: null, entity: { position, height: 1.6 },
      players: { [peer]: { entity: { position: { x: name === 'giver' ? 3 : 0, y: 0, z: 0, offset() { return this } }, height: 1.6 } } },
      modes: { isOn: mode => mode === 'cheat', pause() {}, unpause() {} }, chat() {}, async lookAt() {}, on() {}, removeListener() {},
      nearestEntity: () => null, inventory: { items: () => items, findInventoryItem: itemName => items.find(item => item.name === itemName && item.count > 0) || null },
      tossed: 0, async toss(_type, _meta, amount) { items[0].count -= amount; this.tossed += amount; this.onToss?.(amount) } }
  }
  for (const receiverFirst of [true, false]) {
    const channels = makeHandoffPair()
    const giver = makeHandoffBot('giver', 'receiver', 5, channels.giver)
    const receiver = makeHandoffBot('receiver', 'giver', 0, channels.receiver)
    giver.onToss = amount => setTimeout(() => receiver.inventory.items().push({ name: 'oak_log', type: 1, count: amount }), 5)
    const receiving = receiverFirst ? skills.receiveFromPlayer(receiver, 'oak_log', 'giver', 3, 5000) : null
    await delay(receiverFirst ? 30 : 0)
    const giving = skills.giveToPlayer(giver, 'oak_log', 'receiver', 3, 5000)
    await delay(receiverFirst ? 0 : 30)
    const [given, received] = await Promise.all([giving, receiving ?? skills.receiveFromPlayer(receiver, 'oak_log', 'giver', 3, 5000)])
    assert.equal(given, true, `giver completes when receiver ${receiverFirst ? 'starts first' : 'starts later'}`)
    assert.equal(received, true, `receiver completes when it ${receiverFirst ? 'starts first' : 'starts later'}`)
    assert.equal(giver.tossed, 3, 'giver throws only the requested quantity')
  }
  {
    const channels = makeHandoffPair()
    const giver = makeHandoffBot('giver', 'receiver', 5, channels.giver)
    assert.equal(await skills.giveToPlayer(giver, 'oak_log', 'receiver', 1, 50), false, 'giver stops when the receiving bot never starts')
    assert.equal(giver.tossed, 0, 'nothing is thrown without a ready receiver')
    const receiver = makeHandoffBot('receiver', 'giver', 0, channels.receiver)
    assert.equal(await skills.receiveFromPlayer(receiver, 'oak_log', 'giver', 1, 50), false, 'receiver stops when the giving bot never starts')
  }
  const night = bot => Object.assign(bot, { time: { timeOfDay: 14000, day: 1 }, game: { ...bot.game, dimension: 'overworld' } })
  bot = night(makeBot())
  bot.findBlocks = () => []
  assert.equal(await skills.skipNight(bot), false)
  bot = night(makeBot({ result: false }))
  bot.slept = false
  bot.sleep = async () => { bot.slept = true }
  assert.equal(await skills.skipNight(bot), false)
  assert.equal(bot.slept, false, 'bed is not used after failed navigation')
  bot = night(makeBot())
  bot.sleep = async () => { bot.isSleeping = true; setTimeout(() => { bot.interrupt_code = true }, 10) }
  bot.wake = async () => { bot.woke = true; bot.isSleeping = false }
  assert.equal(await skills.skipNight(bot), false, 'an interrupted sleep fails instead of waiting for morning')
  assert.equal(bot.woke, true, 'the bot leaves the bed when its action is cancelled')
  assert.match(bot.output, /Sleeping was interrupted/)

  bot = makeBot({ reject: true })
  assert.equal(await skills.goToNearestBlock(bot, 'chest'), false, 'rejected pathfinding resolves to navigation failure')
  bot = makeBot({ distance: 10 })
  assert.equal(await skills.goToPosition(bot, 10, 0, 0), false, 'unreached position returns false')

  bot = makeBot()
  assert.equal(await skills.goToNearestBlock(bot, 'chest'), true)
  assert.equal(await skills.goToNearestEntity(bot, 'cow'), true)
  const movablePosition = (x, z) => ({ x, y: 0, z, clone() { return movablePosition(this.x, this.z) },
    floored() { return { x: Math.floor(this.x), y: 0, z: Math.floor(this.z) } }, offset() { return this }, distanceTo: () => 0 })
  const groundAt = position => position.y <= 0 ? { name: 'grass_block', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }
  bot = makeBot()
  bot.navigation.blocks = []
  bot.entity.position = movablePosition(0, 0)
  bot.blockAt = groundAt
  bot.pathfinder.goto = async goal => {
    bot.entity.position = movablePosition(goal.x, goal.z)
    bot.exploreGoalY = goal.y
    if (++bot.exploreSteps === 2) bot.navigation.blocks = [{ name: 'bell', position: { x: 90, y: 70, z: 5 } }]
  }
  bot.exploreSteps = 0
  const explored = await skills.exploreUntilBlock(bot, { blockTypes: ['bell'] })
  assert.equal(explored.ok, true)
  assert.equal(explored.status, 'found')
  assert.deepEqual(explored.block, { name: 'bell', position: { x: 90, y: 70, z: 5 } })
  assert.equal(explored.steps, 2, 'exploration stops at the first observation of a listed block')
  assert.equal(bot.exploreGoalY, 1, 'each wander step aims at the loaded column surface, not an XZ-only goal')
  bot = makeBot()
  bot.navigation.blocks = []
  bot.entity.position = movablePosition(0, 0)
  bot.blockAt = groundAt
  const stuck = await skills.exploreUntilBlock(bot, { blockTypes: ['bell'] })
  assert.equal(stuck.ok, false)
  assert.equal(stuck.status, 'blocked', 'consecutive steps without movement end exploration')
  assert.equal(stuck.steps, 7, 'each of the seven headings is tried once')
  assert.deepEqual([stuck.failedSteps, stuck.lastStepFailure], [0, null], 'steps that end without an error are not failed steps')
  // A stalled step counts as a failed direction: the next heading is tried and its cause is kept.
  const stall = () => { const error = new Error('stalled'); error.name = 'NavigationStallTimeoutError'; throw error }
  bot.pathfinder.goto = stall
  const stalledStep = await skills.exploreUntilBlock(bot, { blockTypes: ['bell'] })
  assert.deepEqual([stalledStep.status, stalledStep.code, stalledStep.steps, stalledStep.failedSteps], ['blocked', 'no_progress', 7, 7],
    'blocked needs every heading to stall, not the first stalled step')
  assert.equal(stalledStep.lastStepFailure.code, 'no_progress')
  assert.equal(stalledStep.lastStepFailure.navigation.code, 'no_progress')
  // One stalled direction does not end the search: the next heading moves on and finds the target.
  bot.exploreSteps = 0
  bot.pathfinder.goto = async goal => {
    if (++bot.exploreSteps === 1) stall()
    bot.entity.position = movablePosition(goal.x, goal.z)
    bot.navigation.blocks = [{ name: 'bell', position: { x: 90, y: 70, z: 5 } }]
  }
  const afterStall = await skills.exploreUntilBlock(bot, { blockTypes: ['bell'] })
  assert.deepEqual([afterStall.status, afterStall.steps, afterStall.failedSteps], ['found', 2, 1], 'a stalled step turns to another heading')
  bot.navigation.blocks = []
  // Unreachable directions turn to the next heading.
  bot.pathfinder.goto = async () => { bot.emit('path_update', { status: 'noPath', path: [] }); throw new Error('No path') }
  const unreachable = await skills.exploreUntilBlock(bot, { blockTypes: ['bell'] })
  assert.deepEqual([unreachable.status, unreachable.code, unreachable.steps], ['blocked', 'route_not_found', 7])
  assert.equal(unreachable.lastStepFailure.code, 'route_not_found')
  // Other navigation errors are raised, not turned into a new heading.
  bot.pathfinder.goto = async () => { throw new Error('unexpected runtime failure') }
  await assert.rejects(skills.exploreUntilBlock(bot, { blockTypes: ['bell'] }), /unexpected runtime failure/)
  bot.exploreGoals = []
  bot.pathfinder.goto = async goal => { bot.exploreGoals.push(goal); bot.entity.position = movablePosition(goal.x, goal.z) }
  // A column whose ground lies more than stepDistance below the bot is a cliff no step walks down: the heading turns to higher ground.
  bot.blockAt = position => position.x >= 1 ? (position.y <= -60 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }) : groundAt(position)
  bot.entity.position = movablePosition(0, 0)
  bot.exploreGoals = []
  await skills.exploreUntilBlock(bot, { blockTypes: ['bell'], timeoutMs: 50 })
  assert.ok(bot.exploreGoals.length > 0 && bot.exploreGoals.every(goal => goal.x < 1), 'no wander goal is aimed at a cliff floor')
  bot.blockAt = groundAt
  bot.pathfinder.goto = () => delay(5)
  const timedOut = await skills.exploreUntilBlock(bot, { blockTypes: ['bell'], timeoutMs: 1 })
  assert.equal(timedOut.status, 'not_found')
  assert.equal(timedOut.code, 'timeout')
  // The exploration's budget also ends the step it is in; a step used to run to its own limits.
  Object.assign(runtimeSettings, { navigation_stall_timeout_ms: 60_000 })
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal }
  bot.pathfinder.goto = async goal => {
    bot.pathfinder.goal = goal
    while (bot.pathfinder.goal === goal) await delay(5)
    throw Object.assign(new Error('Goal changed'), { name: 'GoalChanged' })
  }
  const boundedAt = Date.now()
  const bounded = await skills.exploreUntilBlock(bot, { blockTypes: ['bell'], timeoutMs: 200 })
  assert.deepEqual([bounded.status, bounded.code], ['not_found', 'timeout'], JSON.stringify(bounded))
  assert.equal(bounded.lastStepFailure?.navigation?.deadline, 'caller_budget', JSON.stringify(bounded))
  assert.ok(Date.now() - boundedAt < 2000, 'a hanging step ends with the exploration budget')
  Object.assign(runtimeSettings, { navigation_stall_timeout_ms: 20 })
  delete bot.pathfinder.setGoal
  bot = makeBot()
  bot.navigation.blocks = []
  bot.entity.position = { ...movablePosition(0, 0), y: -30 }
  bot.blockAt = groundAt
  bot.pathfinder.goto = async goal => {
    await delay(5)
    bot.exploreGoalY = goal.y
    bot.entity.position = movablePosition(bot.entity.position.x + 32, 0)
  }
  const firstLeg = await skills.exploreUntilBlock(bot, { blockTypes: ['bell'], timeoutMs: 12 })
  assert.equal(bot.exploreGoalY, 1, 'a bot underground still aims at the column surface')
  const secondLeg = await skills.exploreUntilBlock(bot, { blockTypes: ['bell'], timeoutMs: 12 })
  assert.ok(secondLeg.travelled > firstLeg.travelled, 'a call starting where the previous one ended continues its trail origin')
  // A route that repeatedly returns to a previously visited point is not exploration progress.
  bot = makeBot()
  bot.navigation.blocks = []
  bot.entity.position = movablePosition(0, 0)
  bot.blockAt = groundAt
  bot.exploreSteps = 0
  bot.pathfinder.goto = async () => {
    await delay(5)
    bot.entity.position = movablePosition(++bot.exploreSteps % 2 ? 32 : 0, 0)
  }
  const cycling = await skills.exploreUntilBlock(bot, { blockTypes: ['bell'], timeoutMs: 500 })
  assert.equal(cycling.status, 'blocked', 'revisiting the same two locations must not consume the exploration budget')
  assert.equal(cycling.code, 'search_limit', 'exhausting directions without new ground reports search_limit')
  assert.ok(cycling.steps <= 9, 'the same two locations do not reset the direction counter')
  // Entity search shares the wander loop and ends when a listed entity is observed; the bot itself never matches.
  bot = makeBot()
  bot.navigation.entities = [bot.entity]
  bot.entity.name = 'player'
  bot.entity.position = movablePosition(0, 0)
  bot.blockAt = groundAt
  bot.exploreSteps = 0
  const sheep = { id: 31, name: 'sheep', position: { x: 70.25, y: 64, z: 3.5 } }
  bot.pathfinder.goto = async goal => {
    bot.entity.position = movablePosition(goal.x, goal.z)
    if (++bot.exploreSteps === 3) bot.navigation.entities = [bot.entity, { id: 30, name: 'cow', position: sheep.position }, sheep]
  }
  const herd = await skills.exploreUntilEntity(bot, { entityTypes: ['sheep', 'player'] })
  assert.deepEqual([herd.ok, herd.status, herd.steps], [true, 'found', 3], 'exploration stops at the first observation of a listed entity')
  assert.deepEqual(herd.entity, { id: 31, name: 'sheep', position: { x: 70.25, y: 64, z: 3.5 }, distance: 0 })
  assert.ok(Number.isFinite(herd.travelled) && Number.isFinite(herd.elapsedMs))
  bot.pathfinder.goto = () => delay(5)
  bot.navigation.entities = [bot.entity]
  const noSheep = await skills.exploreUntilEntity(bot, { entityTypes: ['sheep'], timeoutMs: 1 })
  assert.deepEqual([noSheep.ok, noSheep.status, noSheep.code], [false, 'not_found', 'timeout'])
  assert.match(noSheep.reason, /^No sheep found within 1ms/)
  await assert.rejects(skills.exploreUntilEntity(bot, { entityTypes: ['not_an_entity'] }), /unknown entity types not_an_entity/)
  await assert.rejects(skills.exploreUntilEntity(bot, { entityTypes: [] }), /entityTypes must be a nonempty array/)
  bot = makeBot()
  const actionPhases = []
  const cancellation = { signal: new AbortController().signal, setPhase(phase) { actionPhases.push(phase) } }
  bot.getActionCancellationContext = () => cancellation
  const viewContext = createOperationContext({ id: 'view-chest', controller: new AbortController() }, { bot }, { intentEpoch: 1 })
  assert.equal(await runOwnedOperation(viewContext, () => skills.viewChest(bot)), true)
  assert.ok(actionPhases.includes('opening-chest'), 'viewChest marks its stationary container interaction as non-movement')
  assert.equal(actionPhases.at(-1), 'executing', 'viewChest restores the owning action phase after closing the chest')
  bot = makeBot()
  let stopCalls = 0
  let rejectPending
  bot.pathfinder.goto = goal => {
    bot.pathfinder.goal = goal
    setImmediate(() => bot.emit('path_update', { status: 'success', path: [{ x: 1, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }] }))
    return new Promise((resolve, reject) => { rejectPending = reject })
  }
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal; stopCalls++; rejectPending(new Error('stopped by progress monitor')) }
  const operation = createOperationContext({ id: 'nav-stall', controller: new AbortController() }, { bot }, { intentEpoch: 1 }, 'nav-task')
  await assert.rejects(runOwnedOperation(operation, () => skills.goToGoal(bot, { heuristic: () => 10 })), /made no goal or new route-segment progress.*20ms/)
  assert.equal(stopCalls, 1, 'navigation progress monitor stops a genuinely stalled path once')

  const stalledCall = operationResult(operation).skillResults[0]
  assert.equal(stalledCall.waits[0].callId, stalledCall.id, 'wait evidence retains its SDK call ID')
  assert.equal(stalledCall.waits[0].phase, 'navigation')
  assert.equal(stalledCall.waits[0].reason, 'goal-or-new-route-segment')
  assert.equal(stalledCall.waits[0].outcome, 'stalled')
  assert.equal(stalledCall.result.code, 'no_progress', 'the stall cause reaches skillResults')
  assert.equal(stalledCall.result.diagnostics.phase, 'movement')
  assert.ok(Number.isFinite(stalledCall.result.diagnostics.position.x), 'the stall records the final position')

  // A route edit renews the stall clock only at a block not edited before in this call:
  // pathfinder placing and digging the same block in a loop still ends in no_progress.
  for (const distinct of [false, true]) {
    bot = makeBot()
    let rejectEdit
    bot.pathfinder.goto = goal => { bot.pathfinder.goal = goal; return new Promise((resolve, reject) => { rejectEdit = reject }) }
    bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal; rejectEdit(new Error('stalled while editing')) }
    let edits = 0
    const editTimer = setInterval(() => {
      if (++edits > 12) return clearInterval(editTimer)
      bot.emit('diggingCompleted', { position: { x: distinct ? edits : 5, y: 0, z: 0 } })
    }, 5)
    const editStartedAt = Date.now()
    await assert.rejects(skills.goToGoal(bot, { heuristic: () => 10 }), error => error.navigation?.code === 'no_progress')
    clearInterval(editTimer)
    const editElapsed = Date.now() - editStartedAt
    if (distinct) assert.ok(editElapsed >= 60, `edits at new blocks are progress (${editElapsed}ms)`)
    else assert.ok(editElapsed < 50, `repeated edits at one block do not renew the stall clock (${editElapsed}ms)`)
  }

  // A dig with a finite deadline pauses the stall clock; it restarts when the dig ends.
  bot = makeBot()
  stopCalls = 0
  let rejectDig
  let digDeadline = Date.now() + 60
  bot.miningSync = { activeDeadline: () => digDeadline }
  bot.pathfinder.goto = goal => { bot.pathfinder.goal = goal; return new Promise((resolve, reject) => { rejectDig = reject }) }
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal; stopCalls++; rejectDig(new Error('stalled after dig')) }
  const digStartedAt = Date.now()
  await assert.rejects(skills.goToGoal(bot, { heuristic: () => 10 }), error => error.name === 'NavigationStallTimeoutError' && error.navigation.code === 'no_progress'
    && Object.keys(error.navigation.surroundings).length === 27 && '0,-1,0' in error.navigation.surroundings)
  assert.ok(Date.now() - digStartedAt >= 75, 'a slow normal dig is not cut by the movement stall clock')
  assert.equal(stopCalls, 1)
  // Edits that keep one block pending most of the time only pause the clock (qa obstacle-recovery,
  // 2026-11-21: placing and digging one pillar cell ran until the 180 s navigation budget).
  bot = makeBot()
  const loopStartedAt = Date.now()
  bot.miningSync = { activeDeadline: () => (Date.now() - loopStartedAt) % 10 < 6 ? Date.now() + 5 : null }
  bot.pathfinder.goto = goal => { bot.pathfinder.goal = goal; return new Promise((resolve, reject) => { rejectDig = reject }) }
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal; rejectDig(new Error('stalled in edit loop')) }
  await assert.rejects(skills.goToGoal(bot, { heuristic: () => 10 }), error => error.navigation?.code === 'no_progress')
  assert.ok(Date.now() - loopStartedAt < 400, `an intermittent edit loop still stalls (${Date.now() - loopStartedAt}ms)`)
  // Once an edit repeats a cell, pending edits no longer pause the clock, even when one is
  // pending all the time (the loop inside reachPosition: 46 edits on two cells for 68 s).
  bot = makeBot()
  const repeatStartedAt = Date.now()
  bot.miningSync = { activeDeadline: () => Date.now() + 5 }
  bot.pathfinder.goto = goal => { bot.pathfinder.goal = goal; return new Promise((resolve, reject) => { rejectDig = reject }) }
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal; rejectDig(new Error('stalled in repeated edits')) }
  const repeatTimer = setInterval(() => bot.emit('diggingCompleted', { position: { x: 300, y: 63, z: -240 } }), 5)
  await assert.rejects(skills.goToGoal(bot, { heuristic: () => 10 }), error => error.navigation?.code === 'no_progress')
  clearInterval(repeatTimer)
  assert.ok(Date.now() - repeatStartedAt < 200, `repeated edits with a pending dig still stall (${Date.now() - repeatStartedAt}ms)`)
  // A dig whose deadline passed no longer holds the clock.
  bot = makeBot()
  stopCalls = 0
  bot.miningSync = { activeDeadline: () => Date.now() - 1 }
  bot.pathfinder.goto = goal => { bot.pathfinder.goal = goal; return new Promise((resolve, reject) => { rejectDig = reject }) }
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal; stopCalls++; rejectDig(new Error('stalled in hung dig')) }
  const hungStartedAt = Date.now()
  await assert.rejects(skills.goToGoal(bot, { heuristic: () => 10 }), /made no goal or new route-segment progress/)
  assert.ok(Date.now() - hungStartedAt < 60, 'an expired dig deadline does not suspend the stall decision')

  // Overrunning the predicted next-node time plus grace replans the same goal once;
  // only real progress re-arms it, and the stall clock still decides failure.
  const predictionRun = async ({ segmentMs, advanceAt = null, stallMs }) => {
    Object.assign(runtimeSettings, { navigation_stall_timeout_ms: stallMs })
    const predicted = makeBot()
    const node = x => ({ x, y: 0, z: 0, toBreak: [], toPlace: [] })
    let path
    let rejectPredicted
    const replans = []
    predicted.navigationPrediction = { segmentMs }
    predicted.pathfinder.goto = goal => {
      predicted.pathfinder.goal = goal
      path = [node(1), node(2)]
      setImmediate(() => predicted.emit('path_update', { status: 'success', path }))
      return new Promise((resolve, reject) => { rejectPredicted = reject })
    }
    predicted.pathfinder.setGoal = goal => {
      if (goal === predicted.pathfinder.goal) { replans.push(Date.now()); return }
      predicted.pathfinder.goal = goal
      rejectPredicted(new Error('stopped by stall'))
    }
    const ticks = setInterval(() => predicted.emit('physicsTick'), 5)
    const startedAt = Date.now()
    const advance = advanceAt == null ? null : setTimeout(() => { predicted.entity.position.x = 1; path.shift() }, advanceAt)
    try {
      const error = await skills.goToGoal(predicted, { heuristic: () => 10 }).then(() => null, caught => caught)
      return { error, replans: replans.map(at => at - startedAt) }
    } finally {
      clearInterval(ticks)
      clearTimeout(advance)
      Object.assign(runtimeSettings, { navigation_stall_timeout_ms: 20 })
    }
  }
  {
    const late = await predictionRun({ segmentMs: () => 10, stallMs: 700 })
    assert.equal(late.replans.length, 1, 'an overrun segment replans the same goal once without progress')
    assert.ok(late.replans[0] >= 250, 'the replan waits for prediction plus the 250ms minimum grace')
    assert.equal(late.error?.navigation?.code, 'no_progress', 'the early replan does not decide failure; the stall clock does')
    assert.equal(late.error.navigation.earlyReplans, 1)
    const unpredicted = await predictionRun({ segmentMs: () => null, stallMs: 400 })
    assert.equal(unpredicted.replans.length, 0, 'an unpredictable segment is not replanned early')
    assert.equal(unpredicted.error?.navigation?.code, 'no_progress', 'an unpredictable segment is still ended by the stall clock')
    const rearmed = await predictionRun({ segmentMs: () => 10, advanceAt: 350, stallMs: 1200 })
    assert.equal(rearmed.replans.length, 2, 'reaching a new node re-arms one early replan for the next segment')
    assert.ok(rearmed.replans[1] >= 600, 'the second replan belongs to the new segment')
  }

  bot = makeBot()
  stopCalls = 0
  let rejectDetour
  bot.pathfinder.goto = goal => {
    bot.pathfinder.goal = goal
    setImmediate(() => bot.emit('path_update', { status: 'success', path: [0, 1, 2, 3].map(x => ({ x, y: 0, z: 0 })) }))
    return new Promise((resolve, reject) => { rejectDetour = reject })
  }
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal; stopCalls++; rejectDetour(new Error('detour eventually timed out')) }
  const detour = skills.goToGoal(bot, { heuristic: () => 10 })
  const detourRejected = assert.rejects(detour, /made no goal or new route-segment progress/)
  await delay(12)
  // A partial search emits path_update every tick, ahead of the stall check.
  const emitDetourUpdate = () => bot.emit('path_update', { status: 'partial', path: [0, 1, 2, 3].map(x => ({ x, y: 0, z: 0 })) })
  bot.entity.position.x = 1
  emitDetourUpdate()
  await delay(12)
  bot.entity.position.x = 2
  emitDetourUpdate()
  await delay(12)
  bot.entity.position.x = 3
  emitDetourUpdate()
  await delay(12)
  assert.equal(stopCalls, 0, 'reaching new finite route segments keeps a necessary detour alive')
  await detourRejected
  assert.equal(stopCalls, 1)

  bot = makeBot()
  stopCalls = 0
  let rejectOscillation
  bot.pathfinder.goto = goal => {
    bot.pathfinder.goal = goal
    setImmediate(() => bot.emit('path_update', { status: 'success', path: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }] }))
    return new Promise((resolve, reject) => { rejectOscillation = reject })
  }
  bot.pathfinder.setGoal = goal => { bot.pathfinder.goal = goal; stopCalls++; rejectOscillation(new Error('oscillation timed out')) }
  const oscillation = skills.goToGoal(bot, { heuristic: () => 10 })
  const oscillationRejected = assert.rejects(oscillation, /made no goal or new route-segment progress/)
  await delay(10)
  bot.entity.position.x = 1
  await delay(10)
  for (let index = 0; index < 8 && stopCalls === 0; index++) {
    bot.entity.position.x = index % 2 === 0 ? 0 : 1
    bot.emit('path_reset', 'replanned')
    bot.emit('path_update', { status: 'success', path: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }] })
    await delay(8)
  }
  await oscillationRejected
  assert.equal(stopCalls, 1, 'returning over the same route segment cannot renew the stall budget')

  bot = makeBot()
  bot.pathfinder.goto = async () => { bot.emit('path_update', { status: 'success', path: [] }) }
  const repeatedCalls = createOperationContext({ id: 'nav-waits', controller: new AbortController() }, { bot }, { intentEpoch: 1 }, 'nav-task')
  await runOwnedOperation(repeatedCalls, async () => {
    await skills.goToGoal(bot, { heuristic: () => 10 })
    await skills.goToGoal(bot, { heuristic: () => 10 })
  })
  const waitEvents = operationResult(repeatedCalls).skillResults.map(call => call.waits[0])
  assert.equal(new Set(waitEvents.map(wait => wait.waitId)).size, 2, 'wait IDs are unique across calls in one operation')
  assert.ok(waitEvents.every(wait => wait.callId && wait.actionId === 'nav-waits'))
  console.log('navigation contract tests passed')
}

function block(name, age, x = 0, y = name === 'farmland' ? 0 : 1, z = 0) {
  const position = (x, y, z) => ({ x, y, z, offset(dx, dy, dz) { return position(x + dx, y + dy, z + dz) } });
  return { name, position: position(x, y, z), diggable: true, getProperties: () => ({ age }) };
}

function makeBot(scenario) {
  const items = scenario.items.map(item => ({ ...item }))
  const listeners = new Map()
  const bot = {
    output: '',
    entity: { id: 42, position: { x: 0, y: 0, z: 0, distanceTo: () => 0 } },
    registry: { itemsByName: { wheat: { id: 100 }, wheat_seeds: { id: 101 }, carrot: { id: 102 }, potato: { id: 103 }, beetroot: { id: 104 }, beetroot_seeds: { id: 105 } } },
    modes: { isOn: mode => mode === 'cheat' && scenario.cheat !== false },
    inventory: { items: () => items, slots: items },
    armorManager: { equipAll() {} },
    on(event, listener) {
      const eventListeners = listeners.get(event) || new Set()
      eventListeners.add(listener)
      listeners.set(event, eventListeners)
    },
    removeListener(event, listener) { listeners.get(event)?.delete(listener) },
    listenerCount(event) { return listeners.get(event)?.size || 0 },
    emit(event, ...args) { for (const listener of listeners.get(event) || []) listener(...args) },
    async equip(item) { this.heldItem = item },
    blockAt(position) {
      const matches = block => block.position.x === position.x && block.position.y === position.y && block.position.z === position.z;
      if (scenario.unloaded?.(position)) return null;
      if (scenario.plot && position.x === 0 && position.y === 0 && position.z === 1) return { name: 'water', position };
      const crop = scenario.crops.find(matches);
      if (crop?.diggable) return crop;
      if (scenario.plot) {
        const soil = scenario.plot.find(matches);
        if (soil) return soil;
        return scenario.planted?.get(`${position.x},${position.y},${position.z}`) || { name: 'air', position };
      }
      if (position.y === 1) return scenario.planted?.get(`${position.x},${position.y},${position.z}`) || { name: 'air', position }
      if (scenario.explicitChest && position.x === scenario.explicitChest.position.x && position.y === scenario.explicitChest.position.y && position.z === scenario.explicitChest.position.z) return scenario.explicitChest
      return { name: scenario.baseBlockName || 'farmland', position }
    },
    chat(message) {
      if (!message.startsWith('/setblock ')) return
      scenario.setblockCommands ??= []
      scenario.setblockCommands.push(message)
      const [, x, y, z, name] = message.split(' ')
      const position = { x: Number(x), y: Number(y), z: Number(z) }
      const emitUpdate = () => {
        const isTargetFarmland = position.x === 30 && position.y === 0 && position.z === 2 && name === 'farmland'
        const actualName = scenario.setblockMode === 'wrong' && isTargetFarmland ? 'dirt' : name.split('[')[0]
        if (scenario.plot && actualName === 'wheat') scenario.planted.set(`${position.x},${position.y},${position.z}`, { name: actualName, position });
        bot.emit('blockUpdate', { name: 'air', position }, { name: actualName, position })
      }
      if (scenario.setblockMode === 'delayed') setTimeout(emitUpdate, 15)
      else if (scenario.setblockMode !== 'absent' && !(scenario.setblockMode === 'cropAbsent' && position.x === 30 && position.y === 1 && position.z === 2 && name === 'wheat')) emitUpdate()
    },
    async activateBlock(block) {
      scenario.activations.push(block.position.x)
      if (this.heldItem?.name === 'wheat_seeds' && !scenario.noPlant) {
        this.heldItem.count--
        const position = block.position.offset(0, 1, 0)
        const oldBlock = { name: 'air', position }
        const newBlock = { name: 'wheat', position }
        scenario.planted?.set(`${position.x},${position.y},${position.z}`, newBlock)
        for (const listener of listeners.get('blockUpdate') || []) listener(oldBlock, newBlock)
      }
    },
    async dig(crop) {
      crop.diggable = false
      const produce = crop.name === 'wheat' ? [['wheat', 1], ['wheat_seeds', 1]] : [[crop.name.slice(0, -1), 1]]
      for (const [name, count] of produce) {
        const found = items.find(item => item.name === name)
        if (found) found.count += count
        else items.push({ name, type: name, count })
      }
      const emitHarvestSignals = () => {
        const dropName = scenario.harvestMode === 'wrong' ? 'carrot' : produce[0][0]
        const entity = {
          id: Math.random(),
          position: { ...crop.position, distanceTo(other) { return Math.hypot(this.x + 0.5 - other.x, this.y + 0.5 - other.y, this.z + 0.5 - other.z) } },
          getDroppedItem() { return { type: bot.registry.itemsByName[dropName]?.id } }
        }
        bot.emit('itemDrop', entity)
        bot.emit('playerCollect', bot.entity, entity)
        bot.emit('blockUpdate', crop, { name: 'air', type: 0, position: crop.position })
      }
      if (scenario.harvestMode === 'interrupt') bot.interrupt_code = true
      else if (scenario.harvestMode === 'delayed') setTimeout(emitHarvestSignals, 15)
      else if (scenario.harvestMode !== 'absent' && scenario.harvestMode !== 'wrong') emitHarvestSignals()
      else if (scenario.harvestMode === 'wrong') {
        const entity = { id: Math.random(), position: { ...crop.position, distanceTo(other) { return Math.hypot(this.x + 0.5 - other.x, this.y + 0.5 - other.y, this.z + 0.5 - other.z) } }, getDroppedItem() { return { type: bot.registry.itemsByName.carrot.id } } }
        bot.emit('itemDrop', entity)
        bot.emit('playerCollect', bot.entity, entity)
        bot.emit('blockUpdate', crop, { name: 'air', type: 0, position: crop.position })
      }
    },
    async openContainer(chest) {
      scenario.opened.push(chest)
      return {
        async deposit(type, metadata, count) { if (scenario.depositReject) throw new Error('injected deposit failure'); scenario.deposits.push({ type, count }); const item = items.find(candidate => candidate.type === type || candidate.name === type); if (item) item.count -= count },
        async close() { scenario.closed++ }
      }
    }
  }
  return bot
}

async function testFarm(root) {
  await setupFarmFixture(root)
  const { tendNearbyFarm, tillAndSow } = await import(pathToFileURL(path.join(root, 'src/agent/library/skills.js')))
  const { getSkillDocs } = await import(pathToFileURL(path.join(root, 'src/agent/library/index.js')))
  const { SkillLibrary } = await import(pathToFileURL(path.join(root, 'src/agent/library/skill_library.js')))
  const { createNativeSdk } = await import(pathToFileURL(path.join(root, 'src/agent/library/native_sdk.js')))

  const nearChest = { name: 'chest', position: { x: 8, y: 0, z: 0 } }
  const explicitChest = { name: 'trapped_chest', position: { x: 4, y: 0, z: 0 } }
  const scenario = {
    crops: [block('wheat', 7, 1), block('wheat', 3, 2)],
    farmland: [block('farmland', null, 3), block('farmland', null, 4)],
    items: [{ name: 'wheat_seeds', type: 'wheat_seeds', count: 1 }],
    nearestChest: nearChest,
    explicitChest,
    opened: [], deposits: [], closed: 0, activations: [], planted: new Map(), cheat: true
  }
  globalThis.farmScenario = scenario
  let bot = makeBot(scenario)
  let result = await tendNearbyFarm(bot, { scope: 'radius', radius: 16, seedReserve: 1 })
  assert.equal(result.status, 'partial')
  assert.equal(result.harvested, 1)
  assert.equal(result.planted, 1)
  assert.equal(result.stored, 0, 'storage without server-fenced snapshots is not counted')
  assert.equal(result.reason, 'storage_storage_failed', 'required storage failure takes precedence over remaining crop work')
  assert.ok(scenario.nearestChestLookups > 0, 'legacy bot-first calls still resolve a nearby chest by default')

  function plotScenario() {
    const plot = [0, 1, 2, 3, 4].map(x => block('farmland', null, x));
    plot.push(block('farmland', null, 0, 0, 2), block('farmland', null, 5, 0, 1), block('farmland', null, 2, 1, 1));
    return { plot, farmland: [], crops: [block('wheat', 7, 4), block('wheat', 7, 0, 1, 2), block('wheat', 7, 5, 1, 1), block('wheat', 7, 2, 2, 1)],
      items: [{ name: 'wheat_seeds', type: 'wheat_seeds', count: 8 }],
      opened: [], deposits: [], closed: 0, activations: [], planted: new Map(), cheat: true };
  }
  let connected = plotScenario();
  globalThis.farmScenario = connected;
  let connectedBot = makeBot(connected);
  result = await tendNearbyFarm(connectedBot, { searchRadius: 1 });
  assert.equal(result.status, 'partial', 'connected work is complete but the legacy nearest-chest storage attempt has no chest');
  assert.deepEqual({ harvested: result.harvested, planted: result.planted, stored: result.stored }, { harvested: 1, planted: 5, stored: 0 });
  assert.ok(connected.crops.slice(1).every(crop => crop.diggable), 'water gaps, diagonals and different heights are separate plots');
  assert.equal(connected.planted.size, 5, 'empty soil joins the same plot and harvested soil is replanted');

  connected = plotScenario();
  globalThis.farmScenario = connected;
  connectedBot = makeBot(connected);
  result = await tendNearbyFarm(connectedBot);
  assert.equal(result.harvested, 1, 'connected is the default scope');

  connected = plotScenario();
  globalThis.farmScenario = connected;
  connectedBot = makeBot(connected);
  result = await tendNearbyFarm(connectedBot, { startPosition: { x: 0.9, y: 0.1, z: 2.9 } });
  assert.equal(result.harvested, 1);
  assert.ok(connected.crops[0].diggable, 'explicit start selects the requested plot');
  assert.equal(connected.planted.size, 1);

  connected = plotScenario();
  globalThis.farmScenario = connected;
  connectedBot = makeBot(connected);
  result = await tendNearbyFarm(connectedBot, { scope: 'radius', radius: 2 });
  assert.equal(result.harvested, 1, 'radius mode covers separate plots within its work radius');
  assert.ok(connected.crops[0].diggable, 'radius mode excludes farmland outside its radius');

  connected = plotScenario();
  connected.unloaded = position => position.x === 5 && position.z === 0;
  globalThis.farmScenario = connected;
  connectedBot = makeBot(connected);
  await assert.rejects(tendNearbyFarm(connectedBot), /boundary is not loaded/);
  assert.ok(connected.crops.every(crop => crop.diggable), 'unloaded boundary fails before harvesting');
  for (const options of [32, { radius: 5 }, { scope: 'radius', searchRadius: 5 }, { scope: 'radius', startPosition: { x: 0, y: 0, z: 0 } }, { scope: 'unknown' }, { searchRadius: -1 }, { seedReserve: -1 }, { startPosition: { x: 20, y: 0, z: 0 } }]) {
    await assert.rejects(tendNearbyFarm(connectedBot, options));
  }
  globalThis.farmScenario = scenario;

  connected = plotScenario();
  connected.plot = Array.from({ length: 600 }, (_, x) => block('farmland', null, x));
  connected.crops = [block('wheat', 7, 599)];
  connected.items = [];
  globalThis.farmScenario = connected;
  connectedBot = makeBot(connected);
  connectedBot.entity.position.distanceTo = position => Math.hypot(position.x, position.y, position.z);
  result = await tendNearbyFarm(connectedBot, { searchRadius: 1 });
  assert.equal(result.harvested, 1, 'connected plot is not truncated by the old 512-block limit');
  assert.match(connectedBot.output, /Teleported to 599, 1, 0/, 'distant crop is approached before harvest');

  connected = plotScenario();
  connected.plot = []; connected.crops = [];
  globalThis.farmScenario = connected;
  assert.equal((await tendNearbyFarm(makeBot(connected))).status, 'no_work', 'no farmland is a no-op');
  globalThis.farmScenario = scenario;

  const occupiedFarmScenario = {
    crops: [], farmland: [], items: [{ name: 'wheat_seeds', type: 'wheat_seeds', count: 1 }],
    opened: [], deposits: [], closed: 0, activations: [], planted: new Map(), cheat: false
  }
  occupiedFarmScenario.planted.set('21,1,0', { name: 'carrots', position: { x: 21, y: 1, z: 0 } })
  globalThis.farmScenario = occupiedFarmScenario
  bot = makeBot(occupiedFarmScenario)
  assert.equal(await tillAndSow(bot, 21, 0, 0, 'wheat'), false, 'existing different crop is not successful wheat planting')
  occupiedFarmScenario.planted.set('21,1,0', { name: 'wheat', position: { x: 21, y: 1, z: 0 } })
  bot = makeBot(occupiedFarmScenario)
  assert.equal(await tillAndSow(bot, 21, 0, 0, 'wheat'), true, 'existing requested crop satisfies planting')
  assert.equal(scenario.crops[1].diggable, true, 'unripe crops remain untouched')
  for (const harvestMode of ['delayed', 'absent', 'wrong', 'interrupt']) {
    const confirmationScenario = {
      crops: [block('wheat', 7)], farmland: [], items: [{ name: 'wheat', type: 100, count: 5 }],
      nearestChest: nearChest, opened: [], deposits: [], closed: 0, activations: [], planted: new Map(),
      cheat: true, harvestMode
    }
    globalThis.farmScenario = confirmationScenario
    const confirmationBot = makeBot(confirmationScenario)
    result = await withAcceleratedClock(() => tendNearbyFarm(confirmationBot, { scope: 'radius', radius: 32, seedReserve: 0 }))
    assert.equal(result.harvested, harvestMode === 'delayed' ? 1 : 0, `${harvestMode} harvest confirmation`)
    if (harvestMode !== 'delayed') {
      assert.equal(result.stored, 0, 'failed harvest leaves pre-existing crop inventory unstored')
      assert.deepEqual(confirmationScenario.opened, [], 'failed harvest does not open chest')
    }
    assert.equal(confirmationBot.listenerCount('itemDrop'), 0)
    assert.equal(confirmationBot.listenerCount('playerCollect'), 0)
    assert.equal(confirmationBot.listenerCount('blockUpdate'), 0)
  }
  globalThis.farmScenario = scenario

  scenario.crops = []
  scenario.farmland = [block('farmland', null, 11), block('farmland', null, 12)]
  scenario.items = [{ name: 'wheat_seeds', type: 'wheat_seeds', count: 3 }]
  scenario.opened = []; scenario.deposits = []; scenario.closed = 0; scenario.activations = []; scenario.planted = new Map(); scenario.cheat = false
  bot = makeBot(scenario)
  result = await tendNearbyFarm(bot, { scope: 'radius', radius: 16, seedReserve: 1 })
  assert.equal(result.planted, 2)
  assert.equal(result.status, 'complete', 'planting initially empty soil counts as work even after it is no longer empty')
  assert.deepEqual(scenario.activations, [11, 12], 'normal-mode planting uses only seed inventory above reserve')
  assert.equal(bot.inventory.items().find(item => item.name === 'wheat_seeds').count, 1, 'the configured seed reserve remains after planting')

  scenario.crops = []
  scenario.farmland = []
  scenario.items = [{ name: 'carrot', type: 'carrot', count: 1 }]
  scenario.opened = []; scenario.deposits = []; scenario.closed = 0
  bot = makeBot(scenario)
  result = await tendNearbyFarm(bot, { scope: 'radius', radius: 16, seedReserve: 1 })
  assert.equal(result.status, 'no_work')
  assert.deepEqual(scenario.opened, [], 'default chest is unused when there are no deposits')

  scenario.crops = [block('wheat', 7)]
  scenario.farmland = []
  scenario.items = []
  scenario.nearestChest = null
  scenario.opened = []; scenario.deposits = []; scenario.closed = 0
  bot = makeBot(scenario)
  result = await tendNearbyFarm(bot, { scope: 'radius' })
  assert.equal(result.harvested, 1)
  assert.equal(result.reason, 'storage_target_unavailable', 'legacy omission still reports its unavailable nearest-chest destination')
  assert.equal(scenario.closed, 0)

  scenario.crops = [block('wheat', 7)]
  scenario.items = []
  scenario.nearestChest = nearChest
  scenario.opened = []; scenario.deposits = []; scenario.closed = 0; scenario.nearestChestLookups = 0; scenario.cheat = true; scenario.depositReject = false
  bot = makeBot(scenario)
  result = await tendNearbyFarm(bot, { scope: 'radius', radius: 32, seedReserve: 0 })
  assert.equal(result.stored, 0, 'mock storage without server-fenced chest snapshots is not counted as confirmed')
  assert.ok(scenario.nearestChestLookups > 0, 'legacy bot-first omission still selects the nearest chest')

  scenario.crops = [block('wheat', 7)]
  scenario.items = []
  scenario.depositReject = true
  scenario.opened = []; scenario.deposits = []; scenario.closed = 0; scenario.nearestChestLookups = 0; scenario.cheat = true
  bot = makeBot(scenario)
  result = await tendNearbyFarm(bot, { scope: 'radius', radius: 32, seedReserve: 0 })
  assert.equal(result.stored, 0, 'unselected storage is not attempted')
  assert.equal(result.status, 'partial', 'failed required storage cannot be masked by completed crop work')
  assert.equal(result.reason, 'storage_storage_failed')
  assert.ok(scenario.nearestChestLookups > 0, 'legacy default attempts its nearest chest')

  const nativeFarmScenario = {
    crops: [block('wheat', 7)], farmland: [], items: [], nearestChest: nearChest,
    opened: [], deposits: [], closed: 0, activations: [], planted: new Map(), cheat: true
  }
  globalThis.farmScenario = nativeFarmScenario
  bot = makeBot(nativeFarmScenario)
  const nativeFarmSdk = createNativeSdk({ bot, skills: { tendNearbyFarm }, world: {} })
  result = await nativeFarmSdk.skills.tendNearbyFarm({ scope: 'radius', radius: 32, seedReserve: 0 })
  assert.equal(result.status, 'partial', 'native omission keeps harvested items in inventory while accurately reporting remaining empty soil')
  assert.equal(result.harvested, 1)
  assert.equal(result.stored, 0)
  assert.deepEqual(nativeFarmScenario.opened, [], 'native omission preserves harvested items in inventory')
  assert.equal(nativeFarmScenario.closed, 0)

  const plantingScenario = {
    crops: [], farmland: [block('farmland', null, 20)],
    items: [{ name: 'wheat', count: 8 }, { name: 'wheat_seeds', type: 'wheat_seeds', count: 2 }],
    opened: [], deposits: [], closed: 0, activations: [], planted: new Map(), cheat: false
  }
  globalThis.farmScenario = plantingScenario
  bot = makeBot(plantingScenario)
  assert.equal(await tillAndSow(bot, 20, 0, 0, 'wheat'), true, 'crop-name alias plants using its seed item')
  assert.equal(bot.heldItem.name, 'wheat_seeds', 'wheat alias equips wheat seeds, not wheat grain')
  assert.equal(bot.blockAt({ x: 20, y: 1, z: 0 }).name, 'wheat', 'planting is confirmed by the block update')
  assert.equal(bot.inventory.items().find(item => item.name === 'wheat_seeds').count, 1)

  plantingScenario.planted = new Map()
  plantingScenario.noPlant = true
  bot = makeBot(plantingScenario)
  assert.equal(await withAcceleratedClock(() => tillAndSow(bot, 20, 0, 0, 'wheat')), false, 'planting returns false without a block update')
  assert.match(bot.output, /Could not confirm planting wheat_seeds/)
  assert.equal(bot.listenerCount('blockUpdate'), 0, 'plant listener is removed after timeout')

  const cheatPlantingScenario = { crops: [], farmland: [], items: [], opened: [], deposits: [], closed: 0, activations: [], planted: new Map(), cheat: true }
  globalThis.farmScenario = cheatPlantingScenario
  bot = makeBot(cheatPlantingScenario)
  assert.equal(await tillAndSow(bot, 30, 0, 2, 'wheat'), true, 'cheat planting waits for authoritative farmland and crop updates')
  assert.deepEqual(cheatPlantingScenario.setblockCommands.filter(command => command.endsWith(' farmland') || command.endsWith(' wheat')).map(command => command.split(' ').at(-1)), ['wheat'], 'existing farmland is accepted and requested crop is still confirmed')
  assert.equal(bot.listenerCount('blockUpdate'), 0)
  for (const setblockMode of ['absent', 'wrong', 'cropAbsent', 'delayed']) {
    const scenario = { crops: [], farmland: [], items: [], opened: [], deposits: [], closed: 0, activations: [], planted: new Map(), cheat: true, baseBlockName: 'dirt', setblockMode }
    globalThis.farmScenario = scenario
    bot = makeBot(scenario)
    assert.equal(await withAcceleratedClock(() => tillAndSow(bot, 30, 0, 2, 'wheat')), setblockMode === 'delayed', `${setblockMode} cheat planting update handling`)
    assert.equal(bot.listenerCount('blockUpdate'), 0)
    if (setblockMode === 'absent' || setblockMode === 'wrong') {
      assert.equal(scenario.setblockCommands.filter(command => command.endsWith(' wheat')).length, 0, 'crop placement waits until farmland is confirmed')
    }
  }

  const docs = getSkillDocs()
  assert.ok(docs.some(doc => doc.startsWith('skills.tendNearbyFarm\n') && doc.includes('seedReserve')))
  const library = new SkillLibrary({}, null)
  await library.initSkillLibrary()
  const alwaysDocs = await library.getRelevantSkillDocs('build a wall', 0)
  assert.ok(!alwaysDocs.includes('skills.tendNearbyFarm'))
  assert.ok(alwaysDocs.includes('vision.lookAtPlayer'))
  assert.ok(alwaysDocs.includes('vision.lookAtPosition'))
  const farmDoc = library.skill_docs.find(doc => doc.startsWith('skills.tendNearbyFarm\n'))
  const fallbackAllDocs = await library.getRelevantSkillDocs('tend the farm', -1)
  assert.ok(fallbackAllDocs.includes(farmDoc), 'null embedding all-doc selection uses the docs themselves')
  library.skill_docs_embeddings = { [farmDoc]: [1] } // partial embedding map left by a failed embed operation
  const fallbackFarmDocs = await library.getRelevantSkillDocs('connected farmland harvest mature crops replant empty soil store produce', 1)
  assert.ok(fallbackFarmDocs.includes(farmDoc), 'null embedding fallback always scores full docs, even with partial vectors')
  library.skill_docs_embeddings = { [farmDoc]: [1] }
  library.embedding_model = { async embed() { return [1] } }
  assert.ok((await library.getRelevantSkillDocs('tend the farm', 1)).includes(farmDoc), 'farm docs remain selectable')
  console.log('farm skill tests passed')
}

async function main() {
  if (process.argv[2] === '--navigation-only') {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'mindcraft-focused-navigation-'))
    try { await testNavigation(path.join(temp, 'navigation-fixture')) }
    finally { await rm(temp, { recursive: true, force: true }) }
    return
  }
  if (process.argv[2] === '--interaction-confirmation-only') {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'mindcraft-focused-interaction-'))
    try {
      const fixture = path.join(temp, 'navigation-fixture')
      await setupNavigationFixture(fixture)
      await write(temp, 'node_modules/prismarine-item/package.json', '{"main":"index.js"}')
      await write(temp, 'node_modules/prismarine-item/index.js', 'module.exports = () => class Item { static toNotch(item) { return item ? { itemId: item.type, itemCount: item.count, addedComponentCount: 0, removedComponentCount: 0, components: [], removeComponents: [] } : { itemCount: 0, components: [], removeComponents: [] } } static fromNotch(item) { if (!item || item.present === false || item.itemCount === 0) return null; const type = item.itemId ?? item.blockId ?? item.type; const count = item.itemCount ?? item.count; return type == null ? null : { type, count, metadata: item.metadata ?? item.itemDamage ?? 0, stackSize: 64 } } };')
      runFixture(node, path.join(__dirname, 'interaction_confirmation.test.cjs'), [fixture])
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
    return
  }
  await runFixturesInParallel([
    // Longest fixtures start first; reach_position is split so its parts overlap.
    ...['1', '2', '3'].map(part => ({ script: 'reach_position.test.cjs', args: [part], label: `reach_position.test.cjs part ${part}` })),
    'agent_process.test.cjs',
    'agent_shutdown.test.cjs',
    'run_tests_output.test.cjs',
    'surface_navigation.test.cjs',
    'climbable_navigation.test.cjs',
    'pathfinder_fork.test.cjs',
    'navigation_ownership.test.cjs',
    'enemy_retreat.test.cjs',
    'entity_search.test.cjs',
    'skip_night.test.cjs',
    'tree_felling.test.cjs',
    'block_interaction.test.cjs',
    'native_sdk.test.cjs',
    'wiki.test.cjs',
    'codex_session.test.cjs',
    'ollama_contract.test.cjs',
    'state_poller.test.cjs',
    'camera_lifecycle.test.cjs',
    'vision_request_ownership.test.cjs',
    'vision_sdk_validation.test.cjs',
    'message_targets.test.cjs',
    {
      script: 'partial_read_capture.test.cjs',
      args: [path.join(repo, 'src/utils/partial_read_capture.js')],
    },
    'minecraft_protocol_overrides.test.mjs',
    'physics_collision.test.mjs',
    'place_store.test.cjs',
    'place_rpc.test.cjs',
    'block_placement.test.cjs',
    'targeted_sdk.test.cjs',
    'crafting_recipes.test.cjs',
    'chest_transfer.test.cjs',
    'place_actions.test.cjs',
    'place_agent.test.cjs',
    'action_manager.test.cjs',
    'operation_context.test.cjs',
    'diagnostics_store.test.cjs',
    'idle_scheduling.test.cjs',
    'generation_cancellation.test.cjs',
    'furnace_lifecycle.test.cjs',
    'recovery_replanning.test.cjs',
    'management_reconnect.test.cjs',
    'management_auth.test.cjs',
    'worker_task_registry.test.cjs',
    'world_observation.test.cjs',
    'shutdown_experiments.cjs',
  ])
  const temp = await mkdtemp(path.join(os.tmpdir(), 'mindcraft-owned-tests-'))
  try {
    const helper = path.join(temp, 'crafting_sync.js')
    await writeFile(helper, await readFile(path.join(repo, 'src/agent/library/crafting_sync.js')))
    await writeFile(path.join(temp, 'operation_context.js'), await readFile(path.join(repo, 'src/agent/library/operation_context.js')))
    await write(temp, 'node_modules/prismarine-item/package.json', '{"main":"index.js"}')
    await write(temp, 'node_modules/prismarine-item/index.js', 'module.exports = () => class Item { static toNotch(item) { return item ? { itemId: item.type, itemCount: item.count, addedComponentCount: 0, removedComponentCount: 0, components: [], removeComponents: [] } : { itemCount: 0, components: [], removeComponents: [] } } static fromNotch(item) { if (!item || item.present === false || item.itemCount === 0) return null; const type = item.itemId ?? item.blockId ?? item.type; const count = item.itemCount ?? item.count; return type == null ? null : { type, count, metadata: item.metadata ?? item.itemDamage ?? 0, stackSize: 64 } } };')
    const farmRoot = path.join(temp, 'farm-fixture')
    const navigationRoot = path.join(temp, 'navigation-fixture')
    await testFarm(farmRoot)
    await testNavigation(navigationRoot)
    await runFixturesInParallel([
      { script: 'crafting_sync.test.cjs', args: [helper] },
      { script: 'mining_sync.test.cjs', args: [path.join(repo, 'src/agent/library/mining_sync.js')] },
      { script: 'interaction_confirmation.test.cjs', args: [navigationRoot] },
      { script: 'mining_integration.test.cjs', args: [farmRoot] },
    ])
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })

module.exports = { runFixture }
