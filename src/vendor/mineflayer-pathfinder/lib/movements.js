const { Vec3 } = require('vec3')
const nbt = require('prismarine-nbt')
const Move = require('./move')

const cardinalDirections = [
  { x: -1, z: 0 }, // West
  { x: 1, z: 0 }, // East
  { x: 0, z: -1 }, // North
  { x: 0, z: 1 } // South
]
// autonomy fork: the cells the physics engine treats as water around the player
// (prismarine-physics waterLike plus waterlogged blocks), not only the water block.
const waterPlantNames = new Set(['kelp', 'kelp_plant', 'seagrass', 'tall_seagrass', 'bubble_column'])
function isWaterFilled (block) {
  if (!block || typeof block.name !== 'string') return false
  return block.name === 'water' || block.name === 'flowing_water' || waterPlantNames.has(block.name) || block.isWaterlogged === true
}

const diagonalDirections = [
  { x: -1, z: -1 },
  { x: -1, z: 1 },
  { x: 1, z: -1 },
  { x: 1, z: 1 }
]

// A cell outside the loaded world: blocks movement and supports nothing.
function unloadedBlock (dy) {
  return {
    replaceable: false,
    canFall: false,
    safe: false,
    physical: false,
    liquid: false,
    climbable: false,
    height: dy,
    openable: false
  }
}

class Movements {
  constructor (bot) {
    const registry = bot.registry
    this.bot = bot

    this.canDig = true
    this.digCost = 1
    this.maxMoveCost = 100
    this.placeCost = 1
    this.liquidCost = 1
    this.entityCost = 1

    this.dontCreateFlow = true
    this.dontMineUnderFallingBlock = true
    this.allow1by1towers = true
    this.allowFreeMotion = false
    this.allowParkour = true
    this.allowSprinting = true
    this.allowEntityDetection = true

    this.entitiesToAvoid = new Set()
    this.passableEntities = new Set(require('./passableEntities.json'))
    this.interactableBlocks = new Set(require('./interactable.json'))

    this.blocksCantBreak = new Set()
    this.blocksCantBreak.add(registry.blocksByName.chest.id)

    registry.blocksArray.forEach(block => {
      if (block.diggable) return
      this.blocksCantBreak.add(block.id)
    })

    this.blocksToAvoid = new Set()
    this.blocksToAvoid.add(registry.blocksByName.fire.id)
    if (registry.blocksByName.cobweb) this.blocksToAvoid.add(registry.blocksByName.cobweb.id)
    if (registry.blocksByName.web) this.blocksToAvoid.add(registry.blocksByName.web.id)
    
    // Only avoid lava if bot is not currently in lava
    // Check if bot.entity exists and is initialized
    if (!bot.entity || !bot.entity.isInLava) {
      this.blocksToAvoid.add(registry.blocksByName.lava.id)
    }

    this.liquids = new Set()
    this.liquids.add(registry.blocksByName.water.id)
    this.liquids.add(registry.blocksByName.lava.id)

    this.gravityBlocks = new Set()
    this.gravityBlocks.add(registry.blocksByName.sand.id)
    this.gravityBlocks.add(registry.blocksByName.gravel.id)

    this.climbables = new Set()
    this.climbables.add(registry.blocksByName.ladder.id)
    if (registry.blocksByName.vine) this.climbables.add(registry.blocksByName.vine.id)
    if (registry.blocksByName.weeping_vines) this.climbables.add(registry.blocksByName.weeping_vines.id)
    if (registry.blocksByName.weeping_vines_plant) this.climbables.add(registry.blocksByName.weeping_vines_plant.id)
    if (registry.blocksByName.twisting_vines) this.climbables.add(registry.blocksByName.twisting_vines.id)
    if (registry.blocksByName.twisting_vines_plant) this.climbables.add(registry.blocksByName.twisting_vines_plant.id)
    if (registry.blocksByName.cave_vines) this.climbables.add(registry.blocksByName.cave_vines.id)
    if (registry.blocksByName.cave_vines_plant) this.climbables.add(registry.blocksByName.cave_vines_plant.id)
    this.emptyBlocks = new Set()

    this.replaceables = new Set()
    this.replaceables.add(registry.blocksByName.air.id)
    if (registry.blocksByName.cave_air) this.replaceables.add(registry.blocksByName.cave_air.id)
    if (registry.blocksByName.void_air) this.replaceables.add(registry.blocksByName.void_air.id)
    this.replaceables.add(registry.blocksByName.water.id)
    this.replaceables.add(registry.blocksByName.lava.id)

    this.scafoldingBlocks = []
    this.scafoldingBlocks.push(registry.itemsByName.dirt.id)
    this.scafoldingBlocks.push(registry.itemsByName.cobblestone.id)

    const Block = require('prismarine-block')(bot.registry)
    this.fences = new Set()
    this.carpets = new Set()
    this.openable = new Set()
    registry.blocksArray.map(x => Block.fromStateId(x.minStateId, 0)).forEach(block => {
      if (block.shapes.length > 0) {
        // Fences or any block taller than 1, they will be considered as non-physical to avoid
        // trying to walk on them
        if (block.shapes[0][4] > 1) this.fences.add(block.type)
        // Carpets or any blocks smaller than 0.1, they will be considered as safe to walk in
        if (block.shapes[0][4] < 0.1) this.carpets.add(block.type)
      } else if (block.shapes.length === 0) {
        this.emptyBlocks.add(block.type)
      }
    })
    registry.blocksArray.forEach(block => {
      if (this.interactableBlocks.has(block.name) 
        && (block.name.toLowerCase().includes('gate') || block.name.toLowerCase().includes('door') || block.name.toLowerCase().includes('trapdoor'))
        && !block.name.toLowerCase().includes('iron')) {
        // console.info(block)
        this.openable.add(block.id)
      }
    })

    this.canOpenDoors = true

    this.exclusionAreasStep = []
    this.exclusionAreasBreak = []
    this.exclusionAreasPlace = []

    this.maxDropDown = 4
    this.infiniteLiquidDropdownDistance = true
    // autonomy fork: routes wade and swim at the surface but never plan a node
    // whose head cell is water-filled. Set true only where diving is the intent.
    this.allowSubmerged = false

    this.entityIntersections = {}
  }

