'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { withAcceleratedClock } = require('./accelerated_clock.cjs')

function createBot(scenario) {
  globalThis.farmScenario = scenario
  const bot = new EventEmitter()
  bot.output = ''
  bot.registry = { items: [], itemsByName: { iron_ore: { id: 20 }, wheat: { id: 30 }, wheat_seeds: { id: 31 } } }
  bot.registry.items[10] = { name: 'raw_iron' }
  bot.registry.items[20] = { name: 'iron_ore' }
  bot.registry.items[30] = { name: 'wheat' }
  bot.registry.items[31] = { name: 'wheat_seeds' }
  bot.entity = { id: 1, position: { x: 0, y: 0, z: 0, floored() { return this }, offset() { return this }, clone() { return this } }, onGround: true }
  bot.pathfinder = { goals: [], setMovements() {}, getPathTo: () => ({ status: 'success' }),
    async goto(goal) { this.goals.push(goal) } }
  bot.inventory = { items: () => scenario.items ?? [], slots: scenario.items ?? [], emptySlotCount: () => scenario.emptySlots ?? 1 }
  bot.modes = { isOn: () => true }
  bot.tool = { async equipForBlock() { bot.heldItem = scenario.heldItem ?? { type: 1, enchants: [] } } }
  // collectBlock digs directly; the plugin's unbounded collect() is not used.
  bot.collectBlock = { async collect() { throw new Error('plugin collect must not be used') } }
  bot.dig = async block => {
    if (scenario.dig) return scenario.dig(block, bot)
    await scenario.collect(block, bot)
    scenario.collectBlocks.shift()
  }
  bot.entities = {}
  bot.nearestEntity = () => null
  bot.blockAt = position => scenario.currentAir
    ? { name: 'air', type: 0, position }
    : { name: scenario.collectBlocks[0]?.name ?? 'iron_ore', type: 15, position }
  bot.chat = () => {}
  return bot
}

function ore({ drops = [10], name = 'iron_ore' } = {}) {
  return {
    name,
    drops,
    position: { x: 1, y: 0, z: 0, offset(dx, dy, dz) { return { x: 1 + dx, y: dy, z: dz } } },
    canHarvest: () => true
  }
}

let nextEntityId = 10
function droppedItem(type = 10, x = 1.5) {
  return {
    id: nextEntityId++,
    position: { x, y: 0.5, z: 0.5, distanceTo(other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z) } },
    getDroppedItem() { return { type } }
  }
}

function spawnAndPickup(bot, entity = droppedItem()) {
  bot.emit('itemDrop', entity)
  bot.emit('playerCollect', bot.entity, entity)
}

// bot.entities as pickupNearbyItems reads it: an item is present while the fixture still reports it.
function entitiesOf(listItems) {
  return new Proxy({}, { get: (_, id) => listItems().find(item => item && String(item.id) === id) })
}

function scenarioFor(block, collect) {
  return { collectBlocks: [block], currentAir: false, collect }
}

