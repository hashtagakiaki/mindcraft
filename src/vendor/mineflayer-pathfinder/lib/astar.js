const { penalizeClimbableNeighbors } = require('./climbable')
const { performance } = require('perf_hooks')

const Heap = require('./heap.js')

class PathNode {
  constructor (data, g, h, parent = null, requiresDig = false) {
    this.data = data
    this.g = g
    this.h = h
    this.f = g + h
    this.parent = parent
    this.requiresDig = requiresDig
    this.requiresEdit = parent?.requiresEdit === true || data.toBreak.length > 0 || data.toPlace.length > 0
  }
}

function reconstructPath (node) {
  const path = []
  while (node.parent) {
    path.push(node.data)
    node = node.parent
  }
  return path.reverse()
}

class AStar {
  constructor (start, movements, goal, timeout, tickTimeout = 40, searchRadius = -1) {
    this.startTime = performance.now()
    this.firstSliceStartedAt = this.startTime

    this.movements = movements
    this.goal = goal
    this.timeout = timeout
    this.tickTimeout = tickTimeout

    this.closedDataSet = new Set()
    // Normal navigation settles routes without digging first. Walking and
    // scaffolding compete on cost, so a climb need not exhaust the ground.
    // Emergency searches and goals with no usable end cell prioritize
    // travel cost. The end-cell check shares the first search slice.
    const firstSliceDeadline = this.startTime + Math.min(timeout, tickTimeout)
    this.preferNoDig = !movements.waitForFullPath &&
      !(movements.canDig && goal.requiresTerrainEdit?.(movements, firstSliceDeadline))
    this.openHeap = new Heap((a, b) => a.requiresDig - b.requiresDig || a.f - b.f)
    this.openDataMap = new Map()

    const startNode = new PathNode(start, 0, goal.heuristic(start))
    this.openHeap.push(startNode)
    this.openDataMap.set(startNode.data.hash, startNode)
    this.bestNode = startNode
    this.bestWalkingNode = startNode

    this.maxCost = searchRadius < 0 ? -1 : startNode.h + searchRadius
    // autonomy fork: set once the cost cap drops a neighbor. An exhausted search
    // that was capped has not shown that no route exists.
    this.costCapped = false
    this.visitedChunks = new Set()
  }

  makeResult (status, node) {
    return {
      status,
      cost: node.g,
      time: performance.now() - this.startTime,
      visitedNodes: this.closedDataSet.size,
      generatedNodes: this.closedDataSet.size + this.openHeap.size(),
      path: reconstructPath(node),
      costCapped: this.costCapped,
      context: this
    }
  }

  compute () {
    const computeStartTime = this.firstSliceStartedAt ?? performance.now()
    this.firstSliceStartedAt = null
    while (!this.openHeap.isEmpty()) {
      if (performance.now() - computeStartTime > this.tickTimeout) { // compute time per tick
        return this.makeResult('partial', this.bestProgress())
      }
      if (performance.now() - this.startTime > this.timeout) { // total compute time
        return this.makeResult('timeout', this.bestProgress())
      }
      const node = this.openHeap.pop()
      if (this.goal.isEnd(node.data)) {
        return this.makeResult('success', node)
      }
      // not done yet
      this.openDataMap.delete(node.data.hash)
      this.closedDataSet.add(node.data.hash)
      this.visitedChunks.add(`${node.data.x >> 4},${node.data.z >> 4}`)

      const neighbors = penalizeClimbableNeighbors(this.movements, node.data, this.movements.getNeighbors(node.data))
      for (const neighborData of neighbors) {
        if (this.closedDataSet.has(neighborData.hash)) {
          continue // skip closed neighbors
        }
        const gFromThisNode = node.g + neighborData.cost
        const heuristic = this.goal.heuristic(neighborData)
        if (this.maxCost > 0 && gFromThisNode + heuristic > this.maxCost) {
          this.costCapped = true
          continue
        }
        const requiresDig = this.preferNoDig && (node.requiresDig || neighborData.toBreak.length > 0)
        const queued = this.openDataMap.get(neighborData.hash)
        if (queued && (queued.requiresDig < requiresDig || (queued.requiresDig === requiresDig && queued.g < gFromThisNode))) continue

        const neighborNode = new PathNode(neighborData, gFromThisNode, heuristic, node, requiresDig)
        this.openDataMap.set(neighborData.hash, neighborNode)
        if (neighborNode.h < this.bestNode.h || queued === this.bestNode) this.bestNode = neighborNode
        // A cheaper scaffold route can replace a queued walk to the same cell.
        // Keep the unedited path available for incomplete results.
        if (!neighborNode.requiresEdit && (neighborNode.h < this.bestWalkingNode.h || queued === this.bestWalkingNode)) this.bestWalkingNode = neighborNode
        if (queued) {
          this.openHeap.replace(queued, neighborNode)
        } else {
          this.openHeap.push(neighborNode)
        }
      }
    }
    // all the neighbors of every accessible node have been exhausted
    return this.makeResult('noPath', this.bestNode)
  }

  bestProgress () {
    // Incomplete searches report walking progress while a route without
    // digging is still possible. A complete route can use scaffolding.
    if (this.preferNoDig && (!this.openHeap.peek().requiresDig || this.bestWalkingNode.h <= this.bestNode.h)) {
      return this.bestWalkingNode
    }
    return this.bestNode
  }
}

module.exports = AStar