  // Host-owned protected areas (bot.navigationProtection) forbid route digs and placements.
  editProtected (position) {
    return this.bot.navigationProtection?.contains(position) === true
  }

  exclusionPlace (block) {
    if (this.exclusionAreasPlace.length === 0) return 0
    let weight = 0
    for (const a of this.exclusionAreasPlace) {
      weight += a(block)
    }
    return weight >= 100 ? Infinity : weight
  }

  exclusionStep (block) {
    if (this.exclusionAreasStep.length === 0) return 0
    let weight = 0
    for (const a of this.exclusionAreasStep) {
      weight += a(block)
    }
    return weight >= 100 ? Infinity : weight
  }

  exclusionBreak (block) {
    if (this.exclusionAreasBreak.length === 0) return 0
    let weight = 0
    for (const a of this.exclusionAreasBreak) {
      weight += a(block)
    }
    return weight
  }

  countScaffoldingItems () {
    let count = 0
    const items = this.bot.inventory.items()
    for (const id of this.scafoldingBlocks) {
      for (const j in items) {
        const item = items[j]
        if (item.type === id) count += item.count
      }
    }
    return count
  }

  getScaffoldingItem () {
    const items = this.bot.inventory.items()
    for (const id of this.scafoldingBlocks) {
      for (const j in items) {
        const item = items[j]
        if (item.type === id) return item
      }
    }
    return null
  }

  clearCollisionIndex () {
    this.entityIntersections = {}
  }

  /**
   * Finds blocks intersected by entity bounding boxes
   * and sets the number of ents intersecting in a dict.
   * Ignores entities that do not affect block placement
   */
  updateCollisionIndex () {
    for (const ent of Object.values(this.bot.entities)) {
      if (ent === this.bot.entity) { continue }

      const avoidedEnt = this.entitiesToAvoid.has(ent.name)
      if (avoidedEnt || !this.passableEntities.has(ent.name)) {
        const entSquareRadius = ent.width / 2.0
        const minY = Math.floor(ent.position.y)
        const maxY = Math.ceil(ent.position.y + ent.height)
        const minX = Math.floor(ent.position.x - entSquareRadius)
        const maxX = Math.ceil(ent.position.x + entSquareRadius)
        const minZ = Math.floor(ent.position.z - entSquareRadius)
        const maxZ = Math.ceil(ent.position.z + entSquareRadius)

        const cost = avoidedEnt ? 100 : 1

        for (let y = minY; y < maxY; y++) {
          for (let x = minX; x < maxX; x++) {
            for (let z = minZ; z < maxZ; z++) {
              this.entityIntersections[`${x},${y},${z}`] = this.entityIntersections[`${x},${y},${z}`] ?? 0
              this.entityIntersections[`${x},${y},${z}`] += cost // More ents = more weight
            }
          }
        }
      }
    }
  }

  /**
   * Gets number of entities who's bounding box intersects the node + offset
   * @param {import('vec3').Vec3} pos node position
   * @param {number} dx X axis offset
   * @param {number} dy Y axis offset
   * @param {number} dz Z axis offset
   * @returns {number} Number of entities intersecting block
   */
  getNumEntitiesAt (pos, dx, dy, dz) {
    if (this.allowEntityDetection === false) return 0
    if (!pos) return 0
    const y = pos.y + dy
    const x = pos.x + dx
    const z = pos.z + dz

    return this.entityIntersections[`${x},${y},${z}`] ?? 0
  }