async function main() {
  const root = path.resolve(process.argv[2])
  const { collectBlock, pickupNearbyItems } = await import(pathToFileURL(path.join(root, 'src/agent/library/skills.js')))

  // An inventory increase alone or another player's pickup is not a target collection.
  for (const pickup of ['none', 'other-player']) {
    const scenario = scenarioFor(ore(), async (_block, bot) => {
      const entity = droppedItem()
      bot.emit('itemDrop', entity)
      if (pickup === 'other-player') bot.emit('playerCollect', { id: 2 }, entity)
      scenario.currentAir = true
    })
    const bot = createBot(scenario)
    assert.equal(await withAcceleratedClock(() => collectBlock(bot, 'iron_ore')), false)
    assert.equal(bot.listenerCount('itemDrop'), 0)
    assert.equal(bot.listenerCount('playerCollect'), 0)
    assert.equal(bot.listenerCount('blockUpdate'), 0)
  }
  // Chest storage before or after a target pickup does not replace the authoritative collect packet.
  for (const storage of ['before', 'after']) {
    const scenario = scenarioFor(ore(), async (_block, bot) => {
      if (storage === 'before') bot.inventory.slots.length = 0
      const entity = droppedItem()
      bot.emit('itemDrop', entity)
      bot.emit('playerCollect', bot.entity, entity)
      if (storage === 'after') bot.inventory.slots.length = 0
      scenario.currentAir = true
    })
    scenario.items = [{ name: 'raw_iron', type: 10, count: 20 }]
    const bot = createBot(scenario)
    // An ore within the near goal is dug from where the bot stands; a farther one is approached first.
    if (storage === 'after') {
      bot.entity.position.x = -3
      bot.pathfinder.goto = async function (goal) { this.goals.push(goal); bot.entity.position.x = 0 }
    }
    assert.equal(await collectBlock(bot, 'iron_ore'), true, `pickup remains confirmed when storage occurs ${storage} it\n${bot.output}`)
    if (storage === 'before') assert.equal(bot.pathfinder.goals.length, 0, 'an ore already in reach is dug without a route')
    else {
      assert.equal(bot.pathfinder.goals.length, 1)
      assert.equal(bot.pathfinder.goals[0].range, 2, 'ore collection first uses a dig-enabled near goal')
    }
  }
  // Slot movement without a playerCollect packet is not a pickup, in either update order.
  for (const destinationFirst of [true, false]) {
    const scenario = scenarioFor(ore(), async (_block, bot) => {
      const entity = droppedItem()
      bot.emit('itemDrop', entity)
      if (destinationFirst) {
        bot.inventory.slots.push({ name: 'raw_iron', type: 10, count: 1 })
        bot.inventory.slots.shift()
      } else {
        bot.inventory.slots.shift()
        bot.inventory.slots.push({ name: 'raw_iron', type: 10, count: 1 })
      }
      scenario.currentAir = true
    })
    scenario.items = [{ name: 'raw_iron', type: 10, count: 1 }]
    assert.equal(await withAcceleratedClock(() => collectBlock(createBot(scenario), 'iron_ore')), false)
  }

  // Unrelated drops, even with the right item type, are outside the target block radius.
  {
    const scenario = scenarioFor(ore(), async (_block, bot) => {
      const entity = droppedItem(10, 10)
      bot.emit('itemDrop', entity)
      bot.emit('playerCollect', bot.entity, entity)
      scenario.currentAir = true
    })
    assert.equal(await withAcceleratedClock(() => collectBlock(createBot(scenario), 'iron_ore')), false)
  }

  // Matching nearby drop pickup plus server target-air confirms; either signal alone fails.
  {
    const scenario = scenarioFor(ore(), async (_block, bot) => {
      spawnAndPickup(bot)
      scenario.currentAir = true
    })
    const bot = createBot(scenario)
    assert.equal(await collectBlock(bot, 'iron_ore'), true)
    assert.match(bot.output, /Collected 1 iron_ore/)
    assert.equal(bot.listenerCount('itemDrop'), 0)
  }
  {
    const scenario = scenarioFor(ore(), async (_block, bot) => spawnAndPickup(bot))
    assert.equal(await withAcceleratedClock(() => collectBlock(createBot(scenario), 'iron_ore')), false)
  }

  // Static drops and held silk-touch enchantments select distinct item IDs.
  {
    const scenario = scenarioFor(ore(), async (_block, bot) => {
      spawnAndPickup(bot, droppedItem(20))
      scenario.currentAir = true
    })
    const bot = createBot(scenario)
    bot.tool.equipForBlock = async () => { bot.heldItem = { type: 1, enchants: [{ name: 'silk_touch', lvl: 1 }] } }
    assert.equal(await collectBlock(bot, 'iron_ore'), true)
  }
  {
    const scenario = scenarioFor(ore(), async (_block, bot) => {
      spawnAndPickup(bot, droppedItem(10))
      scenario.currentAir = true
    })
    const bot = createBot(scenario)
    bot.tool.equipForBlock = async () => { bot.heldItem = { type: 1, enchants: [{ name: 'silk_touch', lvl: 1 }] } }
    assert.equal(await withAcceleratedClock(() => collectBlock(bot, 'iron_ore')), false)
  }

  // Mature wheat can produce wheat even when its guaranteed seed drop is absent.
  {
    const wheat = ore({ name: 'wheat', drops: [31] })
    const scenario = scenarioFor(wheat, async () => { throw new Error('wheat uses manual collection') })
    scenario.dig = async (_block, bot) => {
      spawnAndPickup(bot, droppedItem(30))
      scenario.currentAir = true
    }
    assert.equal(await collectBlock(createBot(scenario), 'wheat'), true)
  }
  {
    const scenario = scenarioFor(ore(), async (_block, bot) => {
      spawnAndPickup(bot, droppedItem(20))
      scenario.currentAir = true
    })
    assert.equal(await withAcceleratedClock(() => collectBlock(createBot(scenario), 'iron_ore')), false)
  }

  // Block count and partial-success behavior are preserved for num > 1.
  {
    const first = ore()
    const second = ore({ name: 'deepslate_iron_ore' })
    const scenario = {
      collectBlocks: [first, second], currentAir: false,
      async collect(_block, bot) {
        if (scenario.collectBlocks.length === 2) {
          spawnAndPickup(bot)
          scenario.currentAir = true
        } else {
          scenario.currentAir = true
        }
      }
    }
    const bot = createBot(scenario)
    assert.equal(await withAcceleratedClock(() => collectBlock(bot, 'iron_ore', 2)), true)
    assert.match(bot.output, /Collected 1 iron_ore/)
  }

  // Native results separate requested, confirmed and remaining blocks; legacy stays boolean.
  const skills = await import(pathToFileURL(path.join(root, 'src/agent/library/skills.js')))
  const { createOperationContext, operationResult, runOwnedOperation } = await import(pathToFileURL(path.join(root, 'src/agent/library/operation_context.js')))
  const { createNativeSdk } = await import(pathToFileURL(path.join(root, 'src/agent/library/native_sdk.js')))
  const owned = async (bot, body) => {
    const owner = createOperationContext({ id: 1, controller: new AbortController() }, { bot }, { intentEpoch: 0 })
    const value = await runOwnedOperation(owner, body)
    return { value, operation: operationResult(owner) }
  }
  const pickupScenario = count => ({
    collectBlocks: Array.from({ length: count }, () => ore()), currentAir: false,
    async collect(block, bot) {
      const entity = droppedItem()
      entity.getDroppedItem = () => ({ type: 10, name: 'raw_iron', count: 1 })
      spawnAndPickup(bot, entity)
      bot.emit('blockUpdate', { position: block.position }, { type: 0, name: 'air' })
    }
  })
  {
    const bot = createBot(pickupScenario(1))
    const sdk = createNativeSdk({ bot, skills })
    const { value, operation } = await owned(bot, () => sdk.skills.collectBlock({ blockType: 'iron_ore', count: 10 }))
    assert.equal(value.ok, false, '1 of 10 collected blocks is not native success')
    assert.equal(value.status, 'partial')
    assert.equal(value.code, 'not_found')
    assert.equal(value.unit, 'block')
    assert.deepEqual([value.requestedQuantity, value.confirmedQuantity, value.remainingQuantity], [10, 1, 9])
    assert.deepEqual(value.collectedItems, { raw_iron: 1 }, 'picked-up drops are a separate observation from block quantity')
    assert.equal(operation.skillResults.find(call => call.skill === 'skills.collectBlock').result.code, 'not_found', 'the same outcome reaches skillResults')
    const legacyBot = createBot(pickupScenario(1))
    const legacy = await owned(legacyBot, () => collectBlock(legacyBot, 'iron_ore', 10))
    assert.equal(legacy.value, true, 'legacy partial collection keeps its boolean contract')
  }
  {
    const bot = createBot(pickupScenario(2))
    const sdk = createNativeSdk({ bot, skills })
    const { value } = await owned(bot, () => sdk.skills.collectBlock({ blockType: 'iron_ore', count: 2 }))
    assert.equal(value.ok, true)
    assert.equal(value.status, 'complete')
    assert.deepEqual([value.requestedQuantity, value.confirmedQuantity, value.remainingQuantity], [2, 2, 0])
  }
  {
    const scenario = scenarioFor(ore(), async () => {})
    const bot = createBot(scenario)
    bot.tool.equipForBlock = async () => { bot.heldItem = null }
    scenario.collectBlocks[0].canHarvest = () => false
    const { value } = await owned(bot, () => createNativeSdk({ bot, skills }).skills.collectBlock({ blockType: 'iron_ore', count: 3 }))
    assert.equal(value.ok, false)
    assert.equal(value.status, 'failed')
    assert.equal(value.code, 'missing_tool')
    assert.deepEqual([value.requestedQuantity, value.confirmedQuantity, value.remainingQuantity], [3, 0, 3])
  }

  // Item quantity, self-feeding and held-use contracts on the same owned native path.
  const itemBot = items => {
    const bot = createBot({ collectBlocks: [], items })
    bot.inventory.findInventoryItem = name => items.find(item => item.name === name && item.count > 0) ?? null
    bot.inventory.items = () => items.filter(item => item.count > 0)
    bot.toss = async (type, _metadata, count) => { items.find(item => item.type === type).count -= count }
    bot.equip = async item => { bot.heldItem = item }
    bot.unequip = async () => {}
    bot.game = { gameMode: 'survival' }
    bot.food = 10
    return bot
  }
  {
    const bot = itemBot([{ name: 'oak_log', type: 5, count: 2 }])
    const { value } = await owned(bot, () => createNativeSdk({ bot, skills }).skills.discard({ itemName: 'oak_log', quantity: 10 }))
    assert.equal(value.ok, false, '2 of 10 discarded items is not native success')
    assert.equal(value.status, 'partial')
    assert.equal(value.code, 'insufficient_items')
    assert.deepEqual([value.unit, value.requestedQuantity, value.confirmedQuantity, value.remainingQuantity], ['item', 10, 2, 8])
    const full = itemBot([{ name: 'oak_log', type: 5, count: 4 }])
    const complete = await owned(full, () => createNativeSdk({ bot: full, skills }).skills.discard({ itemName: 'oak_log', quantity: 3 }))
    assert.deepEqual([complete.value.ok, complete.value.status, complete.value.confirmedQuantity], [true, 'complete', 3])
    const legacyBot = itemBot([{ name: 'oak_log', type: 5, count: 2 }])
    assert.equal((await owned(legacyBot, () => skills.discard(legacyBot, 'oak_log', 10))).value, true, 'legacy discard stays boolean')
  }
  {
    const eaten = []
    const foods = items => {
      const bot = itemBot(items)
      bot.registry.foodsByName = { apple: { foodPoints: 4 }, bread: { foodPoints: 5 }, rotten_flesh: { foodPoints: 4 }, golden_apple: { foodPoints: 4 } }
      bot.consume = async () => { eaten.push(bot.heldItem.name); bot.heldItem.count-- }
      return bot
    }
    const bot = foods([{ name: 'rotten_flesh', type: 1, count: 3 }, { name: 'apple', type: 2, count: 1 }, { name: 'golden_apple', type: 3, count: 1 }])
    const sdk = createNativeSdk({ bot, skills })
    const first = await owned(bot, () => sdk.skills.consume())
    assert.deepEqual([first.value.ok, first.value.status, first.value.itemName], [true, 'complete', 'apple'], 'omitted itemName selects eligible food')
    const empty = await owned(bot, () => sdk.skills.consume({ itemName: '' }))
    assert.deepEqual([empty.value.ok, empty.value.code], [false, 'no_food'], 'excluded foods are never default choices')
    const explicit = await owned(bot, () => sdk.skills.consume({ itemName: 'rotten_flesh' }))
    assert.deepEqual([explicit.value.ok, explicit.value.itemName], [true, 'rotten_flesh'], 'an explicit item is used as named')
    const missing = await owned(bot, () => sdk.skills.consume({ itemName: 'bread' }))
    assert.deepEqual([missing.value.ok, missing.value.code], [false, 'missing_item'], 'a missing explicit item never substitutes another food')
    assert.deepEqual(eaten, ['apple', 'rotten_flesh'])
    const best = foods([{ name: 'apple', type: 2, count: 1 }, { name: 'bread', type: 4, count: 1 }])
    assert.equal((await owned(best, () => createNativeSdk({ bot: best, skills }).skills.consume())).value.itemName, 'bread')
  }
  {
    const villager = { id: 7, entityType: 99, metadata: [], position: { x: 0, y: 0, z: 0 } }
    const tradeBot = maxUses => {
      const items = [{ name: 'emerald', type: 60, metadata: 0, count: 20 }]
      const bot = itemBot(items)
      bot.registry.entitiesByName = { villager: { id: 99 } }
      bot.registry.items[61] = { name: 'bread' }
      bot.entities = { 7: villager }
      bot.entity.position.distanceTo = () => 1
      const trade = { inputItem1: { type: 60, metadata: 0, count: 1, displayName: 'Emerald' }, outputItem: { type: 61, count: 2, displayName: 'Bread' },
        maximumNbTradeUses: maxUses, nbTradeUses: 0, disabled: false }
      bot.openVillager = async () => ({ trades: [trade], slots: items, close() {} })
      bot.trade = async (_window, _index, times) => {
        const bread = items.find(item => item.name === 'bread') ?? items[items.push({ name: 'bread', type: 61, count: 0 }) - 1]
        bread.count += times * 2
      }
      return bot
    }
    const limited = tradeBot(2)
    const { value } = await owned(limited, () => createNativeSdk({ bot: limited, skills }).skills.tradeWithVillager({ entityId: 7, index: 1, times: 10 }))
    assert.equal(value.ok, false, '2 of 10 trades is not native success')
    assert.deepEqual([value.status, value.code, value.unit], ['partial', 'trade_limit', 'trade'])
    assert.deepEqual([value.requestedQuantity, value.confirmedQuantity, value.remainingQuantity], [10, 2, 8])
    const open = tradeBot(10)
    const complete = await owned(open, () => createNativeSdk({ bot: open, skills }).skills.tradeWithVillager({ entityId: 7, index: 1, times: 3 }))
    assert.deepEqual([complete.value.ok, complete.value.status, complete.value.confirmedQuantity], [true, 'complete', 3])
  }
  {
    const useBot = () => {
      const bot = itemBot([{ name: 'bow', type: 70, count: 1 }, { name: 'shield', type: 71, count: 1 }])
      bot.entities = { 9: { id: 9, height: 2, position: { x: 3, y: 0, z: 0, offset(dx, dy, dz) { return { x: 3 + dx, y: dy, z: dz } } } } }
      bot.packets = []
      bot.lookAt = async point => { bot.packets.push(['look', point.y]) }
      bot.activateItem = offHand => { bot.usingHeldItem = true; bot.packets.push(['use', offHand]) }
      bot.deactivateItem = () => { bot.usingHeldItem = false; bot.packets.push(['release']) }
      return bot
    }
    const once = useBot()
    const single = await owned(once, () => createNativeSdk({ bot: once, skills }).skills.useItem({ itemName: 'bow' }))
    assert.deepEqual([single.value.ok, single.value.released, single.value.effect], [true, true, 'not_observed'], 'input success is not a hit claim')
    assert.deepEqual(once.packets, [['use', false], ['release']], 'a one-shot use never leaves the item in use')
    const held = useBot()
    const hold = await owned(held, () => createNativeSdk({ bot: held, skills }).skills.useItem({ itemName: 'bow', holdMs: 60, entity: held.entities[9] }))
    assert.equal(hold.value.ok, true)
    assert.ok(hold.value.heldMs >= 50, 'the requested hold elapses before release')
    assert.deepEqual(held.packets, [['look', 1], ['use', false], ['release']], 'aim, use and release happen in one call')
    const missing = useBot()
    missing.entities = {}
    const gone = await owned(missing, () => createNativeSdk({ bot: missing, skills }).skills.useItem({ itemName: 'bow', entity: { id: 9, position: { x: 0, y: 0, z: 0 } } }))
    assert.deepEqual([gone.value.ok, gone.value.code], [false, 'target_not_found'])
    assert.deepEqual(missing.packets, [], 'an absent target sends no use input')
    const cancelled = useBot()
    const controller = new AbortController()
    const owner = createOperationContext({ id: 2, controller }, { bot: cancelled }, { intentEpoch: 0 })
    const running = runOwnedOperation(owner, () => createNativeSdk({ bot: cancelled, skills }).skills.useItem({ itemName: 'shield', hand: 'off', holdMs: 5000 }))
    setTimeout(() => { cancelled.interrupt_code = true; controller.abort('stop') }, 40)
    const result = await running
    assert.deepEqual([result.ok, result.code], [false, 'cancelled'])
    assert.equal(cancelled.usingHeldItem, false, 'cancellation releases the held item')
    assert.deepEqual(cancelled.packets, [['use', true], ['release']])
  }

  // An approach failure ends the collection with its navigation cause and the confirmed counts.
  {
    const { createOperationContext, operationResult, runOwnedOperation } = await import(pathToFileURL(path.join(root, 'src/agent/library/operation_context.js')))
    const scenario = scenarioFor(ore(), async () => { throw new Error('unreachable target must not be dug') })
    scenario.collectBlocks.push(ore())
    const bot = createBot(scenario)
    bot.entity.position.x = -3
    let approaches = 0
    bot.pathfinder.goto = async () => {
      approaches++
      bot.emit('path_update', { status: 'noPath', path: [] })
      throw new Error('No path to the goal!')
    }
    const owner = createOperationContext({ id: 'collect-approach', controller: new AbortController() }, { bot }, { intentEpoch: 0 })
    assert.equal(await runOwnedOperation(owner, () => collectBlock(bot, 'iron_ore', 3)), false)
    assert.equal(approaches, 1, 'a failed approach is not retried for the remaining count')
    const result = operationResult(owner).skillResults.find(call => call.skill === 'skills.collectBlock').result
    assert.equal(result.code, 'route_not_found')
    assert.equal(result.failedPhase, 'approach')
    assert.deepEqual(result.target.position, { x: 1, y: 0, z: 0 })
    assert.equal(result.navigation.code, 'route_not_found')
    assert.deepEqual([result.confirmedQuantity, result.remainingQuantity], [0, 3])
  }

  // A drop that cannot be reached leaves the broken block unconfirmed and does not end the collection.
  {
    const scenario = scenarioFor(ore(), async () => { scenario.currentAir = true })
    const bot = createBot(scenario)
    const unreachable = { id: 80, name: 'item', position: { x: 2, y: 0, z: 0 } }
    bot.nearestEntity = () => unreachable
    bot.entities = entitiesOf(() => [unreachable])
    bot.pathfinder.goto = async goal => {
      if (goal.constructor.name === 'GoalFollow') throw new Error('item is unreachable')
    }
    assert.equal(await withAcceleratedClock(() => collectBlock(bot, 'iron_ore')), false)
    assert.match(bot.output, /Could not pick up nearby items/)
    assert.doesNotMatch(bot.output, /Failed to collect/)
  }
  // Pickup enters an open item cell (hole bottom) but stands on top of a partial block instead of digging it.
  for (const [boundingBox, range] of [['empty', 0], ['block', 1]]) {
    const scenario = scenarioFor(ore(), async () => {})
    const bot = createBot(scenario)
    const resting = { id: 81, name: 'item', position: { x: 2, y: 0.9375, z: 0 } }
    bot.nearestEntity = () => resting
    bot.entities = entitiesOf(() => [resting])
    bot.blockAt = position => ({ name: 'farmland', type: 60, position, boundingBox })
    // Only the goal choice matters here; the fixture goal cannot run a route.
    await pickupNearbyItems(bot).catch(() => {})
    assert.deepEqual(scenario.followRanges, [range], `item cell boundingBox ${boundingBox}`)
  }
  // A drop reported in the broken log's cell high above the floor is routed to where it lands
  // (mindcraft-qa regress-tall-tree: routes to its air cell timed out once per log).
  {
    const scenario = scenarioFor(ore(), async () => {})
    const bot = createBot(scenario)
    const high = { id: 82, name: 'item', position: { x: 1.5, y: 5.2, z: 0.5 } }
    bot.nearestEntity = () => high
    bot.entities = entitiesOf(() => [high])
    bot.blockAt = position => ({ name: position.y < 0 ? 'stone' : 'air', type: 0, position, boundingBox: position.y < 0 ? 'block' : 'empty' })
    await pickupNearbyItems(bot).catch(() => {})
    assert.deepEqual(scenario.followYs, [0], 'the pickup route targets the cell the drop lands in')
  }
  // Arriving there before the drop does, the pickup waits for it to fall in.
  {
    const scenario = scenarioFor(ore(), async () => {})
    scenario.routableFollow = true
    const bot = createBot(scenario)
    const item = { id: 83, name: 'item', position: { x: 1.5, y: 5.2, z: 0.5 } }
    let landed = false
    bot.nearestEntity = () => landed ? null : item
    bot.entities = entitiesOf(() => landed ? [] : [item])
    bot.blockAt = position => ({ name: position.y < 0 ? 'stone' : 'air', type: 0, position, boundingBox: position.y < 0 ? 'block' : 'empty' })
    bot.pathfinder.goto = async () => { setTimeout(() => { bot.emit('playerCollect', bot.entity, item); landed = true }, 1200) }
    assert.equal(await pickupNearbyItems(bot), true)
    assert.match(bot.output, /Picked up 1 items/, 'a drop still falling onto the bot is picked up')
  }
  // A drop that rolls to the next cell lower while the bot walks is routed to again at its new landing cell.
  {
    const scenario = scenarioFor(ore(), async () => {})
    scenario.routableFollow = true
    const bot = createBot(scenario)
    const item = { id: 90, name: 'item', position: { x: 1.5, y: 0.5, z: 0.5 } }
    let floorY = 0
    let gone = false
    const goals = []
    bot.nearestEntity = () => gone ? null : item
    bot.entities = entitiesOf(() => gone ? [] : [item])
    bot.blockAt = position => ({ name: position.y < floorY ? 'stone' : 'air', type: 0, position, boundingBox: position.y < floorY ? 'block' : 'empty' })
    bot.pathfinder.goto = async goal => {
      goals.push(goal.entity.position)
      if (goals.length === 1) {
        floorY = -1
        item.position = { x: 2.5, y: -0.5, z: 0.5 }
      } else {
        bot.emit('playerCollect', bot.entity, item)
        gone = true
      }
    }
    assert.equal(await pickupNearbyItems(bot), true)
    assert.deepEqual(goals.map(position => [position.x, position.y]), [[1.5, 0], [2.5, -1]], 'the second route targets the new landing cell')
    assert.match(bot.output, /Picked up 1 items/)
  }
  // An item at rest within the pickup box is collected without a route; one that is not then gets a route.
  for (const collectsInPlace of [true, false]) {
    const scenario = scenarioFor(ore(), async () => {})
    scenario.routableFollow = true
    const bot = createBot(scenario)
    bot.entity.position.distanceTo = () => 1
    const beside = { id: 93, name: 'item', position: { x: 1.2, y: 0.1, z: 0.5 } }
    let picked = false
    const goals = []
    bot.nearestEntity = predicate => !picked && predicate(beside) ? beside : null
    bot.entities = entitiesOf(() => picked ? [] : [beside])
    bot.blockAt = position => ({ name: position.y < 0 ? 'stone' : 'air', type: 0, position, boundingBox: position.y < 0 ? 'block' : 'empty' })
    const collect = () => { bot.emit('playerCollect', bot.entity, beside); picked = true }
    bot.pathfinder.goto = async goal => { goals.push(goal.entity.position.x); collect() }
    assert.equal(await withAcceleratedClock(() => {
      if (collectsInPlace) setTimeout(collect, 300)
      return pickupNearbyItems(bot)
    }), true)
    assert.deepEqual(goals, collectsInPlace ? [] : [1.2], collectsInPlace ? 'a drop within the pickup box needs no route' : 'a drop not collected in place is routed to')
    assert.match(bot.output, /Picked up 1 items/)
  }
  // An item that stays put after its route is skipped once, and the next item is still picked up.
  {
    const scenario = scenarioFor(ore(), async () => {})
    scenario.routableFollow = true
    const bot = createBot(scenario)
    bot.entity.position.distanceTo = () => 1
    const stuck = { id: 91, name: 'item', position: { x: 1.5, y: 0.5, z: 0.5 } }
    const other = { id: 92, name: 'item', position: { x: 3.5, y: 0.5, z: 0.5 } }
    const picked = new Set()
    const goals = []
    bot.nearestEntity = predicate => [stuck, other].find(item => !picked.has(item) && predicate(item))
    bot.entities = entitiesOf(() => [stuck, other].filter(item => !picked.has(item)))
    bot.blockAt = position => ({ name: position.y < 0 ? 'stone' : 'air', type: 0, position, boundingBox: position.y < 0 ? 'block' : 'empty' })
    bot.pathfinder.goto = async goal => {
      goals.push(goal.entity.position.x)
      if (goal.entity.position.x === other.position.x) { bot.emit('playerCollect', bot.entity, other); picked.add(other) }
    }
    assert.equal(await pickupNearbyItems(bot), true)
    assert.deepEqual(goals, [1.5, 3.5], 'the stuck item is routed to once, then the next item')
    assert.match(bot.output, /Picked up 1 items\. Skipped 1 unreachable items/)
  }
  // Another item becoming the nearer one does not mean the one routed to was picked up: it is routed to again
  // where it rolled to, and the other item is collected afterwards.
  {
    const scenario = scenarioFor(ore(), async () => {})
    scenario.routableFollow = true
    const bot = createBot(scenario)
    bot.entity.position.distanceTo = () => 1
    const first = { id: 93, name: 'item', position: { x: 1.5, y: 0.5, z: 0.5 } }
    const second = { id: 94, name: 'item', position: { x: 5.5, y: 0.5, z: 0.5 } }
    const gone = new Set()
    let secondNearer = false
    const live = () => [first, second].filter(item => !gone.has(item))
    const take = item => { bot.emit('playerCollect', bot.entity, item); gone.add(item) }
    bot.entities = entitiesOf(live)
    bot.nearestEntity = predicate => (secondNearer ? [second, first] : [first, second]).find(item => !gone.has(item) && predicate(item))
    const goals = []
    bot.pathfinder.goto = async goal => {
      goals.push(goal.entity.position.x)
      if (goals.length === 1) {
        // The first item stays through the wait but rolled on, and the second is now the nearer one.
        secondNearer = true
        first.position = { x: 3.5, y: 0.5, z: 0.5 }
      } else if (goal.entity.position.x === first.position.x) take(first)
      else take(second)
    }
    bot.blockAt = position => ({ name: position.y < 0 ? 'stone' : 'air', type: 0, position, boundingBox: position.y < 0 ? 'block' : 'empty' })
    assert.equal(await pickupNearbyItems(bot), true)
    assert.deepEqual(goals, [1.5, 3.5, 5.5], 'the first item is followed to where it rolled before the second is routed to')
    assert.match(bot.output, /Picked up 2 items\.(?! Skipped)/)
    assert.equal(bot.listenerCount('playerCollect'), 0)
  }
  // An item vanishing without the bot's collect packet (despawn, another player) is not counted as a pickup.
  for (const collector of ['none', 'other-player']) {
    const scenario = scenarioFor(ore(), async () => {})
    scenario.routableFollow = true
    const bot = createBot(scenario)
    bot.entity.position.distanceTo = () => 1
    const item = { id: 95, name: 'item', position: { x: 1.5, y: 0.5, z: 0.5 } }
    let gone = false
    bot.entities = entitiesOf(() => gone ? [] : [item])
    bot.nearestEntity = predicate => (gone ? undefined : [item].find(predicate))
    bot.blockAt = position => ({ name: position.y < 0 ? 'stone' : 'air', type: 0, position, boundingBox: position.y < 0 ? 'block' : 'empty' })
    bot.pathfinder.goto = async () => {
      if (collector === 'other-player') bot.emit('playerCollect', { id: 2 }, item)
      gone = true
    }
    assert.equal(await pickupNearbyItems(bot), true)
    assert.match(bot.output, /Picked up 0 items/, collector)
    assert.equal(bot.listenerCount('playerCollect'), 0)
  }
  // An interrupt arriving as the item vanishes ends the pickup before another item is routed to.
  {
    const scenario = scenarioFor(ore(), async () => {})
    scenario.routableFollow = true
    const bot = createBot(scenario)
    bot.entity.position.distanceTo = () => 1
    const first = { id: 96, name: 'item', position: { x: 1.5, y: 0.5, z: 0.5 } }
    const second = { id: 97, name: 'item', position: { x: 3.5, y: 0.5, z: 0.5 } }
    const gone = new Set()
    bot.entities = entitiesOf(() => [first, second].filter(item => !gone.has(item)))
    bot.nearestEntity = predicate => [first, second].find(item => !gone.has(item) && predicate(item))
    bot.blockAt = position => ({ name: position.y < 0 ? 'stone' : 'air', type: 0, position, boundingBox: position.y < 0 ? 'block' : 'empty' })
    const goals = []
    bot.pathfinder.goto = async goal => {
      goals.push(goal.entity.position.x)
      // Both land while the pickup waits for the item.
      setTimeout(() => {
        bot.emit('playerCollect', bot.entity, first)
        gone.add(first)
        bot.interrupt_code = true
      }, 20)
    }
    assert.equal(await pickupNearbyItems(bot), true)
    assert.deepEqual(goals, [1.5], 'no route is drawn to the second item after the interrupt')
    assert.match(bot.output, /Picked up 1 items/)
  }
  // The block is re-read after the approach, so a state change does not reach dig as a stale target.
  {
    const scenario = scenarioFor(ore(), async block => {
      assert.equal(block.stateId, 2)
      spawnAndPickup(bot)
      scenario.currentAir = true
    })
    const bot = createBot(scenario)
    const blockAt = bot.blockAt
    bot.blockAt = position => ({ ...blockAt(position), stateId: 2 })
    assert.equal(await collectBlock(bot, 'iron_ore'), true)
  }
  // A target that disappears during the approach is skipped without using up the count.
  {
    const first = ore()
    const second = ore()
    second.position = { x: 2, y: 0, z: 0, offset(dx, dy, dz) { return { x: 2 + dx, y: dy, z: dz } } }
    const dug = []
    const scenario = {
      collectBlocks: [first, second], currentAir: false,
      async collect(block, bot) {
        dug.push(block.position.x)
        spawnAndPickup(bot, droppedItem(10, 2.5))
      }
    }
    const bot = createBot(scenario)
    // The first target is already gone; the second one is gone once it is dug.
    bot.blockAt = position => position.x === 2 && dug.length === 0
      ? { name: 'iron_ore', type: 15, position }
      : { name: 'air', type: 0, position }
    assert.equal(await collectBlock(bot, 'iron_ore'), true)
    assert.deepEqual(dug, [2])
  }
  // Blocks with no listed drops, or only "air", are confirmed by the server update alone.
  for (const drops of [[], [0]]) {
    const scenario = scenarioFor(ore({ drops }), async () => { scenario.currentAir = true })
    assert.equal(await collectBlock(createBot(scenario), 'iron_ore'), true)
  }
  // A block replaced by water counts as removed.
  {
    const scenario = scenarioFor(ore({ drops: [] }), async () => { scenario.water = true })
    const bot = createBot(scenario)
    const blockAt = bot.blockAt
    bot.blockAt = position => scenario.water ? { name: 'water', type: 26, position } : blockAt(position)
    assert.equal(await collectBlock(bot, 'iron_ore'), true)
  }
  // A full inventory stops before digging; a stack with room for the drop does not.
  {
    const scenario = scenarioFor(ore(), async () => { throw new Error('must not dig with no room') })
    scenario.emptySlots = 0
    scenario.items = [{ type: 10, count: 64, stackSize: 64 }]
    const bot = createBot(scenario)
    assert.equal(await collectBlock(bot, 'iron_ore'), false)
    assert.match(bot.output, /Inventory full/)
  }
  {
    const scenario = scenarioFor(ore(), async (_block, bot) => {
      spawnAndPickup(bot)
      scenario.currentAir = true
    })
    scenario.emptySlots = 0
    scenario.items = [{ type: 10, count: 63, stackSize: 64 }]
    assert.equal(await collectBlock(createBot(scenario), 'iron_ore'), true)
  }
  // A failed approach to a hand-collected block returns its cause and does not retry.
  {
    const scenario = scenarioFor(ore({ name: 'wheat', drops: [31] }), async () => { throw new Error('must not dig') })
    const bot = createBot(scenario)
    bot.entity.position.x = -3
    let approaches = 0
    bot.pathfinder.goto = async () => { approaches++; throw new Error('no route') }
    assert.equal(await collectBlock(bot, 'wheat', 3), false)
    assert.equal(approaches, 1)
    assert.match(bot.output, /Failed to collect wheat/)
  }
  // Short ore names include both real ore variants.
  for (const [short, name] of [['lapis_lazuli', 'lapis_ore'], ['lapis_lazuli', 'deepslate_lapis_ore'], ['iron', 'deepslate_iron_ore']]) {
    const scenario = scenarioFor(ore({ name }), async (_block, bot) => {
      spawnAndPickup(bot)
      scenario.currentAir = true
    })
    assert.equal(await collectBlock(createBot(scenario), short), true, `${short} finds ${name}`)
  }

  // Pickup enters the item's own cell: range 1 can stop at the rim above an item in a mined hole.
  {
    const scenario = scenarioFor(ore(), async (_block, bot) => {
      spawnAndPickup(bot)
      scenario.currentAir = true
    })
    const bot = createBot(scenario)
    const hole = { id: 84, name: 'item', position: { x: 1.5, y: -1, z: 0.5 } }
    bot.nearestEntity = () => hole
    bot.entities = entitiesOf(() => [hole])
    assert.equal(await collectBlock(bot, 'iron_ore'), true)
    assert.deepEqual(scenario.followRanges, [0])
  }

  // The block under the feet is an ordinary target unless it is the only support over a drop
  // (mindcraft-qa regress-ravine-detour fell from y=71 to y=40).
  for (const [floor, collects] of [[-5, true], [-6, false]]) {
    const scenario = scenarioFor({ ...ore(), position: { x: 0, y: -1, z: 0, offset(dx, dy, dz) { return { x: dx, y: dy - 1, z: dz } } } },
      async (_block, bot) => {
        const drop = droppedItem(10, 0.5)
        drop.position.y = -0.5
        spawnAndPickup(bot, drop)
        scenario.currentAir = true
      })
    const bot = createBot(scenario)
    const blockAt = bot.blockAt
    bot.blockAt = position => position.x === 0 && position.z === 0 && position.y < -1
      ? { name: position.y <= floor ? 'stone' : 'air', boundingBox: position.y <= floor ? 'block' : 'empty', position }
      : blockAt(position)
    assert.equal(await collectBlock(bot, 'iron_ore'), collects, `footing with the floor at ${floor}\n${bot.output}`)
    if (!collects) assert.match(bot.output, /stands on it over a drop/)
  }

  // A match whose drop falls past the route drop height or into liquid is collected only after the others
  // (mindcraft-qa regress-tall-tree: a bridge tip over the sea dropped its dirt into the water).
  // The bot stands on a scaffold at y=8; the first candidate has only water (or only air) below it.
  for (const [label, below, other, dug] of [
    ['water below, solid-backed grass further away', 'water', 'grass_block', 'grass_block'],
    ['air below, nothing else', 'air', null, 'dirt']
  ]) {
    const at = (x, y, z) => ({ x, y, z, offset(dx, dy, dz) { return at(x + dx, y + dy, z + dz) } })
    const target = name => ({ name, drops: [10], position: at(name === 'dirt' ? 1 : 3, 8, 0), canHarvest: () => true })
    const candidates = [target('dirt'), ...(other ? [target(other)] : [])]
    const dugNames = []
    const scenario = { collectBlocks: [...candidates], currentAir: false, async collect() {},
      async dig(block, bot) {
        dugNames.push(block.name)
        scenario.collectBlocks = scenario.collectBlocks.filter(candidate => candidate.name !== block.name)
        scenario.currentAir = true
        const drop = droppedItem(10, block.position.x + 0.5)
        drop.position.y = 8.5
        spawnAndPickup(bot, drop)
      } }
    const bot = createBot(scenario)
    bot.entity.position = { x: 0, y: 9, z: 0, floored() { return this }, offset() { return this }, clone() { return this } }
    bot.blockAt = position => {
      const found = candidates.find(candidate => candidate.position.x === position.x && candidate.position.y === position.y && candidate.position.z === position.z)
      if (found) return scenario.currentAir ? { name: 'air', type: 0, position, boundingBox: 'empty' } : { ...found, type: 15, position }
      if (position.y === 8 && position.x === 0) return { name: 'stone', type: 1, position, boundingBox: 'block' }
      if (position.x === 3 && position.y === 7) return { name: 'stone', type: 1, position, boundingBox: 'block' }
      if (position.x === 1 && position.y <= 4 && below === 'water') return { name: 'water', type: 26, position, boundingBox: 'empty' }
      return { name: 'air', type: 0, position, boundingBox: 'empty' }
    }
    assert.equal(await collectBlock(bot, 'dirt'), true, `${label}\n${bot.output}`)
    assert.deepEqual(dugNames, [dug], label)
  }

  // Neither the approach nor the drop pickup may scaffold with the collected item
  // (mindcraft-qa tool-break-recovery: three confirmed pickups left +2 in inventory).
  {
    const scenario = scenarioFor(ore(), async (_block, bot) => {
      spawnAndPickup(bot)
      scenario.currentAir = true
    })
    scenario.scaffolds = [10, 99] // 10 is the ore's drop
    scenario.items = [{ name: 'raw_iron', type: 10, count: 1, stackSize: 64 }, { name: 'dirt', type: 99, count: 1, stackSize: 64 }]
    const bot = createBot(scenario)
    bot.entity.position.x = -3
    bot.registry.blocksByName = { iron_ore: { id: 15, drops: [10] } }
    bot.registry.items[99] = { name: 'dirt' }
    Object.assign(bot.registry.itemsByName, { raw_iron: { id: 10 }, dirt: { id: 99 } })
    let dropLeft = true
    const drop = { id: 85, name: 'item', position: { x: 1.5, y: 0, z: 0.5 } }
    bot.nearestEntity = () => scenario.currentAir && dropLeft ? drop : null
    bot.entities = entitiesOf(() => scenario.currentAir && dropLeft ? [drop] : [])
    const routes = []
    let active
    bot.pathfinder.setMovements = movements => { active = movements }
    bot.pathfinder.getPathTo = movements => ({ status: movements.scafoldingBlocks?.length ? 'success' : 'noPath' })
    bot.pathfinder.goto = async () => {
      routes.push({ stage: scenario.currentAir ? 'pickup' : 'approach', scaffolds: active.scafoldingBlocks })
      if (scenario.currentAir) dropLeft = false
      else bot.entity.position.x = 0
    }
    assert.equal(await collectBlock(bot, 'iron_ore'), true, bot.output)
    assert.deepEqual(routes, [{ stage: 'approach', scaffolds: [99] }, { stage: 'pickup', scaffolds: [99] }],
      `collection routes never scaffold with the collected item\n${bot.output}`)
  }

  // One search chooses among the nearest matches: the bot digs whichever its route reached, not the
  // straight-line nearest (play 2026-12-14: shafts to buried stone under grass, 31 route digs for 20).
  {
    const near = ore()
    const far = { ...ore(), position: { x: 6, y: 0, z: 0, offset(dx, dy, dz) { return { x: 6 + dx, y: dy, z: dz } } } }
    const dug = []
    const scenario = { collectBlocks: [near, far], currentAir: false }
    scenario.dig = async block => { dug.push(block.position.x); spawnAndPickup(bot, droppedItem(10, block.position.x + 0.5)); scenario.currentAir = true }
    const bot = createBot(scenario)
    bot.entity.position.x = -6
    bot.pathfinder.goto = async function (goal) { this.goals.push(goal); bot.entity.position.x = 7 }
    assert.equal(await collectBlock(bot, 'iron_ore'), true, bot.output)
    assert.equal(bot.pathfinder.goals.length, 1)
    assert.deepEqual(bot.pathfinder.goals[0].goals.map(goal => goal.x), [1, 6], 'one search toward every candidate')
    assert.deepEqual(dug, [6], 'the candidate the route reached is dug')
  }

  console.log('mining integration tests passed')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
