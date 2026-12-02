'use strict'
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
const path = require('node:path')

async function main () {
  const { NavigationProgress } = await import(pathToFileURL(path.join(__dirname, '../src/agent/library/navigation_progress.js')))
  const events = []
  const route = new NavigationProgress(event => events.push(event))
  const other = new NavigationProgress()
  route.setClock('stall', 100)
  route.setClock('combat', 200)
  route.record('node_reached', { position: { x: 1, y: 2, z: 3 } }, 300)
  route.record('path_reset', { reason: 'stuck' }, 400)
  assert.equal(route.clock('stall'), 100)
  assert.equal(route.clock('combat'), 200)
  assert.equal(route.latest('node_reached').at, 300)
  assert.equal(route.latest('path_reset').reason, 'stuck')
  assert.equal(other.latest('node_reached'), null)
  assert.equal(events.length, 2)
  route.setClock('stall', 150)
  assert.equal(route.clock('combat'), 200)
  route.mark('stall', 'goal_distance', { distance: 2 }, 500)
  assert.equal(route.clock('stall'), route.latest('goal_distance').at)
  assert.equal(route.clock('combat'), 200)
  console.log('navigation progress tests passed')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
