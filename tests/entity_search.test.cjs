'use strict'
// Entity searches with the real world.js distance filters: attackNearest/goToNearestEntity search
// the caller's radius (default 64, the observation range), a far target stays tracked in combat,
// and a miss names how far it looked and the nearest loaded match beyond that.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtemp, mkdir, readFile, writeFile, symlink, rm } = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { pathToFileURL } = require('node:url')
const { createRequire } = require('node:module')
const { moduleRoot } = require('./dependency_root.cjs')
const deps = moduleRoot(), req = createRequire(path.join(deps, 'package.json'))
const registry = req('prismarine-registry')('1.21.1'), Block = req('prismarine-block')(registry), Vec3 = req('vec3').Vec3

async function setup(root) {
  await mkdir(path.join(root, 'src/agent/library'), { recursive: true })
  await mkdir(path.join(root, 'src/utils'), { recursive: true })
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}')
  await symlink(deps, path.join(root, 'node_modules'))
  await writeFile(path.join(root, 'settings.js'), 'export default {}')
  await writeFile(path.join(root, 'src/agent/settings.js'), 'export default {}')
  await writeFile(path.join(root, 'src/utils/mcdata.js'), 'export const isHostile=e=>e.type==="hostile"; export const getBlockId=()=>1;')
  for (const name of ['skills', 'world', 'block_placement', 'block_interaction', 'operation_context', 'navigation_policy', 'navigation_progress', 'crafting_sync'])
    await writeFile(path.join(root, `src/agent/library/${name}.js`), await readFile(path.join(__dirname, `../src/agent/library/${name}.js`)))
  require('node:fs').cpSync(path.join(__dirname, '../src/vendor'), path.join(root, 'src/vendor'), { recursive: true })
}

function makeBot(mobs, { onAttack } = {}) {
  const bot = new EventEmitter()
  Object.assign(bot, { registry, game: { minY: 62, gameMode: 'survival' }, output: '', interrupt_code: false,
    entity: { id: 1, name: 'player', position: new Vec3(.5, 64, .5), height: 1.8, onGround: true },
    inventory: { items: () => [], slots: [] }, modes: { pause() {}, unpause() {}, isOn: () => false } })
  bot.entities = { 1: bot.entity }
  for (const mob of mobs) bot.entities[mob.id] = mob
  bot.nearestEntity = predicate => Object.values(bot.entities).filter(entity => entity !== bot.entity && predicate(entity))
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0] ?? null
  bot.blockAt = p => {
    const b = Block.fromStateId(registry.blocksByName[Math.floor(p.y) < 64 ? 'stone' : 'air'].defaultState)
    b.position = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
    return b
  }
  bot.equip = async item => { bot.heldItem = item }
  // A combat goal brings the bot next to the followed entity.
  bot.pathfinder = { async getPathTo() { return { status: 'success' } }, setMovements() {}, async goto() {}, stop() {},
    setGoal(goal) { this.goal = goal; if (goal?.entity) bot.entity.position = goal.entity.position.offset(-1, 0, 0) } }
  bot.getEquipmentDestSlot = slot => ({ hand: 36, 'off-hand': 45 })[slot]
  bot.lookAt = async () => {}
  bot.attack = async entity => { bot.attacked = entity; onAttack?.(entity, bot) }
  return bot
}
const mob = (id, name, x) => ({ id, name, type: 'hostile', height: 1.8, position: new Vec3(x, 64, .5) })

async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-entity-search-'))
  try {
    await setup(root)
    const skills = await import(pathToFileURL(path.join(root, 'src/agent/library/skills.js')))
    const { createOperationContext, operationResult, runOwnedOperation } = await import(pathToFileURL(path.join(root, 'src/agent/library/operation_context.js')))
    const owned = async (bot, body) => {
      const operation = createOperationContext({ id: 'entity-search', controller: new AbortController() }, { bot }, { intentEpoch: 1 }, 'entity-task')
      const value = await runOwnedOperation(operation, body)
      return { value, result: operationResult(operation).skillResults[0].result }
    }

    // A skeleton 40 blocks away is outside the former fixed 24-block search but within the
    // default radius, and stays tracked while the fight approaches it.
    const far = mob(7, 'skeleton', 40.5)
    const fighter = makeBot([mob(8, 'zombie', 5.5), far], { onAttack: (entity, bot) => setImmediate(() => bot.emit('entityDead', entity)) })
    const fought = await owned(fighter, () => skills.attackNearest(fighter, 'skeleton'))
    assert.equal(fought.value, true, fighter.output)
    assert.equal(fighter.attacked, far, 'the nearest skeleton is attacked, never the closer zombie')
    assert.match(fighter.output, /Successfully killed skeleton/)

    // A narrower radius misses it and names where the nearest one is.
    const narrow = makeBot([far])
    const missed = await owned(narrow, () => skills.attackNearest(narrow, 'skeleton', true, 16))
    assert.equal(missed.value, false)
    assert.equal(narrow.attacked, undefined)
    assert.equal(missed.result.code, 'target_not_found')
    assert.equal(missed.result.searchRadius, 16)
    assert.deepEqual(missed.result.nearestBeyond, { id: 7, name: 'skeleton', position: { x: 40.5, y: 64, z: 0.5 }, distance: 40 })
    assert.equal(missed.result.reason, 'Could not find any skeleton to attack within 16 blocks; the nearest loaded skeleton is 40 blocks away at (40.5, 64, 0.5).')

    // Nothing loaded at all says so instead of naming a position.
    const empty = makeBot([mob(8, 'zombie', 5.5)])
    const none = await owned(empty, () => skills.attackNearest(empty, 'skeleton'))
    assert.equal(none.value, false)
    assert.equal(empty.attacked, undefined, 'another mob type is never substituted')
    assert.deepEqual([none.result.code, none.result.searchRadius, none.result.nearestBeyond], ['target_not_found', 64, null])
    assert.equal(none.result.reason, 'Could not find any skeleton to attack within 64 blocks, and no skeleton is loaded farther away.')

    // goToNearestEntity reports the same miss details.
    const cows = makeBot([{ ...mob(9, 'cow', 30.5), type: 'animal' }])
    const unreached = await owned(cows, () => skills.goToNearestEntity(cows, 'cow', 2, 16))
    assert.equal(unreached.value, false)
    assert.deepEqual([unreached.result.code, unreached.result.searchRadius, unreached.result.nearestBeyond],
      ['target_not_found', 16, { id: 9, name: 'cow', position: { x: 30.5, y: 64, z: 0.5 }, distance: 30 }])
    assert.match(unreached.result.reason, /^Could not find any cow in 16 blocks; the nearest loaded cow is 30 blocks away/)
    console.log('entity search: default observation radius, far-target tracking, miss radius and nearest loaded match beyond it passed')
  } finally { await rm(root, { recursive: true, force: true }) }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