  // During a path search (searchBlockCache set by AStar.compute) each cell is read
  // from the world once and the same object is returned for later reads, so
  // callers must not change it in ways that depend on the move being planned;
  // outside a search every read is live.
  getBlock (pos, dx, dy, dz) {
    const cache = this.searchBlockCache
    if (!cache || !pos) return this.readBlock(pos, dx, dy, dz)
    const key = `${pos.x + dx},${pos.y + dy},${pos.z + dz}`
    let block = cache.get(key)
    if (block === undefined) {
      block = this.readBlock(pos, dx, dy, dz)
      cache.set(key, block.position ? block : null)
    }
    return block ?? unloadedBlock(dy)
  }

  readBlock (pos, dx, dy, dz) {
    const blockPosition = pos ? new Vec3(pos.x + dx, pos.y + dy, pos.z + dz) : null
    if (blockPosition && this.bot.pathfinder?.navigationUnconfirmedAt?.(blockPosition)) {
      // An unconfirmed placement has no trustworthy collision or support
      // state. Treat it as unknown: it blocks movement, cannot support a step,
      // and cannot be mined or replaced until a server block update arrives.
      return {
        type: this.bot.registry.blocksByName.bedrock.id,
        name: 'bedrock',
        position: blockPosition,
        boundingBox: 'block',
        shapes: [[0, 0, 0, 1, 1]],
        safe: false,
        physical: false,
        replaceable: false,
        liquid: false,
        canFall: false,
        climbable: false,
        height: blockPosition.y,
        openable: false,
        diggable: false
      }
    }
    const b = blockPosition ? this.bot.blockAt(blockPosition, false) : null
    if (!b) return unloadedBlock(dy)
    b.climbable = this.climbables.has(b.type)
    
    // Enhanced trapdoor logic - open trapdoors are safe to pass through
    const isOpenTrapdoor = this.openable.has(b.type) && b.name.includes('trapdoor') && b._properties?.open === true
    const isClosedTrapdoor = this.openable.has(b.type) && b.name.includes('trapdoor') && b._properties?.open !== true
    
    b.safe = (b.boundingBox === 'empty' || b.climbable || this.carpets.has(b.type) || isOpenTrapdoor) && !this.blocksToAvoid.has(b.type)
    b.physical = (b.boundingBox === 'block' && !this.fences.has(b.type)) || isClosedTrapdoor
    b.replaceable = this.replaceables.has(b.type) && !b.physical
    b.liquid = this.liquids.has(b.type) || !b.physical && isWaterFilled(b)
    b.height = pos.y + dy
    b.canFall = this.gravityBlocks.has(b.type)
    b.openable = this.openable.has(b.type)

    for (const shape of b.shapes) {
      b.height = Math.max(b.height, pos.y + dy + shape[4])
    }
    return b
  }

  /**
   * Takes into account if the block is within a break exclusion area.
   * @param {import('prismarine-block').Block} block
   * @returns
   */
  safeToBreak (block) {
    if (!this.canDig || this.editProtected(block.position)) {
      return false
    }

    if (this.dontCreateFlow) {
      // false if next to liquid
      if (this.getBlock(block.position, 0, 1, 0).liquid) return false
      if (this.getBlock(block.position, -1, 0, 0).liquid) return false
      if (this.getBlock(block.position, 1, 0, 0).liquid) return false
      if (this.getBlock(block.position, 0, 0, -1).liquid) return false
      if (this.getBlock(block.position, 0, 0, 1).liquid) return false
    }

    if (this.dontMineUnderFallingBlock) {
      // TODO: Determine if there are other blocks holding the entity up
      if (this.getBlock(block.position, 0, 1, 0).canFall || (this.getNumEntitiesAt(block.position, 0, 1, 0) > 0)) {
        return false
      }
    }

    return block.type && !this.blocksCantBreak.has(block.type) && this.exclusionBreak(block) < 100
  }

