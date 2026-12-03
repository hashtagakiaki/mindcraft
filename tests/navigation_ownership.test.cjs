'use strict'

// Only the navigation layer writes the pathfinder's goal, movements and search time
// (PLAN decision 1). Every other caller hands a goal and movements to navigate.
const assert = require('node:assert/strict')
const { readdirSync, readFileSync } = require('node:fs')
const path = require('node:path')

const agentRoot = path.resolve(__dirname, '../src/agent')
const WRITE = /\.pathfinder\.(setGoal|setMovements|goto|stop)\s*\(|\.pathfinder\.thinkTimeout\s*=[^=]/
const ENCLOSING = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)|^ {4}(?:async\s+)?(?!(?:if|for|while|switch|catch)\b)(\w+)\s*\([^)]*\)\s*\{\s*$/
const ALLOWED = {
  'library/skills.js': new Set([
    'watchDynamicNavigation', 'runStaticNavigation', 'runNavigationSegment',
    // mineflayer-pvp still installs its own goal and movements; stage 2c replaces it.
    'fightEntity',
  ]),
  // The policy scope records the goal its body set and clears it when the scope ends.
  'library/navigation_policy.js': new Set(['runWithNavigationPolicy']),
  // Action cancellation and the idle reset stop whatever goal remains.
  'agent.js': new Set(['requestInterrupt', 'startEvents']),
}

function sources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) return sources(full)
    return entry.name.endsWith('.js') ? [full] : []
  })
}

const writers = []
for (const file of sources(agentRoot)) {
  const relative = path.relative(agentRoot, file).split(path.sep).join('/')
  const lines = readFileSync(file, 'utf8').split('\n')
  let enclosing = null
  lines.forEach((line, index) => {
    const match = ENCLOSING.exec(line)
    if (match) enclosing = match[1] ?? match[2]
    if (WRITE.test(line) && !line.trimStart().startsWith('//')) writers.push({ relative, line: index + 1, enclosing })
  })
}

const outside = writers.filter(writer => !ALLOWED[writer.relative]?.has(writer.enclosing))
assert.deepEqual(outside, [], 'pathfinder goal/movements/search-time writes outside the navigation layer')
for (const name of ['runStaticNavigation', 'runNavigationSegment', 'watchDynamicNavigation']) {
  assert.ok(writers.some(writer => writer.relative === 'library/skills.js' && writer.enclosing === name), `${name} still owns its writes`)
}
console.log('navigation ownership: pathfinder writes stay in the navigation layer')
