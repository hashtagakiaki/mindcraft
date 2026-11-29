'use strict'

const assert = require('node:assert/strict')
const { loadRealMcdata } = require('./real_mcdata.cjs')

async function main() {
  const mc = await loadRealMcdata('1.21.1')
  const flags = item => mc.getItemCraftingRecipes(item).map(([, { requiresTable }]) => requiresTable)
  assert.ok(flags('wooden_pickaxe').length > 1 && flags('wooden_pickaxe').every(Boolean), 'a 3x3 pattern needs a table, once per wood type')
  assert.ok(flags('crafting_table').every(flag => flag === false), 'the 2x2 table recipe fits the inventory grid')
  assert.ok(flags('stick').every(flag => flag === false) && flags('oak_planks').every(flag => flag === false))
  const pickaxeHeads = mc.getItemCraftingRecipes('wooden_pickaxe').map(([required]) => Object.keys(required).find(name => name.endsWith('_planks')))
  assert.ok(pickaxeHeads.includes('oak_planks') && pickaxeHeads.includes('spruce_planks'), 'each wood type has its own recipe')
  assert.equal(mc.getItemCraftingRecipes('oak_log'), null, 'a log has no recipe')
  assert.equal(mc.isLoopingItem('coal'), true)
  assert.equal(mc.isLoopingItem('stick'), false)
  console.log('crafting recipe tests passed')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
