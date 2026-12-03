// Drops the leading path nodes the bot has already passed (upstream
// pathFromPlayer).
//
// autonomy fork: postProcessPath centers only plain movement nodes; a node with
// toBreak/toPlace keeps its raw block-corner coordinates. The distance to such
// a node cannot tell whether the node before it was passed, and upstream used
// it anyway: next to a pillar column the move into that column was dropped,
// the pillar ran from the neighboring column, placed its scaffold beside the
// bot and the next plan dug it out again. Before an edit node, the preceding
// move is dropped only once it is actually reached.
function trimPassedNodes (path, position) {
  if (path.length === 0) return []
  let minI = 0
  let minDistance = 1000
  for (let i = 0; i < path.length; i++) {
    const node = path[i]
    if (node.toBreak.length !== 0 || node.toPlace.length !== 0) break
    // A node more than a block below the bot has not been passed: before a long
    // drop, the next node beneath the bot is closer in 3D than the drop target
    // beside it, and dropping the drop left the bot walking toward its own feet.
    if (i > 0 && path[i - 1].y < position.y - 1) break
    const dist = position.distanceSquared(node)
    if (dist < minDistance) {
      minDistance = dist
      minI = i
    }
  }
  // check if we are between 2 nodes
  const n1 = path[minI]
  // check if node already reached
  const dx = n1.x - position.x
  const dy = n1.y - position.y
  const dz = n1.z - position.z
  const reached = Math.abs(dx) <= 0.35 && Math.abs(dz) <= 0.35 && Math.abs(dy) < 1
  if (minI + 1 < path.length && n1.toBreak.length === 0 && n1.toPlace.length === 0) {
    const n2 = path[minI + 1]
    const n2Edits = n2.toBreak.length > 0 || n2.toPlace.length > 0
    const d2 = position.distanceSquared(n2)
    const d12 = n1.distanceSquared(n2)
    // A node above the bot has not been passed: mid-jump the next step up can look
    // closer, and dropping this node would leave one that is two blocks too high.
    // The start of a drop is the exception: once the bot has stepped off it toward
    // the lower node, keeping it turned the falling bot back toward the ledge.
    const passed = !n2Edits && d12 > d2 && (position.y >= n1.y || n2.y < n1.y)
    minI += reached || passed ? 1 : 0
  }

  return path.splice(0, minI)
}

module.exports = { trimPassedNodes }
