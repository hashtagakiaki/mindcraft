// Collision tolerance for prismarine-physics.
//
// prismarine-physics rebuilds the player's box from its position every tick
// (position - 0.3 .. position + 0.3). After the bot stops against a block face,
// that rebuild lands a rounding error inside the face: pressed against the face
// at z = 2, the position becomes 2.2999999999999998 and the rebuilt minZ
// 1.9999999999999998. The library's strict comparisons then treat the face as
// already passed and stop colliding with it, so the bot slides into the block,
// and the rows it now overlaps block its sideways movement. Scripted seed-42
// walks stalled there 0.02-0.17 blocks inside a grass block or leaves
// (2026-12-01).
//
// Vanilla's shape collision ignores overlaps up to 1e-7 for the same reason.
// The same comparisons are applied here to the shared AABB class, which
// Mineflayer's physics, the pathfinder's next-node prediction and
// navigation_prediction all load from the read-only dependency tree.
import AABB from 'prismarine-physics/lib/aabb.js';

export const COLLISION_EPSILON = 1e-7;
const EPS = COLLISION_EPSILON;

// `this` is the block box and `other` the moving player box, as in prismarine-physics.
function computeOffsetX(other, offsetX) {
    if (other.maxY > this.minY + EPS && other.minY < this.maxY - EPS &&
        other.maxZ > this.minZ + EPS && other.minZ < this.maxZ - EPS) {
        if (offsetX > 0 && other.maxX <= this.minX + EPS) {
            offsetX = Math.min(this.minX - other.maxX, offsetX);
        } else if (offsetX < 0 && other.minX >= this.maxX - EPS) {
            offsetX = Math.max(this.maxX - other.minX, offsetX);
        }
    }
    return offsetX;
}

function computeOffsetY(other, offsetY) {
    if (other.maxX > this.minX + EPS && other.minX < this.maxX - EPS &&
        other.maxZ > this.minZ + EPS && other.minZ < this.maxZ - EPS) {
        if (offsetY > 0 && other.maxY <= this.minY + EPS) {
            offsetY = Math.min(this.minY - other.maxY, offsetY);
        } else if (offsetY < 0 && other.minY >= this.maxY - EPS) {
            offsetY = Math.max(this.maxY - other.minY, offsetY);
        }
    }
    return offsetY;
}

function computeOffsetZ(other, offsetZ) {
    if (other.maxX > this.minX + EPS && other.minX < this.maxX - EPS &&
        other.maxY > this.minY + EPS && other.minY < this.maxY - EPS) {
        if (offsetZ > 0 && other.maxZ <= this.minZ + EPS) {
            offsetZ = Math.min(this.minZ - other.maxZ, offsetZ);
        } else if (offsetZ < 0 && other.minZ >= this.maxZ - EPS) {
            offsetZ = Math.max(this.maxZ - other.minZ, offsetZ);
        }
    }
    return offsetZ;
}

const corrected = { computeOffsetX, computeOffsetY, computeOffsetZ };
for (const name of Object.keys(corrected)) {
    if (typeof AABB.prototype[name] !== 'function') {
        throw new Error(`prismarine-physics AABB.${name} is missing; the collision tolerance needs updating`);
    }
}
Object.assign(AABB.prototype, corrected);
