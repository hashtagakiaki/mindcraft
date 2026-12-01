// Walking into a block face must stop at the face, and sliding along it must not
// catch on the blocks beside the path, even after prismarine-physics rebuilds the
// player's box from a rounded position (2.3 - 0.3 = 1.9999999999999998).
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dependencyRoot from './dependency_root.cjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = mkdtempSync(path.join(os.tmpdir(), 'mindcraft-physics-collision-'));
process.once('exit', () => rmSync(root, { recursive: true, force: true }));
writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
symlinkSync(dependencyRoot.moduleRoot(), path.join(root, 'node_modules'));
mkdirSync(path.join(root, 'src/utils'), { recursive: true });
cpSync(path.join(repo, 'src/utils/physics_collision.js'), path.join(root, 'src/utils/physics_collision.js'));

const require = createRequire(path.join(root, 'package.json'));
const { Vec3 } = require('vec3');
const mcData = require('minecraft-data')('1.21.1');
const Block = require('prismarine-block')('1.21.1');
const { Physics, PlayerState } = require('prismarine-physics');
await import(pathToFileURL(path.join(root, 'src/utils/physics_collision.js')));

// Floor at y=65 and a two-high wall filling the row z=1 (its face is z=2).
const solid = new Set();
for (let x = -24; x <= -12; x++) {
    for (let z = -2; z <= 6; z++) solid.add(`${x},65,${z}`);
    solid.add(`${x},66,1`);
    solid.add(`${x},67,1`);
}
const world = {
    getBlock(position) {
        const name = solid.has(`${position.x},${position.y},${position.z}`) ? 'stone' : 'air';
        const block = Block.fromStateId(mcData.blocksByName[name].defaultState, 0);
        block.position = position.clone();
        return block;
    }
};
const physics = Physics(mcData, world);

function walk(yawDegrees, ticks = 40) {
    const bot = {
        version: '1.21.1', jumpTicks: 0, jumpQueued: false, fireworkRocketDuration: 0, inventory: { slots: [] },
        entity: {
            position: new Vec3(-17.84, 66, 2.5), velocity: new Vec3(0, 0, 0), onGround: true,
            isInWater: false, isInLava: false, isInWeb: false,
            yaw: yawDegrees * Math.PI / 180, pitch: 0, effects: {}, attributes: {}
        }
    };
    const control = { forward: true, back: false, left: false, right: false, jump: false, sprint: false, sneak: false };
    let minZ = Infinity;
    for (let tick = 0; tick < ticks; tick++) {
        const state = new PlayerState(bot, control);
        physics.simulatePlayer(state, world);
        state.apply(bot);
        minZ = Math.min(minZ, bot.entity.position.z);
    }
    return { position: bot.entity.position, minZ };
}

// Facing the wall (-z): the bot stops at the face instead of passing into the row.
const intoWall = walk(0);
assert.ok(intoWall.minZ > 2.3 - 1e-6, `walked into the wall: z reached ${intoWall.minZ}`);

// Facing the wall at an angle: the bot slides along the face toward +x.
const alongWall = walk(-30);
assert.ok(alongWall.minZ > 2.3 - 1e-6, `slid into the wall: z reached ${alongWall.minZ}`);
assert.ok(alongWall.position.x > -15, `caught on the wall row while sliding: x stopped at ${alongWall.position.x}`);