  /**
   * Takes into account if the block is within the stepExclusionAreas. Returns Infinity for a prohibited transition.
   * @param {import('prismarine-block').Block} block block
   * @param {[]} toBreak
   * @returns {number}
   */
  safeOrBreak (block, toBreak, node = this.bot.entity.position.floored()) {
    let cost = 0
    cost += this.exclusionStep(block) // Is excluded so can't move or break
    cost += this.getNumEntitiesAt(block.position, 0, 0, 0) * this.entityCost
    if (block.safe) return cost

    // process door cost
    if ((this.canOpenDoors && block.openable)
      || (block.openable && block._properties?.open === true)) {
      return cost
    }

    // Handle trapdoors specifically - they can be opened instead of broken
    if (this.canOpenDoors && block.openable && block.name.includes('trapdoor') && !block.name.includes('iron')) {
      return cost + 1 // Small cost for opening trapdoor
    }

    if (!this.safeToBreak(block)) return Infinity // Can't break, so can't move
    toBreak.push(block.position)

    if (block.physical) cost += this.getNumEntitiesAt(block.position, 0, 1, 0) * this.entityCost // Add entity cost if there is an entity above (a breakable block) that will fall

    const tool = this.bot.pathfinder.bestHarvestTool(block)
    const enchants = (tool && tool.nbt) ? nbt.simplify(tool.nbt).Enchantments : []
    const effects = this.bot.entity.effects
    if (node.digEnvironment === undefined) {
      const entity = this.bot.entity
      const current = entity.position.floored()
      const live = current.x === node.x && current.y === node.y && current.z === node.z
      const feet = live ? entity.position : new Vec3(node.x + 0.5, node.y, node.z + 0.5)
      const swimming = isWaterFilled(this.bot.blockAt(feet))
      node.digEnvironment = {
        eyesInWater: isWaterFilled(this.bot.blockAt(feet.offset(0, entity.eyeHeight ?? 1.62, 0))),
        airborne: swimming && (live ? !entity.onGround : !this.getBlock(node, 0, -1, 0).physical)
      }
    }
    const { eyesInWater, airborne } = node.digEnvironment
    const digTime = block.digTime(tool ? tool.type : null, this.bot.game?.gameMode === 'creative',
      eyesInWater, airborne, enchants, effects)
    const laborCost = (1 + 3 * digTime / 1000) * this.digCost
    cost += laborCost
    return cost
  }

