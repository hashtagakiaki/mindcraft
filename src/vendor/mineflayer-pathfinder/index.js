const { performance } = require('perf_hooks')

// autonomy fork: the search budget, in thinkTimeouts, that a walking-first
// search gets after it switches to cost order with digs (installSearchResult).
const DIG_SEARCH_BUDGETS = 5
const AStar = require('./lib/astar')
const Move = require('./lib/move')
const Movements = require('./lib/movements')
const gotoUtil = require('./lib/goto')
const Lock = require('./lib/lock')

const Vec3 = require('vec3').Vec3

const Physics = require('./lib/physics')
const { trimPassedNodes } = require('./lib/trim')
const { recenterTarget } = require('./lib/recenter')
const { holdClimbableDrift } = require('./lib/climbable')
const nbt = require('prismarine-nbt')
const interactableBlocks = require('./lib/interactable.json')
const { GoalInvert, GoalLookAtBlock } = require('./lib/goals')

function inject (bot) {
  const lavaType = bot.registry.blocksByName.lava.id
  const ladderId = bot.registry.blocksByName.ladder.id
  const vineId = bot.registry.blocksByName.vine.id
  const airBlocks = new Set(['air', 'cave_air', 'void_air'].flatMap(name => bot.registry.blocksByName[name]?.id ?? []))
  let stateMovements = new Movements(bot)
  let stateGoal = null
  // autonomy fork: one A* run is one search generation. It continues across
  // ticks while partial and ends when resetPath discards it (goal, movements,
  // nearby block or chunk change, a route edit, stop, stuck). Upstream kept the
  // context in a variable that the public getPathTo also overwrote, so a
  // reachability check during navigation continued its own search as the route.
  let search = null // { generation, context, start, status, lastReached }
  let searchGeneration = 0
  let searchReason = 'goal_updated'
  let dynamicGoal = false
  let path = []
  let pathUpdated = false
  let digging = false
  let digStarted = false
  // autonomy fork: cells the installed path has started to dig (see blockUpdate).
  const routeDigCells = new Set()
  let pathGeneration = 0
  let routeEditGeneration = 0
  let placing = false
  let placingBlock = null
  let awaitingPillarLanding = false
  let lastNodeTime = performance.now()
  let returningPos = null
  let stopPathing = false
  const physics = new Physics(bot)
  const lockPlaceBlock = new Lock()
  const lockEquipItem = new Lock()
  const lockUseBlock = new Lock()

  bot.pathfinder = {}
  bot.pathfinder.isWaterFilled = Movements.isWaterFilled

  bot.pathfinder.thinkTimeout = 5000 // ms
  bot.pathfinder.tickTimeout = 40 // ms, amount of thinking per tick (max 50 ms)
  bot.pathfinder.searchRadius = -1 // in blocks, limits of the search area, -1: don't limit the search
  bot.pathfinder.enablePathShortcut = false // disabled by default as it can cause bugs in specific configurations
  bot.pathfinder.LOSWhenPlacingBlocks = true
  // autonomy fork: while this returns true the movement loop skips the tick
  // (no replanning, input or edits); Minecraft physics keeps running. Callers
  // use it to hold the pathfinder until an owned route edit is confirmed.
  bot.pathfinder.tickPaused = () => false

  bot.pathfinder.bestHarvestTool = (block) => {
    const availableTools = bot.inventory.items()
    const effects = bot.entity.effects

    let fastest = Number.MAX_VALUE
    let bestTool = null
    for (const tool of availableTools) {
      const enchants = (tool && tool.nbt) ? nbt.simplify(tool.nbt).Enchantments : []
      const digTime = block.digTime(tool ? tool.type : null, false, false, false, enchants, effects)
      if (digTime < fastest) {
        fastest = digTime
        bestTool = tool
      }
    }

    return bestTool
  }

  bot.pathfinder.getPathTo = (movements, goal, timeout) => {
    // Update lava avoidance based on current bot state
    if (movements.updateLavaAvoidance) {
      movements.updateLavaAvoidance()
    }
    const generator = bot.pathfinder.getPathFromTo(movements, bot.entity.position, goal, { timeout })
    return generator.next().value.result
  }

  bot.pathfinder.getPathFromTo = function * (movements, startPos, goal, options = {}) {
    const optimizePath = options.optimizePath ?? true
    const resetEntityIntersects = options.resetEntityIntersects ?? true
    const timeout = options.timeout ?? bot.pathfinder.thinkTimeout
    const tickTimeout = options.tickTimeout ?? bot.pathfinder.tickTimeout
    const searchRadius = options.searchRadius ?? movements.searchRadius ?? bot.pathfinder.searchRadius
    let start
    if (options.startMove) {
      start = options.startMove
    } else {
      const p = startPos.floored()
      const dy = startPos.y - p.y
      const b = bot.blockAt(p) // The block we are standing in
      // Offset the floored bot position by one if we are standing on a block that has not the full height but is solid
      const offset = (b && dy > 0.001 && bot.entity.onGround && !stateMovements.emptyBlocks.has(b.type)) ? 1 : 0
      start = new Move(p.x, p.y + offset, p.z, movements.countScaffoldingItems(), 0)
    }
    if (movements.allowEntityDetection) {
      if (resetEntityIntersects) {
        movements.clearCollisionIndex()
      }
      movements.updateCollisionIndex()
    }
    const astarContext = new AStar(start, movements, goal, timeout, tickTimeout, searchRadius)
    let result = astarContext.compute()
    if (optimizePath) result.path = postProcessPath(result.path.map(node => Object.assign(new Move(), node, { toBreak: [...node.toBreak], toPlace: [...node.toPlace] })))
    yield { result, astarContext }
    while (result.status === 'partial') {
      result = astarContext.compute()
      if (optimizePath) result.path = postProcessPath(result.path.map(node => Object.assign(new Move(), node, { toBreak: [...node.toBreak], toPlace: [...node.toPlace] })))
      yield { result, astarContext }
    }
  }

  Object.defineProperties(bot.pathfinder, {
    goal: {
      get () {
        return stateGoal
      }
    },
    movements: {
      get () {
        return stateMovements
      }
    }
  })

  function detectDiggingStopped () {
    digging = false
    digStarted = false
  }

  function resetPath (reason, clearStates = true) {
    pathGeneration++
    if (reason === 'goal_moved') routeEditGeneration++
    if (!stopPathing && path.length > 0) bot.emit('path_reset', reason)
    if (search) bot.emit('path_search_discarded', { generation: search.generation, reason, status: search.status })
    search = null
    searchReason = reason
    path = []
    routeDigCells.clear()
    if (digStarted) bot.stopDigging()
    // A neighboring update can reset the route after server confirmation has
    // emitted diggingCompleted, before the old dig promise has settled.
    detectDiggingStopped()
    placing = false
    if (reason === 'goal_updated' || reason === 'movements_updated') awaitingPillarLanding = false
    pathUpdated = false
    lockEquipItem.release()
    lockPlaceBlock.release()
    lockUseBlock.release()
    stateMovements.clearCollisionIndex()
    if (clearStates) stopMovement()
    if (stopPathing) return stop()
  }

  bot.pathfinder.setGoal = (goal, dynamic = false) => {
    routeEditGeneration++
    stateGoal = goal
    dynamicGoal = dynamic
    bot.emit('goal_updated', goal, dynamic)
    resetPath('goal_updated')
  }

  bot.pathfinder.setMovements = (movements) => {
    routeEditGeneration++
    stateMovements = movements
    resetPath('movements_updated')
  }

  bot.pathfinder.isMoving = () => path.length > 0
  bot.pathfinder.isMining = () => digging
  bot.pathfinder.isBuilding = () => placing
  // autonomy fork: true while the current generation's search is still partial.
  bot.pathfinder.isSearching = () => search?.status === 'partial'

  bot.pathfinder.goto = (goal) => {
    return gotoUtil(bot, goal)
  }

  bot.pathfinder.stop = () => {
    routeEditGeneration++
    stopPathing = true
  }

  bot.on('physicsTick', monitorMovement)
  // autonomy fork: a reset route ignores its old dig's rejection on death.
  bot.on('death', detectDiggingStopped)

  // Moves raw block coordinates to the standing position, up to the first node
  // that still has edits. autonomy fork: monitorMovement calls this again once
  // an edit node's edits are done, so that node and the plain moves after it
  // are centered too (upstream left them at block corners for the rest of the
  // path; a drop next to a broken leaf then aimed at the corner and the bot
  // stayed on the neighboring leaf instead of falling).
  function centerPlainNodes (path) {
    for (let i = 0; i < path.length; i++) {
      const curPoint = path[i]
      if (curPoint.toBreak.length > 0 || curPoint.toPlace.length > 0) break
      if (curPoint.centered) continue
      curPoint.centered = true
      const b = bot.blockAt(new Vec3(curPoint.x, curPoint.y, curPoint.z))

      // openned doors have small Collision box
      // that may stop the bot from moving forward
      if(i === 0 && b?.name.includes('door')) {
        curPoint.x = Math.floor(curPoint.x) + 0.5
        curPoint.y = Math.floor(curPoint.y)
        curPoint.z = Math.floor(curPoint.z) + 0.5
        continue
      }

      if (b && (Movements.isWaterFilled(b) || ((b.type === ladderId || b.type === vineId) && i + 1 < path.length && path[i + 1].y < curPoint.y))) {
        curPoint.x = Math.floor(curPoint.x) + 0.5
        curPoint.y = Math.floor(curPoint.y)
        curPoint.z = Math.floor(curPoint.z) + 0.5
        continue
      }
      let np = getPositionOnTopOf(b)
      if (np === null) np = getPositionOnTopOf(bot.blockAt(new Vec3(curPoint.x, curPoint.y - 1, curPoint.z)))
      if (np) {
        curPoint.x = np.x
        curPoint.y = np.y
        curPoint.z = np.z
      } else {
        curPoint.x = Math.floor(curPoint.x) + 0.5
        curPoint.y = curPoint.y - 1
        curPoint.z = Math.floor(curPoint.z) + 0.5
      }
    }
  }

  function postProcessPath (path) {
    centerPlainNodes(path)

    if (!bot.pathfinder.enablePathShortcut || stateMovements.exclusionAreasStep.length !== 0 || path.length === 0) return path

    const newPath = []
    let lastNode = bot.entity.position
    for (let i = 1; i < path.length; i++) {
      const node = path[i]
      if (Math.abs(node.y - lastNode.y) > 0.5 || node.toBreak.length > 0 || node.toPlace.length > 0 || !physics.canStraightLineBetween(lastNode, node)) {
        newPath.push(path[i - 1])
        lastNode = path[i - 1]
      }
    }
    newPath.push(path[path.length - 1])
    return newPath
  }

  // Same standing block, whether or not centerPlainNodes moved the node onto
  // the block's surface.
  function sameSpot (a, b) {
    return Math.floor(a.x) === Math.floor(b.x) && Math.floor(a.z) === Math.floor(b.z) && Math.abs(a.y - b.y) < 1
  }

  function isPositionNearPath (pos, path) {
    let prevNode = null
    for (const node of path) {
      let comparisonPoint = null
      if (
        prevNode === null ||
        (
          Math.abs(prevNode.x - node.x) <= 2 &&
          Math.abs(prevNode.y - node.y) <= 2 &&
          Math.abs(prevNode.z - node.z) <= 2
        )
      ) {
        // Unoptimized path, or close enough to last point
        // to just check against the current point
        comparisonPoint = node
      } else {
        // Optimized path - the points are far enough apart
        //   that we need to check the space between them too

        // First, a quick check - if point it outside the path
        // segment's AABB, then it isn't near.
        const minBound = prevNode.min(node)
        const maxBound = prevNode.max(node)
        if (
          pos.x - 0.5 < minBound.x - 1 ||
          pos.x - 0.5 > maxBound.x + 1 ||
          pos.y - 0.5 < minBound.y - 2 ||
          pos.y - 0.5 > maxBound.y + 2 ||
          pos.z - 0.5 < minBound.z - 1 ||
          pos.z - 0.5 > maxBound.z + 1
        ) {
          continue
        }

        comparisonPoint = closestPointOnLineSegment(pos, prevNode, node)
      }

      const dx = Math.abs(comparisonPoint.x - pos.x - 0.5)
      const dy = Math.abs(comparisonPoint.y - pos.y - 0.5)
      const dz = Math.abs(comparisonPoint.z - pos.z - 0.5)
      if (dx <= 1 && dy <= 2 && dz <= 1) return true

      prevNode = node
    }

    return false
  }

  function closestPointOnLineSegment (point, segmentStart, segmentEnd) {
    const segmentLength = segmentEnd.minus(segmentStart).norm()

    if (segmentLength === 0) {
      return segmentStart
    }

    // t is like an interpolation from segmentStart to segmentEnd
    //  for the closest point on the line
    let t = (point.minus(segmentStart)).dot(segmentEnd.minus(segmentStart)) / segmentLength

    // bound t to be on the segment
    t = Math.max(0, Math.min(1, t))

    return segmentStart.plus(segmentEnd.minus(segmentStart).scaled(t))
  }

  // Return the average x/z position of the highest standing positions
  // in the block.
  function getPositionOnTopOf (block) {
    if (!block || block.shapes.length === 0) return null
    const p = new Vec3(0.5, 0, 0.5)
    let n = 1
    for (const shape of block.shapes) {
      const h = shape[4]
      if (h === p.y) {
        p.x += (shape[0] + shape[3]) / 2
        p.z += (shape[2] + shape[5]) / 2
        n++
      } else if (h > p.y) {
        n = 2
        p.x = 0.5 + (shape[0] + shape[3]) / 2
        p.y = h
        p.z = 0.5 + (shape[2] + shape[5]) / 2
      }
    }
    p.x /= n
    p.z /= n
    return block.position.plus(p)
  }

  function brakeHorizontalMotion () {
    // Releasing keys alone still lets inertia carry the bot past the stop.
    bot.entity.velocity.x = 0
    bot.entity.velocity.z = 0
  }

  function stopMovement () {
    bot.clearControlStates()
    bot.jumpQueued = false
    brakeHorizontalMotion()
  }

  function holdRoutePosition () {
    bot.setControlState('forward', false)
    bot.setControlState('back', false)
    bot.setControlState('sprint', false)
    // Keep buoyancy in liquids and the jump of an in-flight scaffold placement.
    if (!placing && !bot.entity.isInWater && !bot.entity.isInLava) {
      bot.setControlState('jump', false)
      bot.jumpQueued = false
    }
    brakeHorizontalMotion()
  }

  /**
   * Stop the bot's movement and recenter to the center off the block when the bot's hitbox is partially beyond the
   * current blocks dimensions.
   */
  function fullStop () {
    stopMovement()
    // Make sure our bounding box don't collide with neighboring blocks
    // otherwise recenter the position (never onto a column without support).
    const center = recenterTarget(position => bot.blockAt(position), bot.entity.position, bot.entity.onGround)
    if (!center) return
    if (Math.abs(bot.entity.position.x - center.x) > 0.2) { bot.entity.position.x = center.x }
    if (Math.abs(bot.entity.position.z - center.z) > 0.2) { bot.entity.position.z = center.z }
  }

  function moveToEdge (refBlock, edge) {
    // If allowed turn instantly should maybe be a bot option
    const allowInstantTurn = false
    function getViewVector (pitch, yaw) {
      const csPitch = Math.cos(pitch)
      const snPitch = Math.sin(pitch)
      const csYaw = Math.cos(yaw)
      const snYaw = Math.sin(yaw)
      return new Vec3(-snYaw * csPitch, snPitch, -csYaw * csPitch)
    }
    // Target viewing direction while approaching edge
    // The Bot approaches the edge while looking in the opposite direction from where it needs to go
    // The target Pitch angle is roughly the angle the bot has to look down for when it is in the position
    // to place the next block
    const targetBlockPos = refBlock.offset(edge.x + 0.5, edge.y, edge.z + 0.5)
    const targetPosDelta = bot.entity.position.clone().subtract(targetBlockPos)
    const targetYaw = Math.atan2(-targetPosDelta.x, -targetPosDelta.z)
    const targetPitch = -1.421
    const viewVector = getViewVector(targetPitch, targetYaw)
    // While the bot is not in the right position rotate the view and press back while crouching
    if (bot.entity.position.distanceTo(refBlock.clone().offset(edge.x + 0.5, 1, edge.z + 0.5)) > 0.4) {
      bot.lookAt(bot.entity.position.offset(viewVector.x, viewVector.y, viewVector.z), allowInstantTurn)
      bot.setControlState('sneak', true)
      bot.setControlState('back', true)
      return false
    }
    bot.setControlState('back', false)
    return true
  }

  function moveToBlock (pos) {
    // minDistanceSq = Min distance sqrt to the target pos were the bot is centered enough to place blocks around him
    const minDistanceSq = 0.2 * 0.2
    const targetPos = pos.clone().offset(0.5, 0, 0.5)
    if (bot.entity.position.distanceSquared(targetPos) > minDistanceSq) {
      bot.lookAt(targetPos)
      bot.setControlState('forward', true)
      return false
    }
    bot.setControlState('forward', false)
    return true
  }

  // autonomy fork: reaching the goal ends its search generation. Upstream kept
  // a partial search running, which installed further routes after goto settled.
  function reachGoal () {
    const goal = stateGoal
    stateGoal = null
    path = []
    resetPath('goal_reached', false)
    fullStop()
    bot.emit('goal_reached', goal)
  }

  function stop () {
    routeEditGeneration++
    stopPathing = false
    stateGoal = null
    path = []
    bot.emit('path_stop')
    fullStop()
  }

  // autonomy fork: the path was planned with its dug cells empty, so a dug
  // cell turning into air keeps the path. Upstream restarted the search after
  // every route dig; the next search was still partial, so a timed-out route
  // could only continue on routes from a few milliseconds of search, which dig
  // toward the goal instead of around (mindcraft-qa 2026-12-04, cooked-mutton).
  bot.on('blockUpdate', (oldBlock, newBlock) => {
    if (!oldBlock || !newBlock) return
    if (!isPositionNearPath(oldBlock.position, path) || oldBlock.type === newBlock.type) return
    if (routeDigCells.has(oldBlock.position.toString()) && airBlocks.has(newBlock.type)) return
    resetPath('block_updated', false)
  })

  bot.on('chunkColumnLoad', (chunk) => {
    // Reset only if the new chunk is adjacent to a visited chunk
    if (search) {
      const visitedChunks = search.context.visitedChunks
      const cx = chunk.x >> 4
      const cz = chunk.z >> 4
      if (visitedChunks.has(`${cx - 1},${cz}`) ||
          visitedChunks.has(`${cx},${cz - 1}`) ||
          visitedChunks.has(`${cx + 1},${cz}`) ||
          visitedChunks.has(`${cx},${cz + 1}`)) {
        resetPath('chunk_loaded', false)
      }
    }
  })

  // autonomy fork: static goals hold partial routes until the search settles or
  // switches to an extended search. A timeout
  // returns the route to the open node with the soonest estimated arrival, edits
  // included (see AStar.soonestArrival), runs its edits only where its walking
  // prefix gets no closer, and each reached node rechecks the
  // goal before the next edit. The installed route keeps its edits through its
  // own digs (see blockUpdate).
  // Hazard recovery requires a complete route to safe footing or air.
  function installSearchResult (result) {
    const generation = search.generation
    result.generation = generation
    // Walking-first expansion leaves digs next to the start unexpanded at a
    // low cost while the walking frontier grows, so a timeout with walking
    // left picks a short dig, and every restart repeats it, one block at a time.
    // The longer walking runs, the surer the dig wins: no time limit settles it.
    // Instead the same search switches to cost order with digs and continues
    // for a route whose edits are settled, or for its next timeout.
    const context = search.context
    if (result.status === 'timeout' && !dynamicGoal && !(stateGoal instanceof GoalInvert) &&
        !stateMovements.navigationUrgent?.() && context.preferNoDig && context.openHeap.peek()?.requiresDig === false &&
        result.path.some(node => node.toBreak.length > 0)) {
      context.includeDigs()
      context.timeout += bot.pathfinder.thinkTimeout * DIG_SEARCH_BUDGETS
      search.extended = true
      result.status = 'partial'
    }
    // A fully enclosed interaction target can require both a long walking detour
    // and a final edit. If the first search found no forward route, continue the
    // same cost-ordered search instead of failing before it reaches the detour.
    if (result.status === 'timeout' && !search.extended && !dynamicGoal &&
        stateGoal instanceof GoalLookAtBlock && context.targetNeedsEdit &&
        result.path.length === 0 && !stateMovements.waitForFullPath && !stateMovements.navigationUrgent?.()) {
      context.timeout += bot.pathfinder.thinkTimeout * DIG_SEARCH_BUDGETS
      search.extended = true
      result.status = 'partial'
    }
    if (result.status === 'partial') {
      // During an extended search, and for dynamic pursuit, walk only the
      // reversible prefix: stop before edits or a deep one-way water drop.
      // Other static searches still wait for their initial budget.
      let above = Math.floor(search.start.y)
      const firstCommitment = dynamicGoal || search.extended
        ? result.path.findIndex(node => {
          const drop = above - Math.floor(node.y)
          above = Math.floor(node.y)
          return node.toBreak.length > 0 || node.toPlace.length > 0 || drop > stateMovements.maxDropDown
        })
        : 0
      if (firstCommitment >= 0) {
        result.withheldNodes = result.path.length - firstCommitment
        result.path.length = firstCommitment
      }
    }
    if (result.status !== 'success' && stateMovements.waitForFullPath) result.path = []
    if (result.status === 'timeout' && !stateMovements.waitForFullPath) {
      // An unsettled route edits only where walking stops getting closer. Its
      // edit-free prefix runs first when it ends closer to the goal than the
      // search start; the next generation then searches from there, nearer the
      // edit, and may find a walk around it. Without this a timed-out route
      // walked to the edge of the explored ground and dug down there, then
      // tunneled from below (white-bed ae74df42: 39 digs toward a target
      // across water, where the search from the edge finds no route).
      const firstEdit = result.path.findIndex(node => node.toBreak.length > 0 || node.toPlace.length > 0)
      const startDistance = search.context.startNode?.h
      if (firstEdit > 0 && startDistance !== undefined &&
          stateGoal.heuristic(result.path[firstEdit - 1].floored()) < startDistance) {
        result.withheldNodes = result.path.length - firstEdit
        result.path.length = firstEdit
      }
      // A swim node can be within arrival tolerance at the search start:
      // bobbing across a block boundary is not progress to restart on.
      const end = result.path[0]
      if (result.path.length === 1 && end.centered && sameSpot(end, bot.entity.position) &&
          (sameSpot(end, search.start) || (search.lastReached && sameSpot(end, search.lastReached)))) {
        result.path.pop()
      }
      if (result.path.length === 0 && search.lastReached && !sameSpot(search.lastReached, search.start)) {
        result.restarting = true
      }
    }
    search.status = result.status
    bot.emit('path_update', result)
    // A listener can end this generation while handling its result.
    if (search?.generation !== generation) return
    path = result.status === 'noPath' ? [] : result.path
    if (result.restarting) {
      resetPath('timeout_path_complete', false)
      fullStop()
      return true
    }
  }

  function startSearch () {
    if (stateMovements.updateLavaAvoidance) stateMovements.updateLavaAvoidance()
    const { value: { result, astarContext: context } } =
      bot.pathfinder.getPathFromTo(stateMovements, bot.entity.position, stateGoal).next()
    const start = bot.entity.position.clone()
    search = { generation: ++searchGeneration, context, start, status: null, lastReached: null }
    bot.emit('path_search_started', { generation: search.generation, reason: searchReason,
      start: { x: start.x, y: start.y, z: start.z } })
    installSearchResult(result)
  }

  function monitorMovement () {
    if (bot.pathfinder.tickPaused()) return
    // A confirmed pillar can leave the player airborne above its landing.
    // Starting A* from that transient height skips the next scaffold.
    if (awaitingPillarLanding) {
      if (!bot.entity.onGround && !bot.entity.isInWater) return
      awaitingPillarLanding = false
    }
    // Test freemotion
    if (stateMovements && stateMovements.allowFreeMotion && stateGoal && stateGoal.entity) {
      const target = stateGoal.entity
      if (physics.canStraightLine([target.position])) {
        bot.lookAt(target.position.offset(0, 1.6, 0))

        if (target.position.distanceSquared(bot.entity.position) > stateGoal.rangeSq) {
          bot.setControlState('forward', true)
        } else {
          bot.clearControlStates()
        }
        return
      }
    }
    if (stateGoal) {
      if (!stateGoal.isValid()) {
        stop()
      } else if (stateGoal.hasChanged()) {
        resetPath('goal_moved', false)
      }
    }

    if (search?.status === 'partial') {
      // A threat can arrive after the additional search has started. End that
      // budget immediately; the normal timeout path then chooses the result.
      if (search.extended && stateMovements.navigationUrgent?.()) search.context.timeout = 0
      const results = search.context.compute()
      results.path = postProcessPath(results.path.map(node => Object.assign(new Move(), node, { toBreak: [...node.toBreak], toPlace: [...node.toPlace] })))
      const target = path[0]
      const passed = trimPassedNodes(results.path, bot.entity.position)
      if (target && passed.some(node => sameSpot(node, target))) search.lastReached = target
      if (installSearchResult(results)) return
      // autonomy fork: every continued result starts again at the search start,
      // and trimPassedNodes trims the nodes the bot has reached before the
      // centered arrival check below can see them. Upstream never counted that
      // progress, so a search running longer than the stuck timeout reset the
      // path of a bot that was walking normally.
      if (target && !path.some(node => sameSpot(node, target))) lastNodeTime = performance.now()
    }

    if (bot.pathfinder.LOSWhenPlacingBlocks && returningPos) {
      if (!moveToBlock(returningPos)) return
      returningPos = null
    }

    if (path.length === 0) {
      lastNodeTime = performance.now()
      if (stateGoal && stateMovements) {
        if (stateGoal.isEnd(gotoUtil.goalPosition(bot))) {
          if (!dynamicGoal) reachGoal()
        } else if (!pathUpdated) {
          pathUpdated = true
          startSearch()
        }
      }
    }

    if (path.length === 0) {
      // A later partial result can lose its whole executable prefix. Never
      // keep steering past the supported steps of the previously installed path.
      if (stateGoal) holdRoutePosition()
      return
    }

    let nextPoint = path[0]
    const p = bot.entity.position

    // Handle digging
    if (digging || nextPoint.toBreak.length > 0) {
      if (!digging) {
        if (!bot.entity.onGround && !bot.entity.isInWater) {
          holdRoutePosition()
          return
        }
        const b = nextPoint.toBreak.shift()
        const position = new Vec3(b.x, b.y, b.z)
        const current = stateMovements.getBlock(position, 0, 0, 0)
        // A stale dig can be skipped once its cell is clear for the intended
        // operation. Traversable blocks can still occupy a scaffold target.
        if (current.safe && (current.replaceable || !nextPoint.toPlace.some(edit => !edit.useOne &&
          edit.x + edit.dx === b.x && edit.y + edit.dy === b.y && edit.z + edit.dz === b.z))) {
          holdRoutePosition()
          return
        }
        digging = true
        routeDigCells.add(position.toString())
        const block = bot.blockAt(position, false)
        const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0)
        const submergedDig = bot.entity.isInWater || Movements.isWaterFilled(bot.blockAt(eye))
        const resolveInteraction = bot.pathfinder.resolveBlockInteraction
        const interaction = submergedDig && typeof resolveInteraction === 'function' ? resolveInteraction(block) : null
        if (!block || (submergedDig && interaction?.status !== 'ready')) {
          digging = false
          resetPath('dig_not_reachable')
          bot.emit('path_edit_error', new Error(interaction?.reason || 'Pathfinder submerged dig target is not currently reachable and visible'))
          return
        }
        const tool = bot.pathfinder.bestHarvestTool(block)
        fullStop()
        const generation = pathGeneration
        // Keep buoyancy active while the bot mines a ceiling or wall.
        if (submergedDig) {
          bot.setControlState('jump', true)
        }

        // autonomy fork: edit failures emit path_edit_error (goto rejects with it)
        // instead of being swallowed.
        const digBlock = () => {
          if (generation !== pathGeneration || !digging) return
          digStarted = true
          bot.dig(block, true)
            .catch(err => {
              if (generation !== pathGeneration) return
              detectDiggingStopped()
              resetPath('dig_error')
              bot.emit('path_edit_error', err)
            })
            .then(function () {
              if (generation !== pathGeneration) return
              lastNodeTime = performance.now()
              detectDiggingStopped()
            })
        }

        if (!tool) {
          digBlock()
        } else {
          bot.equip(tool, 'hand').then(() => digBlock(), err => {
            if (generation !== pathGeneration) return
            digging = false
            resetPath('equip_error')
            bot.emit('path_edit_error', err)
          })
        }
      }
      return
    }
    // Handle block placement
    // TODO: sneak when placing or make sure the block is not interactive
    if (placing || nextPoint.toPlace.length > 0) {
      if (!placing) {
        const edit = nextPoint.toPlace[0]
        if (edit.jump && edit.dx === 0 && edit.dy === 1 && edit.dz === 0) {
          // A new search may start at a column boundary and finish after the
          // player has drifted into its neighbor. Center before pillar work;
          // fullStop otherwise snaps the player into the wrong column.
          const center = new Vec3(edit.x + 0.5, bot.entity.position.y, edit.z + 0.5)
          if (Math.abs(center.x - p.x) > 0.2 || Math.abs(center.z - p.z) > 0.2) {
            bot.lookAt(center)
            bot.setControlState('forward', true)
            return
          }
        }
        placing = true
        placingBlock = nextPoint.toPlace.shift()
        fullStop()
      }

      const edit = placingBlock
      const editGeneration = routeEditGeneration
      const editGoal = stateGoal
      const editMovements = stateMovements
      const editIsCurrent = () => routeEditGeneration === editGeneration && stateGoal === editGoal &&
        stateMovements === editMovements && !stopPathing
      const unresolvedAt = bot.pathfinder.navigationUnconfirmedAt
      const referencePosition = { x: edit.x, y: edit.y, z: edit.z }
      const placementTarget = { x: edit.x + edit.dx, y: edit.y + edit.dy, z: edit.z + edit.dz }
      if (typeof unresolvedAt === 'function' && (unresolvedAt(referencePosition) || unresolvedAt(placementTarget))) {
        resetPath('unconfirmed_scaffold_target')
        return
      }

      // Open gates or doors
      if (edit?.useOne) {
        if (!lockUseBlock.tryAcquire()) return
        bot.activateBlock(bot.blockAt(new Vec3(edit.x, edit.y, edit.z))).then(() => {
          lockUseBlock.release()
          if (editIsCurrent()) {
            placingBlock = nextPoint.toPlace.shift()
            if (!placingBlock) placing = false
          }
        }, err => {
          if (editIsCurrent()) console.error(err)
          lockUseBlock.release()
        })
        return
      }
      const block = stateMovements.getScaffoldingItem()
      if (!block) {
        resetPath('no_scaffolding_blocks')
        return
      }
      if (bot.pathfinder.LOSWhenPlacingBlocks && edit.y === bot.entity.position.floored().y - 1 && edit.dy === 0) {
        if (!moveToEdge(new Vec3(edit.x, edit.y, edit.z), new Vec3(edit.dx, 0, edit.dz))) return
      }
      let canPlace = true
      if (edit.jump) {
        bot.setControlState('jump', true)
        canPlace = edit.y + 1 < bot.entity.position.y
      }
      if (canPlace) {
        if (!lockEquipItem.tryAcquire()) return
        bot.equip(block, 'hand')
          .then(function () {
            lockEquipItem.release()
            if (!editIsCurrent()) return
            const currentReference = { x: edit.x, y: edit.y, z: edit.z }
            const currentTarget = { x: edit.x + edit.dx, y: edit.y + edit.dy, z: edit.z + edit.dz }
            if (typeof unresolvedAt === 'function' && (unresolvedAt(currentReference) || unresolvedAt(currentTarget))) {
              resetPath('unconfirmed_scaffold_target')
              return
            }
            const refBlock = bot.blockAt(new Vec3(edit.x, edit.y, edit.z), false)
            if (!refBlock || refBlock.type === 0) {
              resetPath('place_reference_changed')
              return
            }
            if (!lockPlaceBlock.tryAcquire()) return
            // Do not write a predicted block into the local world. Until a
            // server block update arrives, route planning treats this target
            // as unresolved and routes around it.
            if (interactableBlocks.includes(refBlock.name)) {
              bot.setControlState('sneak', true)
            }
            bot.placeBlock(refBlock, new Vec3(edit.dx, edit.dy, edit.dz))
              .then(function () {
                if (!editIsCurrent()) return
                // Dont release Sneak if the block placement was not successful
                bot.setControlState('sneak', false)
                bot.setControlState('jump', false)
                if (edit.jump && edit.dx === 0 && edit.dy === 1 && edit.dz === 0 && !bot.entity.isInWater) {
                  awaitingPillarLanding = true
                }
                if (bot.pathfinder.LOSWhenPlacingBlocks && edit.returnPos) returningPos = edit.returnPos.clone()
              })
              .catch(err => {
                if (editIsCurrent()) {
                  resetPath('place_error')
                  bot.emit('path_edit_error', err)
                }
              })
              .then(() => {
                lockPlaceBlock.release()
                if (editIsCurrent()) {
                  placing = false
                  lastNodeTime = performance.now()
                }
              })
          })
          .catch(err => {
            // Upstream kept the equip lock and placing=true forever here.
            if (editIsCurrent()) {
              resetPath('equip_error')
              bot.emit('path_edit_error', err)
            }
          })
      }
      return
    }

    if (!nextPoint.centered) centerPlainNodes(path)
    let dx = nextPoint.x - p.x
    let dy = nextPoint.y - p.y
    let dz = nextPoint.z - p.z
    const centered = Math.abs(dx) <= 0.175 && Math.abs(dz) <= 0.175
    const risingInWater = centered && bot.entity.isInWater && dy > 0 &&
      Movements.isWaterFilled(bot.blockAt(nextPoint))
    if (centered && (risingInWater ? dy < 0.1 : Math.abs(dy) < 1)) {
      // arrived at next point
      lastNodeTime = performance.now()
      if (stopPathing) {
        stop()
        return
      }
      search.lastReached = nextPoint
      path.shift()
      // Edits can expose an interaction target before the end of a timed-out
      // route. Re-evaluate the real world at each reached node before starting
      // the next edit, including an edit that would destroy the target itself.
      if (!dynamicGoal && stateGoal && stateGoal.isEnd(gotoUtil.goalPosition(bot))) {
        reachGoal()
        return
      }
      if (path.length === 0) { // done
        if (search?.status === 'timeout') {
          resetPath('timeout_path_complete', false)
        }
        fullStop()
        return
      }
      // not done yet
      nextPoint = path[0]
      if (nextPoint.toBreak.length > 0 || nextPoint.toPlace.length > 0) {
        fullStop()
        return
      }
      dx = nextPoint.x - p.x
      dy = nextPoint.y - p.y
      dz = nextPoint.z - p.z
    }

    // Keep rising in the same column until reaching the next swim node.
    if (bot.entity.isInWater && Math.abs(dx) <= 0.175 && Math.abs(dz) <= 0.175 && dy > 0) {
      bot.setControlState('forward', false)
      bot.setControlState('sprint', false)
      bot.setControlState('jump', true)
      return
    }

    bot.look(Math.atan2(-dx, -dz), 0)
    bot.setControlState('forward', true)
    bot.setControlState('jump', false)

    if (bot.entity.isInWater) {
      bot.setControlState('jump', true)
      bot.setControlState('sprint', false)
    } else if (bot.entity.isInLava) {
      bot.setControlState('jump', true)
      bot.setControlState('sprint', false)
    } else if (stateMovements.allowSprinting && physics.canStraightLine(path, true)) {
      bot.setControlState('jump', false)
      bot.setControlState('sprint', true)
    } else if (stateMovements.allowSprinting && physics.canSprintJump(path)) {
      bot.setControlState('jump', true)
      bot.setControlState('sprint', true)
    } else if (physics.canStraightLine(path)) {
      bot.setControlState('jump', false)
      bot.setControlState('sprint', false)
    } else if (physics.canWalkJump(path)) {
      bot.setControlState('jump', true)
      bot.setControlState('sprint', false)
    } else {
      bot.setControlState('forward', false)
      bot.setControlState('sprint', false)
    }
    holdClimbableDrift(bot, nextPoint, stateMovements.climbables)

    // check for futility
    if (performance.now() - lastNodeTime > 3500) {
      // should never take this long to go to the next node
      resetPath('stuck')
    }
  }
}

module.exports = {
  pathfinder: inject,
  Movements: require('./lib/movements'),
  goals: require('./lib/goals'),
  // autonomy fork: public for next-node arrival prediction.
  Physics
}
