const { penalizeClimbableNeighbors } = require('./climbable')
const { performance } = require('perf_hooks')

const Heap = require('./heap.js')

class PathNode {
  constructor () {
    this.data = null
    this.g = 0
    this.h = 0
    this.f = 0
    this.parent = null
  }

  set (data, g, h, parent = null, requiresEdit = false) {
    this.data = data
    this.g = g
    this.h = h
    this.f = g + h
    this.parent = parent
    this.requiresEdit = requiresEdit
    return this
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
    // Normal navigation settles the edit-free part of the graph first. An
    // edited shortcut cannot close a cell that is also reachable on foot.
    // Emergency searches and goals with no unedited end cell prioritize
    // travel cost. The end-cell check shares the first search slice.
    const firstSliceDeadline = this.startTime + Math.min(timeout, tickTimeout)
    this.preferWalking = !movements.waitForFullPath &&
      !(movements.canDig && goal.requiresTerrainEdit?.(movements, firstSliceDeadline))
    this.openHeap = this.preferWalking ? new Heap((a, b) => a.requiresEdit - b.requiresEdit || a.f - b.f) : new Heap()
    this.openDataMap = new Map()

    const startNode = new PathNode().set(start, 0, goal.heuristic(start))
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
        let neighborNode = this.openDataMap.get(neighborData.hash)
        let update = false

        const heuristic = this.goal.heuristic(neighborData)
        if (this.maxCost > 0 && gFromThisNode + heuristic > this.maxCost) {
          this.costCapped = true
          continue
        }
        const requiresEdit = this.preferWalking && (node.requiresEdit || neighborData.toBreak.length > 0 || neighborData.toPlace.length > 0)

        if (neighborNode === undefined) {
          // add neighbor to the open set
          neighborNode = new PathNode()
          // properties will be set later
          this.openDataMap.set(neighborData.hash, neighborNode)
        } else {
          if (neighborNode.requiresEdit < requiresEdit || (neighborNode.requiresEdit === requiresEdit && neighborNode.g < gFromThisNode)) {
            // skip this one because the queued route has priority
            continue
          }
          update = true
        }
        // found a new or better route.
        // update this neighbor with this node as its new parent
        neighborNode.set(neighborData, gFromThisNode, heuristic, node, requiresEdit)
        if (neighborNode.h < this.bestNode.h) this.bestNode = neighborNode
        if (!requiresEdit && neighborNode.h < this.bestWalkingNode.h) this.bestWalkingNode = neighborNode
        if (update) {
          this.openHeap.update(neighborNode)
        } else {
          this.openHeap.push(neighborNode)
        }
      }
    }
    // all the neighbors of every accessible node have been exhausted
    return this.makeResult('noPath', this.bestNode)
  }

  bestProgress () {
    // Reaching the closest geometric point can require digging immediately,
    // even while the frontier still contains the walking detour. Only once
    // that frontier is exhausted can an incomplete search propose edits.
    if (this.preferWalking && (!this.openHeap.peek().requiresEdit || this.bestWalkingNode.h <= this.bestNode.h)) {
      return this.bestWalkingNode
    }
    return this.bestNode
  }
}

module.exports = AStar