  getMoveJumpUp (node, dir, neighbors) {
    const blockA = this.getBlock(node, 0, 2, 0)
    const blockH = this.getBlock(node, dir.x, 2, dir.z)
    const blockB = this.getBlock(node, dir.x, 1, dir.z)
    const blockC = this.getBlock(node, dir.x, 0, dir.z)

    let cost = 2 // move cost (move+jump)
    const toBreak = []
    const toPlace = []
    // Blocks read in a search are shared between reads; a placed block raises the landing locally.
    let landingHeight = blockC.height

    if (blockA.physical && (this.getNumEntitiesAt(blockA.position, 0, 1, 0) > 0)) return // Blocks A, B and H are above C, D and the player's space, we need to make sure there are no entities that will fall down onto our building space if we break them
    if (blockH.physical && (this.getNumEntitiesAt(blockH.position, 0, 1, 0) > 0)) return
    if (blockB.physical && !blockH.physical && !blockC.physical && (this.getNumEntitiesAt(blockB.position, 0, 1, 0) > 0)) return // It is fine if an ent falls on B so long as we don't need to replace block C

    const feet = this.getBlock(node, 0, 0, 0)
    if (blockC.liquid) {
      if (!this.allowWaterScaffold || !isWaterFilled(feet) || !isWaterFilled(blockC) || this.canPlaceOn === false || node.remainingBlocks === 0 ||
          this.editProtected(blockC.position) || this.getNumEntitiesAt(blockC.position, 0, 0, 0) > 0) return
      const faces = [{ x: 0, y: 1, z: 0 }, ...cardinalDirections.map(({ x, z }) => ({ x, y: 0, z }))]
      const face = faces.find(({ x, y, z }) => {
        const anchor = this.getBlock(blockC.position, -x, -y, -z)
        return anchor.physical && !anchor.liquid && !this.blocksToAvoid.has(anchor.type)
      })
      if (!face) return
      const anchor = blockC.position.offset(-face.x, -face.y, -face.z)
      toPlace.push({ x: anchor.x, y: anchor.y, z: anchor.z, dx: face.x, dy: face.y, dz: face.z })
      cost += this.placeCost + this.exclusionPlace(blockC)
      landingHeight += 1
    } else if (!blockC.physical) {
      if (node.remainingBlocks === 0) return // not enough blocks to place

      if (this.getNumEntitiesAt(blockC.position, 0, 0, 0) > 0) return // Check for any entities in the way of a block placement

      const blockD = this.getBlock(node, dir.x, -1, dir.z)
      if (!blockD.physical) {
        const anchor = this.getBlock(node, 0, -1, 0)
        if (anchor.liquid) return
        if (node.remainingBlocks === 1) return // not enough blocks to place

        if (this.getNumEntitiesAt(blockD.position, 0, 0, 0) > 0) return // Check for any entities in the way of a block placement

        if (!blockD.replaceable) {
          if (!this.safeToBreak(blockD)) return
          cost += this.exclusionBreak(blockD)
          toBreak.push(blockD.position)
        }
        if (this.editProtected(blockD.position)) return
        cost += this.exclusionPlace(blockD)
        toPlace.push({ x: node.x, y: node.y - 1, z: node.z, dx: dir.x, dy: 0, dz: dir.z, returnPos: new Vec3(node.x, node.y, node.z) })
        cost += this.placeCost // additional cost for placing a block
      }

      if (!blockC.replaceable) {
        if (!this.safeToBreak(blockC)) return
        cost += this.exclusionBreak(blockC)
        toBreak.push(blockC.position)
      }
      if (this.editProtected(blockC.position)) return
      cost += this.exclusionPlace(blockC)
      toPlace.push({ x: node.x + dir.x, y: node.y - 1, z: node.z + dir.z, dx: 0, dy: 1, dz: 0 })
      cost += this.placeCost // additional cost for placing a block

      landingHeight += 1
    }

    const block0 = this.getBlock(node, 0, -1, 0)
    const scaffoldUnderfoot = block0.liquid && node.toPlace?.some(edit => !edit.useOne &&
      edit.x + edit.dx === node.x && edit.y + edit.dy === node.y - 1 && edit.z + edit.dz === node.z)
    const launchHeight = (isWaterFilled(feet) && !feet.physical) || scaffoldUnderfoot ? node.y : block0.height
    if (landingHeight - launchHeight > 1.2) return // Too high to jump

    cost += this.safeOrBreak(blockA, toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return
    cost += this.safeOrBreak(blockH, toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return
    cost += this.safeOrBreak(blockB, toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return

    neighbors.push(new Move(blockB.position.x, blockB.position.y, blockB.position.z, node.remainingBlocks - toPlace.length, cost, toBreak, toPlace))
  }

  getMoveForward (node, dir, neighbors) {
    const blockB = this.getBlock(node, dir.x, 1, dir.z)
    const blockC = this.getBlock(node, dir.x, 0, dir.z)
    const blockD = this.getBlock(node, dir.x, -1, dir.z)

    let cost = 1 // move cost
    cost += this.exclusionStep(blockC)

    const toBreak = []
    const toPlace = []

    if (!blockD.physical && !blockC.liquid) {
      const anchor = this.getBlock(node, 0, -1, 0)
      if (anchor.liquid) return
      if (node.remainingBlocks === 0) return // not enough blocks to place

      if (this.getNumEntitiesAt(blockD.position, 0, 0, 0) > 0) return // D intersects an entity hitbox

      if (!blockD.replaceable) {
        if (!this.safeToBreak(blockD)) return
        cost += this.exclusionBreak(blockD)
        toBreak.push(blockD.position)
      }
      if (this.editProtected(blockD.position)) return
      cost += this.exclusionPlace(blockC)
      toPlace.push({ x: node.x, y: node.y - 1, z: node.z, dx: dir.x, dy: 0, dz: dir.z })
      cost += this.placeCost // additional cost for placing a block
    }

    cost += this.safeOrBreak(blockB, toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return

    // Open fence gates and doors
    if (this.canOpenDoors && blockC.openable && !blockC._properties.open) {
      toPlace.push({ x: node.x + dir.x, y: node.y, z: node.z + dir.z, dx: 0, dy: 0, dz: 0, useOne: true }) // Indicate that a block should be used on this block not placed
    } else {
      cost += this.safeOrBreak(blockC, toBreak, node)
      if (!Number.isFinite(cost) || cost > this.maxMoveCost) return
    }

    if (this.getBlock(node, 0, 0, 0).liquid) cost += this.liquidCost

    neighbors.push(new Move(blockC.position.x, blockC.position.y, blockC.position.z, node.remainingBlocks - toPlace.length, cost, toBreak, toPlace))
  }

  getMoveDiagonal (node, dir, neighbors) {
    let cost = Math.SQRT2 // move cost
    const toBreak = []

    const blockC = this.getBlock(node, dir.x, 0, dir.z) // Landing block or standing on block when jumping up by 1
    const y = blockC.physical ? 1 : 0

    const block0 = this.getBlock(node, 0, -1, 0)

    let cost1 = 0
    const toBreak1 = []
    const blockB1 = this.getBlock(node, 0, y + 1, dir.z)
    const blockC1 = this.getBlock(node, 0, y, dir.z)
    const blockD1 = this.getBlock(node, 0, y - 1, dir.z)
    cost1 += this.safeOrBreak(blockB1, toBreak1, node)
    cost1 += this.safeOrBreak(blockC1, toBreak1, node)
    if (blockD1.height - block0.height > 1.2) cost1 += this.safeOrBreak(blockD1, toBreak1, node)

    let cost2 = 0
    const toBreak2 = []
    const blockB2 = this.getBlock(node, dir.x, y + 1, 0)
    const blockC2 = this.getBlock(node, dir.x, y, 0)
    const blockD2 = this.getBlock(node, dir.x, y - 1, 0)
    cost2 += this.safeOrBreak(blockB2, toBreak2, node)
    cost2 += this.safeOrBreak(blockC2, toBreak2, node)
    if (blockD2.height - block0.height > 1.2) cost2 += this.safeOrBreak(blockD2, toBreak2, node)

    if (cost1 < cost2) {
      cost += cost1
      toBreak.push(...toBreak1)
    } else {
      cost += cost2
      toBreak.push(...toBreak2)
    }
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return

    cost += this.safeOrBreak(this.getBlock(node, dir.x, y, dir.z), toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return
    cost += this.safeOrBreak(this.getBlock(node, dir.x, y + 1, dir.z), toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return

    if (this.getBlock(node, 0, 0, 0).liquid) cost += this.liquidCost

    const blockD = this.getBlock(node, dir.x, -1, dir.z)
    if (y === 1) { // Case jump up by 1
      if (blockC.height - block0.height > 1.2) return // Too high to jump
      cost += this.safeOrBreak(this.getBlock(node, 0, 2, 0), toBreak, node)
      if (!Number.isFinite(cost) || cost > this.maxMoveCost) return
      cost += 1
      neighbors.push(new Move(blockC.position.x, blockC.position.y + 1, blockC.position.z, node.remainingBlocks, cost, toBreak))
    } else if (blockD.physical || blockC.liquid) {
      neighbors.push(new Move(blockC.position.x, blockC.position.y, blockC.position.z, node.remainingBlocks, cost, toBreak))
    } else if (this.getBlock(node, dir.x, -2, dir.z).physical || blockD.liquid) {
      if (!blockD.safe) return // don't self-immolate
      cost += this.getNumEntitiesAt(blockC.position, 0, -1, 0) * this.entityCost
      neighbors.push(new Move(blockC.position.x, blockC.position.y - 1, blockC.position.z, node.remainingBlocks, cost, toBreak))
    }
  }

  getLandingBlock (node, dir) {
    let blockLand = this.getBlock(node, dir.x, -2, dir.z)
    while (blockLand.position && blockLand.position.y > this.bot.game.minY) {
      if (blockLand.liquid && blockLand.safe) return blockLand
      if (blockLand.physical) {
        if (node.y - blockLand.position.y <= this.maxDropDown) return this.getBlock(blockLand.position, 0, 1, 0)
        return null
      }
      if (!blockLand.safe) return null
      blockLand = this.getBlock(blockLand.position, 0, -1, 0)
    }
    return null
  }

  getMoveDropDown (node, dir, neighbors) {
    const blockB = this.getBlock(node, dir.x, 1, dir.z)
    const blockC = this.getBlock(node, dir.x, 0, dir.z)
    const blockD = this.getBlock(node, dir.x, -1, dir.z)

    let cost = 1 // move cost
    const toBreak = []
    const toPlace = []

    const blockLand = this.getLandingBlock(node, dir)
    if (!blockLand) return
    if (!this.infiniteLiquidDropdownDistance && ((node.y - blockLand.position.y) > this.maxDropDown)) return // Don't drop down into water

    cost += this.safeOrBreak(blockB, toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return
    cost += this.safeOrBreak(blockC, toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return
    cost += this.safeOrBreak(blockD, toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return

    if (blockC.liquid) return // dont go underwater

    cost += this.getNumEntitiesAt(blockLand.position, 0, 0, 0) * this.entityCost // add cost for entities

    neighbors.push(new Move(blockLand.position.x, blockLand.position.y, blockLand.position.z, node.remainingBlocks - toPlace.length, cost, toBreak, toPlace))
  }

  getMoveDown (node, neighbors) {
    const block0 = this.getBlock(node, 0, -1, 0)

    let cost = 1 // move cost
    const toBreak = []
    const toPlace = []

    const blockLand = this.getLandingBlock(node, { x: 0, z: 0 })
    if (!blockLand) return

    cost += this.safeOrBreak(block0, toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return

    if (this.getBlock(node, 0, 0, 0).liquid) return // dont go underwater

    cost += this.getNumEntitiesAt(blockLand.position, 0, 0, 0) * this.entityCost // add cost for entities

    neighbors.push(new Move(blockLand.position.x, blockLand.position.y, blockLand.position.z, node.remainingBlocks - toPlace.length, cost, toBreak, toPlace))
  }

  getMoveUp (node, neighbors) {
    const block1 = this.getBlock(node, 0, 0, 0)
    if (block1.liquid) {
      // Standard swim-up step. No scaffold is needed in water; break a
      // ceiling block only when the normal movement policy allows it.
      const aboveFeet = this.getBlock(node, 0, 1, 0)
      if (isWaterFilled(block1) && !aboveFeet.liquid) return
      const block2 = this.getBlock(node, 0, 2, 0)
      const toBreak = []
      const cost = 1 + this.safeOrBreak(block2, toBreak, node) + this.liquidCost
      if (Number.isFinite(cost) && cost <= this.maxMoveCost) neighbors.push(new Move(node.x, node.y + 1, node.z, node.remainingBlocks, cost, toBreak, []))
      return
    }
    if (this.getNumEntitiesAt(node, 0, 0, 0) > 0) return // an entity (besides the player) is blocking the building area

    const block2 = this.getBlock(node, 0, 2, 0)

    let cost = 1 // move cost
    const toBreak = []
    const toPlace = []
    cost += this.safeOrBreak(block2, toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return

    if (!block1.climbable) {
      if (!this.allow1by1towers || node.remainingBlocks === 0) return // not enough blocks to place

      if (!block1.replaceable) {
        if (!this.safeToBreak(block1)) return
        toBreak.push(block1.position)
      }

      const block0 = this.getBlock(node, 0, -1, 0)
      if (block0.physical && block0.height - node.y < -0.2) return // cannot jump-place from a half block

      if (this.editProtected(block1.position)) return
      cost += this.exclusionPlace(block1)
      toPlace.push({ x: node.x, y: node.y - 1, z: node.z, dx: 0, dy: 1, dz: 0, jump: true })
      cost += this.placeCost // additional cost for placing a block
    }

    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return

    neighbors.push(new Move(node.x, node.y + 1, node.z, node.remainingBlocks - toPlace.length, cost, toBreak, toPlace))
  }

  getMoveClimbUpThroughTrapdoor (node, neighbors) {
    const blockCurrent = this.getBlock(node, 0, 0, 0) // Current position (should be climbable)
    const blockAbove = this.getBlock(node, 0, 1, 0) // Block directly above
    const blockCeiling = this.getBlock(node, 0, 2, 0) // Trapdoor or ceiling block
    
    // Only attempt this move if we're on a climbable block (ladder/vine)
    if (!blockCurrent.climbable) return
    
    // Check if there's a closed trapdoor above us
    if (!blockCeiling.openable || blockCeiling._properties?.open === true) return
    
    let cost = 2 // Base cost for climbing up and opening trapdoor
    const toBreak = []
    const toPlace = []
    
    // Make sure we can break/pass through the block above if needed
    cost += this.safeOrBreak(blockAbove, toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return
    
    // Add cost for opening the trapdoor
    toPlace.push({ x: node.x, y: node.y + 2, z: node.z, dx: 0, dy: 0, dz: 0, useOne: true })
    
    neighbors.push(new Move(node.x, node.y + 2, node.z, node.remainingBlocks - toPlace.length, cost, toBreak, toPlace))
  }

  // Enhanced ladder/vine climbing that can handle stepping on top and jumping
  getMoveClimbTop (node, neighbors) {
    const blockCurrent = this.getBlock(node, 0, 0, 0) // Current position (should be climbable)
    const blockAbove = this.getBlock(node, 0, 1, 0) // Block directly above
    
    // Only attempt this move if we're on a climbable block (ladder/vine)
    if (!blockCurrent.climbable) return
    
    // Check if we can step on top of the ladder/vine and then jump up
    if (!blockAbove.safe) return
    
    let cost = 2 // Cost for climbing to top of ladder and jumping
    const toBreak = []
    const toPlace = []
    
    // Check if there's space to jump up from the top of the ladder
    const blockJumpTarget = this.getBlock(node, 0, 2, 0)
    cost += this.safeOrBreak(blockJumpTarget, toBreak, node)
    if (!Number.isFinite(cost) || cost > this.maxMoveCost) return
    
    neighbors.push(new Move(node.x, node.y + 2, node.z, node.remainingBlocks - toPlace.length, cost, toBreak, toPlace))
  }

  // Jump up, down or forward over a 1 block gap
  deepParkourGap (node, dx, dz) {
    if (this.getBlock(node, dx, -1, dz).physical) return false
    for (let dy = -2; dy >= -1 - this.maxDropDown; dy--) {
      const block = this.getBlock(node, dx, dy, dz)
      if (block.physical || block.liquid) return false
    }
    return true
  }

  getMoveParkourForward (node, dir, neighbors) {
    const block0 = this.getBlock(node, 0, -1, 0)
    const block1 = this.getBlock(node, dir.x, -1, dir.z)
    if ((block1.physical && block1.height >= block0.height) ||
      !this.getBlock(node, dir.x, 0, dir.z).safe ||
      !this.getBlock(node, dir.x, 1, dir.z).safe) return
    if (this.getBlock(node, 0, 0, 0).liquid) return // cant jump from water

    let cost = 1

    // Leaving entities at the ceiling level (along path) out for now because there are few cases where that will be important
    cost += this.getNumEntitiesAt(node, dir.x, 0, dir.z) * this.entityCost

    // If we have a block on the ceiling, we cannot jump but we can still fall
    let ceilingClear = this.getBlock(node, 0, 2, 0).safe && this.getBlock(node, dir.x, 2, dir.z).safe

    // Similarly for the down path
    let floorCleared = !this.getBlock(node, dir.x, -2, dir.z).physical

    const maxD = this.allowSprinting ? 4 : 2

    for (let d = 2; d <= maxD; d++) {
      // A missed jump falls into the gap. Do not jump a gap with no footing within maxDropDown
      // (qa obstacle-recovery, 2026-11-21: a 4-block jump across a ravine fell from y=69 to y=0).
      if (this.deepParkourGap(node, dir.x * (d - 1), dir.z * (d - 1))) return
      const dx = dir.x * d
      const dz = dir.z * d
      const blockA = this.getBlock(node, dx, 2, dz)
      const blockB = this.getBlock(node, dx, 1, dz)
      const blockC = this.getBlock(node, dx, 0, dz)
      const blockD = this.getBlock(node, dx, -1, dz)

      if (blockC.safe) cost += this.getNumEntitiesAt(blockC.position, 0, 0, 0) * this.entityCost

      if (ceilingClear && blockB.safe && blockC.safe && blockD.physical) {
        cost += this.exclusionStep(blockB)
        // Forward
        neighbors.push(new Move(blockC.position.x, blockC.position.y, blockC.position.z, node.remainingBlocks, cost, [], [], true))
        break
      } else if (ceilingClear && blockB.safe && blockC.physical) {
        // Up
        if (blockA.safe && d !== 4) { // 4 Blocks forward 1 block up is very difficult and fails often
          cost += this.exclusionStep(blockA)
          if (blockC.height - block0.height > 1.2) break // Too high to jump
          cost += this.getNumEntitiesAt(blockB.position, 0, 0, 0) * this.entityCost
          neighbors.push(new Move(blockB.position.x, blockB.position.y, blockB.position.z, node.remainingBlocks, cost, [], [], true))
          break
        }
      } else if ((ceilingClear || d === 2) && blockB.safe && blockC.safe && blockD.safe && floorCleared) {
        // Down
        const blockE = this.getBlock(node, dx, -2, dz)
        if (blockE.physical) {
          cost += this.exclusionStep(blockD)
          cost += this.getNumEntitiesAt(blockD.position, 0, 0, 0) * this.entityCost
          neighbors.push(new Move(blockD.position.x, blockD.position.y, blockD.position.z, node.remainingBlocks, cost, [], [], true))
        }
        floorCleared = floorCleared && !blockE.physical
      } else if (!blockB.safe || !blockC.safe) {
        break
      }

      ceilingClear = ceilingClear && blockA.safe
    }
  }

  // for each cardinal direction:
  // "." is head. "+" is feet and current location.
  // "#" is initial floor which is always solid. "a"-"u" are blocks to check
  //
  //   --0123-- horizontalOffset
  //  |
  // +2  aho
  // +1  .bip
  //  0  +cjq
  // -1  #dkr
  // -2   els
  // -3   fmt
  // -4   gn
  //  |
  //  dy

  getNeighbors (node) {
    const neighbors = this.getMoveNeighbors(node)
    let filtered = neighbors
    if (!this.allowSubmerged) {
      // From an already submerged node only rising moves stay, so a route can
      // leave water it starts in without travelling further under it.
      const headSubmerged = position => isWaterFilled(this.getBlock(position, 0, 1, 0))
      const fromSubmerged = headSubmerged(node)
      filtered = neighbors.filter(next => !headSubmerged(next) || (fromSubmerged && next.y > node.y))
    }
    const unresolvedAt = this.bot.pathfinder?.navigationUnconfirmedAt
    if (typeof unresolvedAt !== 'function') return filtered
    return filtered.filter(next => !(next.toPlace || []).some(edit =>
      unresolvedAt({ x: edit.x, y: edit.y, z: edit.z }) ||
      unresolvedAt({ x: edit.x + edit.dx, y: edit.y + edit.dy, z: edit.z + edit.dz })))
  }

  getMoveNeighbors (node) {
    const neighbors = []

    // Simple moves in 4 cardinal points
    for (const i in cardinalDirections) {
      const dir = cardinalDirections[i]
      this.getMoveForward(node, dir, neighbors)
      this.getMoveJumpUp(node, dir, neighbors)
      this.getMoveDropDown(node, dir, neighbors)
      if (this.allowParkour) {
        this.getMoveParkourForward(node, dir, neighbors)
      }
    }

    // Diagonals
    for (const i in diagonalDirections) {
      const dir = diagonalDirections[i]
      this.getMoveDiagonal(node, dir, neighbors)
    }

    this.getMoveDown(node, neighbors)
    this.getMoveUp(node, neighbors)

    // Enhanced climbing moves for ladders, vines, and trapdoors
    this.getMoveClimbUpThroughTrapdoor(node, neighbors)
    this.getMoveClimbTop(node, neighbors)

    return neighbors
  }

  // Update lava avoidance based on bot's current state
  updateLavaAvoidance () {
    const registry = this.bot.registry
    const lavaId = registry.blocksByName.lava.id
    
    // Check if bot.entity exists and is initialized
    if (this.bot.entity && this.bot.entity.isInLava) {
      // If bot is in lava, allow pathfinding through lava to escape
      this.blocksToAvoid.delete(lavaId)
    } else {
      // If bot is not in lava, avoid lava blocks
      this.blocksToAvoid.add(lavaId)
    }
  }
}

Movements.isWaterFilled = isWaterFilled

module.exports = Movements
