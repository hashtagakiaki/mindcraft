// Whether a block update is the server removing the block the route itself is digging.
// That change is what the search already planned, so it must not restart the search:
// restarting on every own dig left a partial search unfinished, and the bot kept
// digging toward the partial path's end straight at the goal instead of the detour the
// full search would find (mindcraft-qa 2026-11-29: 801 of 952 resets of partial
// searches followed the bot's own route dig within one second).
function isPlannedDigUpdate (plannedDig, oldBlock, newBlock) {
  return Boolean(plannedDig && oldBlock?.position?.equals(plannedDig.position) &&
    oldBlock.type === plannedDig.type && newBlock?.boundingBox === 'empty')
}

module.exports = { isPlannedDigUpdate }
