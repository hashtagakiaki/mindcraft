import * as mc from "../../utils/mcdata.js";
import * as world from "./world.js";
import pf from '../../vendor/mineflayer-pathfinder/index.js';
import Vec3 from 'vec3';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import settings from "../../../settings.js";
import craftingSync from "./crafting_sync.js";
import { NavigationProgress } from './navigation_progress.js';
import { entitiesInCell, placeBlockOriented } from './block_placement.js';
import { resolveBlockInteraction, makeBlockInteractionGoal, interactionFaceVector, interactionEye } from './block_interaction.js';
import { trackSkill, reportSkillOutcome, skillFailure, recordConfirmation, recordUncertainty, recordOwnedWait, beginOwnedWait, markOwnedWaitProgress, finishOwnedWait, operationContext, operationCallContext, withSkillPhase, registerOwnedPromise, withNativeNavigationEditScope, nativeNavigationEditScopeActive } from './operation_context.js';
import { awaitNavigationPlacementSettled, isNavigationScaffoldUnconfirmed, navigationEditSnapshot, navigationPolicy, navigationScaffoldPlacementPending, navigationScaffoldsPlaced, NAVIGATION_SCAFFOLD_CLEARANCE_HEIGHT, recordNavigationArrival, registerNavigationScaffoldSettledCallback, routeDigMark, routeDigNote, routeDigSummary, runWithNavigationPolicy, trackNavigationSegment, withEmergencyNavigation } from './navigation_policy.js';

const require = createRequire(import.meta.url);

function recordNavigationDiagnostic(bot, type, detail) {
    const operation = operationContext();
    const call = operationCallContext();
    const event = { taskId: operation?.taskId ?? null, actionId: operation?.actionId ?? null,
        callId: call?.id ?? null, parentCallId: call?.parentCallId ?? null, ...detail };
    if (operation?.taskRecord) return operation.taskRecord(type, event);
    return bot?._mindcraftDiagnosticRecord?.(type, event) ?? false;
}

// Observe the pathfinder's mutable path without changing its execution.
function observeNavigation(bot, record, routeId, { onPlacementResolved = () => {} } = {}) {
    let path = [];
    let lastPlan = null;
    let lastSignature = null;
    const point = p => p && ['x', 'y', 'z'].every(k => Number.isFinite(p[k]))
        ? { x: p.x, y: p.y, z: p.z } : null;
    const edit = e => ({ ...point(e), dx: e.dx ?? null, dy: e.dy ?? null, dz: e.dz ?? null,
        jump: e.jump === true, useOne: e.useOne === true });
    const plan = n => n ? { position: point(n), toBreak: (n.toBreak ?? []).map(edit),
        toPlace: (n.toPlace ?? []).map(edit) } : null;
    const block = p => {
        if (!p) return null;
        const b = bot.blockAt?.(new Vec3(p.x, p.y, p.z));
        return { position: point(p), name: b?.name ?? null };
    };
    const snapshot = (reason, extra = {}) => {
        const entity = bot.entity;
        const next = plan(path[0]);
        const pos = entity?.position;
        const floor = point(pos?.floored?.());
        const feet = floor ? new Vec3(floor.x, floor.y, floor.z) : null;
        const controls = Object.fromEntries(['forward', 'jump', 'sneak'].map(k => [k, bot.getControlState?.(k) ?? null]));
        record('navigation_step', { routeId, reason, next, lastPlan, position: point(pos), velocity: point(entity?.velocity),
            onGround: entity?.onGround ?? null, controls, mining: bot.pathfinder.isMining?.() ?? null,
            building: bot.pathfinder.isBuilding?.() ?? null,
            blocks: feet ? [block(feet.offset(0, -1, 0)), block(feet), block(feet.offset(0, 1, 0)),
                block(feet.offset(0, 2, 0))] : [], nextBlock: next?.position ? block(next.position) : null, ...extra });
    };
    const onPath = result => {
        path = Array.isArray(result?.path) ? result.path : [];
        lastPlan = plan(path[0]);
        lastSignature = null;
        snapshot('path_update', { status: result?.status ?? null, pathLength: path.length });
    };
    const onTick = () => {
        const next = plan(path[0]);
        const building = bot.pathfinder.isBuilding?.() ?? null;
        const mining = bot.pathfinder.isMining?.() ?? null;
        const jump = bot.getControlState?.('jump') ?? null;
        const signature = JSON.stringify([next, building, mining, jump]);
        if (signature === lastSignature) return;
        if (next && (next.toBreak.length || next.toPlace.length)) lastPlan = next;
        lastSignature = signature;
        snapshot('step_changed');
    };
    const onReset = reason => { snapshot(`path_reset:${reason ?? 'unknown'}`); path = []; lastSignature = null; };
    const originalPlace = bot.placeBlock;
    const place = function (reference, face, ...args) {
        const detail = { routeId, reference: point(reference?.position), referenceBlock: reference?.name ?? null,
            face: point(face), heldItem: bot.heldItem?.name ?? null, lastPlan };
        record('navigation_placement_started', detail);
        let result;
        try { result = originalPlace.call(this, reference, face, ...args); }
        catch (error) { record('navigation_placement_result', { ...detail, status: 'error', error: String(error) }); throw error; }
        Promise.resolve(result).then(
            () => {
                record('navigation_placement_result', { ...detail, status: 'resolved' });
                const ref = detail.reference;
                const dir = detail.face;
                onPlacementResolved(ref && dir ? { x: ref.x + dir.x, y: ref.y + dir.y, z: ref.z + dir.z } : null);
            },
            error => record('navigation_placement_result', { ...detail, status: 'error', error: String(error) }));
        return result;
    };
    bot.on?.('path_update', onPath);
    bot.on?.('path_reset', onReset);
    bot.on?.('physicsTick', onTick);
    if (typeof originalPlace === 'function') bot.placeBlock = place;
    return {
        snapshot,
        close() {
            bot.removeListener?.('path_update', onPath);
            bot.removeListener?.('path_reset', onReset);
            bot.removeListener?.('physicsTick', onTick);
            if (bot.placeBlock === place) bot.placeBlock = originalPlace;
        },
    };
}

const blockPlaceDelay = settings.block_place_delay == null ? 0 : settings.block_place_delay;
const useDelay = blockPlaceDelay > 0;
const COLLECT_DROP_RADIUS = 0.5;
const PLANT_CONFIRM_TIMEOUT_MS = 2000;
const HARVEST_CONFIRM_TIMEOUT_MS = 2000;
const INTERACTION_CONFIRM_TIMEOUT_MS = 2000;
const COMBAT_CHECK_INTERVAL_MS = 50;
const COMBAT_SETTLE_MS = 1500;
// A creeper starts its fuse when its target is within 3 blocks (feet to feet)
// and keeps swelling until the target is beyond 7 blocks or out of sight; the
// fuse fills and drains one tick at a time over 30 ticks. Strike from just
// outside the ignition distance, inside the 3.5-block melee reach, and
// retreat past the cancel distance until the fuse has drained.
const CREEPER_STRIKE_MIN_DISTANCE = 3.2;
const CREEPER_STRIKE_MAX_DISTANCE = 3.5;
const CREEPER_DEFUSE_DISTANCE = 8;
const CREEPER_FUSE_MS = 1500;
// A fight ends as no_progress after this long without a target taking damage
// or dying and without the nearest target getting COMBAT_CLOSING_PROGRESS
// blocks closer than before. A spider wedged two blocks below the bot, out of
// melee reach and with no route closer, held defendSelf in place for 617 s
// while the next action waited for the reflex (mindcraft-qa seeded-night-bones,
// 2026-11-29). Kiting, retreats and knockback keep landing hits within this.
const COMBAT_NO_PROGRESS_MS = 15_000;
const COMBAT_CLOSING_PROGRESS = 1;

// Stand where the block-centre feet position is within [min, max] of the
// entity. GoalFollow compares floored coordinates, which is too coarse to keep
// outside a creeper's ignition distance.
function distanceBandGoal(entity, min, max) {
    const distance = node => Math.hypot(node.x + 0.5 - entity.position.x, node.y - entity.position.y, node.z + 0.5 - entity.position.z);
    let cell = entity.position.floored();
    return {
        heuristic(node) {
            const d = distance(node);
            return d < min ? min - d : d > max ? d - max : 0;
        },
        isEnd(node) {
            const d = distance(node);
            return d >= min && d <= max;
        },
        hasChanged() {
            const position = entity.position.floored();
            if (position.equals(cell)) return false;
            cell = position;
            return true;
        },
        isValid() { return entity != null; },
    };
}

function creeperSwellIndex(bot) {
    const index = bot.registry.entitiesByName?.creeper?.metadataKeys?.indexOf('swell_dir') ?? -1;
    if (index < 0) throw new Error('creeper swell_dir metadata is not defined for this Minecraft version');
    return index;
}

function allRetreatGoals(goals) {
    const goal = new pf.goals.GoalCompositeAll(goals);
    // The library starts its maximum at Number.MIN_VALUE, which discards
    // every negative inverted-goal heuristic and leaves search unguided.
    goal.heuristic = node => Math.max(...goals.map(child => child.heuristic(node)));
    return goal;
}

// Melee strikes for one fight: cadence, aim, swing and an off-hand shield. The
// combat loop picks the target and moves through the navigation layer; strikes
// never touch the pathfinder. The cadence is mineflayer-pvp's MaxDamageOffset
// timing (the held weapon's cooldown, -2 to +1 ticks) counted from the last
// swing, so switching targets does not reset it, and the reach is PVP's 3.5
// blocks feet to feet. A held shield is lowered for each swing and raised
// again after it, as PVP did; PVP's creeper block, which stopped the
// pathfinder, is not kept because the fight backs away from a lit fuse.
// Each engagement is a generation: engaging another target or releasing ends
// it, and its pending steps then do nothing, so a late timer cannot aim, swing
// or raise the shield after the fight moved on or ended.
const MELEE_ATTACK_RANGE = 3.5;
const MELEE_TICK_MS = 50;
const MELEE_SHIELD_LOWER_MS = 100;
const MELEE_SHIELD_RAISE_MS = 150;

function meleeStriker(bot, owner) {
    const { MaxDamageOffset } = require('mineflayer-pvp/lib/TimingSolver.js');
    const attackRate = new MaxDamageOffset();
    const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
    const holdsShield = () => bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')]?.name.includes('shield') === true;
    let target = null;
    let generation = 0;
    let readyAt = 0;
    let shieldRaised = false;
    let failure = null;
    const lowerShield = () => {
        if (!shieldRaised) return;
        shieldRaised = false;
        bot.deactivateItem();
    };
    const release = () => {
        generation++;
        target = null;
        lowerShield();
    };
    const strike = async current => {
        const struck = target;
        if (shieldRaised) {
            lowerShield();
            await sleep(MELEE_SHIELD_LOWER_MS);
            if (current !== generation) return;
        }
        await bot.lookAt(struck.position.offset(0, struck.height, 0), true);
        if (current !== generation) return;
        await bot.attack(struck);
        const shield = holdsShield();
        readyAt = Date.now() + attackRate.getTicks(bot) * MELEE_TICK_MS + (shield ? MELEE_SHIELD_RAISE_MS : 0);
        if (!shield) return;
        await sleep(MELEE_SHIELD_RAISE_MS);
        if (current !== generation) return;
        bot.activateItem(true);
        shieldRaised = true;
    };
    const run = async current => {
        while (current === generation) {
            if (isActionCancelled(bot, owner)) return release();
            if (Date.now() >= readyAt && bot.entity.position.distanceTo(target.position) <= MELEE_ATTACK_RANGE) await strike(current);
            await sleep(MELEE_TICK_MS);
        }
    };
    return {
        get target() { return target; },
        // Idempotent for the engaged target; a failed strike surfaces here.
        engage(next) {
            if (failure) throw failure;
            if (target?.id === next.id) return;
            generation++;
            target = next;
            const current = generation;
            run(current).catch(error => { if (current === generation) failure = error; });
        },
        release,
    };
}
const FARM_SEARCH_RADIUS = 32;
const FARM_SEED_RESERVE = 1;
const FARM_CHEST_RADIUS = 32;
const FARM_SEARCH_LIMIT = 10000;
const FURNACE_POLL_INTERVAL_MS = 100;
const FURNACE_IDLE_TIMEOUT_MS = 11000;
const DEFAULT_NAVIGATION_STALL_TIMEOUT_MS = 8_000;
const DEFAULT_NAVIGATION_CHECK_INTERVAL_MS = 250;
const REACH_POSITION_MAX_DISTANCE = 512;
// A static navigation ends when the goal has not come closer for this long. Over compare30-40
// (5,220 arrived static routes) the longest such gap was under 19 s for 99% of routes, and only
// two arrivals had a gap over 90 s, both stuck in place or re-searching between single scaffolds.
const DEFAULT_NAVIGATION_GOAL_PROGRESS_TIMEOUT_MS = 90_000;
const REACH_POSITION_SEARCH_RADIUS = 64;
const REACH_POSITION_SEARCH_TIMEOUT_MS = 1_200;
const REACH_POSITION_SEARCH_TICK_MS = 60;
const REACH_POSITION_SEARCH_STEPS = 12;
const REACH_POSITION_CHUNK_WAIT_MS = 5_000;
const REACH_POSITION_NO_PROGRESS_LIMIT = 3;
const REACH_POSITION_MAX_SAFE_FEET_DROP = 3;
const AQUATIC_MOBS = new Set(['drowned', 'cod', 'salmon', 'tropical_fish', 'squid']);
// Water at the eyes with the air supply falling for this long ends a route
// (one oxygen level is 15 ticks); a surface bob dips the eyes only briefly.
const NAVIGATION_DROWNING_OXYGEN_DROP = 2;
const NAVIGATION_RECOVERY_RADIUS = 32;
const NAVIGATION_RECOVERY_MAX_DURATION_MS = 30_000;
const NAVIGATION_LANDING_WAIT_MS = 5_000;
// More than a straight line within block reach can cross.
const COLLECT_MAX_LINE_CLEARS = 8;
const COLLECT_DROP_WAIT_MS = 1_000;
// Nearest matches one approach search chooses between. Straight-line nearness ignores the cover above a
// buried block: collecting cobblestone on grass sank a shaft to the nearest stone, then pillared out and
// sank another (play, 2026-12-14: 31 route digs for 20 blocks).
const COLLECT_CANDIDATES = 12;
const ITEM_PICKUP_WAIT_MS = 750;
// Routes drawn to one dropped item as it rolls to new cells before pickupNearbyItems gives up on it.
const PICKUP_RETARGET_LIMIT = 3;
const DROP_LANDING_SCAN_BLOCKS = 16;
// A drop popped from a log six blocks up reaches the floor within about two seconds.
const DROP_FALL_WAIT_MS = 2500;
const SURFACE_SEARCH_RADIUS = 16;
const SURFACE_ASCENT_MIN_HEIGHT = 48;
const SURFACE_WATER_PREVIEW_MS = 3000;
const SURFACE_ARRIVAL_Y_TOLERANCE = 0.25;
const SURFACE_SETTLE_TICKS = 2;
const SURFACE_CONNECTED_STEP_HEIGHT = 1;
const UNSAFE_SURFACE_BLOCKS = new Set([
    'magma_block', 'cactus', 'campfire', 'soul_campfire', 'fire', 'soul_fire',
    'powder_snow', 'sweet_berry_bush', 'wither_rose', 'pointed_dripstone',
]);
const furnaceClickGuards = new WeakMap();
const FARM_NEIGHBORS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const CROPS = {
    wheat: { mature: 7, seed: 'wheat_seeds', produce: ['wheat'] },
    carrots: { mature: 7, seed: 'carrot', produce: ['carrot'] },
    potatoes: { mature: 7, seed: 'potato', produce: ['potato'] },
    beetroots: { mature: 3, seed: 'beetroot_seeds', produce: ['beetroot'] },
};

export function log(bot, message) {
    const owner = operationContext();
    if (owner?.closed) { owner.diagnostics.push({ kind: 'late_output', message: String(message) }); return; }
    bot.output += message + '\n';
}

// Log the cause for legacy output and report it as this skill call's structured outcome.
function failSkill(bot, code, reason, detail = {}) {
    log(bot, reason);
    return skillFailure(code, reason, detail);
}

function getActionContext(bot, context) {
    return context || operationContext()?.cancellation || bot.getActionCancellationContext?.() || null;
}

function isActionCancelled(bot, context) {
    return !!bot.interrupt_code || !!context?.signal?.aborted;
}

function routeMovements(bot, movementOverride = null, positionPolicy = null) {
    const supplied = movementOverride && typeof movementOverride === 'object' ? movementOverride : null;
    // A drop of any height into water is a normal move. The pathfinder runs it only on a settled
    // route (success or timeout), so it cannot strand the bot on an unfinished route's guess.
    const movements = supplied ?? new pf.Movements(bot);
    movements.navigationUrgent = () => Object.values(bot.entities ?? {}).some(entity =>
        mc.isHostile(entity) && entity.position && bot.entity.position.distanceSquared(entity.position) <= 16 ** 2);
    const editPolicy = navigationPolicy();
    if (!nativeNavigationEditScopeActive() && (editPolicy || operationContext()?.nativeNavigationNoEdits)) {
        const policy = editPolicy ?? { allowDig: false, scaffold: 'forbid', scaffoldBlocks: [] };
        // Allowed names, not the ones carried now: each search counts the carried scaffolds, and a route
        // that digs dirt on its way can place it in a later segment (mindcraft-qa, 2026-11-24).
        const scaffolds = policy.scaffold === 'forbid' || supplied?.canPlaceOn === false ? [] :
            policy.scaffoldBlocks.filter(name => Number.isInteger(bot.registry?.itemsByName?.[name]?.id) &&
                (!supplied?.scafoldingBlocks || supplied.scafoldingBlocks.includes(bot.registry.itemsByName[name].id)));
        Object.assign(movements, { canDig: policy.allowDig === true && supplied?.canDig !== false, canPlaceOn: scaffolds.length > 0,
            allow1by1towers: scaffolds.length > 0 && policy.allowTowers !== false && supplied?.allow1by1towers !== false,
            allowFreeMotion: false, scafoldingBlocks: scaffolds.map(name => bot.registry.itemsByName[name].id),
            canOpenDoors: false });
    }
    const lavaId = bot.registry?.blocksByName?.lava?.id;
    if (lavaId != null) {
        movements.blocksToAvoid.add(lavaId);
        movements.updateLavaAvoidance = () => {};
    }
    for (const block of ['glass', 'glass_pane']) movements.blocksCantBreak.add(mc.getBlockId(block));
    if (positionPolicy) configurePositionRoute(bot, movements, positionPolicy);
    return movements;
}

function countWindowItems(slots, start, end, itemName) {
    let count = 0;
    for (let slot = start; slot < end; slot++) if (slots[slot]?.name === itemName) count += slots[slot].count;
    return count;
}

function countWindowRegion(window, start, end, itemName) {
    return countWindowItems(window.slots, start, end, itemName);
}

function countFencedWindowRegion(snapshot, start, end, itemName) {
    const itemType = mc.getItemId(itemName);
    const slots = snapshot.items.map(item => item && { name: item.type === itemType ? itemName : null, count: item.count });
    return countWindowItems(slots, start, end, itemName);
}

function setActionPhase(context, phase) {
    context?.setPhase?.(phase);
}

function waitForActionOrTimeout(bot, context, milliseconds) {
    const signal = context?.signal;
    return new Promise(resolve => {
        let settled = false;
        let timer;
        const finish = value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve(value);
        };
        const onAbort = () => finish(false);
        const poll = () => {
            if (isActionCancelled(bot, context)) return finish(false);
            const elapsed = Date.now() - startedAt;
            if (elapsed >= milliseconds) return finish(true);
            timer = setTimeout(poll, Math.min(FURNACE_POLL_INTERVAL_MS, milliseconds - elapsed));
        };
        const startedAt = Date.now();
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted || isActionCancelled(bot, context)) return finish(false);
        timer = setTimeout(poll, Math.min(FURNACE_POLL_INTERVAL_MS, milliseconds));
    });
}


function validateTargetCall(bot, x, y, z, signature) {
    if (!bot || typeof bot.blockAt !== 'function' || !bot.entity?.position ||
        ![x, y, z].every(Number.isFinite)) {
        const example = signature.includes('blockType') ? `(bot, \"stone\", 10, 64, -3)` : `(bot, 10, 64, -3)`;
        throw new TypeError(`${signature}: pass bot first and three finite coordinates. Example: await ${signature.split('(')[0]}${example};`);
    }
}

function requireActiveTarget(bot) {
    if (isActionCancelled(bot, getActionContext(bot))) {
        throw new Error('Action cancelled before target interaction');
    }
}

function guardFurnaceClicks(bot, window, context) {
    const client = bot._client;
    let state = furnaceClickGuards.get(client);
    if (!state) {
        state = { originalWrite: client.write, rules: [] };
        state.guardedWrite = function (name, packet, ...args) {
            if (name === 'window_click') {
                for (let index = state.rules.length - 1; index >= 0; index--) {
                    const rule = state.rules[index];
                    if (packet?.windowId === rule.windowId && isActionCancelled(rule.bot, rule.context)) {
                        const readOnlyFence = packet.slot === -999 && packet.mode === 5 && packet.mouseButton === 2;
                        if (readOnlyFence) return state.originalWrite.call(this, name, packet, ...args);
                        rule.blocked = true;
                        rule.restoreAuthoritativeWindow();
                        throw new Error('furnace action cancelled before click packet was sent');
                    }
                }
            }
            return state.originalWrite.call(this, name, packet, ...args);
        };
        client.write = state.guardedWrite;
        furnaceClickGuards.set(client, state);
    }
    const Item = require('prismarine-item')(bot.registry);
    const copyItem = item => item ? Item.fromNotch(Item.toNotch(item)) : null;
    const rule = {
        bot,
        context,
        windowId: window.id,
        blocked: false,
        authoritativeSlots: window.slots.map(copyItem),
        authoritativeCursor: copyItem(window.selectedItem),
        captureWindow() {
            this.authoritativeSlots = window.slots.map(copyItem);
            this.authoritativeCursor = copyItem(window.selectedItem);
        },
        restoreAuthoritativeWindow() {
            bot.inventoryUnconfirmed = true;
            for (let slot = 0; slot < this.authoritativeSlots.length; slot++) {
                window.slots[slot] = copyItem(this.authoritativeSlots[slot]);
                if (window.slots[slot]) window.slots[slot].slot = slot;
            }
            window.selectedItem = copyItem(this.authoritativeCursor);
        },
        onWindowItems: packet => { if (packet.windowId === window.id) rule.captureWindow(); },
        onSetSlot: packet => {
            if (packet.windowId === window.id && packet.slot >= 0 && packet.slot < window.slots.length) rule.captureWindow();
        }
    };
    client.on('window_items', rule.onWindowItems);
    client.on('set_slot', rule.onSetSlot);
    state.rules.push(rule);
    return {
        rule,
        release() {
            client.removeListener('window_items', rule.onWindowItems);
            client.removeListener('set_slot', rule.onSetSlot);
            const index = state.rules.indexOf(rule);
            if (index >= 0) state.rules.splice(index, 1);
            if (state.rules.length === 0) {
                if (client.write === state.guardedWrite) client.write = state.originalWrite;
                furnaceClickGuards.delete(client);
            }
        }
    };
}

async function closeOwnedFurnaceWindow(bot, furnace) {
    if (!furnace || bot.currentWindow !== furnace) return false;
    await bot.closeWindow(furnace);
    return true;
}

function itemCountInInventory(bot, type, metadata = null) {
    return bot.inventory.items()
        .filter(item => item.type === type && (metadata == null || item.metadata === metadata))
        .reduce((count, item) => count + item.count, 0);
}

function inventoryItemSnapshot(item) {
    return { type: item.type, metadata: item.metadata ?? 0, count: item.count };
}

function verifyInventoryDelta(bot, baseline, returnedItems, removedItems = []) {
    const changes = new Map();
    for (const item of returnedItems) {
        if (!item) continue;
        const key = `${item.type}:${item.metadata ?? 0}`;
        const entry = changes.get(key) || { type: item.type, metadata: item.metadata ?? 0, count: 0 };
        entry.count += item.count;
        changes.set(key, entry);
    }
    for (const item of removedItems) {
        if (!item) continue;
        const key = `${item.type}:${item.metadata ?? 0}`;
        const entry = changes.get(key) || { type: item.type, metadata: item.metadata ?? 0, count: 0 };
        entry.count -= item.count;
        changes.set(key, entry);
    }
    const mismatches = [];
    for (const { type, metadata, count } of changes.values()) {
        const before = baseline.get(`${type}:${metadata}`) || 0;
        const after = itemCountInInventory(bot, type, metadata);
        if (after < before + count) mismatches.push({ type, metadata, before, expectedAtLeast: before + count, actual: after });
    }
    return mismatches;
}

function itemIdsForNames(bot, itemNames) {
    return new Set(itemNames.map(name => bot.registry?.itemsByName?.[name]?.id).filter(Number.isInteger));
}

function trackBlockCollection(bot, block, expectedItemIds) {
    const trackedDrops = new Map();
    const collectedItems = {};
    let collectedTargetDrop = false;
    let targetGoneObserved = false;
    // Blocks with no listed drops are confirmed by the server update alone.
    const dropRequired = expectedItemIds.size > 0;
    const onItemDrop = entity => {
        const center = block.position.offset(0.5, 0.5, 0.5);
        if (!entity.position?.distanceTo || entity.position.distanceTo(center) > COLLECT_DROP_RADIUS) return;
        const item = entity.getDroppedItem?.();
        if (item?.type != null && expectedItemIds.has(item.type) && entity.id != null) trackedDrops.set(entity.id, item);
    };
    const onPlayerCollect = (collector, entity) => {
        if (bot.entity?.id == null || collector?.id !== bot.entity.id || entity?.id == null || !trackedDrops.has(entity.id)) return;
        const item = trackedDrops.get(entity.id);
        trackedDrops.delete(entity.id);
        if (item.name && Number.isInteger(item.count)) collectedItems[item.name] = (collectedItems[item.name] ?? 0) + item.count;
        collectedTargetDrop = true;
    };
    const onBlockUpdate = (oldBlock, newBlock) => {
        if (oldBlock?.position?.x === block.position.x && oldBlock.position.y === block.position.y &&
            oldBlock.position.z === block.position.z && newBlock && newBlock.name !== block.name) targetGoneObserved = true;
    };
    bot.on('itemDrop', onItemDrop);
    bot.on('playerCollect', onPlayerCollect);
    bot.on('blockUpdate', onBlockUpdate);
    return {
        collectedItems,
        // The drop entity arrives after the block update that completes the dig.
        async waitForDrop(timeoutMs) {
            const startedAt = Date.now();
            while (dropRequired && !bot.interrupt_code && !collectedTargetDrop && trackedDrops.size === 0 && Date.now() - startedAt < timeoutMs) {
                await new Promise(resolve => setTimeout(resolve, 25));
            }
        },
        async wait(timeoutMs) {
            const startedAt = Date.now();
            while (!bot.interrupt_code && Date.now() - startedAt < timeoutMs) {
                const currentBlock = bot.blockAt?.(block.position);
                // Kelp, ice and waterlogged blocks become water rather than air.
                const targetGone = targetGoneObserved || (currentBlock != null && currentBlock.name !== block.name);
                if ((collectedTargetDrop || !dropRequired) && targetGone) return true;
                await new Promise(resolve => setTimeout(resolve, 25));
            }
            return false;
        },
        cleanup() {
            bot.removeListener('itemDrop', onItemDrop);
            bot.removeListener('playerCollect', onPlayerCollect);
            bot.removeListener('blockUpdate', onBlockUpdate);
        }
    };
}

function waitForBlockUpdate(bot, position, predicate, timeoutMs = PLANT_CONFIRM_TIMEOUT_MS) {
    let timer;
    let interruptTimer;
    let onBlockUpdate;
    let finish;
    const promise = new Promise(resolve => {
        let settled = false;
        finish = value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearInterval(interruptTimer);
            if (onBlockUpdate) bot.removeListener('blockUpdate', onBlockUpdate);
            resolve(value);
        };
        onBlockUpdate = (_oldBlock, newBlock) => {
            const samePosition = newBlock?.position?.x === position.x &&
                newBlock.position.y === position.y && newBlock.position.z === position.z;
            if (samePosition && predicate(newBlock)) finish(true);
        };
        bot.on('blockUpdate', onBlockUpdate);
        timer = setTimeout(() => finish(false), timeoutMs);
        interruptTimer = setInterval(() => { if (bot.interrupt_code) finish(false); }, 25);
    });
    return { promise, cleanup: () => finish?.(false) };
}

async function performAndConfirmBlockUpdate(bot, position, expectedName, action) {
    const update = waitForBlockUpdate(bot, position, block => block?.name === expectedName);
    try {
        if (!await action()) return false;
        return await update.promise;
    } finally {
        update.cleanup();
    }
}

function inventoryItemCount(bot, name) {
    return bot.inventory.items().filter(item => item?.name === name).reduce((total, item) => total + item.count, 0);
}

function trackBucketInventoryChange(bot, inputName, outputName) {
    const beforeInput = inventoryItemCount(bot, inputName);
    const beforeOutput = inventoryItemCount(bot, outputName);
    return {
        async wait() {
            const startedAt = Date.now();
            while (!bot.interrupt_code && Date.now() - startedAt < INTERACTION_CONFIRM_TIMEOUT_MS) {
                if (inventoryItemCount(bot, inputName) < beforeInput && inventoryItemCount(bot, outputName) > beforeOutput) return true;
                await new Promise(resolve => setTimeout(resolve, 25));
            }
            return false;
        }
    };
}

async function autoLight(bot) {
    if (world.shouldPlaceTorch(bot)) {
        try {
            const pos = world.getPosition(bot);
            return await placeBlock(bot, 'torch', pos.x, pos.y, pos.z, 'bottom', true);
        } catch (err) {return false;}
    }
    return false;
}

async function equipHighestAttack(bot) {
    let weapons = bot.inventory.items().filter(item => item.name.includes('sword') || (item.name.includes('axe') && !item.name.includes('pickaxe')));
    if (weapons.length === 0)
        weapons = bot.inventory.items().filter(item => item.name.includes('pickaxe') || item.name.includes('shovel'));
    if (weapons.length === 0)
        return;
    weapons.sort((a, b) => a.attackDamage < b.attackDamage);
    let weapon = weapons[0];
    if (weapon)
        await bot.equip(weapon, 'hand');
}

const CRAFTING_TABLE_RANGE = 16;
const CRAFT_ITEM_MAX_ROUNDS = 8;
const CRAFT_ITEM_MAX_DEPTH = 3;

function craftingTableUsable(bot) {
    return (world.getInventoryCounts(bot).crafting_table ?? 0) > 0 || world.getNearestBlock(bot, 'crafting_table', CRAFTING_TABLE_RANGE) !== null;
}

function recipeShortfall(requiredItems, held, executions = 1) {
    return Object.fromEntries(Object.entries(requiredItems)
        .filter(([name, count]) => (held[name] ?? 0) < count * executions)
        .map(([name, count]) => [name, count * executions - (held[name] ?? 0)]));
}

// Whether the inventory alone can make at least `count` new items of itemName.
function canCraftNow(bot, itemName, tableOK, count = 1) {
    const id = mc.getItemId(itemName);
    return (bot.recipesFor(id, null, count, null)?.length ?? 0) > 0 || (tableOK && (bot.recipesFor(id, null, count, true)?.length ?? 0) > 0);
}

// A recipe's form: its ingredient counts and output count, without the item names.
function recipeForm([requiredItems, { craftedCount }]) {
    return JSON.stringify([Object.values(requiredItems).sort((a, b) => a - b), craftedCount]);
}

// The recipes of itemName, nearest to the inventory first. A recipe missing an ingredient that is itself made by a
// recipe of the same form is a conversion of another variant (dye + another bed or wool: the game data lists such a
// family-wide recipe once per output with one representative variant), and getting that variant is crafting another
// item of the target's own kind, so the recipe ranks after the others; a held variant never makes a conversion rank
// later. Then the smallest total shortfall for the executions `executionsFor(craftedCount)` asks, then the most
// missing ingredients the inventory can already craft, then recipe order.
function rankCraftingRecipes(bot, itemName, executionsFor, tableOK) {
    const held = world.getInventoryCounts(bot);
    return (mc.getItemCraftingRecipes(itemName) ?? []).map((recipe, index) => {
        const [requiredItems, { craftedCount, requiresTable }] = recipe;
        const executions = executionsFor(craftedCount);
        const missingItems = recipeShortfall(requiredItems, held, executions);
        const form = recipeForm(recipe);
        return { requiredItems, requiresTable, executions, index, missingItems,
            conversion: Object.keys(missingItems).some(name => (mc.getItemCraftingRecipes(name) ?? []).some(other => recipeForm(other) === form)),
            shortfall: Object.values(missingItems).reduce((sum, count) => sum + count, 0),
            craftableMissing: Object.keys(missingItems).filter(name => canCraftNow(bot, name, tableOK)).length };
    }).sort((a, b) => a.conversion - b.conversion || a.shortfall - b.shortfall || b.craftableMissing - a.craftableMissing || a.index - b.index);
}

export async function craftRecipe(bot, itemName, num=1, nativeOptions=null) {
    /**
     * Attempt to craft the given item name from a recipe. May craft many items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item name to craft.
     * @returns {Promise<boolean>} true if the recipe was crafted, false if its ingredients or required crafting grid are unavailable.
     * @example
     * await skills.craftRecipe(bot, "stick");
     **/
    let placedTable = false;

    if (mc.getItemId(itemName) === null)
        return failSkill(bot, 'unknown_item', `${itemName} is not a Minecraft item name.`, { itemName });
    if (!(mc.getItemCraftingRecipes(itemName)?.length > 0))
        return failSkill(bot, 'no_recipe', `${itemName} has no crafting recipe.`, { itemName });

    if (!Number.isInteger(num) || num < 1) {
        log(bot, `Crafting count must be a positive integer: ${num}.`);
        return nativeOptions?.details ? { ok: false, status: 'blocked', requestedQuantity: nativeOptions.quantity ?? null, confirmedQuantity: 0, remainingQuantity: nativeOptions.quantity ?? null, itemName, reason: 'invalid_recipe_count' } : false;
    }

    return craftingSync.run(bot, async (craft) => {
    // Pick among recipes that make the whole requested quantity from the inventory when one does, so a recipe the
    // inventory can only run once is not chosen over one that finishes; otherwise the nearest recipe runs as many times as it can.
    const itemId = mc.getItemId(itemName);
    const resultCount = [nativeOptions?.quantity ?? 1, 1].find(count => bot.recipesFor(itemId, null, count, null)?.length > 0 || bot.recipesFor(itemId, null, count, true)?.length > 0) ?? 1;
    // get recipes that don't require a crafting table
    let recipes = bot.recipesFor(itemId, null, resultCount, null);
    let craftingTable = null;
    placeTable: if (!recipes || recipes.length === 0) {
        recipes = bot.recipesFor(itemId, null, resultCount, true);
        if(!recipes || recipes.length === 0) break placeTable; //Don't bother going to the table if we don't have the required resources.

        // Look for crafting table
        craftingTable = world.getNearestBlock(bot, 'crafting_table', CRAFTING_TABLE_RANGE);
        if (craftingTable === null){

            // Try to place crafting table
            let hasTable = world.getInventoryCounts(bot)['crafting_table'] > 0;
            if (hasTable) {
                let pos = world.getNearestFreeSpace(bot, 1, 6);
                await withSkillPhase('preparation', () => placeBlock(bot, 'crafting_table', pos.x, pos.y, pos.z));
                craftingTable = world.getNearestBlock(bot, 'crafting_table', CRAFTING_TABLE_RANGE);
                if (craftingTable) {
                    recipes = bot.recipesFor(itemId, null, resultCount, craftingTable);
                    placedTable = true;
                } else {
                    return failSkill(bot, 'confirmation_failed', `Could not confirm a crafting table after placement; refusing to use the inventory grid for ${itemName}.`);
                }
            }
            else {
                return failSkill(bot, 'missing_station', `Crafting ${itemName} requires a crafting table.`);
            }
        }
        else {
            recipes = bot.recipesFor(itemId, null, resultCount, craftingTable);
        }
    }
    if (!recipes || recipes.length === 0) {
        if (placedTable) {
            await withSkillPhase('cleanup', () => collectBlock(bot, 'crafting_table', 1));
        }
        const [{ requiredItems, missingItems, executions }] = rankCraftingRecipes(bot, itemName,
            craftedCount => nativeOptions?.quantity == null ? num : Math.ceil(nativeOptions.quantity / craftedCount), craftingTableUsable(bot));
        const totalItems = Object.entries(requiredItems).map(([key, value]) => `${key}: ${value * executions}`).join(', ');
        return failSkill(bot, 'missing_ingredients',
            `You do not have the resources to craft ${itemName}${executions > 1 ? ` ${executions} times` : ''}. It requires: ${totalItems}.`,
            { requiredItems, missingItems, executions });
    }
    
    if (craftingTable) {
        requireActiveTarget(bot);
        const tablePosition = craftingTable.position;
        const approach = await approachBlock(bot, tablePosition.x, tablePosition.y, tablePosition.z);
        requireActiveTarget(bot);
        if (approach.status !== 'ready' || !approach.target?.loaded || approach.target.name !== 'crafting_table') {
            return failSkill(bot, 'target_unreachable', `Cannot use crafting table at ${tablePosition}: interaction approach ${approach.status}${approach.reason ? ` (${approach.reason})` : ''}; refusing to open a crafting window.`);
        }
        craftingTable = bot.blockAt(new Vec3(tablePosition.x, tablePosition.y, tablePosition.z).floored());
        if (!craftingTable || craftingTable.name !== 'crafting_table') {
            return failSkill(bot, 'target_changed', `Crafting table at ${tablePosition} changed before activation; refusing to open a crafting window.`);
        }
    }

    const recipe = recipes[0];
    console.log('crafting...');
    //Check that the agent has sufficient items to use the recipe `num` times.
    const inventory = world.getInventoryCounts(bot); //Items in the agents inventory
    const requiredIngredients = mc.ingredientsFromPrismarineRecipe(recipe); //Items required to use the recipe once.
    const craftLimit = mc.calculateLimitingResource(inventory, requiredIngredients);
    const requestedRecipes = nativeOptions?.quantity == null ? num : Math.ceil(nativeOptions.quantity / recipe.result.count);
    const craftedCount = await craft(recipe, Math.min(craftLimit.num, requestedRecipes), craftingTable);
    const afterCraft = world.getInventoryCounts(bot);
    // Observed ingredient use, so a caller counting a material it also crafts with sees the drop.
    const consumedItems = Object.fromEntries(Object.entries(inventory)
        .filter(([name, count]) => name !== itemName && (afterCraft[name] ?? 0) < count)
        .map(([name, count]) => [name, count - (afterCraft[name] ?? 0)]));
    if(craftedCount<requestedRecipes) log(bot, `Not enough ${craftLimit.limitingResource} to craft ${requestedRecipes}, crafted ${craftedCount}. You now have ${world.getInventoryCounts(bot)[itemName]} ${itemName}.`);
    else log(bot, `Successfully crafted ${itemName}, you now have ${world.getInventoryCounts(bot)[itemName]} ${itemName}.`);
    if (placedTable) {
        await withSkillPhase('cleanup', () => collectBlock(bot, 'crafting_table', 1));
    }

    //Equip any armor the bot may have crafted.
    //There is probablly a more efficient method than checking the entire inventory but this is all mineflayer-armor-manager provides. :P
    await bot.armorManager.equipAll();

    if (nativeOptions?.details) {
        const confirmedQuantity = craftedCount * recipe.result.count;
        const requestedQuantity = nativeOptions.quantity;
        const complete = confirmedQuantity >= requestedQuantity;
        return { ok: complete, status: complete ? 'complete' : confirmedQuantity > 0 ? 'partial' : 'blocked', itemName,
            requestedQuantity, confirmedQuantity, remainingQuantity: Math.max(0, requestedQuantity - confirmedQuantity),
            producedPerRecipe: recipe.result.count, executedRecipes: craftedCount, consumedItems,
            ...(!complete ? { reason: confirmedQuantity ? 'materials_or_grid_limited' : 'craft_unavailable' } : {}) };
    }
    return craftedCount > 0;
    });
}

// Blocks in the 3x3x3 around a stalled bot, keyed "dx,dy,dz" from its feet cell. A placement that
// stalled at a route endpoint (terrain-leveling) could not be reproduced without what stood around it.
function stallSurroundings(bot) {
    const { x, y, z } = bot.entity.position;
    const cells = {};
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++)
        cells[`${dx},${dy},${dz}`] = bot.blockAt(new Vec3(Math.floor(x) + dx, Math.floor(y) + dy, Math.floor(z) + dz))?.name ?? null;
    return cells;
}

// The failure the latest SDK call made under the running skill reported where it stopped.
function lastChildFailure() {
    const call = operationCallContext();
    return operationContext()?.calls.findLast(entry => entry.parentCallId === call?.id)?.result ?? null;
}

export async function craftItem(bot, itemName, quantity=1) {
    if (!Number.isSafeInteger(quantity) || quantity < 1) throw new TypeError('craftItem quantity must be a positive safe integer');
    const craftedIntermediates = [];
    // Ingredients each recipe execution used, observed around the craft itself, so blocks the route to a table
    // places or picks up are not counted as ingredients.
    const recipeUse = {};
    let madeItems = 0;

    const craftRecipeOnce = async (name, count, intermediate) => {
        const result = await craftRecipe(bot, name, 1, { details: true, quantity: count });
        for (const [item, used] of Object.entries(result?.consumedItems ?? {})) recipeUse[item] = (recipeUse[item] ?? 0) + used;
        const confirmed = result?.confirmedQuantity ?? 0;
        if (intermediate && confirmed > 0) {
            madeItems += confirmed;
            const entry = craftedIntermediates.find(crafted => crafted.itemName === name);
            if (entry) entry.confirmedQuantity += confirmed;
            else craftedIntermediates.push({ itemName: name, confirmedQuantity: confirmed });
        }
        return result;
    };

    // Greedy: crafts the table and the missing materials of the nearest recipe one level at a time and retries,
    // without searching for a complete plan. The recipe runs at once only when the inventory makes the whole `count`;
    // otherwise the shortfall for the whole count is made first, and only when that makes no progress is what the
    // inventory can make crafted. Only the target (stack empty) calls craftRecipe for a failure result,
    // so the retries of an intermediate do not record the same missing_ingredients again.
    const autoCraft = async (name, count, stack) => {
        const target = stack.length === 0;
        const chain = [...stack, name];
        for (let round = 0; round < CRAFT_ITEM_MAX_ROUNDS; round++) {
            const tableOK = craftingTableUsable(bot);
            if (canCraftNow(bot, name, tableOK, count)) return craftRecipeOnce(name, count, !target);
            if (stack.length >= CRAFT_ITEM_MAX_DEPTH) break;
            const [recipe] = rankCraftingRecipes(bot, name, craftedCount => Math.ceil(count / craftedCount), tableOK);
            if (!recipe) break;
            const madeBefore = madeItems;
            if (recipe.requiresTable && !tableOK) await autoCraft('crafting_table', 1, chain);
            const missing = recipeShortfall(recipe.requiredItems, world.getInventoryCounts(bot), recipe.executions);
            for (const [material, shortfall] of Object.entries(missing)) {
                if (!(mc.getItemCraftingRecipes(material)?.length > 0) || mc.isLoopingItem(material) || chain.includes(material)) continue;
                await autoCraft(material, shortfall, chain);
            }
            if (madeItems === madeBefore) break;
        }
        if (target) return craftRecipeOnce(name, count, false);
        return canCraftNow(bot, name, craftingTableUsable(bot)) ? craftRecipeOnce(name, count, true) : null;
    };

    const result = await autoCraft(itemName, quantity, []);
    // Net of the intermediates crafted: planks made from logs and then used are not a consumption of planks.
    const consumedItems = Object.fromEntries(Object.entries(recipeUse)
        .map(([name, used]) => [name, used - (craftedIntermediates.find(crafted => crafted.itemName === name)?.confirmedQuantity ?? 0)])
        .filter(([name, used]) => name !== itemName && used > 0));
    const outcome = result === false
        ? { itemName, requestedQuantity: quantity, confirmedQuantity: 0, remainingQuantity: quantity, ...lastChildFailure(), ok: false, status: 'failed' }
        : result;
    const final = { ...outcome, craftedIntermediates, consumedItems };
    if (!final.ok) reportSkillOutcome(final);
    return final;
}

export async function wait(bot, milliseconds) {
    /**
     * Waits for the given number of milliseconds.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} milliseconds, the number of milliseconds to wait.
     * @returns {Promise<boolean>} true if the wait was successful, false otherwise.
     * @example
     * await skills.wait(bot, 1000);
     **/
    // setTimeout is disabled to prevent unawaited code, so this is a safe alternative that enables interrupts
    let timeLeft = milliseconds;
    let startTime = Date.now();
    
    while (timeLeft > 0) {
        if (bot.interrupt_code) return false;
        
        let waitTime = Math.min(2000, timeLeft);
        await new Promise(resolve => setTimeout(resolve, waitTime));
        
        let elapsed = Date.now() - startTime;
        timeLeft = milliseconds - elapsed;
    }
    return true;
}

export async function smeltItem(bot, itemName, num=1, options=null) {
    /**
     * Smelts the requested number of items in a nearby furnace and waits for the confirmed result.
     * @param {MinecraftBot} bot, reference to the Minecraft bot.
     * @param {string} itemName, item name to smelt. Ore inputs must use names such as raw_iron.
     * @param {number} num, number of items to smelt. Defaults to 1.
     * @returns {Promise<boolean>} true only when the furnace and inventory snapshots confirm the full result; false for shortages, partial results, or interruption. Partial results are not retried automatically.
     * @example
     * await skills.smeltItem(bot, "raw_iron");
     * await skills.smeltItem(bot, "beef", 4);
     **/
    const context = getActionContext(bot, options?.actionContext ?? (options?.furnacePosition === undefined ? options : null));
    if (!mc.isSmeltable(itemName)) {
        return failSkill(bot, 'invalid_item', `Cannot smelt ${itemName}. Hint: make sure you are smelting the 'raw' item.`);
    }
    if (!Number.isInteger(num) || num < 1) {
        return failSkill(bot, 'invalid_quantity', `Smelting count must be a positive integer: ${num}.`);
    }

    const furnaceRange = 16;
    const exactFurnacePosition = options && Object.hasOwn(options, 'furnacePosition') ? options.furnacePosition : undefined;
    let furnaceBlock = exactFurnacePosition === undefined
        ? world.getNearestBlock(bot, 'furnace', furnaceRange)
        : bot.blockAt(new Vec3(Math.floor(exactFurnacePosition.x), Math.floor(exactFurnacePosition.y), Math.floor(exactFurnacePosition.z)));
    if (exactFurnacePosition !== undefined && (!furnaceBlock || !['furnace', 'blast_furnace', 'smoker'].includes(furnaceBlock.name)))
        return failSkill(bot, 'target_not_found', `No furnace at the requested furnacePosition.`, { position: exactFurnacePosition });
    let placedFurnace = false;
    if (!furnaceBlock && world.getInventoryCounts(bot).furnace > 0 && !isActionCancelled(bot, context)) {
        const pos = world.getNearestFreeSpace(bot, 1, furnaceRange);
        await placeBlock(bot, 'furnace', pos.x, pos.y, pos.z);
        furnaceBlock = world.getNearestBlock(bot, 'furnace', furnaceRange);
        placedFurnace = !!furnaceBlock;
    }
    if (!furnaceBlock) {
        return failSkill(bot, 'missing_station', 'There is no furnace nearby and you have no furnace.');
    }
    if (bot.entity.position.distanceTo(furnaceBlock.position) > 4)
        if (!await goToPosition(bot, furnaceBlock.position.x, furnaceBlock.position.y, furnaceBlock.position.z, 4)) return false;
    if (exactFurnacePosition !== undefined) {
        const currentFurnace = bot.blockAt(new Vec3(Math.floor(exactFurnacePosition.x), Math.floor(exactFurnacePosition.y), Math.floor(exactFurnacePosition.z)));
        if (!currentFurnace || !['furnace', 'blast_furnace', 'smoker'].includes(currentFurnace.name)) return options?.returnDetails
            ? { ok: false, status: 'unknown', inputItem: itemName, requestedQuantity: num, confirmedQuantity: 0, remainingQuantity: num, furnacePosition: exactFurnacePosition, reason: 'furnace_target_changed' }
            : false;
        furnaceBlock = currentFurnace;
    }
    if (isActionCancelled(bot, context)) return false;
    let furnace = null;
    let clickGuard = null;
    let cancelled = false;
    let reason = null;
    let total = 0;
    let smeltedItem = null;
    let furnaceConfirmed = false;
    let inventoryConfirmed = false;
    let operationError = null;
    let cleanupError = null;
    const baseline = new Map();
    const returnedItems = [];
    const removedItems = [];
    try {
        setActionPhase(context, 'furnace-inventory-baseline');
        await craftingSync.snapshotInventory(bot);
        for (const item of bot.inventory.items()) {
            const key = `${item.type}:${item.metadata ?? 0}`;
            baseline.set(key, (baseline.get(key) || 0) + item.count);
        }
        if (isActionCancelled(bot, context)) {
            cancelled = true;
            reason = 'cancelled before opening furnace';
        } else {
            setActionPhase(context, 'opening-furnace');
            await bot.lookAt(furnaceBlock.position);
            if (!isActionCancelled(bot, context)) furnace = await bot.openFurnace(furnaceBlock);
            else { cancelled = true; reason = 'cancelled before opening furnace'; }
        }
        if (furnace) clickGuard = guardFurnaceClicks(bot, furnace, context);
        if (furnace && !cancelled && isActionCancelled(bot, context)) {
            cancelled = true;
            reason = 'cancelled after furnace opened';
        }
        if (furnace && !cancelled) {
            const input = furnace.inputItem();
            if (input && input.type !== mc.getItemId(itemName) && input.count > 0) {
                reason = `furnace already contains ${mc.getItemName(input.type)}`;
            } else if ((world.getInventoryCounts(bot)[itemName] || 0) < num) {
                reason = `not enough ${itemName} in inventory`;
            } else {
                if (!furnace.fuelItem()) {
                    const fuel = mc.getSmeltingFuel(bot);
                    if (!fuel) reason = `no fuel available for ${itemName}`;
                    else {
                        const fuelCount = Math.ceil(num / mc.getFuelSmeltOutput(fuel.name));
                        if (fuel.count < fuelCount) reason = `not enough ${fuel.name}: need ${fuelCount}`;
                        else {
                            setActionPhase(context, 'furnace-transfer-fuel');
                            await furnace.putFuel(fuel.type, null, fuelCount);
                            removedItems.push({ type: fuel.type, metadata: fuel.metadata ?? 0, count: fuelCount });
                        }
                    }
                }
                if (!reason && !isActionCancelled(bot, context)) {
                    setActionPhase(context, 'furnace-transfer-input');
                    await furnace.putInput(mc.getItemId(itemName), null, num);
                    removedItems.push({ type: mc.getItemId(itemName), metadata: 0, count: num });
                }
                if (isActionCancelled(bot, context)) {
                    cancelled = true;
                    reason = 'cancelled during furnace transfer';
                }
                if (!cancelled && !reason) {
                    setActionPhase(context, 'waiting-for-smelting');
                    const smeltingWaitStartedAt = new Date().toISOString();
                    const smeltingWaitStartedMs = Date.now();
                    let quietMs = 0;
                    while (total < num && quietMs < FURNACE_IDLE_TIMEOUT_MS) {
                        if (!await waitForActionOrTimeout(bot, context, FURNACE_POLL_INTERVAL_MS)) {
                            cancelled = true;
                            reason = 'cancelled while waiting for smelting';
                            break;
                        }
                        const output = furnace.outputItem();
                        if (output) {
                            setActionPhase(context, 'collecting-furnace-output');
                            smeltedItem = await furnace.takeOutput();
                            if (smeltedItem) {
                                returnedItems.push(inventoryItemSnapshot(smeltedItem));
                                total += smeltedItem.count;
                                quietMs = 0;
                            }
                            if (isActionCancelled(bot, context)) {
                                cancelled = true;
                                reason = 'cancelled during output collection';
                                break;
                            }
                            setActionPhase(context, 'waiting-for-smelting');
                        } else quietMs += FURNACE_POLL_INTERVAL_MS;
                    }
                    recordOwnedWait({
                        phase: 'waiting-for-smelting', reason: 'furnace-output-or-quiet-timeout',
                        startedAt: smeltingWaitStartedAt, timeoutMs: FURNACE_IDLE_TIMEOUT_MS,
                        endedAt: new Date().toISOString(), elapsedMs: Date.now() - smeltingWaitStartedMs,
                        deadlineKind: 'quiet-period-reset-on-output',
                        outcome: cancelled ? 'cancelled' : total >= num ? 'requested-output-observed' : 'quiet-timeout',
                        observedOutput: total,
                    });
                    if (!cancelled && furnace.inputItem()) {
                        setActionPhase(context, 'collecting-furnace-input');
                        const item = await furnace.takeInput();
                        if (item) returnedItems.push(inventoryItemSnapshot(item));
                    }
                    if (!cancelled && !isActionCancelled(bot, context) && furnace.fuelItem()) {
                        setActionPhase(context, 'collecting-furnace-fuel');
                        const item = await furnace.takeFuel();
                        if (item) returnedItems.push(inventoryItemSnapshot(item));
                    }
                    if (isActionCancelled(bot, context)) {
                        cancelled = true;
                        reason = 'cancelled during furnace collection';
                    }
                }
            }
        }
    } catch (error) {
        if (isActionCancelled(bot, context)) {
            cancelled = true;
            reason = `cancelled with unresolved furnace state: ${error.message}`;
        } else operationError = error;
    } finally {
        try {
            if (furnace) {
                setActionPhase(context, 'confirming-furnace-snapshot');
                await craftingSync.snapshotWindow(bot, furnace);
                furnaceConfirmed = true;
            }
        } catch (error) {
            bot.inventoryUnconfirmed = true;
            cleanupError = error;
        } finally {
            try {
                clickGuard?.release();
                if (furnace) await closeOwnedFurnaceWindow(bot, furnace);
            } catch (error) {
                cleanupError ||= error;
            } finally {
                if (furnace) {
                    try {
                        setActionPhase(context, cancelled || isActionCancelled(bot, context)
                            ? 'confirming-player-inventory-after-stop'
                            : 'confirming-player-inventory');
                        await craftingSync.snapshotInventory(bot);
                        inventoryConfirmed = true;
                    } catch (error) {
                        bot.inventoryUnconfirmed = true;
                        cleanupError ||= error;
                    }
                }
                if (furnace && (!furnaceConfirmed || !inventoryConfirmed)) bot.inventoryUnconfirmed = true;
            }
        }
    }

    if (operationError) throw operationError;
    if (cleanupError && !cancelled && !isActionCancelled(bot, context)) throw cleanupError;
    if (cancelled || isActionCancelled(bot, context)) {
        return failSkill(bot, 'cancelled', `Smelting ${itemName} interrupted before completion; observed output: ${total}. Furnace snapshot ${furnaceConfirmed ? 'confirmed after stopping transfers' : 'unconfirmed'}, player inventory snapshot ${inventoryConfirmed ? 'confirmed after close' : 'unconfirmed'}${bot.inventoryUnconfirmed ? '; actions are gated until state is confirmed' : ''}. The furnace may continue smelting after close${reason ? ` (${reason})` : ''}.`);
    }
    if (!furnace || !furnaceConfirmed) {
        if (reason) {
            return failSkill(bot, 'not_started', `Smelting ${itemName} did not start: ${reason}.`);
        }
        return failSkill(bot, 'unconfirmed', `Smelting ${itemName} result is unconfirmed${reason ? `: ${reason}` : '.'}`);
    }
    if (!inventoryConfirmed) {
        return failSkill(bot, 'unconfirmed', `Smelting ${itemName} result is unconfirmed; inventory snapshot failed and actions are gated.`);
    }
    const mismatches = verifyInventoryDelta(bot, baseline, returnedItems, removedItems);
    if (mismatches.length) {
        return failSkill(bot, 'unconfirmed', `Smelting ${itemName} result is unconfirmed: inventory delta ${JSON.stringify(mismatches)}.`);
    }
    if (placedFurnace && !furnace.outputItem() && !furnace.inputItem() && !furnace.fuelItem())
        await collectBlock(bot, 'furnace', 1);
    const details = () => ({ ok: total >= num, status: total >= num ? 'complete' : total > 0 ? 'partial' : cancelled ? 'cancelled' : inventoryConfirmed && furnaceConfirmed ? 'blocked' : 'unknown',
        inputItem: itemName, outputItem: smeltedItem?.name ?? null, requestedQuantity: num, confirmedQuantity: total,
        remainingQuantity: Math.max(0, num - total), furnacePosition: { x: furnaceBlock.position.x, y: furnaceBlock.position.y, z: furnaceBlock.position.z },
        ...(!total ? { reason: reason ?? (furnaceConfirmed && inventoryConfirmed ? 'no_output' : 'snapshot_unknown') } : {}) });
    if (total === 0) {
        log(bot, `Failed to smelt ${itemName}; no output was confirmed.`);
        return options?.returnDetails ? details() : false;
    }
    if (total < num) {
        log(bot, `Only smelted ${total} ${mc.getItemName(smeltedItem.type)}; partial result confirmed, no retry was started.`);
        return options?.returnDetails ? details() : false;
    }
    log(bot, `Successfully smelted ${itemName}, got ${total} ${mc.getItemName(smeltedItem.type)}; furnace and inventory snapshots confirmed.`);
    if (options?.returnDetails) return details();
    return true;
}

export async function clearNearestFurnace(bot, options=null) {
    /**
     * Collects the output, input, and fuel from the nearest furnace.
     * @param {MinecraftBot} bot, reference to the Minecraft bot.
     * @returns {Promise<boolean>} true only when the owned furnace and player inventory snapshots confirm the transfers; false when no furnace is available, the operation is interrupted, or its result cannot be confirmed.
     * @example
     * await skills.clearNearestFurnace(bot);
     **/
    const context = getActionContext(bot, options?.actionContext ?? (options?.furnacePosition === undefined ? options : null));
    const exactFurnacePosition = options && Object.hasOwn(options, 'furnacePosition') ? options.furnacePosition : undefined;
    const furnaceBlock = exactFurnacePosition === undefined
        ? world.getNearestBlock(bot, 'furnace', 32)
        : bot.blockAt(new Vec3(Math.floor(exactFurnacePosition.x), Math.floor(exactFurnacePosition.y), Math.floor(exactFurnacePosition.z)));
    if (exactFurnacePosition !== undefined && (!furnaceBlock || !['furnace', 'blast_furnace', 'smoker'].includes(furnaceBlock.name)))
        return failSkill(bot, 'target_not_found', `No furnace at the requested furnacePosition.`, { position: exactFurnacePosition });
    if (!furnaceBlock) {
        return failSkill(bot, 'target_not_found', 'No furnace nearby to clear.');
    }
    if (bot.entity.position.distanceTo(furnaceBlock.position) > 4)
        if (!await goToPosition(bot, furnaceBlock.position.x, furnaceBlock.position.y, furnaceBlock.position.z, 4)) return false;
    if (exactFurnacePosition !== undefined) {
        const currentFurnace = bot.blockAt(new Vec3(Math.floor(exactFurnacePosition.x), Math.floor(exactFurnacePosition.y), Math.floor(exactFurnacePosition.z)));
        if (!currentFurnace || !['furnace', 'blast_furnace', 'smoker'].includes(currentFurnace.name))
            return failSkill(bot, 'target_changed', `The requested furnace changed during approach.`, { position: exactFurnacePosition });
    }
    if (isActionCancelled(bot, context)) return false;

    let furnace = null;
    let clickGuard = null;
    let cancelled = false;
    let furnaceConfirmed = false;
    let inventoryConfirmed = false;
    let operationError = null;
    let cleanupError = null;
    const returnedItems = [];
    let smeltedItem = null;
    let inputItem = null;
    let fuelItem = null;
    const baseline = new Map();
    try {
        setActionPhase(context, 'furnace-inventory-baseline');
        await craftingSync.snapshotInventory(bot);
        for (const item of bot.inventory.items()) {
            const key = `${item.type}:${item.metadata ?? 0}`;
            baseline.set(key, (baseline.get(key) || 0) + item.count);
        }
        setActionPhase(context, 'opening-furnace');
        if (isActionCancelled(bot, context)) cancelled = true;
        else furnace = await bot.openFurnace(furnaceBlock);
        if (furnace) clickGuard = guardFurnaceClicks(bot, furnace, context);
        if (furnace && isActionCancelled(bot, context)) cancelled = true;
        if (furnace && !cancelled && furnace.outputItem()) {
            setActionPhase(context, 'collecting-furnace-output');
            smeltedItem = await furnace.takeOutput();
            if (smeltedItem) returnedItems.push(inventoryItemSnapshot(smeltedItem));
            if (isActionCancelled(bot, context)) cancelled = true;
        }
        if (furnace && !cancelled && furnace.inputItem()) {
            setActionPhase(context, 'collecting-furnace-input');
            inputItem = await furnace.takeInput();
            if (inputItem) returnedItems.push(inventoryItemSnapshot(inputItem));
            if (isActionCancelled(bot, context)) cancelled = true;
        }
        if (furnace && !cancelled && furnace.fuelItem()) {
            setActionPhase(context, 'collecting-furnace-fuel');
            fuelItem = await furnace.takeFuel();
            if (fuelItem) returnedItems.push(inventoryItemSnapshot(fuelItem));
            if (isActionCancelled(bot, context)) cancelled = true;
        }
    } catch (error) {
        if (isActionCancelled(bot, context)) cancelled = true;
        else operationError = error;
    } finally {
        try {
            if (furnace) {
                setActionPhase(context, 'confirming-furnace-snapshot');
                await craftingSync.snapshotWindow(bot, furnace);
                furnaceConfirmed = true;
            }
        } catch (error) {
            bot.inventoryUnconfirmed = true;
            cleanupError = error;
        } finally {
            try {
                clickGuard?.release();
                if (furnace) await closeOwnedFurnaceWindow(bot, furnace);
            } catch (error) {
                cleanupError ||= error;
            } finally {
                if (furnace) {
                    try {
                        setActionPhase(context, cancelled || isActionCancelled(bot, context)
                            ? 'confirming-player-inventory-after-stop'
                            : 'confirming-player-inventory');
                        await craftingSync.snapshotInventory(bot);
                        inventoryConfirmed = true;
                    } catch (error) {
                        bot.inventoryUnconfirmed = true;
                        cleanupError ||= error;
                    }
                }
                if (furnace && (!furnaceConfirmed || !inventoryConfirmed)) bot.inventoryUnconfirmed = true;
            }
        }
    }
    if (operationError) throw operationError;
    if (cleanupError && !cancelled && !isActionCancelled(bot, context)) throw cleanupError;
    if (cancelled || isActionCancelled(bot, context)) {
        return failSkill(bot, 'cancelled', `Furnace clearing interrupted before completion. Furnace snapshot ${furnaceConfirmed ? 'confirmed after stopping transfers' : 'unconfirmed'}, player inventory snapshot ${inventoryConfirmed ? 'confirmed after close' : 'unconfirmed'}${bot.inventoryUnconfirmed ? '; actions are gated until state is confirmed' : ''}.`);
    }
    if (!furnace || !furnaceConfirmed) {
        return failSkill(bot, 'unconfirmed', 'Furnace clearing result is unconfirmed.');
    }
    if (!inventoryConfirmed) {
        return failSkill(bot, 'unconfirmed', 'Furnace clearing result is unconfirmed; inventory snapshot failed and actions are gated.');
    }
    if (isActionCancelled(bot, context)) {
        return failSkill(bot, 'cancelled', 'Furnace clearing interrupted after close; inventory is confirmed but this operation is not reported as success.');
    }
    const mismatches = verifyInventoryDelta(bot, baseline, returnedItems);
    if (mismatches.length) {
        return failSkill(bot, 'unconfirmed', `Furnace clearing incomplete; inventory transfer was not confirmed: ${JSON.stringify(mismatches)}`);
    }
    const smeltedName = smeltedItem ? `${smeltedItem.count} ${smeltedItem.name}` : '0 smelted items';
    const inputName = inputItem ? `${inputItem.count} ${inputItem.name}` : '0 input items';
    const fuelName = fuelItem ? `${fuelItem.count} ${fuelItem.name}` : '0 fuel items';
    log(bot, `Cleared furnace, received ${smeltedName}, ${inputName}, and ${fuelName}; furnace and inventory snapshots confirmed.`);
    return true;
}


export async function attackNearest(bot, mobType, kill=true, range=64) {
    /**
     * Attack mob of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} mobType, the type of mob to attack.
     * @param {boolean} kill, whether or not to continue attacking until the mob is dead. Defaults to true.
     * @param {number} range, the range to look for the mob. Defaults to 64.
     * @returns {Promise<boolean>} true if the mob was attacked, false if the mob type was not found.
     * @example
     * await skills.attackNearest(bot, "zombie", true);
     **/
    bot.modes.pause('cowardice');
    const mob = world.getNearbyEntities(bot, range).find(entity => entity.name === mobType);
    if (mob) {
        return await attackEntity(bot, mob, kill);
    }
    return entityTargetNotFound(bot, mobType, range, `Could not find any ${mobType} to attack within ${range} blocks`);
}

// A missed entity search says how far it looked and where the nearest loaded match beyond that is,
// so the caller can move toward it or explore instead of guessing coordinates. Another type is
// never substituted.
function entityTargetNotFound(bot, entityType, range, missed) {
    const beyond = world.getNearbyEntities(bot, Infinity).find(entity => entity !== bot.entity && entity.name === entityType);
    if (!beyond) return failSkill(bot, 'target_not_found', `${missed}, and no ${entityType} is loaded farther away.`,
        { entityType, searchRadius: range, nearestBeyond: null });
    const nearestBeyond = entitySummary(bot, beyond);
    const { x, y, z } = nearestBeyond.position;
    return failSkill(bot, 'target_not_found', `${missed}; the nearest loaded ${entityType} is ${nearestBeyond.distance} blocks away at (${x}, ${y}, ${z}).`,
        { entityType, searchRadius: range, nearestBeyond });
}

// JSON-safe identity and place of an observed entity for SDK results.
function entitySummary(bot, entity) {
    const round = value => Math.round(value * 100) / 100;
    return { id: entity.id, name: entity.name, position: { x: round(entity.position.x), y: round(entity.position.y), z: round(entity.position.z) },
        distance: round(bot.entity.position.distanceTo(entity.position)) };
}

export async function attackEntity(bot, entity, kill=true) {
    /**
     * Attack mob of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to attack.
     * @returns {Promise<boolean>} true if the entity was attacked, false if interrupted
     * @example
     * await skills.attackEntity(bot, entity);
     **/

    return fightEntity(bot, entity, kill, true);
}

// Self-defense shares the same uninterrupted attack loop, but leaves drops until
// nearby threats are gone instead of moving to collect them between opponents.
async function fightEntity(bot, entity, kill, collectDrops, range=24, defend=false) {
    bot.modes.pause('self_defense');
    bot.modes.pause('cowardice');
    const scaffoldsBeforeCombat = navigationScaffoldsPlaced(bot);
    let combatWeaponRestoredAt = scaffoldsBeforeCombat;
    const restoreCombatWeapon = async (waitForPlacement = true) => {
        if (waitForPlacement) await awaitNavigationPlacementSettled(bot);
        const placed = navigationScaffoldsPlaced(bot);
        if (placed > combatWeaponRestoredAt) {
            await equipHighestAttack(bot);
            combatWeaponRestoredAt = placed;
        }
    };
    let pos = entity.position;
    await equipHighestAttack(bot)

    if (!kill) {
        if (bot.entity.position.distanceTo(pos) > 5) {
            console.log('moving to mob...')
            if (!await goToPosition(bot, pos.x, pos.y, pos.z)) return false;
        }
        console.log('attacking mob...')
        await restoreCombatWeapon();
        await bot.attack(entity);
        await restoreCombatWeapon();
        return true;
    }
    else {
        const movements = routeMovements(bot);
        // Routes never dive; fighting a water mob is the one intended dive.
        if (AQUATIC_MOBS.has(entity.name)) movements.allowSubmerged = true;
        const defeated = new Set();
        const observed = new Map();
        let lastDeathAt = 0;
        let died = false;
        let targetLost = false;
        let retreating = false;
        let motionKey = null;
        // Estimated fuse per creeper id: { ms, at }. The server only reports
        // the swell direction, so the elapsed fuse is integrated here.
        const creeperFuses = new Map();
        let swellIndex = null;
        const creeperFusing = (creeper, now) => {
            swellIndex ??= creeperSwellIndex(bot);
            const igniting = creeper.metadata?.[swellIndex] === 1;
            const fuse = creeperFuses.get(creeper.id) ?? { ms: 0, at: now };
            const elapsed = now - fuse.at;
            fuse.ms = igniting ? Math.min(CREEPER_FUSE_MS, fuse.ms + elapsed) : Math.max(0, fuse.ms - elapsed);
            fuse.at = now;
            creeperFuses.set(creeper.id, fuse);
            return igniting || fuse.ms > 0;
        };
        const onEntityDead = dead => {
            if (!observed.has(dead?.id)) return;
            defeated.add(dead.id);
            lastDeathAt = Date.now();
            noteProgress();
        };
        const onEntityGone = gone => {
            if (observed.has(gone?.id) && !defeated.has(gone.id)) targetLost = true;
        };
        const onDeath = () => { died = true; };
        const onEnd = () => { targetLost = true; };
        // Progress is a target taking damage or dying, or the nearest target
        // getting meaningfully closer; a swing alone can miss or be out of reach.
        // The navigation record exists once the fight's navigation starts.
        let progress = null;
        let combatDeadline = null;
        let lastPath = null;
        const noteProgress = () => {
            progress?.note('target_hurt');
            progress?.forget('target_distance');
        };
        const onHurt = hurt => { if (observed.has(hurt?.id)) noteProgress(); };
        const onPath = result => {
            const end = Array.isArray(result?.path) ? result.path.at(-1) : null;
            lastPath = { status: result?.status ?? null, endpoint: end ? { x: end.x, y: end.y, z: end.z } : null };
        };
        const combatOwner = operationContext() ?? getActionContext(bot);
        const striker = meleeStriker(bot, combatOwner);
        bot.on('entityHurt', onHurt);
        bot.on('path_update', onPath);
        bot.on('entityDead', onEntityDead);
        bot.on('entityGone', onEntityGone);
        bot.on('death', onDeath);
        bot.on('end', onEnd);
        const continuous = {
            // A hazard egress stops the strikes at once; after it the weapon
            // comes back and the loop engages the nearest target again.
            suspend: () => striker.release(),
            restore: () => equipHighestAttack(bot),
        };
        const unregisterScaffoldRestore = registerNavigationScaffoldSettledCallback(bot, () => restoreCombatWeapon(false));
        try {
            continuous.run = async hazardWatch => {
                progress = hazardWatch.progress;
                combatDeadline = progress.deadline('combat', COMBAT_NO_PROGRESS_MS, ['target_hurt', 'target_distance', 'hazard_recovered']);
                while (!isActionCancelled(bot, combatOwner) && !died && !targetLost) {
                    // Hazard recovery takes the bot away from the fight; measure the distance afresh.
                    if (await hazardWatch.resume()) progress.forget('target_distance');
                    if (isActionCancelled(bot, combatOwner) || died || targetLost) return false;
                    // Admission radius selects new threats; an engaged enemy
                    // can leave that radius during knockback or a retreat. An
                    // explicit target, possibly selected far away, is tracked while loaded.
                    const nearby = world.getNearbyEntities(bot, defend ? Math.max(range, 24) : Infinity);
                    const targets = nearby.filter(candidate => !defeated.has(candidate.id) &&
                        (defend ? mc.isHostile(candidate) && (observed.has(candidate.id) || bot.entity.position.distanceTo(candidate.position) <= range) : candidate.id === entity.id));
                    for (const target of targets) observed.set(target.id, target);
                    // Losing a loaded target does not confirm its death.
                    if ([...observed.keys()].some(id => !defeated.has(id) && !nearby.some(candidate => candidate.id === id))) {
                        return failSkill(bot, 'target_lost', 'Combat target left the loaded tracking area without a confirmed death.');
                    }
                    targets.sort((left, right) => bot.entity.position.distanceTo(left.position) - bot.entity.position.distanceTo(right.position));
                    if (!targets.length) {
                        striker.release();
                        if (!observed.size) return false;
                        // Death can spawn new opponents (slimes); observe that
                        // server update before declaring the area defended.
                        if (!defend || Date.now() - lastDeathAt >= COMBAT_SETTLE_MS) return true;
                        await new Promise(resolve => setTimeout(resolve, COMBAT_CHECK_INTERVAL_MS));
                        continue;
                    }
                    const target = targets[0];
                    const now = Date.now();
                    const distance = bot.entity.position.distanceTo(target.position);
                    if (!progress.closer('target_distance', distance, COMBAT_CLOSING_PROGRESS, { first: true })
                        && combatDeadline.expired(now)) {
                        return combatNoProgress(bot, target, distance, progress.bestOf('target_distance'), lastPath);
                    }
                    const fusing = targets.filter(candidate => candidate.name === 'creeper' && creeperFusing(candidate, now));
                    if (fusing.length) {
                        // Striking cannot stop a fuse; only distance cancels it.
                        striker.release();
                        const key = `defuse:${fusing.map(creeper => creeper.id).sort((a, b) => a-b).join(',')}`;
                        if (key !== motionKey) {
                            hazardWatch.setGoal(allRetreatGoals(fusing.map(creeper => distanceBandGoal(creeper, CREEPER_DEFUSE_DISTANCE, Infinity))));
                            motionKey = key;
                        }
                        await new Promise(resolve => setTimeout(resolve, COMBAT_CHECK_INTERVAL_MS));
                        continue;
                    }
                    // Backing away cannot take the bot out of a ranged mob's
                    // fire, so a skeleton is always closed on and struck.
                    if (distance < 3.4 && !world.isRangedThreat(target)) retreating = true;
                    // Knockback can leave a target stationary between the
                    // retreat goal and the old 4.4 exit threshold. Pursue as
                    // soon as it is outside the striker's actual reach.
                    else if (distance > MELEE_ATTACK_RANGE || world.isRangedThreat(target)) retreating = false;
                    if (striker.target?.id !== target.id) {
                        await restoreCombatWeapon();
                        if (isActionCancelled(bot, combatOwner) || died || targetLost) return false;
                        if (defeated.has(target.id)) continue;
                    }
                    striker.engage(target);
                    const key = target.name === 'creeper' ? `strike:${target.id}`
                        : retreating ? `away:${targets.map(target => target.id).sort((a, b) => a-b).join(',')}` : `toward:${target.id}`;
                    if (key !== motionKey) {
                        const follow = (opponent, radius) => {
                            const goal = new pf.goals.GoalFollow(opponent, radius);
                            // GoalFollow normally waits an entire radius before
                            // refreshing. Close combat needs each moved block.
                            goal.hasChanged = function () {
                                const position = opponent.position.floored();
                                if (this.x === position.x && this.y === position.y && this.z === position.z) return false;
                                Object.assign(this, { x: position.x, y: position.y, z: position.z });
                                return true;
                            };
                            return goal;
                        };
                        const goal = target.name === 'creeper'
                            ? distanceBandGoal(target, CREEPER_STRIKE_MIN_DISTANCE, CREEPER_STRIKE_MAX_DISTANCE)
                            : retreating
                            ? allRetreatGoals(targets.map(opponent => new pf.goals.GoalInvert(follow(opponent, 3.2))))
                            : follow(target, 2.9);
                        hazardWatch.setGoal(goal);
                        motionKey = key;
                    }
                    await new Promise(resolve => setTimeout(resolve, COMBAT_CHECK_INTERVAL_MS));
                }
                return false;
            };
            const completed = await navigate(bot, null, { movementOverride: movements, continuous });
            if (!completed) return false;
            log(bot, defend ? `Successfully defended self against ${observed.size} enemies.` : `Successfully killed ${entity.name}.`);
            if (collectDrops) await pickupNearbyItems(bot);
            return true;
        } catch (err) {
            if (err.name === 'ReachCancelledError' || isActionCancelled(bot, combatOwner)) return false;
            return failSkill(bot, err.navigation?.code ?? 'action_error', `Combat failed: ${err.message}.`, { navigation: err.navigation });
        } finally {
            unregisterScaffoldRestore();
            striker.release();
            bot.removeListener('entityDead', onEntityDead);
            bot.removeListener('entityGone', onEntityGone);
            bot.removeListener('death', onDeath);
            bot.removeListener('end', onEnd);
            bot.removeListener('entityHurt', onHurt);
            bot.removeListener('path_update', onPath);
            await restoreCombatWeapon();
        }
    }
}

// Names what the stalled fight lacked: reach (with the last route search, which
// shows an unreachable target) or damage from strikes that were within reach.
function combatNoProgress(bot, target, distance, closestDistance, lastPath) {
    const round = value => Math.round(value * 100) / 100;
    const outOfReach = distance > MELEE_ATTACK_RANGE;
    const missing = outOfReach
        ? `it stayed out of melee reach (${round(distance)} > ${MELEE_ATTACK_RANGE} blocks) and the route got no closer${lastPath?.status ? ` (last path search: ${lastPath.status})` : ''}`
        : 'strikes within reach did not damage it';
    return failSkill(bot, 'no_progress', `Combat made no progress for ${COMBAT_NO_PROGRESS_MS / 1000} s against ${target.name}: no target took damage and ${missing}.`,
        { target: entitySummary(bot, target), distance: round(distance), closestDistance: round(closestDistance),
            attackRange: MELEE_ATTACK_RANGE, noProgressMs: COMBAT_NO_PROGRESS_MS, missing: outOfReach ? 'reach' : 'damage', lastPath });
}

export async function defendSelf(bot, range=9) {
    /**
     * Fight nearby hostile mobs, switching to the closest threat and maintaining
     * distance from the group. Success requires confirmed deaths and a quiet
     * interval for death-spawned enemies. Does not collect drops during combat.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} range, the range in which enemies are engaged.
     * @returns {Promise<boolean>} true after the observed enemies are killed; false on no targets, loss, failure or interruption.
     **/
    bot.modes.pause('self_defense');
    bot.modes.pause('cowardice');
    const enemy = world.getNearestEntityWhere(bot, candidate => mc.isHostile(candidate), range);
    if (!enemy) return failSkill(bot, 'no_targets', 'No enemies nearby to defend self from.');
    return fightEntity(bot, enemy, true, false, range, true);
}


// The route's goal can end with terrain between the bot and a buried target
// (GoalNear has no line-of-sight condition); dig what the sight line hits.
async function clearLineToBlock(bot, block) {
    for (let i = 0; i < COLLECT_MAX_LINE_CLEARS; i++) {
        const hit = resolveBlockInteraction(bot, block);
        if (hit.status !== 'blocked' || !hit.obstruction) return;
        const obstruction = bot.blockAt(new Vec3(hit.obstruction.x, hit.obstruction.y, hit.obstruction.z));
        if (!obstruction) return;
        await bot.tool.equipForBlock(obstruction);
        await bot.dig(obstruction);
        await awaitNavigationLanding(bot);
    }
}

export async function collectBlock(bot, blockType, num=1, exclude=null) {
    /**
     * Collect one of the given block type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to collect.
     * @param {number} num, the number of blocks to collect. Defaults to 1.
     * @param {list} exclude, a list of positions to exclude from the search. Defaults to null.
     * @returns {Promise<boolean>} true if the block was collected, false if the block type was not found.
     * @example
     * await skills.collectBlock(bot, "oak_log");
     **/
    if (!bot || typeof bot.blockAt !== 'function' || !bot.entity?.position ||
        typeof blockType !== 'string' || !blockType.trim() || !Number.isFinite(num) ||
        (exclude != null && (!Array.isArray(exclude) || exclude.some(p => !p || ![p.x, p.y, p.z].every(Number.isFinite))))) {
        throw new TypeError('skills.collectBlock(bot, blockType, num = 1, exclude = null): pass bot first, a block name, finite count, and optional coordinate exclusions. Example: await skills.collectBlock(bot, "oak_log", 4); exclude skips positions; use breakBlockAt for an exact target.');
    }
    if (num < 1) {
        log(bot, `Invalid number of blocks to collect: ${num}.`);
        return skillFailure('invalid_quantity', `Invalid number of blocks to collect: ${num}.`);
    }
    let blocktypes = [blockType];
    if (blockType === 'coal' || blockType === 'diamond' || blockType === 'emerald' || blockType === 'iron' || blockType === 'gold' || blockType === 'lapis_lazuli' || blockType === 'redstone') {
        const ore = blockType === 'lapis_lazuli' ? 'lapis_ore' : blockType+'_ore';
        blocktypes.push(ore, 'deepslate_'+ore);
    }
    if (blockType.endsWith('ore'))
        blocktypes.push('deepslate_'+blockType);
    if (blockType === 'dirt')
        blocktypes.push('grass_block');
    if (blockType === 'cobblestone')
        blocktypes.push('stone');
    const isLiquid = blockType === 'lava' || blockType === 'water';

    let collected = 0;
    let unconfirmed = 0;
    let stop = null;
    const collectedItems = {};
    // Quantity is server-confirmed broken blocks; picked-up drops are a separate observation.
    const finish = (legacyResult) => {
        const complete = collected >= num;
        reportSkillOutcome({ ok: complete, status: complete ? 'complete' : unconfirmed ? 'unknown' : collected ? 'partial' : 'failed',
            ...(complete ? {} : { code: stop?.code ?? 'collection_unconfirmed', reason: stop?.reason ?? 'Some block collections were not confirmed.',
                ...(stop?.failedPhase ? { failedPhase: stop.failedPhase, target: stop.target, finalPosition: stop.finalPosition } : {}),
                ...(stop?.navigation ? { navigation: stop.navigation } : {}) }),
            blockType, unit: 'block', requestedQuantity: num, confirmedQuantity: collected, remainingQuantity: Math.max(0, num - collected),
            ...(unconfirmed ? { unconfirmedQuantity: unconfirmed } : {}), collectedItems });
        return legacyResult;
    };

    const movements = routeMovements(bot);
    movements.dontMineUnderFallingBlock = false;
    // Scaffolding with the collected item spends what the call is collecting: collecting stone,
    // the route placed a cobblestone, so three confirmed pickups left only +2 (mindcraft-qa, 2026-11-21).
    const collectedDropIds = new Set(blocktypes.flatMap(name => bot.registry?.blocksByName?.[name]?.drops ?? [])
        .map(drop => typeof drop === 'number' ? drop : typeof drop?.drop === 'number' ? drop.drop : drop?.drop?.id)
        .filter(id => Number.isInteger(id) && id > 0));
    if (Array.isArray(movements.scafoldingBlocks) && movements.scafoldingBlocks.some(id => collectedDropIds.has(id))) {
        movements.scafoldingBlocks = movements.scafoldingBlocks.filter(id => !collectedDropIds.has(id));
        if (!movements.scafoldingBlocks.length) Object.assign(movements, { canPlaceOn: false, allow1by1towers: false });
    }
    // A released liquid is recoverable; excluding the target would report it as not found.
    movements.dontCreateFlow = false;

    // Blocks to ignore safety for, usually next to lava/water
    const unsafeBlocks = ['obsidian'];

    // Targets that disappeared during the approach; they do not use up the count.
    const skipped = [...(exclude ?? [])];
    // A drop that falls past the route drop height or into liquid cannot be picked up again by
    // the usual route: a bridge tip over the sea dropped its dirt into the water and the pickup
    // followed it down (mindcraft-qa regress-tall-tree).
    const dropFallsAway = ({ x, y, z }) => {
        for (let depth = 1; depth <= movements.maxDropDown; depth++) {
            const below = bot.blockAt(new Vec3(x, y - depth, z));
            if (below?.boundingBox === 'block') return false;
            if (below?.name === 'water' || below?.name === 'lava') return true;
        }
        return true;
    };
    // The nearest match can be the block under the feet. Digging it is ordinary unless nothing
    // below is within the route drop height: collecting dirt on a one-block bridge fell 32 blocks.
    const isFootingOverDrop = position => {
        const feet = bot.entity.position;
        return position.x === Math.floor(feet.x) && position.y === Math.floor(feet.y) - 1 && position.z === Math.floor(feet.z)
            && dropFallsAway(position);
    };
    let footing = null;
    const isCancelled = () => !!bot.interrupt_code || operationContext()?.signal?.aborted === true;
    while (collected + unconfirmed < num) {
        if (isCancelled()) {
            stop = { code: 'cancelled', reason: 'Collection was interrupted.' };
            break;
        }
        // Matches whose drop falls away are collected only after the others.
        let deferred = false;
        const nearest = allowFalling => world.getNearestBlocksWhere(bot, block => {
            if (!blocktypes.includes(block.name)) {
                return false;
            }
            // Palette entries have no position; defer coordinate and terrain checks to the positioned pass.
            if (!block.position) return true;
            for (let position of skipped) {
                if (block.position.x === position.x && block.position.y === position.y && block.position.z === position.z) {
                    return false;
                }
            }
            if (isLiquid) {
                // collect only source blocks
                return block.metadata === 0;
            }
            
            if (isFootingOverDrop(block.position)) {
                footing = block.position;
                return false;
            }
            if (!(movements.safeToBreak(block) || unsafeBlocks.includes(block.name))) return false;
            if (!allowFalling && dropFallsAway(block.position)) {
                deferred = true;
                return false;
            }
            return true;
        }, 64, COLLECT_CANDIDATES);
        let blocks = nearest(false);
        if (blocks.length === 0 && deferred) blocks = nearest(true);

        if (blocks.length === 0) {
            stop = { code: 'not_found', reason: `No ${collected === 0 ? '' : 'more '}${blockType} nearby to collect.`
                + (footing ? ` The one at ${footing.x},${footing.y},${footing.z} was skipped because the bot stands on it over a drop; use breakBlockAt to break it anyway.` : '') };
            log(bot, stop.reason);
            break;
        }
        const approachGoal = target => target.name.endsWith('_ore') || mc.mustCollectManually(blockType)
            ? new pf.goals.GoalNear(target.position.x, target.position.y, target.position.z, 2)
            : makeBlockInteractionGoal(bot, target.position);
        const goals = new Map(blocks.map(target => [target, approachGoal(target)]));
        // A match already in reach is taken without moving; otherwise one search reaches whichever
        // candidate its walking, digging and scaffolding costs make cheapest.
        const reached = () => blocks.find(target => blocktypes.includes(bot.blockAt(target.position)?.name)
            && goals.get(target).isEnd(bot.entity.position.floored()));
        let block = reached() ?? blocks[0];
        await bot.tool.equipForBlock(block);
        if (isLiquid) {
            const bucket = bot.inventory.findInventoryItem('bucket');
            if (!bucket) {
                stop = { code: 'missing_item', reason: `Don't have bucket to harvest ${blockType}.`, missingItem: 'bucket' };
                log(bot, stop.reason);
                return finish(false);
            }
            await bot.equip(bucket, 'hand');
        }
        const itemId = bot.heldItem ? bot.heldItem.type : null
        if (!block.canHarvest(itemId)) {
            stop = { code: 'missing_tool', reason: `Don't have right tools to harvest ${blockType}.` };
            log(bot, stop.reason);
            return finish(false);
        }
        const expectedDrops = target => {
            const ids = new Set();
            for (const drop of target.drops ?? []) {
                const id = typeof drop === 'number' ? drop : typeof drop.drop === 'number' ? drop.drop : drop.drop?.id;
                // minecraft-data lists "air" (item 0) for some blocks that drop nothing.
                if (Number.isInteger(id) && id > 0) ids.add(id);
            }
            // minecraft-data lists only gravel, but gravel can drop flint instead.
            if (target.name === 'gravel') for (const id of itemIdsForNames(bot, ['flint'])) ids.add(id);
            const silkTouch = bot.heldItem?.enchants?.some(enchant => enchant.name === 'silk_touch' && enchant.lvl > 0);
            if (silkTouch) {
                const blockItemId = bot.registry?.itemsByName?.[target.name]?.id;
                if (blockItemId != null) {
                    ids.clear();
                    ids.add(blockItemId);
                }
            }
            const crop = CROPS[target.name];
            for (const id of itemIdsForNames(bot, [...(crop?.produce ?? []), ...(crop ? [crop.seed] : [])])) ids.add(id);
            return ids;
        };
        const expectedItemIds = expectedDrops(block);
        if (!isLiquid && expectedItemIds.size > 0 && bot.inventory.emptySlotCount() === 0 &&
            !bot.inventory.items().some(item => expectedItemIds.has(item.type) && item.count < item.stackSize)) {
            stop = { code: 'inventory_full', reason: `Failed to collect ${blockType}: Inventory full, no room for its drops.` };
            log(bot, stop.reason);
            break;
        }
        // Started once the target is final; the approach may reach another candidate.
        let collectionTracker = null;
        try {
            let success = false;
            if (isLiquid) {
                success = await useToolOnBlock(bot, 'bucket', block);
                if (!success) {
                    stop = { code: 'collect_error', reason: `Failed to collect ${blockType}: could not use a bucket on it.`, failedPhase: 'collect',
                        target: { name: block.name, position: { x: block.position.x, y: block.position.y, z: block.position.z } } };
                    log(bot, stop.reason);
                    break;
                }
            }
            else {
                let targetGone = false;
                // mineflayer-collectblock's collect() waits for its drop entity
                // without a deadline or cancellation; a missed entityGone hung
                // the action until the stop watchdog restarted the bot.
                await trackNavigationSegment(bot, async () => {
                    if (!reached()) await goToGoal(bot, goals.size === 1 ? goals.get(block) : new pf.goals.GoalCompositeAny([...goals.values()]), movements);
                    const arrived = reached();
                    if (arrived && arrived !== block) {
                        block = arrived;
                        await bot.tool.equipForBlock(block);
                    }
                    collectionTracker = trackBlockCollection(bot, block, expectedDrops(block));
                    await clearLineToBlock(bot, block);
                    // The target's state or the block itself may have changed during the approach.
                    const current = bot.blockAt(block.position);
                    if (!blocktypes.includes(current?.name)) {
                        targetGone = true;
                        return;
                    }
                    // Navigation scaffolding can change the held item.
                    await bot.tool.equipForBlock(current);
                    await trackNavigationSegment(bot, () => bot.dig(current), { workTarget: current.position });
                });
                if (targetGone) {
                    skipped.push(block.position);
                    continue;
                }
                // The block is already broken; a drop that cannot be reached must not end the collection.
                try {
                    await collectionTracker.waitForDrop(COLLECT_DROP_WAIT_MS);
                    await pickupNearbyItems(bot, movements);
                }
                catch (err) {
                    log(bot, `Could not pick up nearby items: ${err}.`);
                }
                success = true;
            }
            if (success && !isLiquid) {
                success = await collectionTracker.wait(HARVEST_CONFIRM_TIMEOUT_MS);
                if (!success) log(bot, `Mined ${block.name}, but its target drop pickup or server block-air update was not confirmed.`);
            }
            if (success) {
                recordConfirmation({ phase: 'collect', quantity: 1, unit: 'block', target: { name: block.name, position: { x: block.position.x, y: block.position.y, z: block.position.z } },
                    evidence: isLiquid ? 'bucket inventory confirmation' : 'server block-air update and matching playerCollect' });
                collected++;
            } else {
                unconfirmed++;
                recordUncertainty({ requestedQuantity: 1, confirmedQuantity: null, unit: 'block', target: block.name, reason: 'block/drop collection not confirmed; resulting quantity is unknown' });
            }
            await autoLight(bot);
        }
        catch (err) {
            // Retrying would pick the same nearest block; return the observed cause
            // with the confirmed quantity and let the caller choose the next step.
            stop = { code: isCancelled() ? 'cancelled' : err.navigation?.code ?? 'collect_error',
                reason: `Failed to collect ${blockType}: ${err}.`, failedPhase: err.navigation ? 'approach' : 'collect',
                target: { name: block.name, position: { x: block.position.x, y: block.position.y, z: block.position.z } },
                finalPosition: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
                ...(err.navigation ? { navigation: err.navigation } : {}) };
            log(bot, stop.reason);
            break;
        }
        finally {
            if (collectionTracker) for (const [name, count] of Object.entries(collectionTracker.collectedItems)) collectedItems[name] = (collectedItems[name] ?? 0) + count;
            collectionTracker?.cleanup();
        }
    }
    log(bot, `Collected ${collected} ${blockType}.`);
    return finish(collected > 0);
}

// Where a drop comes to rest: the client receives a falling item's position only now and then,
// so its reported cell can still be the broken log's cell high above the floor. Routing there
// searched for an unreachable air cell until the 5 s path timeout, once per log of a tall trunk
// (mindcraft-qa regress-tall-tree, 2026-11-22).
function dropLandingPosition(bot, item) {
    const { x, z } = item.position;
    let y = Math.floor(item.position.y);
    for (let depth = 0; depth < DROP_LANDING_SCAN_BLOCKS; depth++) {
        const below = bot.blockAt(new Vec3(Math.floor(x), y - 1, Math.floor(z)));
        if (!below || below.boundingBox === 'block') break;
        y--;
    }
    return new Vec3(x, Math.min(item.position.y, y), z);
}

// Vanilla collects an item whose box touches the player's box grown by 1 sideways and 0.5 up and down
// (player half-width 0.3, height 1.8). The item's own 0.125 half-width is left as margin.
function withinPickupBox(bot, position) {
    const feet = bot.entity.position;
    return Math.abs(position.x - feet.x) < 1.3 && Math.abs(position.z - feet.z) < 1.3
        && position.y > feet.y - 0.5 && position.y < feet.y + 2.3;
}

export async function pickupNearbyItems(bot, movements = null) {
    /**
     * Pick up all nearby items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the items were picked up, false otherwise.
     * @example
     * await skills.pickupNearbyItems(bot);
     **/
    const distance = 8;
    const routeCounts = new Map();
    const skippedItemIds = new Set();
    const getNearestItem = bot => bot.nearestEntity(entity => entity.name === 'item' && !skippedItemIds.has(entity.id)
        && bot.entity.position.distanceTo(entity.position) < distance);
    const sameBlock = (a, b) => Math.floor(a.x) === Math.floor(b.x) && Math.floor(a.y) === Math.floor(b.y) && Math.floor(a.z) === Math.floor(b.z);
    // An item entity also vanishes when it despawns or another player takes it; only the bot's own collect packet is a pickup.
    const collectedItemIds = new Set();
    const onPlayerCollect = (collector, collected) => {
        if (bot.entity?.id != null && collector?.id === bot.entity.id && collected?.id != null) collectedItemIds.add(collected.id);
    };
    bot.on('playerCollect', onPlayerCollect);
    try {
        let nearestItem = getNearestItem(bot);
        let pickedUp = 0;
        pickup: while (nearestItem) {
            const item = nearestItem;
            let landing = dropLandingPosition(bot, item);
            // A drop that comes to rest within the pickup box is collected where the bot stands. Walking into
            // the mined cell beside the feet dug the dirt above it for headroom, one per stone, when collecting
            // stone under grass (movement bench surface-cobblestone: 22 route digs for 20 blocks).
            let route = !withinPickupBox(bot, landing);
            for (;;) {
                // Range 1 can stop at the rim of a mined hole, outside the pickup box of
                // an item at its bottom, so enter the item's own cell. An item resting on
                // a partial block (farmland, slab) shares that block's cell; standing on
                // top is within range 1, while range 0 would dig the block out.
                const itemCellBlocked = bot.blockAt(landing)?.boundingBox === 'block';
                if (route) {
                    routeCounts.set(item.id, (routeCounts.get(item.id) ?? 0) + 1);
                    // collectBlock passes its movements so pickups do not scaffold with the collected item either.
                    await goToGoal(bot, new pf.goals.GoalFollow({ position: landing }, itemCellBlocked ? 1 : 0), movements);
                }
                // A fresh drop cannot be picked up for its first 10 ticks, and the route to its landing
                // cell can finish while it is still falling there.
                const pickupDeadline = Date.now() + ITEM_PICKUP_WAIT_MS;
                const fallDeadline = Date.now() + DROP_FALL_WAIT_MS;
                // Another item becoming the nearer one says nothing about this one, so wait for it to vanish.
                do {
                    await new Promise(resolve => setTimeout(resolve, 50));
                } while (bot.entities[item.id] && !bot.interrupt_code && (Date.now() < pickupDeadline
                    || (item.position.y > landing.y + 0.5 && Date.now() < fallDeadline)));
                const vanished = !bot.entities[item.id];
                if (vanished && collectedItemIds.has(item.id)) pickedUp++;
                if (bot.interrupt_code) break pickup;
                if (vanished) {
                    nearestItem = getNearestItem(bot);
                    break;
                }
                // The drop rolled on while the bot walked to where it first came to rest: route to its cell now.
                const moved = dropLandingPosition(bot, item);
                if (!route) {
                    route = true;
                    landing = moved;
                    continue;
                }
                if (!sameBlock(moved, landing) && routeCounts.get(item.id) < PICKUP_RETARGET_LIMIT) {
                    landing = moved;
                    continue;
                }
                skippedItemIds.add(item.id);
                log(bot, `Could not pick up the item at (${item.position.x.toFixed(1)}, ${item.position.y.toFixed(1)}, ${item.position.z.toFixed(1)}).`);
                nearestItem = getNearestItem(bot);
                break;
            }
        }
        log(bot, `Picked up ${pickedUp} items.${skippedItemIds.size ? ` Skipped ${skippedItemIds.size} unreachable items.` : ''}`);
        return true;
    } finally {
        bot.removeListener('playerCollect', onPlayerCollect);
    }
}


export async function breakBlockAt(bot, x, y, z) {
    /**
     * Break the block at the given position. Selects a harvest tool when available;
     * if none can harvest it, uses an empty hand when the block is still breakable.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate of the block to break.
     * @param {number} y, the y coordinate of the block to break.
     * @param {number} z, the z coordinate of the block to break.
     * @returns {Promise<boolean>} true if the block was broken, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.breakBlockAt(bot, position.x, position.y - 1, position.z);
     **/
    validateTargetCall(bot, x, y, z, 'skills.breakBlockAt(bot, x, y, z)');
    let block = bot.blockAt(Vec3(x, y, z));
    if (!block) {
        recordUncertainty({ unit: 'block', target: { position: { x, y, z } },
            reason: 'block observation is unknown; Mineflayer returned null', observedAt: new Date().toISOString() });
        return failSkill(bot, 'target_unknown', `Cannot break block at x:${x}, y:${y}, z:${z}: block observation is unknown.`);
    }
    if (block.name !== 'air' && block.name !== 'water' && block.name !== 'lava') {
        if (bot.modes.isOn('cheat')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            let msg = '/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z) + ' air';
            bot.chat(msg);
            log(bot, `Used /setblock to break block at ${x}, ${y}, ${z}.`);
            return true;
        }

        const expectedType = block.type;
        const expectedState = block.stateId;
        if (resolveBlockInteraction(bot, block).status !== 'ready') {
            const approach = await approachBlock(bot, x, y, z);
            if (approach.status !== 'ready') {
                return failSkill(bot, 'target_unreachable', `Cannot break target: ${approach.reason ?? approach.status}.`);
            }
            block = bot.blockAt(new Vec3(x, y, z).floored());
            if (!block || ['air', 'water', 'lava'].includes(block.name)) return failSkill(bot, 'target_changed', `Target at x:${x}, y:${y}, z:${z} changed during approach.`);
        }
        requireActiveTarget(bot);
        if (bot.game.gameMode !== 'creative') {
            await bot.tool.equipForBlock(block);
            const itemId = bot.heldItem ? bot.heldItem.type : null
            if (!block.canHarvest(itemId)) {
                const handDigTime = block.digTime(null, false,
                    ['water', 'flowing_water'].includes(bot._getBlockAtEyeLevel?.()?.name),
                    !bot.entity?.onGround, [], bot.entity?.effects ?? {});
                if (!Number.isFinite(handDigTime)) {
                    return failSkill(bot, 'missing_tool', `Don't have a harvest tool, and ${block.name} cannot be broken by hand.`);
                }
                if (bot.heldItem) await bot.unequip('hand');
                log(bot, `No harvest tool available; breaking ${block.name} by hand. It may drop nothing.`);
            }
        }
        requireActiveTarget(bot);
        block = bot.blockAt(new Vec3(x, y, z).floored());
        if (!block || block.type !== expectedType || block.stateId !== expectedState ||
            resolveBlockInteraction(bot, block).status !== 'ready') {
            return failSkill(bot, 'target_changed', 'Target changed or has no reachable surface aim point before digging.');
        }
        await trackNavigationSegment(bot, () => bot.dig(block, true), { workTarget: block.position });
        log(bot, `Broke ${block.name} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    else if (block.name === 'air') {
        // Removal is already satisfied; legacy callers keep their false result.
        const reason = `Block at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)} is already air.`;
        log(bot, reason);
        reportSkillOutcome({ ok: true, status: 'no_change', code: 'already_air', reason });
        return false;
    }
    else {
        return failSkill(bot, 'invalid_target', `Skipping block at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)} because it is ${block.name}.`);
    }
    return true;
}


export async function placeBlock(bot, blockType, x, y, z, placeOn='bottom', dontCheat=false) {
    /**
     * Place the given block type at the given position. It will build off from any adjacent blocks. Will fail if there is a block in the way or nothing to build off of.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to place, which can be a block or item name.
     * @param {number} x, the x coordinate of the block to place.
     * @param {number} y, the y coordinate of the block to place.
     * @param {number} z, the z coordinate of the block to place.
     * @param {string|object} placeOn, a legacy preferred support side (top/bottom/north/south/east/west/side), or strict placement options {facing, axis, half, attachTo}. facing is the resulting block state, not the bot look direction. north=-Z, south=+Z, east=+X, west=-X; six-way blocks also allow up/down. axis is x/y/z for logs. half is top/bottom for stairs/slabs. attachTo is the side of the target containing its support; when specified it is required. Object placement never replaces occupied blocks (fluids and replaceable plants are not occupying) and confirms the requested server state. An already matching block returns true without consuming an item. Legacy strings may fall back to another support.
     * @param {boolean} dontCheat, overrides cheat mode to place the block normally. Defaults to false.
     * @returns {Promise<boolean>} true if the block was placed, false otherwise.
     * @example
     * let p = world.getPosition(bot);
     * await skills.placeBlock(bot, "oak_log", p.x + 2, p.y, p.z);
     * await skills.placeBlock(bot, "torch", p.x + 1, p.y, p.z, 'side');
     * const placed = await skills.placeBlock(bot, 'oak_stairs', p.x + 2, p.y, p.z, {facing:'west', half:'top'});
     * if (!placed) { log(bot, 'Placement failed; inspect the reported block state before continuing.'); return; }
     **/
    if (typeof placeOn !== 'string') {
        return await placeBlockOriented(bot, blockType, { x, y, z }, placeOn, dontCheat, {
            log: message => log(bot, message),
            navigate: (goal, movements) => goToGoal(bot, goal, movements),
        });
    }
    validateTargetCall(bot, x, y, z, 'skills.placeBlock(bot, blockType, x, y, z, options)');
    if (typeof blockType !== 'string' || !blockType.trim()) throw new TypeError('skills.placeBlock(bot, blockType, x, y, z): blockType must be a nonempty item/block name.');
    const target_dest = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));

    if (blockType === 'air') {
        log(bot, `Placing air (removing block) at ${target_dest}.`);
        return await breakBlockAt(bot, x, y, z);
    }

    if (bot.modes.isOn('cheat') && !dontCheat) {
        if (bot.restrict_to_inventory) {
            let block = bot.inventory.findInventoryItem(blockType);
            if (!block) {
                return failSkill(bot, 'missing_item', `Cannot place ${blockType}, you are restricted to your current inventory.`, { itemName: blockType });
            }
        }

        // invert the facing direction
        let face = placeOn === 'north' ? 'south' : placeOn === 'south' ? 'north' : placeOn === 'east' ? 'west' : 'east';
        if (blockType.includes('torch') && placeOn !== 'bottom') {
            // insert wall_ before torch
            blockType = blockType.replace('torch', 'wall_torch');
            if (placeOn !== 'side' && placeOn !== 'top') {
                blockType += `[facing=${face}]`;
            }
        }
        if (blockType.includes('button') || blockType === 'lever') {
            if (placeOn === 'top') {
                blockType += `[face=ceiling]`;
            }
            else if (placeOn === 'bottom') {
                blockType += `[face=floor]`;
            }
            else {
                blockType += `[facing=${face}]`;
            }
        }
        if (blockType === 'ladder' || blockType === 'repeater' || blockType === 'comparator') {
            blockType += `[facing=${face}]`;
        }
        if (blockType.includes('stairs')) {
            blockType += `[facing=${face}]`;
        }
        if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
        let msg = '/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z) + ' ' + blockType;
        bot.chat(msg);
        if (blockType.includes('door')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            bot.chat('/setblock ' + Math.floor(x) + ' ' + Math.floor(y+1) + ' ' + Math.floor(z) + ' ' + blockType + '[half=upper]');
        }
        if (blockType.includes('bed')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            bot.chat('/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z-1) + ' ' + blockType + '[part=head]');
        }
        log(bot, `Used /setblock to place ${blockType} at ${target_dest}.`);
        return true;
    }

    let item_name = blockType;
    if (item_name == "redstone_wire")
        item_name = "redstone";
    else if (item_name === 'water') {
        item_name = 'water_bucket';
    }
    else if (item_name === 'lava') {
        item_name = 'lava_bucket';
    }
    const targetBlock = bot.blockAt(target_dest);
    if (!targetBlock) {
        recordUncertainty({ unit: 'block', target: { position: { x: target_dest.x, y: target_dest.y, z: target_dest.z } },
            reason: 'placement target observation is unknown; Mineflayer returned null', observedAt: new Date().toISOString() });
        return failSkill(bot, 'target_unknown', `Cannot place ${blockType} at ${target_dest}: target block observation is unknown.`);
    }
    let block_item = bot.inventory.findInventoryItem(item_name);
    if (!block_item && bot.game.gameMode === 'creative' && !bot.restrict_to_inventory) {
        await bot.creative.setInventorySlot(36, mc.makeItem(item_name, 1)); // 36 is first hotbar slot
        block_item = bot.inventory.findInventoryItem(item_name);
    }
    if (!block_item) {
        return failSkill(bot, 'missing_item', `Don't have any ${item_name} to place.`, { itemName: item_name });
    }

    if (targetBlock.name === blockType || (targetBlock.name === 'grass_block' && blockType === 'dirt')) {
        return failSkill(bot, 'already_present', `${blockType} already at ${targetBlock.position}.`, { existingBlock: targetBlock.name });
    }
    const empty_blocks = ['air', 'water', 'lava', 'grass', 'short_grass', 'tall_grass', 'snow', 'dead_bush', 'fern'];
    if (!empty_blocks.includes(targetBlock.name)) {
        log(bot, `${targetBlock.name} in the way at ${targetBlock.position}.`);
        const removed = await breakBlockAt(bot, x, y, z);
        if (!removed) {
            return failSkill(bot, 'blocked', `Cannot place ${blockType} at ${targetBlock.position}: block in the way.`);
        }
        await new Promise(resolve => setTimeout(resolve, 200)); // wait for block to break
    }
    // get the buildoffblock and facevec based on whichever adjacent block is not empty
    let buildOffBlock = null;
    let faceVec = null;
    let unknownAdjacentBlock = false;
    const dir_map = {
        'top': Vec3(0, 1, 0),
        'bottom': Vec3(0, -1, 0),
        'north': Vec3(0, 0, -1),
        'south': Vec3(0, 0, 1),
        'east': Vec3(1, 0, 0),
        'west': Vec3(-1, 0, 0),
    }
    let dirs = [];
    if (placeOn === 'side') {
        dirs.push(dir_map['north'], dir_map['south'], dir_map['east'], dir_map['west']);
    }
    else if (dir_map[placeOn] !== undefined) {
        dirs.push(dir_map[placeOn]);
    }
    else {
        dirs.push(dir_map['bottom']);
        log(bot, `Unknown placeOn value "${placeOn}". Defaulting to bottom.`);
    }
    dirs.push(...Object.values(dir_map).filter(d => !dirs.includes(d)));

    for (let d of dirs) {
        const block = bot.blockAt(target_dest.plus(d));
        if (!block) {
            unknownAdjacentBlock = true;
            continue;
        }
        if (!empty_blocks.includes(block.name)) {
            buildOffBlock = block;
            faceVec = new Vec3(-d.x, -d.y, -d.z); // invert
            break;
        }
    }
    if (!buildOffBlock) {
        if (unknownAdjacentBlock) {
            recordUncertainty({ unit: 'block', target: { position: { x: target_dest.x, y: target_dest.y, z: target_dest.z } },
                reason: 'placement support observation is unknown; Mineflayer returned null', observedAt: new Date().toISOString() });
            return failSkill(bot, 'target_unknown', `Cannot place ${blockType} at ${target_dest}: support blocks are not fully observed.`);
        }
        return failSkill(bot, 'missing_support', `Cannot place ${blockType} at ${targetBlock.position}: nothing to place on.`);
    }

    const pos = bot.entity.position;
    const pos_above = pos.plus(Vec3(0,1,0));
    const dont_move_for = ['torch', 'redstone_torch', 'redstone', 'lever', 'button', 'rail', 'detector_rail', 
        'powered_rail', 'activator_rail', 'tripwire_hook', 'tripwire', 'water_bucket', 'string'];
    if (!dont_move_for.includes(item_name) && (pos.distanceTo(targetBlock.position) < 1.1 || pos_above.distanceTo(targetBlock.position) < 1.1)) {
        // too close
        let goal = new pf.goals.GoalNear(targetBlock.position.x, targetBlock.position.y, targetBlock.position.z, 2);
        let inverted_goal = new pf.goals.GoalInvert(goal);
        await goToGoal(bot, inverted_goal);
    }
    if (bot.entity.position.distanceTo(targetBlock.position) > 4.5) {
        // too far
        let pos = targetBlock.position;
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
    }

    // will throw error if an entity is in the way, and sometimes even if the block was placed
    try {
        if (item_name.includes('bucket')) {
            const expectedFluid = item_name === 'water_bucket' ? 'water' : item_name === 'lava_bucket' ? 'lava' : null;
            if (!expectedFluid) return failSkill(bot, 'invalid_target', `${item_name} cannot be placed as a fluid.`);
            const placement = waitForBlockUpdate(bot, target_dest, block => block?.name === expectedFluid, INTERACTION_CONFIRM_TIMEOUT_MS);
            try {
                if (!await useToolOnBlock(bot, item_name, buildOffBlock)) return false;
                const confirmed = await placement.promise;
                if (!confirmed) log(bot, `Could not confirm ${expectedFluid} at ${target_dest}.`);
                return confirmed;
            } finally {
                placement.cleanup();
            }
        }
        else {
            await bot.equip(block_item, 'hand');
            await bot.lookAt(buildOffBlock.position.offset(0.5, 0.5, 0.5));
            await bot.placeBlock(buildOffBlock, faceVec);
            log(bot, `Placed ${blockType} at ${target_dest}.`);
            await new Promise(resolve => setTimeout(resolve, 200));
            return true;
        }
    } catch (err) {
        return failSkill(bot, 'unconfirmed', `Failed to place ${blockType} at ${target_dest}.`);
    }
}

export async function equip(bot, itemName) {
    /**
     * Equip the given item to the proper body part, like tools or armor.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to equip.
     * @returns {Promise<boolean>} true if the item was equipped, false otherwise.
     * @example
     * await skills.equip(bot, "iron_pickaxe");
     **/
    if (itemName === 'hand') {
        await bot.unequip('hand');
        log(bot, `Unequipped hand.`);
        return true;
    }
    let item = bot.inventory.slots.find(slot => slot && slot.name === itemName);
    if (!item) {
        if (bot.game.gameMode === "creative") {
            await bot.creative.setInventorySlot(36, mc.makeItem(itemName, 1));
            item = bot.inventory.findInventoryItem(itemName);
        }
        else {
            return failSkill(bot, 'missing_item', `You do not have any ${itemName} to equip.`, { itemName });
        }
    }
    if (itemName.includes('leggings')) {
        await bot.equip(item, 'legs');
    }
    else if (itemName.includes('boots')) {
        await bot.equip(item, 'feet');
    }
    else if (itemName.includes('helmet')) {
        await bot.equip(item, 'head');
    }
    else if (itemName.includes('chestplate') || itemName.includes('elytra')) {
        await bot.equip(item, 'torso');
    }
    else if (itemName.includes('shield')) {
        await bot.equip(item, 'off-hand');
    }
    else {
        await bot.equip(item, 'hand');
    }
    log(bot, `Equipped ${itemName}.`);
    return true;
}

export async function discard(bot, itemName, num=-1) {
    /**
     * Discard the given item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to discard.
     * @param {number} num, the number of items to discard. Defaults to -1, which discards all items.
     * @returns {Promise<boolean>} true if the item was discarded, false otherwise.
     * @example
     * await skills.discard(bot, "oak_log");
     **/
    const before = inventoryItemCount(bot, itemName);
    let discarded = 0;
    while (true) {
        let item = bot.inventory.findInventoryItem(itemName);
        if (!item) {
            break;
        }
        let to_discard = num === -1 ? item.count : Math.min(num - discarded, item.count);
        await bot.toss(item.type, null, to_discard);
        discarded += to_discard;
        if (num !== -1 && discarded >= num) {
            break;
        }
    }
    const requested = num === -1 ? null : num;
    const confirmed = Math.max(0, before - inventoryItemCount(bot, itemName));
    const quantities = { itemName, unit: 'item', requestedQuantity: requested, confirmedQuantity: confirmed,
        remainingQuantity: requested == null ? null : Math.max(0, requested - confirmed) };
    if (discarded === 0) {
        return failSkill(bot, 'missing_item', `You do not have any ${itemName} to discard.`, quantities);
    }
    const complete = requested == null ? confirmed > 0 : confirmed >= requested;
    reportSkillOutcome({ ok: complete, status: complete ? 'complete' : confirmed > 0 ? 'partial' : 'unknown', ...quantities,
        ...(complete ? {} : confirmed < discarded
            ? { code: 'discard_unconfirmed', reason: `Tossed ${discarded} ${itemName}, but inventory confirmed only ${confirmed}.` }
            : { code: 'insufficient_items', reason: `Only ${confirmed} of ${requested} ${itemName} were available to discard.` }) });
    log(bot, `Discarded ${discarded} ${itemName}.`);
    return true;
}

function validateChestTransferOptions(options, signature) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError(`${signature}: options must be an object. Example: ${signature.split('(')[0]}(bot, "oak_log", -1, { chestPosition: { x: 10, y: 64, z: -3 } });`);
    }
    if (options.chestPosition !== undefined) {
        const position = options.chestPosition;
        if (!position || typeof position !== 'object' || Array.isArray(position) ||
            ![position.x, position.y, position.z].every(Number.isFinite)) {
            throw new TypeError(`${signature}: options.chestPosition must contain finite x, y and z coordinates. Example: ${signature.split('(')[0]}(bot, "oak_log", -1, { chestPosition: { x: 10, y: 64, z: -3 } });`);
        }
    }
    return options.chestPosition;
}

function validateChestTransferQuantity(num, signature) {
    if (num !== -1 && (!Number.isSafeInteger(num) || num <= 0)) {
        throw new TypeError(`${signature}: num must be a positive safe integer or -1 for all available items.`);
    }
}

function chestTransferOutput(bot, direction, requestedQuantity, confirmedQuantity, chest) {
    const chestPosition = chest?.position
        ? { x: chest.position.x, y: chest.position.y, z: chest.position.z }
        : null;
    const remainingQuantity = confirmedQuantity == null
        ? null
        : Math.max(0, requestedQuantity - confirmedQuantity);
    log(bot, `Chest ${direction}: ${JSON.stringify({ requestedQuantity, confirmedQuantity, remainingQuantity, chestPosition })}`);
}

function chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity, chest, cancelled = false, reason, unknown = false, legacyOk = false }) {
    const complete = !cancelled && !unknown && requestedQuantity > 0 && confirmedQuantity === requestedQuantity;
    const ok = complete;
    const status = cancelled ? 'cancelled' : unknown || confirmedQuantity == null ? 'unknown'
        : complete ? 'complete' : confirmedQuantity > 0 ? 'partial' : 'blocked';
    if (options?.details !== true) return legacyOk || ok;
    return { ok, status, itemName, requestedQuantity, confirmedQuantity,
        remainingQuantity: requestedQuantity == null || confirmedQuantity == null ? null : Math.max(0, requestedQuantity - confirmedQuantity),
        ...(chest?.position ? { chestPosition: { x: chest.position.x, y: chest.position.y, z: chest.position.z } } : {}),
        ...(reason ? { reason } : {}) };
}

async function resolveChestTransferTarget(bot, chestPosition) {
    if (chestPosition === undefined) {
        const chest = world.getNearestBlock(bot, 'chest', 32);
        if (!chest) log(bot, `Could not find a chest nearby.`);
        return { chest, reason: chest ? null : 'chest_unavailable' };
    }
    const x = chestPosition.x, y = chestPosition.y, z = chestPosition.z;
    let target = world.inspectBlockAt(bot, x, y, z);
    if (!target.loaded) {
        const reached = await goToPosition(bot, Math.floor(x) + 1.5, Math.floor(y), Math.floor(z) + 0.5, 1);
        if (!reached) {
            log(bot, `Chest target at ${target.position.x}, ${target.position.y}, ${target.position.z} is unknown and its exact approach position was not reached.`);
            return { chest: null, reason: 'chest_target_unloaded: exact approach position was not reached' };
        }
        target = world.inspectBlockAt(bot, x, y, z);
        if (!target.loaded) {
            log(bot, `Chest target at ${target.position.x}, ${target.position.y}, ${target.position.z} is still unknown after approaching its exact position.`);
            return { chest: null, reason: 'chest_target_unloaded: still unknown after approach' };
        }
    }
    if (!['chest', 'trapped_chest'].includes(target.name)) {
        log(bot, `Target at ${target.position.x}, ${target.position.y}, ${target.position.z} is ${target.name}, not a chest.`);
        return { chest: null, reason: 'chest_target_is_not_container' };
    }
    const approach = await approachBlock(bot, x, y, z);
    if (approach.status !== 'ready') {
        log(bot, `Could not reach chest at ${target.position.x}, ${target.position.y}, ${target.position.z}: ${approach.reason || approach.status}.`);
        return { chest: null, reason: approach.reason || approach.status };
    }
    // Navigation can change what is loaded or present. Re-observe this exact
    // coordinate and never replace it with a nearby chest.
    target = world.inspectBlockAt(bot, x, y, z);
    if (!target.loaded) {
        log(bot, `Chest target at ${target.position.x}, ${target.position.y}, ${target.position.z} became unknown after approach.`);
        return { chest: null, reason: 'chest_target_unloaded: became unknown after approach' };
    }
    if (!['chest', 'trapped_chest'].includes(target.name)) {
        log(bot, `Target at ${target.position.x}, ${target.position.y}, ${target.position.z} changed to ${target.name} after approach; it is not a chest.`);
        return { chest: null, reason: 'chest_target_changed' };
    }
    return { chest: bot.blockAt(new Vec3(x, y, z).floored()), reason: null };
}

// Native activateBlock accepts face/cursor but still looks at the center. Keep
// its inventory/window implementation and redirect just this activation's aim.
async function openContainerAtSurface(bot, block) {
    requireActiveTarget(bot);
    let hit = resolveBlockInteraction(bot, block);
    if (hit.status !== 'ready') throw new Error(hit.reason);
    const check = () => {
        requireActiveTarget(bot);
        const fresh = bot.blockAt(block.position);
        if (!fresh || fresh.type !== block.type || fresh.stateId !== block.stateId) throw new Error('Chest target changed before activation.');
        const current = resolveBlockInteraction(bot, fresh, { direction: hit.aim.minus(interactionEye(bot)) });
        if (current.status !== 'ready') throw new Error(current.reason);
        hit = current;
    };
    const direction = interactionFaceVector(hit.face);
    const cursor = hit.aim.minus(block.position);
    const originalLookAt = bot.lookAt;
    const originalActivate = bot.activateBlock;
    const originalWrite = bot._client?.write;
    let fail;
    const failure = new Promise((_, reject) => { fail = reject; });
    failure.catch(() => {});
    const signal = getActionContext(bot)?.signal;
    const abort = () => fail(new Error('Chest opening cancelled.'));
    signal?.addEventListener('abort', abort, { once: true });
    if (typeof originalLookAt === 'function') bot.lookAt = async function (_point, force) {
        check();
        await originalLookAt.call(this, hit.aim, force);
        check();
    };
    // openBlock does not await activateBlock; catch its errors here so they
    // reject the owned operation rather than becoming an unhandled rejection.
    if (typeof originalActivate === 'function') bot.activateBlock = function (...args) {
        return Promise.resolve(originalActivate.apply(this, args)).catch(fail);
    };
    const guardedWrite = function (name, packet, ...args) {
        if (name === 'block_place' && packet.location?.equals?.(block.position)) {
            try { check(); }
            catch (error) { fail(error); return; }
        }
        return originalWrite.call(this, name, packet, ...args);
    };
    if (typeof originalWrite === 'function') bot._client.write = guardedWrite;
    let pending, completed = false;
    try {
        pending = bot.openContainer(block, direction, cursor);
        const container = await Promise.race([pending, failure]);
        completed = true;
        return container;
    } catch (error) {
        if (!signal?.aborted) {
            const above = bot.blockAt(block.position.offset(0, 1, 0));
            const evidence = { target: { name: block.name, position: block.position },
                interaction: resolveBlockInteraction(bot, bot.blockAt(block.position)),
                above: above ? { name: above.name, position: above.position } : null,
                sneaking: bot.getControlState?.('sneak') ?? null,
                heldItem: bot.heldItem?.name ?? null, currentWindow: bot.currentWindow?.type ?? null };
            recordNavigationDiagnostic(bot, 'container_open_failed', { error: String(error), evidence });
            error.message += `; container observation: ${JSON.stringify(evidence)}`;
        }
        throw error;
    } finally {
        if (typeof originalLookAt === 'function') bot.lookAt = originalLookAt;
        if (typeof originalActivate === 'function') bot.activateBlock = originalActivate;
        if (bot._client?.write === guardedWrite) bot._client.write = originalWrite;
        signal?.removeEventListener('abort', abort);
        // Native window waiting is bounded. If a cancelled activation opens
        // late, close that operation's window instead of leaving it open.
        if (!completed && pending) pending.then(container => container.close()).catch(() => {});
    }
}

export async function putInChest(bot, itemName, num=-1, options={}) {
    /**
     * Put an exact requested quantity of an item in a chest; -1 means all available matching stacks.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to put in the chest.
     * @param {number} num, a positive safe integer quantity, or -1 to put all available matching stacks.
     * @param {object} options, optional { chestPosition: { x, y, z } } to select one exact loaded chest; omitted uses the nearest chest.
     * @returns {Promise<boolean>} true only when the full requested quantity is server-confirmed; false on a known shortage or incomplete transfer.
     * @example
     * const stored = await skills.putInChest(bot, "oak_log", 262, { chestPosition: { x: 10, y: 64, z: -3 } });
     * log(bot, `stored all requested items: ${stored}`);
     **/
    const signature = 'skills.putInChest(bot, itemName, num, options)';
    validateChestTransferQuantity(num, signature);
    const chestPosition = validateChestTransferOptions(options, signature);
    const initialAvailable = inventoryItemCount(bot, itemName);
    let requestedQuantity = num === -1 ? initialAvailable : num;
    const target = await resolveChestTransferTarget(bot, chestPosition);
    const chest = target.chest;
    if (!chest) {
        if (chestPosition === undefined) log(bot, `Could not find a chest nearby.`);
        return chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity: 0, reason: target.reason });
    }
    if (chestPosition === undefined && !await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2))
        return chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity: 0, chest, reason: 'chest_unreachable' });
    const context = getActionContext(bot);
    if (isActionCancelled(bot, context)) return chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity: 0, chest, cancelled: true });
    const chestContainer = await (chestPosition === undefined ? bot.openContainer(chest) : openContainerAtSurface(bot, chest));
    let beforeSnapshot = null;
    let afterSnapshot = null;
    let transferError = null;
    let snapshotError = null;
    let closeError = null;
    let attemptedQuantity = 0;
    try {
        try { beforeSnapshot = await craftingSync.snapshotWindow(bot, chestContainer); }
        catch (error) { snapshotError = error; }
        const available = beforeSnapshot
            ? countFencedWindowRegion(beforeSnapshot, chestContainer.inventoryStart, chestContainer.inventoryEnd, itemName)
            : initialAvailable;
        requestedQuantity = num === -1 ? available : num;
        const toPut = Math.min(requestedQuantity, available);
        if (beforeSnapshot && toPut > 0 && !isActionCancelled(bot, context)) {
            attemptedQuantity = toPut;
            try { await chestContainer.deposit(mc.getItemId(itemName), null, toPut); }
            catch (error) { transferError = error; }
            try { afterSnapshot = await craftingSync.snapshotWindow(bot, chestContainer); }
            catch (error) { snapshotError = error; }
        } else if (beforeSnapshot) {
            afterSnapshot = beforeSnapshot;
        }
    }
    finally {
        try { await chestContainer.close(); }
        catch (error) { closeError = error; bot.inventoryUnconfirmed = true; }
    }
    let confirmed = null;
    let uncertaintyReason = 'server-fenced container snapshots unavailable';
    if (beforeSnapshot && afterSnapshot && attemptedQuantity === 0) {
        confirmed = 0;
    } else if (beforeSnapshot && afterSnapshot) {
        const containerDelta = countFencedWindowRegion(afterSnapshot, 0, chestContainer.inventoryStart, itemName) - countFencedWindowRegion(beforeSnapshot, 0, chestContainer.inventoryStart, itemName);
        const inventoryDelta = countFencedWindowRegion(beforeSnapshot, chestContainer.inventoryStart, chestContainer.inventoryEnd, itemName) - countFencedWindowRegion(afterSnapshot, chestContainer.inventoryStart, chestContainer.inventoryEnd, itemName);
        if (containerDelta === inventoryDelta && containerDelta >= 0) {
            confirmed = containerDelta;
            if (confirmed > 0) recordConfirmation({ phase: 'chest-deposit', quantity: confirmed, requestedQuantity, remainingQuantity: Math.max(0, requestedQuantity - confirmed), unit: 'item', target: { itemName, chest: { x: chest.position.x, y: chest.position.y, z: chest.position.z } },
                evidence: 'matching slot deltas between two server window_items snapshots fenced by statistics' });
        } else {
            bot.inventoryUnconfirmed = true;
            uncertaintyReason = 'server-fenced container and player-inventory slot deltas disagree';
        }
    }
    if (confirmed == null || confirmed !== attemptedQuantity || transferError) {
        if (confirmed != null) recordUncertainty({ requestedQuantity: attemptedQuantity, confirmedQuantity: confirmed, unit: 'item', target: itemName,
            reason: 'server-fenced container transfer did not confirm the full requested slot delta' });
        else recordUncertainty({ requestedQuantity: attemptedQuantity || requestedQuantity, confirmedQuantity: null, unit: 'item', target: itemName, reason: `${uncertaintyReason}${snapshotError ? `: ${String(snapshotError)}` : ''}` });
        bot.inventoryUnconfirmed = true;
    }
    chestTransferOutput(bot, 'deposit', requestedQuantity, confirmed, chest);
    if (transferError && options?.details !== true) throw transferError;
    if (closeError && options?.details !== true) throw closeError;
    if (isActionCancelled(bot, context)) return chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity: confirmed, chest, cancelled: true,
        reason: transferError?.message ?? closeError?.message });
    if (closeError) return chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity: confirmed, chest, unknown: true, reason: `container_close_failed: ${String(closeError)}` });
    if (confirmed !== requestedQuantity) {
        log(bot, `Chest transfer was incomplete: confirmed ${confirmed == null ? 'unknown' : confirmed} of ${requestedQuantity} ${itemName}${confirmed === attemptedQuantity && attemptedQuantity < requestedQuantity ? '; only the currently available inventory was transferred.' : '; inventory actions are gated until state is confirmed.'}`);
        return chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity: confirmed, chest,
            unknown: confirmed == null, reason: transferError?.message ?? (confirmed == null ? 'snapshot_unknown' : 'quantity_shortfall') });
    }
    log(bot, `Successfully put ${confirmed} ${itemName} in the chest.`);
    return chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity: confirmed, chest, legacyOk: true });
}

export async function takeFromChest(bot, itemName, num=-1, options={}) {
    /**
     * Take an exact requested quantity of an item from a chest; -1 means all available matching stacks.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to take from the chest.
     * @param {number} num, a positive safe integer quantity, or -1 to take all available matching stacks.
     * @param {object} options, optional { chestPosition: { x, y, z } } to select one exact loaded chest; omitted uses the nearest chest.
     * @returns {Promise<boolean>} true only when the full requested quantity is server-confirmed; false on a known shortage or incomplete transfer.
     * @example
     * const taken = await skills.takeFromChest(bot, "oak_log", -1, { chestPosition: { x: 10, y: 64, z: -3 } });
     * log(bot, `took all available items: ${taken}`);
     * **/
    const signature = 'skills.takeFromChest(bot, itemName, num, options)';
    validateChestTransferQuantity(num, signature);
    const chestPosition = validateChestTransferOptions(options, signature);
    const target = await resolveChestTransferTarget(bot, chestPosition);
    const chest = target.chest;
    if (!chest) {
        if (chestPosition === undefined) log(bot, `Could not find a chest nearby.`);
        return chestTransferResult(options, { itemName, requestedQuantity: num === -1 ? null : num, confirmedQuantity: 0, reason: target.reason });
    }
    if (chestPosition === undefined && !await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2))
        return chestTransferResult(options, { itemName, requestedQuantity: num === -1 ? null : num, confirmedQuantity: 0, chest, reason: 'chest_unreachable' });
    const context = getActionContext(bot);
    if (isActionCancelled(bot, context)) return chestTransferResult(options, { itemName, requestedQuantity: num === -1 ? null : num, confirmedQuantity: 0, chest, cancelled: true });
    const chestContainer = await (chestPosition === undefined ? bot.openContainer(chest) : openContainerAtSurface(bot, chest));
    let serverSnapshot;
    try { serverSnapshot = await craftingSync.snapshotWindow(bot, chestContainer); }
    catch (error) {
        try { await chestContainer.close(); } catch { bot.inventoryUnconfirmed = true; }
        bot.inventoryUnconfirmed = true;
        recordUncertainty({ requestedQuantity: num === -1 ? null : num, confirmedQuantity: null, unit: 'item', target: itemName,
            reason: `server-fenced chest snapshot unavailable: ${String(error)}` });
        chestTransferOutput(bot, 'withdraw', num === -1 ? null : num, null, chest);
        if (options?.details === true) return chestTransferResult(options, { itemName, requestedQuantity: num === -1 ? null : num, confirmedQuantity: null, chest,
            unknown: true, reason: `snapshot_unknown: ${String(error)}` });
        throw error;
    }
    
    // Find all matching items in the chest
    const totalAvailable = countFencedWindowRegion(serverSnapshot, 0, chestContainer.inventoryStart, itemName);
    const requestedQuantity = num === -1 ? totalAvailable : num;
    const toTake = Math.min(requestedQuantity, totalAvailable);
    if (totalAvailable === 0) {
        log(bot, `Could not find any ${itemName} in the chest.`);
        try { await chestContainer.close(); }
        catch (error) { bot.inventoryUnconfirmed = true; throw error; }
        chestTransferOutput(bot, 'withdraw', requestedQuantity, 0, chest);
        return chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity: 0, chest, reason: 'item_unavailable' });
    }
    let afterSnapshot = null;
    let transferError = null;
    const attemptedQuantity = isActionCancelled(bot, context) ? 0 : toTake;
    if (attemptedQuantity > 0) {
        try { await chestContainer.withdraw(mc.getItemId(itemName), null, attemptedQuantity); }
        catch (error) { transferError = error; }
        try { afterSnapshot = await craftingSync.snapshotWindow(bot, chestContainer); }
        catch (error) { transferError ||= error; }
    } else {
        afterSnapshot = serverSnapshot;
    }
    let confirmed = null;
    if (afterSnapshot) {
        const containerDelta = countFencedWindowRegion(serverSnapshot, 0, chestContainer.inventoryStart, itemName) - countFencedWindowRegion(afterSnapshot, 0, chestContainer.inventoryStart, itemName);
        const inventoryDelta = countFencedWindowRegion(afterSnapshot, chestContainer.inventoryStart, chestContainer.inventoryEnd, itemName) - countFencedWindowRegion(serverSnapshot, chestContainer.inventoryStart, chestContainer.inventoryEnd, itemName);
        if (containerDelta === inventoryDelta && containerDelta >= 0) {
            confirmed = containerDelta;
            if (confirmed > 0) recordConfirmation({ phase: 'chest-withdraw', quantity: confirmed, unit: 'item', requestedQuantity, remainingQuantity: Math.max(0, requestedQuantity - confirmed), target: { itemName, chest: { x: chest.position.x, y: chest.position.y, z: chest.position.z } },
                evidence: 'matching slot deltas between two server window_items snapshots fenced by statistics' });
        } else {
            bot.inventoryUnconfirmed = true;
            recordUncertainty({ requestedQuantity: toTake, confirmedQuantity: null, unit: 'item', target: itemName,
                reason: 'server-fenced container and player-inventory slot deltas disagree' });
        }
    } else {
        bot.inventoryUnconfirmed = true;
        recordUncertainty({ requestedQuantity: toTake, confirmedQuantity: null, unit: 'item', target: itemName,
            reason: `server-fenced chest snapshot unavailable${transferError ? `: ${String(transferError)}` : ''}` });
    }
    if (confirmed == null || confirmed !== attemptedQuantity || transferError) {
        bot.inventoryUnconfirmed = true;
        if (confirmed != null) recordUncertainty({ requestedQuantity: attemptedQuantity, confirmedQuantity: confirmed, unit: 'item', target: itemName,
            reason: 'server-fenced chest transfer did not confirm the full attempted quantity' });
    }
    let closeError;
    try { await chestContainer.close(); }
    catch (error) { bot.inventoryUnconfirmed = true; closeError = error; }
    chestTransferOutput(bot, 'withdraw', requestedQuantity, confirmed, chest);
    if (transferError && options?.details !== true) throw transferError;
    if (closeError && options?.details !== true) throw closeError;
    if (isActionCancelled(bot, context)) return chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity: confirmed, chest, cancelled: true,
        reason: transferError?.message ?? closeError?.message });
    if (closeError) return chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity: confirmed, chest, unknown: true, reason: `container_close_failed: ${String(closeError)}` });
    if (confirmed !== requestedQuantity) {
        log(bot, `Chest transfer was incomplete: confirmed ${confirmed == null ? 'unknown' : confirmed} of ${requestedQuantity} ${itemName}${confirmed === toTake && toTake < requestedQuantity ? '; the chest contained fewer items than requested.' : '; inventory actions are gated until state is confirmed.'}`);
        return chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity: confirmed, chest,
            unknown: confirmed == null, reason: transferError?.message ?? (confirmed == null ? 'snapshot_unknown' : 'quantity_shortfall') });
    }
    log(bot, `Successfully took ${confirmed} ${itemName} from the chest.`);
    return chestTransferResult(options, { itemName, requestedQuantity, confirmedQuantity: confirmed, chest });
}

export async function approachBlock(bot, x, y, z) {
    /**
     * Move to a standing position with a reachable surface aim point for one absolute block. Like other native movement, the route may dig and place and leave dirt/cobblestone scaffolds; the target block itself is never dug. Center visibility is not required.
     * @param {MinecraftBot} bot - Pass bot first.
     * @param {number} x - Absolute block x.
     * @param {number} y - Absolute block y.
     * @param {number} z - Absolute block z.
     * @returns {Promise<object>} status ready/unknown/blocked and fresh target with interaction aim/face/distance; movement is not interaction success. A blocked reason names a missing scaffold supply when a scaffold-allowed search ran out of next segments. No sampled aim is not proof that every surface point is occluded.
     * @example
     * log(bot, JSON.stringify(await skills.approachBlock(bot, 10, 64, -3)));
     **/
    validateTargetCall(bot, x, y, z, 'skills.approachBlock(bot, x, y, z)');
    requireActiveTarget(bot);
    let target = world.inspectBlockAt(bot, x, y, z);
    const ready = t => t.loaded && t.interaction.status === 'ready';
    if (!target.loaded) return { status: 'unknown', target, reason: 'Target is not loaded; no navigation started.' };
    if (ready(target)) return { status: 'ready', target };
    if (target.interaction.status === 'unknown') return { status: 'unknown', target, reason: target.interaction.reason };
    const block = bot.blockAt(new Vec3(x, y, z).floored());
    const goal = makeBlockInteractionGoal(bot, block.position);
    const editPolicy = navigationPolicy();
    const policy = editPolicy
        ? { allowDig: editPolicy.allowDig === true, allowScaffold: editPolicy.scaffold !== 'forbid',
            scaffoldBlocks: [...(editPolicy.scaffoldBlocks ?? [])] }
        : { allowDig: true, allowScaffold: true, scaffoldBlocks: ['dirt', 'cobblestone'] };
    const startsInWater = isWaterFilled(bot.blockAt(bot.entity.position));
    const surfaceSwimming = startsInWater && isWaterFilled(bot.blockAt(bot.entity.position.floored().offset(0, -1, 0)));
    const positionRoute = { target: block.position.clone(), onSearch: () => {}, interaction: true,
        policy: { ...policy, safeWater: true, surfaceSwimming },
        arrived: () => ready(world.inspectBlockAt(bot, x, y, z)) };
    let navigationError = null;
    try {
        const run = () => goToGoal(bot, goal, null, { positionRoute });
        await (editPolicy ? run() : runWithNavigationPolicy(bot, { allowDig: true, scaffold: 'leave',
            scaffoldBlocks: ['dirt', 'cobblestone'] }, run));
    } catch (error) {
        requireActiveTarget(bot);
        navigationError = String(error);
    }
    requireActiveTarget(bot);
    target = world.inspectBlockAt(bot, x, y, z);
    if (!target.loaded) return { status: 'unknown', target, reason: 'Target unloaded during navigation.' };
    if (ready(target)) return { status: 'ready', target };
    return { status: target.interaction.status === 'unknown' ? 'unknown' : 'blocked', target,
        reason: navigationError || target.interaction.reason };
}

export async function inspectChestAt(bot, x, y, z) {
    /**
     * Inspect the chest at absolute coordinates, returning actual container position, contents and observation time. Never selects a nearest substitute.
     * @param {MinecraftBot} bot - Pass bot first.
     * @param {number} x - Absolute chest x.
     * @param {number} y - Absolute chest y.
     * @param {number} z - Absolute chest z.
     * @returns {Promise<object>} status observed/unknown/not_chest/blocked; cancellation throws and an opened container is always closed. Double chests expose combined contents.
     * @example
     * log(bot, JSON.stringify(await skills.inspectChestAt(bot, 10, 64, -3)));
     **/
    validateTargetCall(bot, x, y, z, 'skills.inspectChestAt(bot, x, y, z)');
    requireActiveTarget(bot);
    const isChest = t => ['chest', 'trapped_chest'].includes(t.name);
    let target = world.inspectBlockAt(bot, x, y, z);
    if (!target.loaded) return { status: 'unknown', target };
    if (!isChest(target)) return { status: 'not_chest', target };
    const approach = await approachBlock(bot, x, y, z);
    if (approach.status !== 'ready') return approach;
    requireActiveTarget(bot);
    target = world.inspectBlockAt(bot, x, y, z);
    if (!target.loaded) return { status: 'unknown', target };
    if (!isChest(target)) return { status: 'not_chest', target, reason: 'Target changed during navigation.' };
    const cancellation = getActionContext(bot);
    const previousPhase = cancellation?.phase ?? 'executing';
    setActionPhase(cancellation, 'inspecting-chest');
    let chest;
    try {
        chest = await openContainerAtSurface(bot, bot.blockAt(new Vec3(x, y, z).floored()));
        requireActiveTarget(bot);
        const result = { status: 'observed', position: target.position, target,
            observedAt: new Date().toISOString(),
            contents: chest.containerItems().map(item => ({ name: item.name, count: item.count, slot: item.slot })) };
        recordConfirmation({ unit: 'container_observation', target: { position: result.position },
            observedAt: result.observedAt, contents: result.contents });
        return result;
    } finally {
        try { if (chest) await chest.close(); }
        finally { setActionPhase(cancellation, previousPhase); }
    }
}

export async function inspectChest(bot, position=null) {
    let chest = position == null ? world.getNearestBlocksWhere(bot, block => ['chest', 'trapped_chest'].includes(block.name), 32, 1)[0]
        : bot.blockAt(new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)));
    if (!chest) return { status: position == null ? 'not_found' : 'unknown', target: null };
    if (!['chest', 'trapped_chest'].includes(chest.name)) return { status: 'not_chest', target: world.inspectBlockAt(bot, chest.position.x, chest.position.y, chest.position.z) };
    if (position == null && bot.entity.position.distanceTo(chest.position) > 4.5) {
        if (!await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 4.5)) return { status: 'blocked', target: world.inspectBlockAt(bot, chest.position.x, chest.position.y, chest.position.z) };
    }
    return inspectChestAt(bot, chest.position.x, chest.position.y, chest.position.z);
}


export async function viewChest(bot) {
    /**
     * View the contents of the nearest chest.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the chest was viewed, false otherwise.
     * @example
     * await skills.viewChest(bot);
     * **/
    let chest = world.getNearestBlock(bot, 'chest', 32);
    if (!chest) {
        return failSkill(bot, 'target_not_found', `Could not find a chest nearby.`);
    }
    if (!await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2)) return false;
    const context = getActionContext(bot);
    if (isActionCancelled(bot, context)) return false;
    setActionPhase(context, 'opening-chest');
    try {
        const chestContainer = await bot.openContainer(chest);
        try {
            const items = chestContainer.containerItems();
            if (items.length === 0) {
                log(bot, `The chest is empty.`);
            }
            else {
                log(bot, `The chest contains:`);
                for (const item of items) {
                    log(bot, `${item.count} ${item.name}`);
                }
            }
            return true;
        } finally {
            await chestContainer.close();
        }
    } finally {
        setActionPhase(context, 'executing');
    }
}

// Default self-feeding skips foods with harmful/teleport effects and scarce golden foods.
const NON_DEFAULT_FOODS = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chorus_fruit',
    'suspicious_stew', 'golden_apple', 'enchanted_golden_apple']);
const CONSUME_CONFIRM_TIMEOUT_MS = 1000;

export async function consume(bot, itemName="") {
    /**
     * Eat/drink the given item, or the best default-eligible food when omitted.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item to eat/drink. Empty selects available food with the highest food points.
     * @returns {Promise<boolean>} true if the item was eaten, false otherwise.
     * @example
     * await skills.consume(bot, "apple");
     **/
    let item;
    if (itemName) {
        item = bot.inventory.findInventoryItem(itemName);
        if (!item) return failSkill(bot, 'missing_item', `You do not have any ${itemName} to eat.`, { itemName });
    } else {
        const foods = bot.registry?.foodsByName ?? {};
        item = bot.inventory.items().filter(candidate => foods[candidate.name] && !NON_DEFAULT_FOODS.has(candidate.name))
            .sort((a, b) => (foods[b.name].foodPoints ?? 0) - (foods[a.name].foodPoints ?? 0))[0];
        if (!item) return failSkill(bot, 'no_food', 'You do not have any default-eligible food to eat.',
            { excludedFoods: [...NON_DEFAULT_FOODS] });
    }
    const before = inventoryItemCount(bot, item.name);
    const foodBefore = bot.food ?? null;
    await bot.equip(item, 'hand');
    try {
        await bot.consume();
    } catch (error) {
        const message = String(error?.message ?? error);
        return failSkill(bot, message === 'Food is full' ? 'food_full' : 'consume_failed', `Could not consume ${item.name}: ${message}.`, { itemName: item.name });
    }
    const startedAt = Date.now();
    while (inventoryItemCount(bot, item.name) >= before && Date.now() - startedAt < CONSUME_CONFIRM_TIMEOUT_MS && !bot.interrupt_code)
        await new Promise(resolve => setTimeout(resolve, 25));
    const consumed = inventoryItemCount(bot, item.name) < before;
    const detail = { itemName: item.name, foodBefore, foodAfter: bot.food ?? null };
    reportSkillOutcome(consumed ? { ok: true, status: 'complete', ...detail }
        : { ok: false, status: 'unknown', code: 'effect_unconfirmed', reason: `Finished using ${item.name}, but no inventory decrease was observed.`, ...detail });
    log(bot, `Consumed ${item.name}.`);
    return true;
}


export async function giveToPlayer(bot, itemType, username, num=1, timeoutMs=30000) {
    /**
     * Give one of the specified item to the specified player
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemType, the name of the item to give.
     * @param {string} username, the username of the player to give the item to.
     * @param {number} num, the number of items to give. Defaults to 1.
     * @param {number} timeoutMs, how long to wait for a receiving bot to call receiveFromPlayer.
     * @returns {Promise<boolean>} true if the item was given, false otherwise.
     * @example
     * await skills.giveToPlayer(bot, "oak_log", "player1");
     **/
    if (bot.username === username) {
        return failSkill(bot, 'invalid_target', `You cannot give items to yourself.`, { playerName: username });
    }
    let player = bot.players?.[username]?.entity
    if (!player) {
        return failSkill(bot, 'target_not_found', `Could not find ${username}.`, { playerName: username });
    }
    if (!bot.itemHandoff?.isPeer(username)) return await throwToPlayer(bot, itemType, username, num, player, null);
    // Another bot receives only while it runs receiveFromPlayer; wait for its ready signal.
    const ready = await bot.itemHandoff.waitFor(bot, username, signal => signal.type === 'ready' && signal.itemName === itemType, timeoutMs);
    if (!ready) return failSkill(bot, 'receiver_not_ready', `${username} did not start receiveFromPlayer for ${itemType} within ${timeoutMs}ms.`,
        { itemName: itemType, playerName: username, unit: 'item', requestedQuantity: num, confirmedQuantity: 0, remainingQuantity: num });
    const handoff = { id: ready.id, doneSent: false };
    bot.itemHandoff.send(username, { type: 'giving', id: handoff.id });
    try {
        return await throwToPlayer(bot, itemType, username, num, player, handoff);
    } finally {
        if (!handoff.doneSent) bot.itemHandoff.send(username, { type: 'cancel', id: handoff.id });
    }
}

async function throwToPlayer(bot, itemType, username, num, player, handoff) {
    if (!await goToPlayer(bot, username, 3)) return false;
    // if we are 2 below the player
    if (bot.entity.position.y < player.position.y - 1) {
        if (!await goToPlayer(bot, username, 1)) return false;
    }
    // if we are too close, make some distance
    if (bot.entity.position.distanceTo(player.position) < 2) {
        let too_close = true;
        let start_moving_away = Date.now();
        try {
            if (!await moveAwayFromEntity(bot, player, 2)) return false;
        } catch (err) {
            return failSkill(bot, 'route_failed', `Failed to move away from ${username}: ${err.message}.`, { playerName: username });
        }
        while (too_close && !bot.interrupt_code) {
            await new Promise(resolve => setTimeout(resolve, 500));
            too_close = bot.entity.position.distanceTo(player.position) < 5;
            if (too_close) {
                try {
                    if (!await moveAwayFromEntity(bot, player, 5)) return false;
                } catch (err) {
                    return failSkill(bot, 'route_failed', `Failed to move away from ${username}: ${err.message}.`, { playerName: username });
                }
            }
            if (Date.now() - start_moving_away > 3000) {
                break;
            }
        }
        if (too_close) {
            return failSkill(bot, 'too_close', `Failed to give ${itemType} to ${username}, too close.`, { playerName: username });
        }
    }

    await bot.lookAt(player.position);
    // Thrown items are confirmed from this bot's inventory; receipt only from observed pickup.
    const before = inventoryItemCount(bot, itemType);
    let received = 0;
    const onCollect = (collector, collected) => {
        if (collector?.username !== username) return;
        const item = collected?.getDroppedItem?.();
        if (item?.name === itemType) received += item.count;
    };
    bot.on('playerCollect', onCollect);
    try {
        if (!await discard(bot, itemType, num)) return false;
        const tossed = Math.max(0, before - inventoryItemCount(bot, itemType));
        if (handoff) {
            // The receiving bot reports its own inventory increase.
            bot.itemHandoff.send(username, { type: 'done', id: handoff.id, quantity: tossed });
            handoff.doneSent = true;
            const receipt = await bot.itemHandoff.waitFor(bot, username, signal => signal.type === 'received' && signal.id === handoff.id, 10000);
            received = receipt?.quantity ?? 0;
        }
        const start = Date.now();
        while (!handoff && received < tossed && !bot.interrupt_code && Date.now() - start <= 3000) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        const quantities = { itemName: itemType, playerName: username, unit: 'item', requestedQuantity: num,
            confirmedQuantity: tossed, remainingQuantity: Math.max(0, num - tossed), receivedQuantity: received > 0 ? received : null };
        if (received === 0) return failSkill(bot, 'receipt_unconfirmed', `Failed to give ${itemType} to ${username}, it was never received.`, quantities);
        log(bot, `${username} received ${itemType}.`);
        reportSkillOutcome(tossed >= num ? { ok: true, status: 'complete', ...quantities }
            : { ok: false, status: 'partial', code: 'insufficient_items', reason: `Gave only ${tossed} of ${num} ${itemType}.`, ...quantities });
        return true;
    } finally {
        bot.removeListener('playerCollect', onCollect);
    }
}

export async function receiveFromPlayer(bot, itemType, username, num=1, timeoutMs=30000) {
    /**
     * Receive items another player or bot gives with skills.giveToPlayer.
     * With another bot, both sides negotiate timing: whichever call starts first waits for the other.
     * Collects dropped items of the given type and confirms by inventory increase.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemType, the name of the item expected.
     * @param {string} username, the giver.
     * @param {number} num, the number of items expected. Defaults to 1.
     * @param {number} timeoutMs, how long to wait for the giver and the items.
     * @returns {Promise<boolean>} true if all requested items arrived, false otherwise.
     * @example
     * await skills.receiveFromPlayer(bot, "oak_log", "player1", 4);
     **/
    if (bot.username === username) {
        return failSkill(bot, 'invalid_target', `You cannot receive items from yourself.`, { playerName: username });
    }
    const giver = bot.players?.[username]?.entity;
    if (!giver) {
        return failSkill(bot, 'target_not_found', `Could not find ${username}.`, { playerName: username });
    }
    const before = inventoryItemCount(bot, itemType);
    const gained = () => Math.max(0, inventoryItemCount(bot, itemType) - before);
    const quantities = () => ({ itemName: itemType, playerName: username, unit: 'item', requestedQuantity: num,
        confirmedQuantity: gained(), remainingQuantity: Math.max(0, num - gained()) });
    const deadline = Date.now() + timeoutMs;
    let handoffId = null;
    let ending = null;
    if (bot.itemHandoff?.isPeer(username)) {
        handoffId = randomUUID();
        const ready = { type: 'ready', id: handoffId, itemName: itemType, quantity: num };
        const giving = await bot.itemHandoff.waitFor(bot, username, signal => signal.type === 'giving' && signal.id === handoffId,
            timeoutMs, { onTick: () => bot.itemHandoff.send(username, ready) });
        if (!giving) return failSkill(bot, 'giver_not_ready', `${username} did not start giveToPlayer for ${itemType} within ${timeoutMs}ms.`, quantities());
        // done carries the thrown count; cancel means the giver stopped before throwing.
        void bot.itemHandoff.waitFor(bot, username, signal => (signal.type === 'done' || signal.type === 'cancel') && signal.id === handoffId,
            Math.max(1, deadline - Date.now())).then(signal => { ending = signal ?? { type: 'timeout' }; });
    }
    const isWanted = entity => entity.name === 'item' && entity.getDroppedItem?.()?.name === itemType
        && bot.entity.position.distanceTo(entity.position) < 12;
    await bot.lookAt(giver.position.offset(0, giver.height ?? 1.6, 0));
    let doneAt = null;
    while (gained() < num && !bot.interrupt_code && Date.now() <= deadline) {
        if (ending?.type === 'cancel' || ending?.type === 'timeout') break;
        if (ending?.type === 'done') {
            doneAt ??= Date.now();
            // Stop once everything thrown arrived, or after a short pickup window.
            if (gained() >= ending.quantity || Date.now() - doneAt > 5000) break;
        }
        const drop = bot.nearestEntity(isWanted);
        if (drop && bot.entity.position.distanceTo(drop.position) > 1.5) {
            const movements = routeMovements(bot);
            movements.canDig = false;
            await goToGoal(bot, new pf.goals.GoalFollow(drop, 0.5), movements);
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    const received = gained();
    if (handoffId) bot.itemHandoff.send(username, { type: 'received', id: handoffId, quantity: received });
    if (received === 0) {
        if (ending?.type === 'cancel') return failSkill(bot, 'giver_cancelled', `${username} stopped giving ${itemType} before throwing it.`, quantities());
        return failSkill(bot, 'receipt_unconfirmed', `Nothing was received from ${username}.`, quantities());
    }
    reportSkillOutcome(received >= num ? { ok: true, status: 'complete', ...quantities() }
        : { ok: false, status: 'partial', code: 'insufficient_items', reason: `Received only ${received} of ${num} ${itemType}.`, ...quantities() });
    log(bot, `Received ${received} ${itemType} from ${username}.`);
    return received >= num;
}

// Water-filled cells as the physics engine sees them (water, water plants, waterlogged).
export function isWaterFilled(block) {
    return pf.Movements.isWaterFilled(block);
}

// The block at eye height decides breathing; the feet+1 cell can be water while
// the eyes of a player floating at the surface are in the air.
export function eyeLevelBlock(bot) {
    const eyeHeight = Number.isFinite(bot.entity?.eyeHeight) ? bot.entity.eyeHeight : 1.62;
    return bot.blockAt(bot.entity.position.offset(0, eyeHeight, 0));
}

function navigationGoalPosition(bot, movements = bot.pathfinder.movements) {
    const position = bot.entity.position;
    const node = position.floored();
    const block = bot.blockAt(node);
    // Match getPathFromTo's start-node offset when standing on a partial block.
    if (bot.entity.onGround && position.y - node.y > 0.001 && block
        && !movements.emptyBlocks.has(block.type)) node.y++;
    return node;
}

const navigationHazardMonitors = new WeakMap();
const navigationOwners = new WeakSet();
const navigationGenerations = new WeakMap();
const surfaceSwimmers = new WeakMap();

function intentionalSubmersion(bot) {
    return !bot.pathfinder.goal?.observedEscape && (bot.pathfinder.goal || navigationOwners.has(bot))
        && bot.pathfinder.movements?.allowSubmerged === true;
}

// Installed after pathfinder so its input is applied after the pathfinder's tick.
export function initSurfaceSwimming(bot) {
    if (surfaceSwimmers.has(bot)) return;
    const state = { holding: false, oxygen: null };
    surfaceSwimmers.set(bot, state);
    bot.on?.('physicsTick', () => {
        const oxygen = bot.oxygenLevel;
        if (Number.isFinite(oxygen) && oxygen >= 0)
            state.oxygen = Math.max(state.oxygen ?? oxygen, oxygen);
        const intentionalDive = intentionalSubmersion(bot);
        if (intentionalDive && state.holding) bot.setControlState('jump', false);
        state.holding = !intentionalDive && (bot.entity?.isInWater === true
            || isWaterFilled(bot.blockAt(bot.entity.position)));
        if (state.holding) bot.setControlState('jump', true);
    });
}

export function surfaceSwimmingHeld(bot) {
    return surfaceSwimmers.get(bot)?.holding === true;
}

export function waterNeedsRecovery(bot) {
    if (intentionalSubmersion(bot)) return false;
    const oxygen = bot.oxygenLevel;
    if (!Number.isFinite(oxygen) || oxygen < 0) return true;
    const peak = surfaceSwimmers.get(bot)?.oxygen ?? oxygen;
    return peak - oxygen >= NAVIGATION_DROWNING_OXYGEN_DROP
        || waterColumn(bot, bot.entity.position.floored()).blocked;
}

function watchNavigationHazard(bot, onHazard, { requireGoal = false } = {}) {
    let monitor = navigationHazardMonitors.get(bot);
    if (!monitor) {
        monitor = { watch: null };
        navigationHazardMonitors.set(bot, monitor);
        monitor.tick = () => {
            const watch = monitor.watch;
            if (!watch || bot.pathfinder.goal?.observedEscape || isActionCancelled(bot, watch.owner)
                || (watch.requireGoal && !bot.pathfinder.goal)) return;
            const kind = observedHazard(bot);
            if (!kind || kind === 'water' && bot.pathfinder.movements?.allowSubmerged) {
                watch.oxygen = null;
                return;
            }
            const oxygen = bot.oxygenLevel;
            const oxygenAtSubmersion = watch.oxygen;
            if (kind === 'water') {
                // Mineflayer can report -1 until the first server air update.
                if (!Number.isFinite(oxygen) || oxygen < 0) return;
                watch.oxygen = Math.max(watch.oxygen ?? oxygen, oxygen);
                if (watch.oxygen - oxygen < NAVIGATION_DROWNING_OXYGEN_DROP) return;
            }
            watch.oxygen = null;
            const evidence = hazardEvidence(bot, kind);
            const eye = eyeLevelBlock(bot);
            const above = eye && bot.blockAt(eye.position.offset(0, 1, 0));
            const error = Object.assign(new Error(`Navigation was interrupted by ${kind}.`), {
                name: 'NavigationHazardError',
                navigation: {
                    code: 'unsafe_state', phase: 'movement',
                    hazard: { ...evidence, oxygenAtSubmersion, aboveEyeBlock: above?.name ?? null },
                    position: evidence.position,
                    observedAt: new Date().toISOString(),
                },
            });
            watch.onHazard(error);
        };
    }
    const previous = monitor.watch;
    const watch = { onHazard, requireGoal, owner: operationContext() ?? getActionContext(bot), oxygen: null };
    if (!previous) bot.prependListener?.('physicsTick', monitor.tick);
    monitor.watch = watch;
    return () => {
        if (monitor.watch !== watch) return;
        monitor.watch = previous;
        if (!previous) bot.removeListener?.('physicsTick', monitor.tick);
    };
}

export function ownsNavigationHazardRecovery(bot) {
    return navigationOwners.has(bot) || !!bot.pathfinder.goal?.observedEscape;
}

function navigationRecovery(bot) {
    const owner = operationContext() ?? getActionContext(bot);
    const generation = (navigationGenerations.get(bot) ?? 0) + 1;
    navigationGenerations.set(bot, generation);
    const progress = new NavigationProgress();
    // Scaffold cells the server has not confirmed, shared by every segment of this navigation.
    const unconfirmed = new Map();
    let pending = null;
    const invalidate = () => {
        if (navigationGenerations.get(bot) !== generation) return;
        navigationGenerations.set(bot, generation + 1);
    };
    const active = () => {
        if (isActionCancelled(bot, owner)) invalidate();
        if (navigationGenerations.get(bot) !== generation)
            throw Object.assign(new Error('Navigation cancelled.'), { name: 'ReachCancelledError' });
    };
    // Death, a user stop, a new instruction and a mode takeover all reach here as the action's abort.
    owner?.signal?.addEventListener('abort', invalidate, { once: true });
    return {
        active,
        progress,
        // A scaffold the server did not confirm is retried once by searching again; the same cell
        // unconfirmed twice ends the navigation.
        retryUnconfirmedScaffold(error) {
            const key = reachPositionBlockKey(error.position);
            if (unconfirmed.has(key)) throw navigationFailure('no_progress', `Scaffold at ${key} remains unconfirmed.`);
            unconfirmed.set(key, error.position);
        },
        blockedByUnconfirmedScaffold() {
            return hasUnconfirmedNavigationCell(bot, unconfirmed);
        },
        async run(goal, movements, hazard = null, restore = async () => {}) {
            active();
            if (pending) return pending;
            pending = (async () => {
                let recovered;
                try {
                    recovered = hazard ? await recoverInterruptedNavigation(bot, goal, movements, hazard)
                        : await escapeHazard(bot, movements, goal);
                } catch (error) {
                    active();
                    throw error;
                }
                if (hazard || recovered) progress.note('hazard_recovered');
                active();
                try { await restore(); }
                catch (error) { active(); throw error; }
                active();
            })();
            try { return await pending; }
            finally { pending = null; }
        },
        close() {
            invalidate();
            owner?.signal?.removeEventListener('abort', invalidate);
        },
    };
}

function watchDynamicNavigation(bot, movements, recovery, suspend = () => {}, restore = () => {}) {
    const owner = operationContext() ?? getActionContext(bot);
    let ownedGoal;
    let interrupted;
    let editError;
    const stop = () => {
        if (bot.pathfinder.goal === ownedGoal) bot.pathfinder.setGoal(null);
    };
    const setGoal = goal => {
        recovery.active();
        ownedGoal = goal;
        bot.pathfinder.setMovements(movements);
        bot.pathfinder.setGoal(goal, true);
    };
    const unwatch = watchNavigationHazard(bot, hazard => {
        if (bot.pathfinder.goal !== ownedGoal) return;
        interrupted = hazard;
        stop();
        suspend();
    }, { requireGoal: true });
    const onEditError = error => {
        if (bot.pathfinder.goal !== ownedGoal) return;
        editError = error;
        stop();
    };
    const onPath = result => {
        if (bot.pathfinder.goal !== ownedGoal || !recovery.blockedByUnconfirmedScaffold() || result.status !== 'noPath') return;
        editError = navigationFailure('no_progress', 'The route cannot proceed around an unconfirmed scaffold.');
        stop();
    };
    bot.on?.('path_edit_error', onEditError);
    bot.on?.('path_update', onPath);
    owner?.signal?.addEventListener('abort', stop, { once: true });
    return {
        setGoal,
        progress: recovery.progress,
        recover: (goal, hazard = null) => recovery.run(goal, movements, hazard),
        async resume() {
            recovery.active();
            if (editError) {
                const error = editError;
                editError = null;
                if (!isNavigationScaffoldUnconfirmed(error)) throw error;
                recovery.retryUnconfirmedScaffold(error);
                setGoal(ownedGoal);
                return true;
            }
            if (!interrupted && bot.pathfinder.goal === ownedGoal && ownedGoal && !movements.allowSubmerged) {
                await observeSubmersion(bot, () => interrupted || bot.pathfinder.goal !== ownedGoal || isActionCancelled(bot, owner));
            }
            if (!interrupted) return false;
            await recovery.run(ownedGoal, movements, interrupted, restore);
            if (ownedGoal.isValid?.() !== false) setGoal(ownedGoal);
            interrupted = null;
            return true;
        },
        close() {
            stop();
            unwatch();
            bot.removeListener?.('path_edit_error', onEditError);
            bot.removeListener?.('path_update', onPath);
            owner?.signal?.removeEventListener('abort', stop);
        },
    };
}

// A route can exhaust its search just after entering water, before the
// server's next air update. Leave the physics watcher time to observe it.
async function observeSubmersion(bot, done) {
    const deadline = Date.now() + 1800;
    while (!done() && Date.now() < deadline && isWaterFilled(eyeLevelBlock(bot))) {
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}

async function recoverInterruptedNavigation(bot, goal, movements, hazard) {
    const owner = operationContext() ?? getActionContext(bot);
    if (isActionCancelled(bot, owner)) throw Object.assign(new Error('Navigation was cancelled before hazard recovery.'), { name: 'ReachCancelledError' });
    recordNavigationDiagnostic(bot, 'navigation_hazard_detected', hazard.navigation);
    try {
        return await escapeHazard(bot, movements, goal);
    } catch (error) {
        if (error.name === 'ReachCancelledError' || isActionCancelled(bot, owner)) throw error;
        error.navigation = { ...hazard.navigation, ...error.navigation, hazard: hazard.navigation.hazard };
        throw error;
    }
}

export async function goToGoal(bot, goal, movementOverride = null, options = {}) {
    return navigate(bot, goal, { movementOverride, positionRoute: options?.positionRoute ?? null,
        maxDurationMs: options?.maxDurationMs ?? null });
}

function navigationFailure(code, reason, detail = {}) {
    return Object.assign(new Error(reason), { navigation: { phase: 'movement', ...detail, code } });
}

function hasUnconfirmedNavigationCell(bot, attempts) {
    return [...attempts.values()].some(position => bot.pathfinder.navigationUnconfirmedAt?.(position));
}

async function navigate(bot, goal, { movementOverride = null, positionRoute = null, continuous = null,
    maxDurationMs = null } = {}) {
    if (navigationOwners.has(bot)) throw navigationFailure('runtime_error', 'Another navigation already owns this pathfinder.');
    navigationOwners.add(bot);
    const recovery = navigationRecovery(bot);
    try {
        const run = async () => {
            if (!continuous) return runStaticNavigation(bot, goal, movementOverride, positionRoute, recovery, maxDurationMs);
            return trackNavigationSegment(bot, async () => {
                const watch = watchDynamicNavigation(bot, movementOverride, recovery, continuous.suspend, continuous.restore);
                try { return await continuous.run(watch); }
                finally { watch.close(); }
            });
        };
        if (navigationPolicy()) return await run();
        const movements = continuous ? movementOverride : routeMovements(bot, movementOverride, positionRoute?.policy);
        const scaffoldBlocks = (movements.scafoldingBlocks ?? []).map(id => bot.registry?.items?.[id]?.name).filter(Boolean);
        return await runWithNavigationPolicy(bot, { allowDig: movements.canDig === true,
            scaffold: scaffoldBlocks.length ? 'leave' : 'forbid', scaffoldBlocks }, run);
    } finally {
        recovery.close();
        navigationOwners.delete(bot);
    }
}

async function runStaticNavigation(bot, goal, movementOverride, positionRoute, recovery, maxDurationMs = null) {
    const owner = operationContext() ?? getActionContext(bot);
    const startedAt = Date.now();
    const { progress } = recovery;
    // There is no overall time limit: the navigation continues while the goal keeps coming closer,
    // or while it follows a complete route to the goal (which may first lead away from it). Walking
    // and edits along an unfinished route are not goal progress.
    const goalProgressMs = Number.isFinite(settings.navigation_goal_progress_timeout_ms) && settings.navigation_goal_progress_timeout_ms > 0
        ? settings.navigation_goal_progress_timeout_ms : DEFAULT_NAVIGATION_GOAL_PROGRESS_TIMEOUT_MS;
    const goalProgress = progress.deadline('goal_progress', goalProgressMs, ['goal_closer', 'goal_route_node']);
    const callerBudget = Number.isFinite(maxDurationMs) && maxDurationMs > 0 ? progress.deadline('caller_budget', maxDurationMs) : null;
    const digMark = routeDigMark(bot);
    const active = () => {
        recovery.active();
        // The route's own movements: the pathfinder's are installed only once a segment starts.
        progress.closer('goal_closer', goal.heuristic(navigationGoalPosition(bot, movements)), 0.5);
        if (goalProgress.expired()) {
            throw navigationFailure('no_progress', `The goal came no closer for ${goalProgressMs / 1000} s.`,
                { deadline: 'goal_progress', goalProgressMs, bestGoalDistance: progress.bestOf('goal_closer') });
        }
        if (callerBudget?.expired()) {
            throw navigationFailure('search_limit', `Navigation exceeded its ${maxDurationMs / 1000}-second budget.`,
                { deadline: 'caller_budget', bestGoalDistance: progress.bestOf('goal_closer') });
        }
    };
    const previousMovements = bot.pathfinder.movements;
    const explicit = movementOverride && typeof movementOverride === 'object';
    const routeMovementsFor = policy => {
        const built = routeMovements(bot, movementOverride, policy);
        // An interaction target is something to reach, not to dig through.
        if (positionRoute?.interaction) {
            const targetBlock = positionRoute.target.floored();
            built.exclusionAreasBreak.push(block => block.position.equals(targetBlock) ? Infinity : 0);
        }
        return built;
    };
    let movements = routeMovementsFor(positionRoute?.policy);
    const ownedMovements = new Set([movements]);
    const attempts = new Map();
    let hazardRepeats = 0;
    const recover = async hazard => {
        const kind = observedHazard(bot);
        const before = kind && hazardEvidence(bot, kind);
        // Time spent escaping a hazard is not counted against goal progress;
        // repeated hazards without getting closer end the navigation below.
        const recoveryStartedAt = Date.now();
        try { await recovery.run(goal, movements, hazard); }
        finally { goalProgress.pause(Date.now() - recoveryStartedAt); }
        active();
        if (positionRoute && kind === 'water') {
            // An interaction target is reached from beside it, so its own water does not decide the egress.
            if (!positionRoute.interaction && isWaterFilled(bot.blockAt(positionRoute.target.floored()))) {
                throw navigationFailure('unsafe_state', 'Hazard egress reached air; the requested feet block is still under water.',
                    { hazard: before, currentHazard: hazardEvidence(bot, kind) });
            }
            movements = routeMovementsFor({ ...positionRoute.policy, safeWater: true, surfaceSwimming: true });
            ownedMovements.add(movements);
        }
    };
    try {
        await awaitNavigationLanding(bot);
        active();
        await recover();
        for (let segment = 0; ; segment++) {
            active();
            let checkpoint = goal;
            if (positionRoute) {
                if (positionRoute.arrived()) return true;
                bot.pathfinder.setMovements(movements);
                // A block target in a cell the route may not open has no route: without this, a search that
                // includes digs from the start tunneled until the budget toward feet inside protected sand
                // (mindcraft-qa night ec65a464, 2026-12-05: 37 digs in 180 s).
                const targetBlocker = positionRoute.blockTarget && reachPositionTargetBlocker(bot, positionRoute.target, movements);
                if (targetBlocker?.code === 'target_obstructed') {
                    throw navigationFailure('target_obstructed', `The target block's feet or head (${targetBlocker.feet}/${targetBlocker.head}) is solid and this route may not break it.`,
                        { phase: 'target', segment, targetBlocker });
                }
                const path = reachPositionPath(bot, movements, goal, { searchRadius: pathSearchCostCap(movements, REACH_POSITION_SEARCH_RADIUS) });
                // Use walking checkpoints to load more terrain. The executing search owns route edits.
                const firstEdit = path.path?.findIndex(node => node.toBreak?.length || node.toPlace?.length) ?? -1;
                const end = (firstEdit < 0 ? path.path : path.path.slice(0, firstEdit))?.at(-1);
                const start = bot.entity.position.floored();
                const search = { phase: 'search', segment, status: path.status, start,
                    endpoint: end && { x: end.x, y: end.y, z: end.z }, pathNodeCount: path.path?.length ?? 0,
                    searchMs: path.time ?? null, visitedNodes: path.visitedNodes ?? null };
                positionRoute.onSearch(search);
                log(bot, `[reachPosition-route] ${JSON.stringify({ ...search, searchStatus: path.status })}`);
                // For a loaded target, search toward the actual goal so the executing search can
                // compare the whole detour with digging from the start (movement bench stone-wall-detour).
                const budgetOut = ['partial', 'timeout'].includes(path.status);
                const moves = !!end && start.distanceTo(end) >= 0.5;
                if (path.status !== 'success' && !moves) {
                    if (reachPositionHasUnknownNeighbor(bot, bot.entity.position)) {
                        const loaded = await waitForReachPositionChunk(bot, owner, REACH_POSITION_CHUNK_WAIT_MS);
                        active();
                        if (loaded) continue;
                    }
                    const targetBlocker = positionRoute.interaction ? null : reachPositionTargetBlocker(bot, positionRoute.target, movements);
                    const unconfirmedBlocks = recovery.blockedByUnconfirmedScaffold();
                    if (!budgetOut || targetBlocker || unconfirmedBlocks) {
                        // An exhausted search proves no route only when no cost cap cut it short.
                        const code = unconfirmedBlocks ? 'no_progress' : targetBlocker?.code ??
                            (path.costCapped ? 'search_limit' : 'route_not_found');
                        throw navigationFailure(code, `Path search ended ${path.status} without a safe next segment.`,
                            { ...search, phase: targetBlocker ? 'target' : 'search', targetBlocker });
                    }
                } else if (path.status === 'noPath' || budgetOut && !positionRoute.interaction
                    && reachPositionTargetBlocker(bot, positionRoute.target, movements)?.code === 'target_unloaded') {
                    // The loaded terrain holds no route, or no search completes before the target's terrain
                    // loads: walk toward the closest node, where more may load.
                    const node = typeof end.hash === 'string' ? end.hash.split(',').map(Number) : [];
                    if (node.length !== 3 || !node.every(Number.isSafeInteger)) {
                        throw navigationFailure('runtime_error', 'Pathfinder checkpoint is missing its original A* coordinates.', search);
                    }
                    const key = `${start.x},${start.y},${start.z}>${end.hash}`;
                    const count = (attempts.get(key) ?? 0) + 1;
                    attempts.set(key, count);
                    if (count >= REACH_POSITION_NO_PROGRESS_LIMIT) throw navigationFailure('no_progress', 'The same route segment made no progress.', search);
                    checkpoint = new pf.goals.GoalBlock(...node);
                }
            }
            try {
                await runNavigationSegment(bot, checkpoint, movements, { explicit, active, progress, towardGoal: checkpoint === goal });
            } catch (error) {
                active();
                if (error.name === 'NavigationHazardError') {
                    // A route into a submerged target re-enters the hazard after every egress; without
                    // getting closer this looped until the old 180 s budget (mindcraft-qa, 46 interruptions).
                    if (progress.closer('hazard_goal', goal.heuristic(navigationGoalPosition(bot)), 1, { first: true })) hazardRepeats = 0;
                    else if (++hazardRepeats >= REACH_POSITION_NO_PROGRESS_LIMIT) {
                        throw navigationFailure('no_progress', `The route kept entering ${error.navigation?.hazard?.kind ?? 'a hazard'} without getting closer to the goal.`,
                            { ...error.navigation, hazardInterruptions: hazardRepeats + 1 });
                    }
                    await recover(error);
                    continue;
                }
                if (isNavigationScaffoldUnconfirmed(error)) {
                    recovery.retryUnconfirmedScaffold(error);
                    continue;
                }
                if (recovery.blockedByUnconfirmedScaffold() && error.navigation?.code === 'route_not_found') {
                    throw navigationFailure('no_progress', 'The route cannot proceed around an unconfirmed scaffold.', error.navigation);
                }
                throw error;
            }
            active();
            if (checkpoint === goal) return true;
        }
    } catch (error) {
        if (positionRoute && ['search', 'target'].includes(error.navigation?.phase)) {
            const editPolicy = navigationPolicy();
            const allowed = editPolicy
                ? (editPolicy.scaffold === 'forbid' ? [] : [...editPolicy.scaffoldBlocks])
                : positionRoute.policy.allowScaffold ? [...positionRoute.policy.scaffoldBlocks] : [];
            const inInventory = bot.inventory.items().filter(item => allowed.includes(item.name))
                .reduce((total, item) => total + item.count, 0);
            error.navigation.scaffold = { allowed, inInventory };
            if (allowed.length > 0 && inInventory === 0 && error.navigation.code !== 'target_obstructed') {
                error.message += `\nNo scaffold blocks (${allowed.join('/')}) are in inventory, so the search could not pillar or bridge; collect some first, for example with collectBlock({blockType:"dirt"}).`;
            }
        }
        // Bare-hand stone takes 7.5 s per block; without naming it, a stalled tunnel read as a
        // search problem and the same move was repeated (mindcraft-qa, 2026-11-28: 6 budget stalls in one run).
        if (['search_limit', 'no_progress'].includes(error?.navigation?.code)) {
            error.message += routeDigNote(routeDigSummary(bot, digMark), Date.now() - startedAt);
        }
        throw error;
    } finally {
        if (positionRoute && ownedMovements.has(bot.pathfinder.movements) && previousMovements) {
            bot.pathfinder.setMovements(previousMovements);
        }
    }
}

// The navigation layer is the only writer of the pathfinder's goal, movements and search time.
// A hazard egress asks for its emergency edit policy and search time here. The caller's movements
// and search time come back only after `confirm` has judged the egress, because installing
// movements clears the held swim input that the judgement reads.
async function runNavigationSegment(bot, goal, final_movements, { explicit = true, active = null, emergency = null,
    progress = new NavigationProgress(), towardGoal = false } = {}) {
    if (emergency) {
        const previousMovements = bot.pathfinder.movements;
        const previousTimeout = bot.pathfinder.thinkTimeout;
        bot.pathfinder.thinkTimeout = emergency.thinkTimeoutMs;
        try {
            await withEmergencyNavigation(bot, emergency.policy,
                () => runNavigationSegment(bot, goal, final_movements, { explicit, active, progress }));
            return emergency.confirm();
        } finally {
            bot.pathfinder.thinkTimeout = previousTimeout;
            if (bot.pathfinder.movements === final_movements && previousMovements) bot.pathfinder.setMovements(previousMovements);
        }
    }
    const callerRestrictedMovement = !!explicit;
    const nativeNoEditNavigation = operationContext()?.nativeNavigationNoEdits === true && !nativeNavigationEditScopeActive();
    const navigationRouteId = `nav:${randomUUID()}`;
    const navigationStartedAt = new Date().toISOString();
    recordNavigationDiagnostic(bot, 'navigation_route_started', { routeId: navigationRouteId,
        goalType: goal?.constructor?.name ?? 'unknown', movementPolicy: {
            callerRestricted: callerRestrictedMovement, nativeNoEdit: nativeNoEditNavigation,
            digCost: final_movements.digCost ?? null, placeCost: final_movements.placeCost ?? null,
        }, startedAt: navigationStartedAt });

    const doorCheckInterval = callerRestrictedMovement || nativeNoEditNavigation ? null : startDoorInterval(bot);

    bot.pathfinder.setMovements(final_movements);
    const owner = operationContext();
    const cancellation = owner?.cancellation;
    // Bot event listeners run outside the owned async context, so route records carry the scope captured here.
    const call = operationCallContext();
    const record = (type, detail) => {
        const event = { taskId: owner?.taskId ?? null, actionId: owner?.actionId ?? null,
            callId: call?.id ?? null, parentCallId: call?.parentCallId ?? null, ...detail };
        if (owner?.taskRecord) return owner.taskRecord(type, event);
        return bot._mindcraftDiagnosticRecord?.(type, event);
    };
    // stop() waits for the next path node. A bot stuck before that node must
    // cancel the owned goal instead, which also settles the real goto promise.
    let navigationObserver;
    const stopOwnedNavigation = () => {
        navigationObserver?.snapshot('stop_requested');
        if (bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null);
    };
    const previousActionPhase = cancellation?.phase ?? 'running';
    const navigationStallTimeoutMs = Number.isFinite(settings.navigation_stall_timeout_ms) && settings.navigation_stall_timeout_ms > 0
        ? settings.navigation_stall_timeout_ms : DEFAULT_NAVIGATION_STALL_TIMEOUT_MS;
    const configuredNavigationCheckIntervalMs = Number.isFinite(settings.navigation_check_interval_ms) && settings.navigation_check_interval_ms > 0
        ? settings.navigation_check_interval_ms : DEFAULT_NAVIGATION_CHECK_INTERVAL_MS;
    const navigationCheckIntervalMs = configuredNavigationCheckIntervalMs;
    const navigationWait = beginOwnedWait({
        phase: 'navigation', reason: 'goal-or-new-route-segment',
        startedAt: new Date().toISOString(), timeoutMs: navigationStallTimeoutMs,
        progressCount: 0,
    });
    let timeoutHandle;
    // This segment's progress kinds in the navigation's record: the segment goal getting
    // closer, a route node reached for the first time, and a first edit at a cell.
    const segmentGoal = `${navigationRouteId}:goal`;
    const segmentNode = `${navigationRouteId}:node`;
    const segmentEdit = `${navigationRouteId}:edit`;
    progress.note(`${navigationRouteId}:start`);
    const stall = progress.deadline('stall', navigationStallTimeoutMs,
        [`${navigationRouteId}:start`, segmentGoal, segmentNode, segmentEdit]);
    let stallError = null;
    // A deadline of the whole navigation (goal progress, the caller's budget) or its cancellation.
    let activeError = null;
    // Set when the eyes stay under water while the air supply falls.
    let hazardStop = null;
    let stopWatchingHazard = () => {};
    let navigationError = false;
    let clearOwnedGoalOnFailure = false;
    let lastPathUpdate = null;
    let lastPathRecordAt = 0;
    let lastRecordedStatus = null;
    // A route edit renews the stall clock only at a block not edited before in
    // this call; pathfinder can place and dig the same block indefinitely.
    // Set by a repeated edit: pending edits stop pausing the stall clock until real progress.
    let repeatedEditSinceProgress = false;
    const firstEditAt = (kind, position) => {
        if (!position || ![position.x, position.y, position.z].every(Number.isFinite)) return false;
        const key = `${kind}:${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;
        if (progress.firstVisit(segmentEdit, key)) return true;
        repeatedEditSinceProgress = true;
        return false;
    };
    let activeRouteNodes = [];
    // The pathfinder shifts this array in place as nodes are reached.
    let livePath = [];
    // Early replan: once per stall episode, re-armed by real progress.
    let segment = null;
    let earlyReplanArmed = true;
    let earlyReplans = 0;
    const positionKey = point => `${point.x},${point.y},${point.z}`;
    const onPathUpdate = result => {
        livePath = Array.isArray(result?.path) ? result.path : [];
        lastPathUpdate = result && typeof result === 'object' ? {
            status: result.status ?? null,
            visitedNodes: result.visitedNodes ?? null,
            searchMs: result.time ?? null,
            endpoint: Array.isArray(result.path) && result.path.length ? (() => {
                const node = result.path.at(-1);
                return [node?.x, node?.y, node?.z].every(Number.isFinite)
                    ? { x: node.x, y: node.y, z: node.z } : null;
            })() : null,
            pathNodeCount: Array.isArray(result.path) ? result.path.length : null,
            generation: result.generation ?? null, withheldNodes: result.withheldNodes ?? 0,
        } : { status: null, endpoint: null, pathNodeCount: null };
        activeRouteNodes = Array.isArray(result?.path)
            ? result.path.filter(node => [node?.x, node?.y, node?.z].every(Number.isFinite))
                .map(node => ({ x: node.x, y: node.y, z: node.z }))
            : [];
        const now = Date.now();
        if (now - lastPathRecordAt >= 250 || lastPathUpdate.status !== lastRecordedStatus) {
            lastPathRecordAt = now;
            lastRecordedStatus = lastPathUpdate.status;
            record('navigation_path_update', { routeId: navigationRouteId,
                status: lastPathUpdate.status, generation: lastPathUpdate.generation, endpoint: lastPathUpdate.endpoint,
                visitedNodes: lastPathUpdate.visitedNodes, searchMs: lastPathUpdate.searchMs,
                pathNodeCount: activeRouteNodes.length, withheldNodes: lastPathUpdate.withheldNodes,
                routeNodes: activeRouteNodes.slice(0, 32), omittedNodeCount: Math.max(0, activeRouteNodes.length - 32) });
        }
    };
    const onPathReset = reason => {
        record('navigation_path_reset', { routeId: navigationRouteId,
            reason: reason ?? 'unknown', previousNodeCount: activeRouteNodes.length });
        activeRouteNodes = [];
        livePath = [];
    };
    const onSearchStarted = ({ generation, reason, start }) => record('navigation_search_started',
        { routeId: navigationRouteId, generation, reason, start });
    const onSearchDiscarded = ({ generation, reason, status }) => record('navigation_search_discarded',
        { routeId: navigationRouteId, generation, reason, status });
    // A segment starts when the next node changes (or after work ends) and is
    // predicted from the current state. Overrunning prediction plus grace
    // replans the same goal once; it never fails navigation by itself.
    const onPredictionTick = () => {
        const next = livePath[0];
        const key = next && [next.x, next.y, next.z].every(Number.isFinite) ? positionKey(next) : null;
        const working = bot.pathfinder.isMining?.() || bot.pathfinder.isBuilding?.()
            || (bot.miningSync?.activeDeadline() ?? -Infinity) >= Date.now();
        if (segment && (segment.key !== key || working)) segment = null;
        if (!key || working || next.toBreak?.length || next.toPlace?.length) return;
        if (!segment) {
            const expectedMs = bot.navigationPrediction.segmentMs(next);
            segment = { key, startedAt: Date.now(), expectedMs,
                graceMs: expectedMs == null ? null : Math.max(250, expectedMs * 0.5) };
            return;
        }
        if (segment.expectedMs == null || !earlyReplanArmed || bot.pathfinder.goal !== goal) return;
        const overdueMs = Date.now() - segment.startedAt - segment.expectedMs;
        if (overdueMs <= segment.graceMs) return;
        earlyReplanArmed = false;
        earlyReplans++;
        recordNavigationDiagnostic(bot, 'navigation_segment_late', { routeId: navigationRouteId, next: { x: next.x, y: next.y, z: next.z },
            expectedMs: segment.expectedMs, graceMs: segment.graceMs, overdueMs,
            position: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z } });
        bot.pathfinder.setGoal(goal);
    };
    const routeSegmentAdvanced = () => {
        const position = bot.entity.position;
        for (const node of activeRouteNodes) {
            if (Math.abs(position.x - node.x) > 0.5 || Math.abs(position.z - node.z) > 0.5 || Math.abs(position.y - node.y) >= 1) continue;
            if (!progress.firstVisit(segmentNode, positionKey(node))) continue;
            progress.note(segmentNode);
            // A node of a complete route to the navigation's own goal is goal progress even
            // where the route first leads away from the goal.
            if (towardGoal && lastPathUpdate?.status === 'success') progress.note('goal_route_node');
            markOwnedWaitProgress(navigationWait);
            return true;
        }
        return false;
    };
    const navigationWaitStartedAt = new Date().toISOString();
    const stalled = () => !!stallError || activeError?.navigation?.deadline === 'goal_progress';
    let removeDigListener = () => {};
    let escapeReached = false;
    const onEscapeTick = () => {
        if (bot.pathfinder.goal !== goal || !goal.observedEscape?.()) return;
        escapeReached = true;
        const swimming = bot.getControlState?.('jump') === true
            && (bot.entity.isInWater || isWaterFilled(bot.blockAt(bot.entity.position)));
        stopOwnedNavigation();
        if (swimming) bot.setControlState('jump', true);
    };
    try {
        progress.closer(segmentGoal, goal.heuristic(navigationGoalPosition(bot)), 0.5);
        progress.firstVisit(segmentNode, positionKey(bot.entity.position.floored()));
        let lastStallTickAt = Date.now();
        bot.on?.('path_update', onPathUpdate);
        bot.on?.('path_reset', onPathReset);
        bot.on?.('path_search_started', onSearchStarted);
        bot.on?.('path_search_discarded', onSearchDiscarded);
        if (goal.observedEscape) bot.on?.('physicsTick', onEscapeTick);
        else if (bot.navigationPrediction) bot.on?.('physicsTick', onPredictionTick);
        // Bot event listeners run outside the owned async context; the interval
        // below reports a completed dig or server-confirmed route placement as progress.
        let digProgressPending = false;
        const editConfirmed = (kind, position) => {
            const first = firstEditAt(kind, position);
            if (first) digProgressPending = true;
            record('navigation_edit_confirmed', { routeId: navigationRouteId, kind, first,
                position: position && { x: position.x, y: position.y, z: position.z } });
        };
        navigationObserver = observeNavigation(bot, record, navigationRouteId, { onPlacementResolved: position => editConfirmed('place', position) });
        setActionPhase(cancellation, 'navigation');
        // Emergency reachPosition already owns and confirms its edits. A second
        // segment would reapply the normal policy and enqueue placement twice.
        // goto rejects with the original route edit error (pathfinder fork).
        const onDigCompleted = block => editConfirmed('dig', block?.position);
        bot.on?.('diggingCompleted', onDigCompleted);
        removeDigListener = () => bot.removeListener?.('diggingCompleted', onDigCompleted);
        if (!goal.observedEscape) stopWatchingHazard = watchNavigationHazard(bot, error => {
            hazardStop = error;
            hazardStop.navigation.lastPathUpdate = lastPathUpdate;
            navigationError = true;
            stopOwnedNavigation();
        });
        const navigation = trackNavigationSegment(bot, () => bot.pathfinder.goto(goal));
        owner?.signal.addEventListener('abort', stopOwnedNavigation, { once: true });
        if (owner?.signal.aborted) stopOwnedNavigation();
        timeoutHandle = setInterval(() => {
            try { active?.(); }
            catch (error) {
                activeError = error;
                stopOwnedNavigation();
                return;
            }
            if (owner?.signal.aborted || owner?.closed) {
                clearInterval(timeoutHandle);
                timeoutHandle = null;
                return;
            }
            const currentGoalDistance = goal.heuristic(navigationGoalPosition(bot));
            const miningDeadline = bot.miningSync?.activeDeadline();
            // Pending edits pause the stall clock instead of restarting it. Once an edit repeats a
            // cell, they stop pausing it: a place/dig loop on one cell keeps an edit pending almost
            // all the time (qa obstacle-recovery, 2026-11-21: 46 edits on two cells for 68 s).
            // A search still in progress pauses it too: its edits wait for the search to complete
            // (pathfinder fork), and the search's own think timeout bounds the wait.
            const tickAt = Date.now();
            if (!repeatedEditSinceProgress && (navigationScaffoldPlacementPending(bot)
                || miningDeadline != null && tickAt <= miningDeadline || bot.pathfinder.isSearching?.()))
                stall.pause(tickAt - lastStallTickAt, tickAt);
            lastStallTickAt = tickAt;
            if (digProgressPending) {
                digProgressPending = false;
                repeatedEditSinceProgress = false;
                progress.note(segmentEdit);
                earlyReplanArmed = true;
                markOwnedWaitProgress(navigationWait);
            }
            if (progress.closer(segmentGoal, currentGoalDistance, 0.5)) {
                repeatedEditSinceProgress = false;
                earlyReplanArmed = true;
                // Owned-wait progress is reported in the wait diagnostics.
                markOwnedWaitProgress(navigationWait);
            } else if (routeSegmentAdvanced()) {
                earlyReplanArmed = true;
            } else if (!stallError && stall.expired()) {
                stallError = new Error(`Navigation made no goal or new route-segment progress for ${navigationStallTimeoutMs}ms.`);
                stallError.name = 'NavigationStallTimeoutError';
                stallError.navigation = {
                    code: 'no_progress', phase: 'movement', lastPathUpdate,
                    position: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
                    stallTimeoutMs: navigationStallTimeoutMs, visitedRouteSegments: progress.visits(segmentNode), earlyReplans,
                    surroundings: stallSurroundings(bot),
                    observedAt: new Date().toISOString(),
                };
                stopOwnedNavigation();
            }
        }, navigationCheckIntervalMs);
        try {
            await navigation;
        } catch (caught) {
            let err = caught;
            if (err.name === 'NoPath' && !goal.observedEscape && !final_movements.allowSubmerged) {
                await observeSubmersion(bot, () => hazardStop || stallError || activeError || isActionCancelled(bot, owner));
            }
            if (!escapeReached && !stallError && !activeError && !hazardStop) {
                // Stopping the action clears the owned goal, which the goto wrapper
                // reports as GoalChanged; name the actual stop reason instead.
                if (err?.name === 'GoalChanged' && owner?.signal.aborted) {
                    err = Object.assign(new Error(`Navigation stopped because the action was stopped (${owner.signal.reason ?? 'unknown'})`),
                        { name: 'ActionStopped', cause: caught });
                }
                navigationError = true;
                clearOwnedGoalOnFailure = true;
                const navigationCode = err.name === 'Timeout' ? 'search_limit'
                    : err.name === 'NoPath' || lastPathUpdate?.status === 'noPath' ? 'route_not_found'
                        : err.name === 'NavigationStallTimeoutError' ? 'no_progress' : 'runtime_error';
                err.navigation = {
                    code: navigationCode,
                    phase: navigationCode === 'route_not_found' || navigationCode === 'search_limit' ? 'search' : 'movement',
                    lastPathUpdate,
                    position: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
                    observedAt: new Date().toISOString(),
                };
                throw err;
            }
        }
        if (hazardStop) { clearOwnedGoalOnFailure = true; throw hazardStop; }
        if (stallError || activeError) { clearOwnedGoalOnFailure = true; throw stallError ?? activeError; }
        const endNode = navigationGoalPosition(bot);
        if (typeof goal.isEnd === 'function' && !goal.isEnd(endNode)) {
            clearOwnedGoalOnFailure = true;
            const error = new Error(`Pathfinder resolved without satisfying its goal (last path status: ${lastPathUpdate?.status ?? 'unknown'}).`);
            error.name = 'NavigationArrivalUnconfirmedError';
            const navigationCode = lastPathUpdate?.status === 'noPath' ? 'route_not_found'
                : lastPathUpdate?.status === 'timeout' ? 'search_limit' : 'arrival_unconfirmed';
            error.navigation = {
                code: navigationCode,
                phase: navigationCode === 'route_not_found' || navigationCode === 'search_limit' ? 'search' : 'arrival',
                lastPathUpdate,
                position: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
                observedAt: new Date().toISOString(),
            };
            throw error;
        }
        recordNavigationArrival(bot);
        recordNavigationDiagnostic(bot, 'navigation_route_arrived', { routeId: navigationRouteId,
            elapsedMs: Date.now() - Date.parse(navigationStartedAt), visitedRouteSegments: progress.visits(segmentNode), earlyReplans,
            finalPosition: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
            lastPathUpdate });
        return true;
    } catch (err) {
        recordNavigationDiagnostic(bot, stalled() ? 'navigation_stall' : 'navigation_route_error', {
            routeId: navigationRouteId, elapsedMs: Date.now() - Date.parse(navigationStartedAt),
            deadline: stallError ? 'stall' : activeError?.navigation?.deadline ?? null,
            cancelled: owner?.signal.aborted === true, errorName: err?.name ?? 'Error',
            error: String(err?.message ?? err).slice(0, 2000), lastPathUpdate,
            visitedRouteSegments: progress.visits(segmentNode) });
        // we need to catch so we can clean up the door check interval, then rethrow the error
        throw err;
    } finally {
        stopWatchingHazard();
        owner?.signal.removeEventListener('abort', stopOwnedNavigation);
        removeDigListener();
        navigationObserver?.close();
        if (clearOwnedGoalOnFailure && bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null);
        clearInterval(doorCheckInterval);
        if (timeoutHandle) clearInterval(timeoutHandle);
        bot.removeListener?.('path_update', onPathUpdate);
        bot.removeListener?.('path_reset', onPathReset);
        bot.removeListener?.('path_search_started', onSearchStarted);
        bot.removeListener?.('path_search_discarded', onSearchDiscarded);
        bot.removeListener?.('physicsTick', onPredictionTick);
        bot.removeListener?.('physicsTick', onEscapeTick);
        setActionPhase(cancellation, previousActionPhase);
        finishOwnedWait(navigationWait, {
            phase: 'navigation', reason: 'goal-or-new-route-segment',
            startedAt: navigationWaitStartedAt, endedAt: new Date().toISOString(),
            timeoutMs: navigationStallTimeoutMs,
            outcome: stalled() ? 'stalled' : owner?.signal.aborted ? 'cancelled' : navigationError || activeError ? 'error' : 'settled',
            visitedRouteSegments: progress.visits(segmentNode),
        });
        recordNavigationDiagnostic(bot, 'navigation_route_settled', { routeId: navigationRouteId,
            outcome: stalled() ? 'stalled' : owner?.signal.aborted ? 'cancelled' : navigationError || activeError ? 'error' : 'settled',
            visitedRouteSegments: progress.visits(segmentNode), lastPathUpdate });
    }
}

let _doorInterval = null;
function startDoorInterval(bot) {
    /**
     * Start helper interval that opens nearby doors if the bot is stuck.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {number} the interval id.
     **/
    if (_doorInterval) {
        clearInterval(_doorInterval);
    }
    let prev_pos = bot.entity.position.clone();
    let prev_check = Date.now();
    let stuck_time = 0;


    const doorCheckInterval = setInterval(() => {
        const now = Date.now();
        if (bot.entity.position.distanceTo(prev_pos) >= 0.1) {
            stuck_time = 0;
        } else {
            stuck_time += now - prev_check;
        }
        
        if (stuck_time > 1200) {
            // shuffle positions so we're not always opening the same door
            const positions = [
                bot.entity.position.clone(),
                bot.entity.position.offset(0, 0, 1),
                bot.entity.position.offset(0, 0, -1), 
                bot.entity.position.offset(1, 0, 0),
                bot.entity.position.offset(-1, 0, 0),
            ]
            let elevated_positions = positions.map(position => position.offset(0, 1, 0));
            positions.push(...elevated_positions);
            positions.push(bot.entity.position.offset(0, 2, 0)); // above head
            positions.push(bot.entity.position.offset(0, -1, 0)); // below feet
            
            let currentIndex = positions.length;
            while (currentIndex != 0) {
                let randomIndex = Math.floor(Math.random() * currentIndex);
                currentIndex--;
                [positions[currentIndex], positions[randomIndex]] = [
                positions[randomIndex], positions[currentIndex]];
            }
            
            for (let position of positions) {
                let block = bot.blockAt(position);
                if (block && block.name &&
                    !block.name.includes('iron') &&
                    (block.name.includes('door') ||
                     block.name.includes('fence_gate') ||
                     block.name.includes('trapdoor'))) 
                {
                    registerOwnedPromise(bot.activateBlock(block)).catch(error => log(bot, `Door activation failed: ${error.message}`));
                    break;
                }
            }
            stuck_time = 0;
        }
        prev_pos = bot.entity.position.clone();
        prev_check = now;
    }, 200);
    _doorInterval = doorCheckInterval;
    return doorCheckInterval;
}

function reachPositionResult(status, finalPosition, reason, edits = [], cleanupRequired = [], arrivalReached = status === 'reached', code = null, diagnostics = null) {
    return { ok: status === 'reached', status, arrivalReached, finalPosition, reason, edits, cleanupRequired,
        ...(code ? { code } : {}), ...(diagnostics ? { diagnostics } : {}) };
}

function reachPositionBlockMatches(position, target) {
    return !!position && Math.floor(position.x) === Math.floor(target.x)
        && Math.floor(position.y) === Math.floor(target.y) && Math.floor(position.z) === Math.floor(target.z);
}

function reachPositionSearchSummary(value) {
    if (!value || typeof value !== 'object') return null;
    return {
        status: value.status ?? value.searchStatus ?? null,
        code: value.code ?? null,
        phase: value.phase ?? null,
        pathNodeCount: Number.isFinite(value.pathNodeCount) ? value.pathNodeCount : null,
        endpoint: value.endpoint && [value.endpoint.x, value.endpoint.y, value.endpoint.z].every(Number.isFinite)
            ? { x: value.endpoint.x, y: value.endpoint.y, z: value.endpoint.z } : null,
        limits: value.limits ?? null,
        segment: Number.isFinite(value.segment) ? value.segment : null,
        attempt: Number.isFinite(value.attempt) ? value.attempt : null,
        start: value.start && [value.start.x, value.start.y, value.start.z].every(Number.isFinite)
            ? { x: value.start.x, y: value.start.y, z: value.start.z } : null,
        startHazard: value.startHazard ?? null,
        unknownNeighbor: typeof value.unknownNeighbor === 'boolean' ? value.unknownNeighbor : null,
        chunkWaitOutcome: value.chunkWaitOutcome ?? null,
        position: value.position && [value.position.x, value.position.y, value.position.z].every(Number.isFinite)
            ? { x: value.position.x, y: value.position.y, z: value.position.z } : null,
        targetBlocker: value.targetBlocker && typeof value.targetBlocker.code === 'string'
            ? { code: value.targetBlocker.code, feet: value.targetBlocker.feet ?? null, head: value.targetBlocker.head ?? null } : null,
        deadline: typeof value.deadline === 'string' ? value.deadline : null,
        bestGoalDistance: Number.isFinite(value.bestGoalDistance) ? Math.round(value.bestGoalDistance * 100) / 100 : null,
        ...(value.scaffold ? { scaffold: value.scaffold } : {}),
        observedAt: value.observedAt ?? null,
    };
}

// A full cube at the target's feet or head that the route may not break (no digging, a protected
// block such as sand, a block under a falling block or beside liquid) keeps the bot out of that cell.
function reachPositionTargetBlocker(bot, target, movements) {
    const feetPosition = new Vec3(Math.floor(target.x), Math.floor(target.y), Math.floor(target.z));
    const feet = bot.blockAt(feetPosition);
    const headOffset = Math.max(1, Math.ceil((Number.isFinite(bot.entity.height) ? bot.entity.height : 1.8) - 0.01) - 1);
    const head = bot.blockAt(feetPosition.offset(0, headOffset, 0));
    if (!feet || !head) return { code: 'target_unloaded', feet: feet?.name ?? null, head: head?.name ?? null };
    if ([feet, head].some(block => reachPositionFullCollisionBlock(block)
        && !movements.safeToBreak(movements.getBlock(block.position, 0, 0, 0)))) {
        return { code: 'target_obstructed', feet: feet.name, head: head.name };
    }
    return null;
}

function reachPositionSafeArrival(bot, target) {
    const position = bot.entity?.position;
    if (!reachPositionBlockMatches(position, target) || bot.entity?.onGround !== true) return false;
    const feet = bot.blockAt(position.floored());
    const headOffset = Math.max(1, Math.ceil((Number.isFinite(bot.entity.height) ? bot.entity.height : 1.8) - 0.01) - 1);
    const head = bot.blockAt(position.floored().offset(0, headOffset, 0));
    const support = bot.blockAt(position.floored().offset(0, -1, 0));
    if (!feet || !head || !support) return false;
    const unsafe = new Set(['water', 'flowing_water', 'lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block',
        'cactus', 'campfire', 'soul_campfire', 'bubble_column', 'powder_snow', 'sweet_berry_bush', 'wither_rose', 'pointed_dripstone']);
    if ([feet, head, support].some(block => unsafe.has(block.name))) return false;
    const width = Number.isFinite(bot.entity.width) && bot.entity.width > 0 ? bot.entity.width : 0.6;
    const height = Number.isFinite(bot.entity.height) && bot.entity.height > 0 ? bot.entity.height : 1.8;
    const halfWidth = width / 2;
    const minX = position.x - halfWidth, maxX = position.x + halfWidth;
    const minZ = position.z - halfWidth, maxZ = position.z + halfWidth;
    for (let y = Math.floor(position.y); y < Math.ceil(position.y + height); y++) {
        for (let x = Math.floor(minX); x < Math.ceil(maxX); x++) {
            for (let z = Math.floor(minZ); z < Math.ceil(maxZ); z++) {
                const block = bot.blockAt(new Vec3(x, y, z));
                if (!block) return false;
                for (const shape of block.shapes ?? []) {
                    const intersects = x + shape[3] > minX + 0.001 && x + shape[0] < maxX - 0.001
                        && z + shape[5] > minZ + 0.001 && z + shape[2] < maxZ - 0.001
                        && y + shape[4] > position.y + 0.001 && y + shape[1] < position.y + height - 0.001;
                    if (intersects) return false;
                }
            }
        }
    }
    for (const y of [Math.floor(position.y) - 1, Math.floor(position.y)]) {
        for (const x of [Math.floor(position.x), Math.floor(position.x) - 1]) {
            for (const z of [Math.floor(position.z), Math.floor(position.z) - 1]) {
                const block = bot.blockAt(new Vec3(x, y, z));
                for (const shape of block?.shapes ?? []) {
                    const top = y + shape[4];
                    if (Math.abs(top - position.y) > 0.08) continue;
                    if (x + shape[3] <= minX || x + shape[0] >= maxX || z + shape[5] <= minZ || z + shape[2] >= maxZ) continue;
                    return true;
                }
            }
        }
    }
    return false;
}

async function settleReachPositionArrival(bot, target, active, timeoutMs = 1200, { waitForSafeStart = false } = {}) {
    let timer;
    let cancellationPoll;
    let tickCount = 0;
    const operation = operationContext();
    if (typeof bot.on !== 'function' || typeof bot.removeListener !== 'function') return null;
    let safeStartObserved = reachPositionSafeArrival(bot, target);
    if (!safeStartObserved && !waitForSafeStart) return null;
    let onPhysicsTick;
    const confirmation = new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
            clearTimeout(timer);
            clearInterval(cancellationPoll);
            bot.removeListener('physicsTick', onPhysicsTick);
        };
        const finish = value => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(value);
        };
        const fail = error => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
        };
        onPhysicsTick = function onArrivalPhysicsTick() {
            try { active(); } catch (error) { fail(error); return; }
            if (!reachPositionBlockMatches(bot.entity?.position, target)) {
                if (waitForSafeStart && !safeStartObserved) return;
                finish(null);
                return;
            }
            if (!reachPositionSafeArrival(bot, target)) {
                if (!waitForSafeStart || safeStartObserved) finish(null);
                return;
            }
            safeStartObserved = true;
            tickCount++;
            if (tickCount === 2) {
                const position = { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z };
                const feet = new Vec3(position.x, position.y, position.z).floored();
                const headOffset = Math.max(1, Math.ceil((Number.isFinite(bot.entity.height) ? bot.entity.height : 1.8) - 0.01) - 1);
                const velocity = bot.entity.velocity;
                finish({ position, feet: bot.blockAt(feet)?.name ?? null,
                    head: bot.blockAt(feet.offset(0, headOffset, 0))?.name ?? null,
                    support: bot.blockAt(feet.offset(0, -1, 0))?.name ?? null,
                    onGround: bot.entity.onGround === true,
                    velocity: velocity ? { x: velocity.x, y: velocity.y, z: velocity.z } : null,
                    observedAt: new Date().toISOString(), physicsTicks: tickCount });
            }
        };
        onPhysicsTick.isArrivalConfirmationObserver = true;
        bot.on('physicsTick', onPhysicsTick);
        timer = setTimeout(() => finish(null), timeoutMs);
        cancellationPoll = setInterval(() => {
            if (!operation?.signal.aborted && !bot.interrupt_code) return;
            const error = new Error('Arrival confirmation cancelled.');
            error.name = 'ReachCancelledError';
            fail(error);
        }, 25);
    });
    try {
        active();
        return await confirmation;
    } finally {
        clearTimeout(timer);
        clearInterval(cancellationPoll);
        if (onPhysicsTick) bot.removeListener('physicsTick', onPhysicsTick);
    }
}

function configurePositionRoute(bot, movements, { allowDig, allowScaffold, scaffoldBlocks, safeWater, surfaceSwimming = false }) {
    movements.canDig = allowDig;
    movements.allow1by1towers = allowScaffold;
    movements.allowWaterScaffold = surfaceSwimming;
    movements.scafoldingBlocks = allowScaffold
        ? scaffoldBlocks.map(name => bot.registry.itemsByName[name].id) : [];
    movements.canOpenDoors = false;
    movements.allowFreeMotion = false;
    movements.allowParkour = false;
    // Pathfinder measures the vertical distance to the support block, one
    // block below the bot's feet. A support delta of four means a three-block
    // fall in feet coordinates; its landing scan still rejects unknown/unsafe.
    movements.maxDropDown = REACH_POSITION_MAX_SAFE_FEET_DROP + 1;
    movements.infiniteLiquidDropdownDistance = false;

    const avoidNames = [
        'lava', 'fire', 'soul_fire', 'magma_block', 'cactus', 'campfire', 'soul_campfire',
        'powder_snow', 'sweet_berry_bush', 'wither_rose', 'pointed_dripstone',
        ...(!safeWater ? ['water', 'flowing_water'] : []),
    ];
    const avoidNameSet = new Set(avoidNames);
    const protectedNames = [
        'glass', 'glass_pane', 'sand', 'red_sand', 'gravel', 'suspicious_sand', 'suspicious_gravel',
        'anvil', 'chipped_anvil', 'damaged_anvil', 'dragon_egg', 'turtle_egg', 'farmland', 'dirt_path',
        ...avoidNames,
    ];
    for (const name of avoidNames) {
        const id = bot.registry.blocksByName[name]?.id;
        if (id != null) movements.blocksToAvoid.add(id);
    }
    for (const name of protectedNames) {
        const id = bot.registry.blocksByName[name]?.id;
        if (id != null) movements.blocksCantBreak.add(id);
    }
    // Mineflayer-pathfinder's forward-step planner checks only whether the
    // destination support is physical. Mark avoided hazards as nonphysical in
    // this private movement view as well, so it cannot route over solid hazards.
    const getBlock = movements.getBlock.bind(movements);
    movements.getBlock = (position, dx, dy, dz) => {
        const block = getBlock(position, dx, dy, dz);
        if (avoidNameSet.has(block.name)) {
            block.safe = false;
            block.physical = false;
            block.replaceable = false;
        }
        return block;
    };
    const getLandingBlock = movements.getLandingBlock.bind(movements);
    movements.getLandingBlock = (node, direction) => {
        const landing = getLandingBlock(node, direction);
        if (!landing?.position || landing.liquid && !surfaceSwimming) return null;
        if (landing.liquid && surfaceSwimming) return landing;
        const supportPosition = landing.position.offset(0, -1, 0);
        const support = bot.blockAt(supportPosition);
        if (!support || support.liquid || avoidNameSet.has(support.name)) return null;
        const safeSupport = movements.getBlock(supportPosition, 0, 0, 0);
        if (!safeSupport.physical || safeSupport.liquid || avoidNameSet.has(safeSupport.name)) return null;
        return landing;
    };
    // Never destroy gravity blocks while pathing; the pathfinder's default set
    // omits several blocks which can fall in current registries.
    for (const block of bot.registry.blocksArray ?? []) {
        if (block.name.endsWith('glass') || block.name.endsWith('glass_pane') || movements.interactableBlocks.has(block.id)) {
            movements.blocksCantBreak.add(block.id);
        }
        if (/(?:sand|gravel|concrete_powder|anvil)$/.test(block.name) || block.name === 'dragon_egg') {
            movements.blocksCantBreak.add(block.id);
        }
    }
    if (safeWater && !surfaceSwimming) {
        const getBlock = movements.getBlock.bind(movements);
        movements.getBlock = (position, dx, dy, dz) => {
            const block = getBlock(position, dx, dy, dz);
            if (block.liquid && ['water', 'flowing_water'].includes(block.name)) {
                const support = bot.blockAt(block.position.offset(0, -1, 0));
                if (!support?.shapes?.some(shape => shape[4] >= 0.99)) block.safe = false;
            }
            return block;
        };
    }
}

function reachPositionGoal(target, tolerance, arrivalMode = 'distance') {
    if (arrivalMode === 'block') {
        const targetBlock = { x: Math.floor(target.x), y: Math.floor(target.y), z: Math.floor(target.z) };
        // GoalBlock's heuristic counts a diagonal step as sqrt 2, its route cost. The former
        // |dx|+|dy|+|dz| counted it as 2, so a completed search could return a dearer route that
        // runs straight at the target: it dug through bare-hand stone beside a cheaper walking
        // detour (movement bench stone-wall-detour: 54.0 against 53.6).
        const goal = new pf.goals.GoalBlock(targetBlock.x, targetBlock.y, targetBlock.z);
        goal.isEnd = node => Math.floor(node.x) === targetBlock.x
            && Math.floor(node.y) === targetBlock.y && Math.floor(node.z) === targetBlock.z;
        return goal;
    }
    // Pathfinder goals use block centers, while arrival is measured from the
    // actual entity position. Leave room for the entity's within-block offset.
    const goalRadius = Math.max(0, tolerance - Math.SQRT1_2);
    const distanceFromNode = node => Math.hypot(node.x + 0.5 - target.x, node.y - target.y, node.z + 0.5 - target.z);
    const goal = new pf.goals.Goal();
    goal.isEnd = node => distanceFromNode(node) <= goalRadius;
    goal.heuristic = node => Math.max(0, distanceFromNode(node) - goalRadius);
    return goal;
}

function reachPositionHasUnknownNeighbor(bot, position, radius = 4) {
    const center = position.floored();
    for (let distance = 1; distance <= radius; distance++) {
        for (let dx = -distance; dx <= distance; dx++) {
            for (const dz of [-distance, distance]) {
                if (!bot.blockAt(center.offset(dx, 0, dz))) return true;
            }
        }
        for (let dz = -distance + 1; dz < distance; dz++) {
            for (const dx of [-distance, distance]) {
                if (!bot.blockAt(center.offset(dx, 0, dz))) return true;
            }
        }
    }
    return false;
}

async function waitForReachPositionChunk(bot, operation, timeoutMs) {
    const world = bot.world;
    if (!world?.on) return false;
    const wait = beginOwnedWait({ phase: 'navigation', reason: 'loaded-route-segment', timeoutMs, startedAt: new Date().toISOString() });
    const startedAt = new Date().toISOString();
    let timer;
    let poll;
    try {
        return await new Promise(resolve => {
            let settled = false;
            const finish = value => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                clearInterval(poll);
                world.removeListener('chunkColumnLoad', onLoad);
                resolve(value);
            };
            const onLoad = () => finish(true);
            world.on('chunkColumnLoad', onLoad);
            timer = setTimeout(() => finish(false), timeoutMs);
            poll = setInterval(() => {
                if (operation?.signal.aborted || bot.interrupt_code) finish(false);
            }, 25);
        });
    } finally {
        finishOwnedWait(wait, { phase: 'navigation', reason: 'loaded-route-segment', startedAt, endedAt: new Date().toISOString(), timeoutMs,
            outcome: operation?.signal.aborted || bot.interrupt_code ? 'cancelled' : 'settled' });
    }
}

// Pathfinder's searchRadius is a cost cap (start heuristic + radius), not a
// distance. It approximates a detour bound only for walking costs; dig labor
// (bare-hand stone costs ~23 per block) makes any digging route exceed it and
// end noPath, so digging searches are bounded by time and steps only.
function pathSearchCostCap(movements, radius) {
    return movements?.canDig ? -1 : radius;
}

function reachPositionPath(bot, movements, goal, {
    timeout = REACH_POSITION_SEARCH_TIMEOUT_MS,
    tickTimeout = REACH_POSITION_SEARCH_TICK_MS,
    steps = REACH_POSITION_SEARCH_STEPS,
    searchRadius,
}) {
    if (typeof bot.pathfinder.getPathFromTo !== 'function') return { status: 'unavailable', path: [] };
    const generator = bot.pathfinder.getPathFromTo(movements, bot.entity.position, goal, { timeout, tickTimeout, searchRadius });
    let result = { status: 'unavailable', path: [] };
    for (let step = 0; step < steps; step++) {
        const next = generator.next();
        if (next.done || !next.value?.result) break;
        result = next.value.result;
        if (result.status !== 'partial') break;
    }
    return result;
}

const REACH_POSITION_EXIT_HAZARDS = new Set([
    'lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block', 'cactus', 'campfire', 'soul_campfire',
    'powder_snow', 'sweet_berry_bush', 'wither_rose', 'pointed_dripstone',
]);
const REACH_POSITION_CONTACT_EXIT_HAZARDS = new Set([
    'fire', 'soul_fire', 'magma_block', 'cactus', 'campfire', 'soul_campfire',
    'sweet_berry_bush', 'wither_rose', 'pointed_dripstone',
]);
const reachPositionBlockKey = position => `${position.x},${position.y},${position.z}`;
const LAVA_NAMES = new Set(['lava', 'flowing_lava']);

function reachPositionFullTopSupport(block) {
    return !!block?.shapes?.some(shape => shape[0] <= 0.01 && shape[2] <= 0.01
        && shape[3] >= 0.99 && shape[4] >= 0.99 && shape[5] >= 0.99);
}

function reachPositionFullCollisionBlock(block) {
    return !!block?.shapes?.some(shape => shape[0] <= 0.01 && shape[1] <= 0.01 && shape[2] <= 0.01
        && shape[3] >= 0.99 && shape[4] >= 0.99 && shape[5] >= 0.99);
}

// A body never moves into a collision box, so eyes inside one mean a block appeared around the head
// (water freezing, a falling block landing). The pathfinder plans from a node whose head cell is clear,
// and from inside a block no ray reaches another surface; a bot whose head froze into ice took
// suffocation damage while every route failed with "No reachable surface aim point found."
// (mindcraft-qa seeded-glass, 2026-11-28).
function eyeInsideCollision(bot) {
    const eyeHeight = Number.isFinite(bot.entity?.eyeHeight) ? bot.entity.eyeHeight : 1.62;
    const eye = bot.entity.position.offset(0, eyeHeight, 0);
    const block = bot.blockAt(eye);
    if (!block?.shapes?.length) return null;
    const local = [eye.x - Math.floor(eye.x), eye.y - Math.floor(eye.y), eye.z - Math.floor(eye.z)];
    return block.shapes.some(shape => local.every((value, axis) => value > shape[axis] && value < shape[axis + 3])) ? block : null;
}

export function observedHazard(bot) {
    const position = bot.entity.position.floored();
    const eye = eyeLevelBlock(bot);
    const feet = bot.blockAt(position);
    const support = bot.blockAt(new Vec3(position.x, position.y - 1, position.z));
    const contact = [feet, eye, support].find(block => REACH_POSITION_CONTACT_EXIT_HAZARDS.has(block?.name));
    if ([feet, eye].some(block => LAVA_NAMES.has(block?.name)) || bot.entity.isInLava) return 'lava';
    if (eyeInsideCollision(bot)) return 'suffocation';
    if (isWaterFilled(eye)) return 'water';
    if (contact) return 'contact';
    return [feet, eye].some(block => block?.name === 'powder_snow') ? 'powder_snow' : null;
}

function hazardEvidence(bot, kind) {
    const position = bot.entity.position;
    return { kind, position: { x: position.x, y: position.y, z: position.z }, oxygenLevel: bot.oxygenLevel ?? null,
        health: bot.health ?? null, feet: bot.blockAt(position)?.name ?? null, eyeBlock: eyeLevelBlock(bot)?.name ?? null,
        support: bot.blockAt(position.floored().offset(0, -1, 0))?.name ?? null };
}

function safeEscapeCell(feet, eye, support) {
    if (!feet || feet.boundingBox !== 'empty' || !eye || isWaterFilled(eye) || eye.boundingBox !== 'empty') return false;
    if ([feet, eye].some(block => LAVA_NAMES.has(block.name) || REACH_POSITION_CONTACT_EXIT_HAZARDS.has(block.name)
        || block.name === 'powder_snow')) return false;
    return !!support?.shapes?.length && !isWaterFilled(support)
        && !REACH_POSITION_EXIT_HAZARDS.has(support.name) && !LAVA_NAMES.has(support.name);
}

function observedEscape(bot, kind) {
    if (observedHazard(bot)) return false;
    const position = bot.entity.position.floored();
    const eye = eyeLevelBlock(bot);
    const feet = bot.blockAt(position);
    const support = bot.blockAt(position.offset(0, -1, 0));
    if (isWaterFilled(feet) || bot.entity.isInWater)
        return eye?.boundingBox === 'empty' && !isWaterFilled(eye)
            && (kind !== 'water' || bot.getControlState?.('jump') === true
                && Number.isFinite(bot.oxygenLevel) && bot.oxygenLevel >= 0);
    return safeEscapeCell(feet, eye, support) && bot.entity.onGround === true;
}

// Only a column that needs no digging is taken without comparing exits: confining the search to a
// lidded column had the bot hand-digging stone until it drowned, beside an open shaft (mindcraft-qa
// regress-underwater-exit). A lidded column competes on labor cost in the local search instead.
function waterColumn(bot, start) {
    const eye = eyeLevelBlock(bot);
    if (!eye?.position || !isWaterFilled(eye)) return { y: null, blocked: false };
    for (let y = eye.position.y + 1; y <= start.y + NAVIGATION_RECOVERY_RADIUS; y++) {
        const block = bot.blockAt(new Vec3(start.x, y, start.z));
        if (!block) return { y: null, blocked: false };
        if (REACH_POSITION_CONTACT_EXIT_HAZARDS.has(block.name) || LAVA_NAMES.has(block.name)) return { y: null, blocked: true };
        if (isWaterFilled(block) && block.boundingBox === 'empty') continue;
        return block.boundingBox === 'empty'
            ? { y: y - Math.floor(bot.entity.eyeHeight ?? 1.62), blocked: false }
            : { y: null, blocked: true };
    }
    return { y: null, blocked: false };
}

function escapeMovements(bot, supplied, start, kind, scaffoldNames) {
    const movements = new pf.Movements(bot);
    for (const key of ['exclusionAreasStep', 'exclusionAreasBreak', 'exclusionAreasPlace']) {
        if (supplied?.[key]) movements[key] = [...supplied[key]];
    }
    movements.allowSubmerged = true;
    movements.allowParkour = false;
    movements.allowFreeMotion = false;
    movements.dontCreateFlow = false;
    movements.maxMoveCost = Infinity;
    movements.waitForFullPath = true;
    movements.allowWaterScaffold = kind === 'water';
    movements.searchRadius = -1;
    movements.scafoldingBlocks = scaffoldNames.map(name => bot.registry.itemsByName[name].id);
    movements.canPlaceOn = scaffoldNames.length > 0;
    movements.allow1by1towers = scaffoldNames.length > 0;
    movements.navigationRecoveryKind = kind;
    const getNeighbors = movements.getNeighbors.bind(movements);
    const withinRadius = next => start.distanceSquared(next) <= NAVIGATION_RECOVERY_RADIUS ** 2;
    const columnY = kind === 'water' ? waterColumn(bot, start).y : null;
    movements.getNeighbors = node => {
        const neighbors = getNeighbors(node);
        if (columnY != null) return neighbors.filter(next =>
            next.x === start.x && next.z === start.z && next.y > node.y && withinRadius(next));
        return neighbors.filter(next => withinRadius(next) && next.toPlace.every(edit => edit.useOne ||
            !isWaterFilled(bot.blockAt(new Vec3(edit.x, edit.y, edit.z))) &&
            !LAVA_NAMES.has(bot.blockAt(new Vec3(edit.x, edit.y, edit.z))?.name)));
    };
    return { movements, columnY };
}

// Only the block holding the eyes can be dug from inside it, and no route move clears the start
// node's own head cell, so egress digs that block first. A block that falls into its place is dug
// in turn. Ice over water becomes water, and egress continues with the hazard that remains.
async function clearEyeBlock(bot, supplied, owner) {
    const deadline = Date.now() + NAVIGATION_RECOVERY_MAX_DURATION_MS;
    const before = hazardEvidence(bot, 'suffocation');
    try {
        for (let block = eyeInsideCollision(bot); block; block = eyeInsideCollision(bot)) {
            if (Date.now() >= deadline) throw navigationFailure('search_limit', 'Clearing the block at eye level exceeded the egress time limit.');
            if (!block.diggable || supplied?.exclusionBreak?.(block) >= 100) {
                throw navigationFailure('unsafe_state', `The ${block.name} at eye level cannot be dug.`);
            }
            await withEmergencyNavigation(bot, { allowDig: true, scaffold: 'forbid', scaffoldBlocks: [] },
                () => trackNavigationSegment(bot, async () => {
                    const tool = bot.pathfinder.bestHarvestTool?.(block);
                    if (tool) await bot.equip(tool, 'hand');
                    await bot.dig(block, true);
                }));
        }
    } catch (error) {
        if (isActionCancelled(bot, owner)) throw Object.assign(new Error('Hazard egress cancelled.'), { name: 'ReachCancelledError' });
        error.navigation = { code: 'unsafe_state', phase: 'recovery', ...error.navigation, hazard: before,
            currentHazard: hazardEvidence(bot, observedHazard(bot)) };
        throw error;
    }
    log(bot, `[navigation-recovery] ${JSON.stringify({ kind: 'suffocation', policy: 'eye-block-dug',
        position: bot.entity.position.floored(), remaining: observedHazard(bot) })}`);
}

export async function escapeHazard(bot, supplied = null, requestedGoal = null) {
    const kind = observedHazard(bot);
    if (!kind || kind === 'water' && supplied?.allowSubmerged) return false;
    if (bot.pathfinder.goal?.observedEscape) throw new Error('Another hazard egress already owns this bot.');
    const startedAt = Date.now();
    const position = () => {
        const p = bot.entity?.position;
        return p ? { x: p.x, y: p.y, z: p.z } : null;
    };
    recordNavigationDiagnostic(bot, 'hazard_egress_started', { hazard: kind, position: position() });
    const finish = (result, code = null) => recordNavigationDiagnostic(bot, 'hazard_egress_finished',
        { hazard: kind, result, code, durationMs: Date.now() - startedAt, position: position() });
    try {
        const escaped = await runHazardEgress(bot, supplied, requestedGoal, kind);
        finish('escaped');
        return escaped;
    } catch (error) {
        finish(error?.name === 'ReachCancelledError' ? 'cancelled' : 'failed', error?.navigation?.code ?? null);
        throw error;
    }
}

async function runHazardEgress(bot, supplied, requestedGoal, kind) {
    const owner = operationContext() ?? getActionContext(bot);
    if (isActionCancelled(bot, owner)) throw Object.assign(new Error('Hazard egress cancelled.'), { name: 'ReachCancelledError' });
    if (kind === 'suffocation') {
        await clearEyeBlock(bot, supplied, owner);
        kind = observedHazard(bot);
        if (!kind || kind === 'water' && supplied?.allowSubmerged) return true;
    }
    const start = bot.entity.position.floored();
    const scaffoldNames = ['dirt', 'cobblestone'].filter(name => bot.registry.itemsByName[name]
        && bot.inventory.items().some(item => item.name === name && item.count > 0));
    const { movements, columnY } = escapeMovements(bot, supplied, start, kind, scaffoldNames);
    const goal = new pf.goals.Goal();
    const eyeOffset = Math.floor(bot.entity.eyeHeight ?? 1.62);
    const SURFACE_ESCAPE_TICKS = 2;
    const LAND_ESCAPE_TICKS = 2;
    let stableTicks = 0;
    let lastOxygen = null;
    let lastMedium = null;
    let stable = false;
    const observeEscapeTick = () => {
        const inWater = isWaterFilled(bot.blockAt(bot.entity.position)) || bot.entity.isInWater;
        const medium = inWater ? 'water' : 'land';
        const oxygen = bot.oxygenLevel;
        const falling = inWater && lastOxygen !== null && Number.isFinite(oxygen) && oxygen < lastOxygen;
        if (medium !== lastMedium) stableTicks = 0;
        stableTicks = observedEscape(bot, kind) && !falling ? stableTicks + 1 : 0;
        lastMedium = medium;
        lastOxygen = Number.isFinite(oxygen) && oxygen >= 0 ? oxygen : null;
        stable = stableTicks >= (inWater && kind === 'water' ? SURFACE_ESCAPE_TICKS : LAND_ESCAPE_TICKS);
    };
    goal.observedEscape = () => (kind !== 'water' || stable) && observedEscape(bot, kind);
    goal.isEnd = node => {
        if (!node.toBreak) return goal.observedEscape();
        if (columnY != null) return node.y >= columnY;
        const feet = new Vec3(node.x, node.y, node.z);
        const observed = position => node.toBreak.some(broken => reachPositionBlockKey(broken) === reachPositionBlockKey(position))
            ? { boundingBox: 'empty', name: 'air' } : bot.blockAt(position);
        const below = feet.offset(0, -1, 0);
        const support = node.toPlace.some(edit => !edit.useOne &&
            edit.x + edit.dx === below.x && edit.y + edit.dy === below.y && edit.z + edit.dz === below.z)
            ? { name: 'dirt', shapes: [[0, 0, 0, 1, 1, 1]] } : observed(below);
        const footBlock = observed(feet);
        const eyeBlock = observed(feet.offset(0, eyeOffset, 0));
        if (kind === 'water' && isWaterFilled(footBlock) && eyeBlock?.boundingBox === 'empty'
            && !isWaterFilled(eyeBlock) && !REACH_POSITION_EXIT_HAZARDS.has(eyeBlock.name)) return true;
        return safeEscapeCell(footBlock, eyeBlock, support);
    };
    // An unsatisfied escape needs at least one move, irrespective of direction.
    goal.heuristic = node => {
        if (columnY != null) return Math.max(0, columnY - node.y);
        const distance = requestedGoal?.heuristic(node) ?? 0;
        const tieBreak = Number.isFinite(distance) ? Math.atan(distance) / 1_000 : 0;
        return Number(!goal.isEnd(node)) + tieBreak;
    };
    const before = hazardEvidence(bot, kind);
    const releaseSwim = kind === 'water' || kind === 'lava' ? holdNavigationRecoverySwim(bot) : () => {};
    if (kind === 'water') bot.on?.('physicsTick', observeEscapeTick);
    try {
        await runNavigationSegment(bot, goal, movements, { emergency: {
            policy: { allowDig: true, scaffold: 'leave', scaffoldBlocks: scaffoldNames },
            thinkTimeoutMs: NAVIGATION_RECOVERY_MAX_DURATION_MS,
            confirm: () => {
                if (!goal.observedEscape()) throw Object.assign(new Error('Hazard egress did not reach breathable air or safe footing.'),
                    { navigation: { code: 'unsafe_state', phase: 'recovery' } });
            },
        } });
        log(bot, `[navigation-recovery] ${JSON.stringify({ kind, policy: 'escape-observed', mode: columnY == null ? 'local-search' : 'water-column',
            position: bot.entity.position.floored() })}`);
        return true;
    } catch (error) {
        if (isActionCancelled(bot, owner)) throw Object.assign(new Error('Hazard egress cancelled.'), { name: 'ReachCancelledError' });
        error.navigation = { code: 'unsafe_state', phase: 'recovery', ...error.navigation, hazard: before, currentHazard: hazardEvidence(bot, kind) };
        throw error;
    } finally {
        bot.removeListener?.('physicsTick', observeEscapeTick);
        releaseSwim();
    }
}

function navigationFalling(bot) {
    return bot.entity.onGround !== true && Number.isFinite(bot.entity.velocity?.y) && bot.entity.velocity.y < -0.08;
}

// A fall cannot be steered. Treating each airborne tick (a step down, combat
// knockback) as a hazard started an egress route mid-air that failed about 100
// times in the 2026-10-28 play. Wait for the landing instead; the landed state
// (ground, water or lava) is then classified like any other start.
async function awaitNavigationLanding(bot) {
    if (!navigationFalling(bot)) return;
    const deadline = Date.now() + NAVIGATION_LANDING_WAIT_MS;
    while (navigationFalling(bot)) {
        if (operationContext()?.signal?.aborted || bot.interrupt_code) {
            throw Object.assign(new Error('Waiting for a landing was cancelled.'), { name: 'ReachCancelledError' });
        }
        if (Date.now() >= deadline) {
            throw Object.assign(new Error(`The bot was still falling after ${NAVIGATION_LANDING_WAIT_MS}ms.`),
                { name: 'NavigationLandingTimeoutError', navigation: { code: 'unsafe_state', phase: 'landing' } });
        }
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}

function holdNavigationRecoverySwim(bot) {
    const hold = () => {
        const position = bot.entity?.position?.floored?.();
        const landed = bot.entity?.onGround === true && position && !observedHazard(bot)
            && !isWaterFilled(bot.blockAt(position)) && !bot.entity.isInWater;
        bot.setControlState?.('jump', !landed);
    };
    hold();
    bot.on?.('physicsTick', hold);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        bot.removeListener?.('physicsTick', hold);
        bot.setControlState?.('jump', false);
    };
}

export async function reachPosition(bot, options = {}) {
    const snapshotPosition = () => {
        const position = bot?.entity?.position;
        return position ? { x: position.x, y: position.y, z: position.z } : null;
    };
    const early = (reason, code = 'runtime_error') => reachPositionResult('blocked', snapshotPosition(), reason, [], [], false, code,
        { phase: 'target', observedAt: new Date().toISOString() });
    if (!bot?.entity?.position || !bot.pathfinder || !options || typeof options !== 'object' || Array.isArray(options)) {
        return early('Bot, position, or pathfinder is unavailable.');
    }
    const { position, tolerance = 1, arrivalMode = 'distance', allowDig = true, allowScaffold = true,
        scaffoldBlocks = ['dirt', 'cobblestone'], safeWater = false } = options;
    if (!position || ![position.x, position.y, position.z].every(Number.isFinite)) return early('Position must contain finite x, y, and z coordinates.', 'invalid_target');
    if (!Number.isFinite(tolerance) || tolerance < 0.75 || tolerance > 8) return early('Tolerance must be between 0.75 and 8 blocks.');
    if (![allowDig, allowScaffold, safeWater].every(value => typeof value === 'boolean')) return early('Edit and water permissions must be booleans.');
    if (!Array.isArray(scaffoldBlocks) || new Set(scaffoldBlocks).size !== scaffoldBlocks.length ||
        scaffoldBlocks.some(name => !['dirt', 'cobblestone'].includes(name)) || (allowScaffold && !scaffoldBlocks.length)) {
        return early('Scaffolding requires a unique, nonempty dirt/cobblestone allowlist.');
    }
    if (!['distance', 'block'].includes(arrivalMode)) return early('Arrival mode is invalid.');
    const target = new Vec3(position.x, position.y, position.z);
    if (bot.game?.minY != null && (target.y < bot.game.minY || bot.game.height != null && target.y >= bot.game.minY + bot.game.height)) {
        return early('Target is outside the loaded dimension height.', 'invalid_target');
    }
    const start = bot.entity.position.clone();
    if (start.distanceTo(target) > REACH_POSITION_MAX_DISTANCE) return early(`Target exceeds the ${REACH_POSITION_MAX_DISTANCE}-block range limit.`, 'invalid_target');

    const run = async () => {
        const goal = reachPositionGoal(target, tolerance, arrivalMode);
        const arrived = () => arrivalMode === 'block'
            ? reachPositionBlockMatches(bot.entity.position, target) : bot.entity.position.distanceTo(target) <= tolerance;
        const startsInWater = isWaterFilled(bot.blockAt(bot.entity.position));
        const surfaceSwimming = startsInWater &&
            isWaterFilled(bot.blockAt(bot.entity.position.floored().offset(0, -1, 0)));
        // Avoiding the water the bot already stands in leaves no first move: from one-deep water at a
        // ravine bottom the search ended noPath at once, though the same dry pit was dug out of.
        const policy = { allowDig, allowScaffold, scaffoldBlocks,
            safeWater: safeWater || startsInWater, surfaceSwimming };
        const owner = operationContext() ?? getActionContext(bot);
        const active = () => {
            if (isActionCancelled(bot, owner)) throw Object.assign(new Error('Navigation cancelled.'), { name: 'ReachCancelledError' });
        };
        let lastSearch;
        let observation;
        let status = 'reached';
        let code = 'arrived';
        let reason = 'Reached the requested position.';
        try {
            await navigate(bot, goal, { positionRoute: { target, blockTarget: arrivalMode === 'block', arrived, policy, onSearch: search => { lastSearch = search; } } });
            if (arrivalMode === 'block') {
                observation = await settleReachPositionArrival(bot, target, active, 1200,
                    { waitForSafeStart: start.distanceTo(bot.entity.position) > 0.01 });
                if (!observation) throw navigationFailure('unsafe_state', 'Arrival did not remain grounded, loaded, and safe for two physics ticks.', { phase: 'arrival' });
            } else if (!arrived()) {
                throw navigationFailure('arrival_unconfirmed', 'The requested position was not observed.', { phase: 'arrival' });
            }
            active();
            if (reachPositionBlockMatches(start, target) && start.distanceTo(bot.entity.position) < 0.01) code = 'already_at_goal';
        } catch (error) {
            const cancelled = isActionCancelled(bot, owner) || error.name === 'ReachCancelledError';
            code = cancelled ? 'cancelled' : error.navigation?.code ?? 'runtime_error';
            status = cancelled ? 'cancelled' : ['search_limit', 'no_progress'].includes(code) ? 'stalled' : 'blocked';
            reason = error.message;
            lastSearch = { ...lastSearch, ...error.navigation };
        }
        const finalPosition = observation?.position ?? snapshotPosition();
        const feet = bot.entity.position.floored();
        const { edits, scaffolds, unconfirmedScaffolds } = navigationEditSnapshot(bot);
        const diagnostics = { phase: status === 'reached' ? 'arrival' : lastSearch?.phase ?? 'movement',
            target: { x: target.x, y: target.y, z: target.z, block: target.floored() },
            finalPosition, distance: bot.entity.position.distanceTo(target), displacement: start.distanceTo(bot.entity.position),
            feet: observation?.feet ?? bot.blockAt(feet)?.name ?? null, head: observation?.head ?? bot.blockAt(feet.offset(0, 1, 0))?.name ?? null,
            support: observation?.support ?? bot.blockAt(feet.offset(0, -1, 0))?.name ?? null,
            onGround: observation?.onGround ?? bot.entity.onGround === true, velocity: observation?.velocity ?? bot.entity.velocity ?? null,
            lastSearch: reachPositionSearchSummary(lastSearch), physicsTicks: observation?.physicsTicks ?? 0,
            ...(lastSearch?.hazard ? { hazard: lastSearch.hazard, currentHazard: lastSearch.currentHazard } : {}),
            observedAt: observation?.observedAt ?? new Date().toISOString() };
        const retainedScaffolds = scaffolds.map(({ position, block }) => ({ ...position, block, reason: 'Confirmed scaffold was left in place.' }));
        return reachPositionResult(status, finalPosition, reason, edits, [...retainedScaffolds, ...unconfirmedScaffolds], arrived(), code, diagnostics);
    };
    return navigationPolicy() ? run() : runWithNavigationPolicy(bot, {
        allowDig, scaffold: allowScaffold ? 'leave' : 'forbid', scaffoldBlocks,
    }, run);
}

async function navigateToPosition(bot, options) {
    const { scaffold = 'forbid', allowDig = false } = options;
    if (!['forbid', 'leave'].includes(scaffold)) {
        return reachPositionResult('blocked', bot?.entity?.position ?? null, 'Scaffold policy must be forbid or leave.');
    }
    return reachPosition(bot, { ...options, allowDig, allowScaffold: scaffold === 'leave' });
}

export async function goToPosition(bot, x, y, z, min_distance=2) {
    /**
     * Navigate to the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to navigate to. Must be a finite number.
     * @param {number} y, the y coordinate to navigate to. Must be a finite number.
     * @param {number} z, the z coordinate to navigate to. Must be a finite number.
     * @param {number} distance, the distance to keep from the position. Defaults to 2.
     * @returns {Promise<boolean>} true if the position was reached, false otherwise.
     * @example
     * let position = world.getNearestBlock(bot, "oak_log", 64).position;
     * await skills.goToPosition(bot, position.x, position.y, position.z + 20);
     **/
    if (x && typeof x === 'object' && y === undefined && z === undefined) return navigateToPosition(bot, x);
    validateTargetCall(bot, x, y, z, 'skills.goToPosition(bot, x, y, z, min_distance = 2)');
    if (!Number.isFinite(min_distance) || min_distance < 0) throw new TypeError('skills.goToPosition(bot, x, y, z, min_distance = 2): min_distance must be finite and nonnegative.');
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
        log(bot, `Teleported to ${x}, ${y}, ${z}.`);
        return true;
    }

    try {
        await goToGoal(bot, new pf.goals.GoalNear(x, y, z, min_distance));
        const distance = bot.entity.position.distanceTo(new Vec3(x, y, z));
        if (distance <= min_distance+1) {
            log(bot, `You have reached at ${x}, ${y}, ${z}.`);
            return true;
        }
        else {
            return failSkill(bot, 'target_unreachable', `Unable to reach ${x}, ${y}, ${z}, you are ${Math.round(distance)} blocks away.`);
        }
    } catch (err) {
        return failSkill(bot, err?.navigation?.code ?? 'route_failed', `Pathfinding stopped: ${err.message}.`,
            err?.navigation ? { diagnostics: err.navigation } : {});
    }
}

export async function goToNearestBlock(bot, blockType,  min_distance=2, range=64) {
    /**
     * Navigate to the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to navigate to.
     * @param {number} min_distance, the distance to keep from the block. Defaults to 2.
     * @param {number} range, the range to look for the block. Defaults to 64.
     * @returns {Promise<boolean>} true if the block was reached, false otherwise.
     * @example
     * await skills.goToNearestBlock(bot, "oak_log", 2, 64);
     * **/
    const MAX_RANGE = 512;
    if (range > MAX_RANGE) {
        log(bot, `Maximum search range capped at ${MAX_RANGE}. `);
        range = MAX_RANGE;
    }
    let block = null;
    if (blockType === 'water' || blockType === 'lava') {
        let blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType && block.metadata === 0, range, 1);
        if (blocks.length === 0) {
            log(bot, `Could not find any source ${blockType} in ${range} blocks, looking for uncollectable flowing instead...`);
            blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType, range, 1);
        }
        block = blocks[0];
    }
    else {
        block = world.getNearestBlock(bot, blockType, range);
    }
    if (!block) {
        return failSkill(bot, 'target_not_found', `Could not find any ${blockType} in ${range} blocks.`);
    }
    log(bot, `Found ${blockType} at ${block.position}. Navigating...`);
    return await goToPosition(bot, block.position.x, block.position.y, block.position.z, min_distance);
}

export async function goToNearestEntity(bot, entityType, min_distance=2, range=64) {
    /**
     * Navigate to the nearest entity of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} entityType, the type of entity to navigate to.
     * @param {number} min_distance, the distance to keep from the entity. Defaults to 2.
     * @param {number} range, the range to look for the entity. Defaults to 64.
     * @returns {Promise<boolean>} true if the entity was reached, false otherwise.
     **/
    let entity = world.getNearestEntityWhere(bot, entity => entity.name === entityType, range);
    if (!entity) {
        return entityTargetNotFound(bot, entityType, range, `Could not find any ${entityType} in ${range} blocks`);
    }
    let distance = bot.entity.position.distanceTo(entity.position);
    log(bot, `Found ${entityType} ${distance} blocks away.`);
    return await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z, min_distance);
}

const EXPLORE_TURNS = [0, 1, -1, 2, -2, 3, -3].map(turn => turn * Math.PI / 4);
// Navigation codes that mean "this direction does not get anywhere": the wander loop turns to the
// next heading. A stalled step (no_progress, also a route that keeps entering water or powder snow)
// ended the whole search after one step and never reached a sheep (mindcraft-qa 2026-11-29, 6 runs).
const EXPLORE_STEP_FAILURE_CODES = new Set(['route_not_found', 'search_limit', 'no_progress']);
// Consecutive calls that start where the previous one ended keep its origin and heading.
const exploreTrails = new WeakMap();

// Feet position on the topmost ground of a loaded column, scanned from the world top so a bot
// underground still aims at the real surface. Trunks, water and lava return null so wandering
// turns elsewhere: open-water recovery cannot find a landing.
function exploreSurfaceTarget(bot, x, z) {
    const column = new Vec3(Math.floor(x), 0, Math.floor(z));
    const minY = bot.game?.minY ?? -64;
    for (let y = minY + (bot.game?.height ?? 384) - 1; y >= minY; y--) {
        const block = bot.blockAt(column.offset(0, y, 0));
        if (!block) return null;
        if (block.name === 'water' || block.name === 'lava' || block.name.endsWith('_log')) return null;
        if (block.boundingBox !== 'block' || block.name.endsWith('_leaves')) continue;
        return { x: column.x, y: y + 1, z: column.z };
    }
    return null;
}

export async function exploreUntilBlock(bot, options = {}) {
    /**
     * Wander outward until one of the given block types is loaded within searchRadius, e.g. bell or hay_block to find a village. 構造物探しの探索移動。
     * @param {MinecraftBot} bot - Pass bot first.
     * @param {object} options - Named options.
     * @param {string[]} options.blockTypes - Block names to look for; any one ends the search.
     * @param {number} options.searchRadius - Observation radius checked before each step, default 64.
     * @param {number} options.stepDistance - Horizontal distance of each wander step, default 32.
     * @param {number} options.timeoutMs - Search time budget, default 300000.
     * @returns {Promise<object>} found returns {ok:true,status:'found',block:{name,position},steps,failedSteps,travelled,elapsedMs}; otherwise ok:false with status not_found (timeout), blocked (seven consecutive directions without progress: no dry ground, unreachable, or the step stalled) or cancelled, plus lastStepFailure {code,reason,navigation} of the last failed step or null. travelled is measured from the trail origin, which a call starting where the previous exploreUntilBlock/exploreUntilEntity call ended keeps. It does not approach the found block.
     * @example
     * const result = await skills.exploreUntilBlock(bot, { blockTypes: ['bell', 'hay_block'] });
     **/
    const { blockTypes, searchRadius = 64, stepDistance = 32, timeoutMs = 300000 } = options ?? {};
    if (!Array.isArray(blockTypes) || blockTypes.length === 0) throw new TypeError('skills.exploreUntilBlock(bot, options): blockTypes must be a nonempty array of block names.');
    const unknown = blockTypes.filter(name => !Number.isInteger(mc.getBlockId(name)));
    if (unknown.length) throw new TypeError(`skills.exploreUntilBlock(bot, options): unknown block types ${unknown.join(', ')}.`);
    return exploreUntil(bot, { targets: blockTypes, stepDistance, timeoutMs, find: () => {
        const block = world.getNearestBlocks(bot, blockTypes, searchRadius, 1)[0];
        return block ? { block: { name: block.name, position: { x: block.position.x, y: block.position.y, z: block.position.z } } } : null;
    } });
}

export async function exploreUntilEntity(bot, options = {}) {
    /**
     * Wander outward until one of the given entity types is observed within searchRadius, e.g. sheep or cow. Mob探しの探索移動。
     * @param {MinecraftBot} bot - Pass bot first.
     * @param {object} options - Named options.
     * @param {string[]} options.entityTypes - Entity names to look for; any one ends the search.
     * @param {number} options.searchRadius - Observation radius checked before each step, default 64.
     * @param {number} options.stepDistance - Horizontal distance of each wander step, default 32.
     * @param {number} options.timeoutMs - Search time budget, default 300000.
     * @returns {Promise<object>} found returns {ok:true,status:'found',entity:{id,name,position,distance},steps,failedSteps,travelled,elapsedMs} for the nearest listed entity; otherwise the same failures as exploreUntilBlock. It does not approach the found entity.
     * @example
     * const result = await skills.exploreUntilEntity(bot, { entityTypes: ['sheep'] });
     **/
    const { entityTypes, searchRadius = 64, stepDistance = 32, timeoutMs = 300000 } = options ?? {};
    if (!Array.isArray(entityTypes) || entityTypes.length === 0) throw new TypeError('skills.exploreUntilEntity(bot, options): entityTypes must be a nonempty array of entity names.');
    const unknown = entityTypes.filter(name => !Number.isInteger(mc.getEntityId(name)));
    if (unknown.length) throw new TypeError(`skills.exploreUntilEntity(bot, options): unknown entity types ${unknown.join(', ')}.`);
    return exploreUntil(bot, { targets: entityTypes, stepDistance, timeoutMs, find: () => {
        const entity = world.getNearbyEntities(bot, searchRadius).find(candidate => candidate !== bot.entity && entityTypes.includes(candidate.name));
        return entity ? { entity: entitySummary(bot, entity) } : null;
    } });
}

// The wander loop shared by block and entity searches: find() is checked before each step and
// returns the found fields or null. Both searches continue the same trail.
async function exploreUntil(bot, { targets, find, stepDistance, timeoutMs }) {
    const context = getActionContext(bot);
    const startedAt = Date.now();
    const position = () => bot.entity.position;
    const flat = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
    const trail = exploreTrails.get(bot);
    const resumed = trail && flat(trail.end, position()) <= 2 * stepDistance;
    const start = resumed ? trail.origin : position().clone();
    const visited = resumed ? trail.visited : [position().clone()];
    let heading = resumed ? trail.heading : Math.random() * 2 * Math.PI;
    let steps = 0;
    let failures = 0;
    let lastFailure = null;
    let failedSteps = 0;
    let lastStepFailure = null;
    const summary = () => ({ steps, failedSteps, travelled: Math.round(flat(position(), start)), elapsedMs: Date.now() - startedAt });
    const failure = () => ({ lastStepFailure, ...summary() });
    const finish = result => {
        exploreTrails.set(bot, { origin: start, end: position().clone(), heading, visited });
        log(bot, JSON.stringify(result));
        return result;
    };
    while (true) {
        const found = find();
        if (found) return finish({ ok: true, status: 'found', ...found, ...summary() });
        if (isActionCancelled(bot, context)) return finish({ ok: false, status: 'cancelled', code: 'cancelled', reason: 'Exploration cancelled.', ...failure() });
        if (Date.now() - startedAt >= timeoutMs) return finish({ ok: false, status: 'not_found', code: 'timeout',
            reason: `No ${targets.join('/')} found within ${timeoutMs}ms of exploration.`, ...failure() });
        // Head away from the start so the search keeps reaching new chunks; after a failed step try
        // the next offset from that outward direction instead of reversing the whole walk.
        const before = position().clone();
        const away = flat(before, start) >= stepDistance ? Math.atan2(before.z - start.z, before.x - start.x) : heading;
        let target = null;
        for (; failures < EXPLORE_TURNS.length && !target; failures += target ? 0 : 1) {
            const angle = away + EXPLORE_TURNS[failures] + (failures === 0 ? (Math.random() - 0.5) * Math.PI / 3 : 0);
            target = exploreSurfaceTarget(bot, before.x + Math.cos(angle) * stepDistance, before.z + Math.sin(angle) * stepDistance);
            if (!target) lastFailure = { code: 'no_ground', reason: 'No loaded dry ground in the remaining wander directions.' };
            // Ground more than a step below is a cliff or a frozen sea behind a long fall, not a leg: from a
            // snow peak every route aimed there spent its budget and 5 of 8 headings found no sheep
            // (mindcraft-qa cooked, seed 1626273322563988).
            else if (before.y - target.y > stepDistance) {
                target = null;
                lastFailure = { code: 'no_ground', reason: `The ground in the remaining wander directions is a cliff more than ${stepDistance} blocks below.` };
            }
        }
        if (!target) return finish({ ok: false, status: 'blocked', code: lastFailure?.code ?? 'no_progress',
            reason: `Exploration found no way forward in ${EXPLORE_TURNS.length} directions${lastFailure ? `: ${lastFailure.reason}` : '.'}`, ...failure() });
        steps++;
        // An XZ-only goal lets the route follow caves downward, so aim at the column's surface instead.
        // A step that is unreachable or stalls counts as a failed direction and the next heading is
        // tried; movement it made before failing still counts. Other errors are raised.
        try {
            // The exploration's own budget also bounds the step it is in.
            await goToGoal(bot, new pf.goals.GoalNear(target.x, target.y, target.z, 3), null,
                { maxDurationMs: Math.max(1, timeoutMs - (Date.now() - startedAt)) });
        } catch (err) {
            const code = err?.navigation?.code;
            if (isActionCancelled(bot, context)) return finish({ ok: false, status: 'cancelled', code: 'cancelled', reason: 'Exploration cancelled.', ...failure() });
            if (!EXPLORE_STEP_FAILURE_CODES.has(code)) throw err;
            failedSteps++;
            lastFailure = lastStepFailure = { code, reason: String(err?.message ?? err), navigation: err.navigation };
        }
        const moved = flat(position(), before);
        const newGround = visited.every(point => flat(position(), point) >= stepDistance / 2);
        if (moved >= stepDistance / 4 && newGround) {
            visited.push(position().clone());
            heading = Math.atan2(position().z - before.z, position().x - before.x);
            failures = 0;
        } else {
            if (moved >= stepDistance / 4) {
                lastFailure = { code: 'search_limit', reason: 'Exploration returned to previously visited ground.' };
            }
            failures++;
        }
    }
}

export async function goToPlayer(bot, username, distance=3) {
    /**
     * Navigate to the given player.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to navigate to.
     * @param {number} distance, the goal distance to the player.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.goToPlayer(bot, "player");
     **/
    if (bot.username === username) {
        log(bot, `You are already at ${username}.`);
        return true;
    }
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + username);
        log(bot, `Teleported to ${username}.`);
        return true;
    }

    bot.modes.pause('self_defense');
    bot.modes.pause('cowardice');
    let player = bot.players?.[username]?.entity
    if (!player) {
        return failSkill(bot, 'target_not_found', `Could not find ${username}.`);
    }

    distance = Math.max(distance, 0.5);
    const goal = new pf.goals.GoalFollow(player, distance);

    try {
        await goToGoal(bot, goal, true);
    } catch (err) {
        return failSkill(bot, 'route_failed', `Could not reach ${username}: ${err.message}.`);
    }

    log(bot, `You have reached ${username}.`);
    return true;
}


export async function followPlayer(bot, username, distance=4) {
    /**
     * Follow the given player endlessly. Will not return until the code is manually stopped.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to follow.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.followPlayer(bot, "player");
     **/
    let player = bot.players?.[username]?.entity
    if (!player)
        return failSkill(bot, 'target_not_found', `Could not find ${username}.`, { playerName: username });

    const move = routeMovements(bot);
    const run = async hazardWatch => {
        const followGoal = new pf.goals.GoalFollow(player, distance);
        const owner = operationContext() ?? getActionContext(bot);
        let doorCheckInterval = null;
        try {
            await awaitNavigationLanding(bot);
            await hazardWatch.recover(followGoal);
            if (isActionCancelled(bot, owner)) return false;
            doorCheckInterval = navigationPolicy() || operationContext()?.nativeNavigationNoEdits
                ? null : startDoorInterval(bot);

            hazardWatch.setGoal(followGoal);
            log(bot, `You are now actively following player ${username}.`);

            while (!isActionCancelled(bot, owner)) {
                await new Promise(resolve => setTimeout(resolve, 250));
                await hazardWatch.resume();
                if (isActionCancelled(bot, owner)) break;
                // in cheat mode, if the distance is too far, teleport to the player
                const distance_from_player = bot.entity.position.distanceTo(player.position);

                const teleport_distance = 100;
                const ignore_modes_distance = 30;
                const nearby_distance = distance + 2;

                if (distance_from_player > teleport_distance && bot.modes.isOn('cheat')) {
                    // teleport with cheat mode
                    await goToPlayer(bot, username);
                }
                else if (distance_from_player > ignore_modes_distance) {
                    // these modes slow down the bot, and we want to catch up
                    bot.modes.pause('item_collecting');
                    bot.modes.pause('hunting');
                    bot.modes.pause('torch_placing');
                }
                else if (distance_from_player <= ignore_modes_distance) {
                    bot.modes.unpause('item_collecting');
                    bot.modes.unpause('hunting');
                    bot.modes.unpause('torch_placing');
                }

                if (distance_from_player <= nearby_distance) {
                    clearInterval(doorCheckInterval);
                    doorCheckInterval = null;
                    bot.modes.pause('elbow_room');
                }
                else {
                    if (!doorCheckInterval) {
                        doorCheckInterval = navigationPolicy() || operationContext()?.nativeNavigationNoEdits
                            ? null : startDoorInterval(bot);
                    }
                    bot.modes.unpause('elbow_room');
                }
            }
            return failSkill(bot, 'cancelled', 'Following was cancelled.', { status: 'cancelled' });
        } catch (error) {
            if (error.name === 'ReachCancelledError' || isActionCancelled(bot, owner)) return failSkill(bot, 'cancelled', 'Following was cancelled.', { status: 'cancelled' });
            return failSkill(bot, error.navigation?.code ?? 'runtime_error', error.message, { navigation: error.navigation });
        } finally {
            clearInterval(doorCheckInterval);
        }
    };
    return navigate(bot, null, { movementOverride: move, continuous: { run } });
}


export async function moveAway(bot, distance) {
    /**
     * Move away from current position in any direction.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     * @example
     * await skills.moveAway(bot, 8);
     **/
    const pos = bot.entity.position;
    let goal = new pf.goals.GoalNear(pos.x, pos.y, pos.z, distance);
    let inverted_goal = new pf.goals.GoalInvert(goal);

    if (bot.modes.isOn('cheat')) {
        const move = routeMovements(bot);
        const path = await bot.pathfinder.getPathTo(move, inverted_goal, 10000);
        let last_move = path.path[path.path.length-1];
        if (last_move) {
            let x = Math.floor(last_move.x);
            let y = Math.floor(last_move.y);
            let z = Math.floor(last_move.z);
            bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
            return true;
        }
    }

    await goToGoal(bot, inverted_goal);
    let new_pos = bot.entity.position;
    log(bot, `Moved away from ${pos.floored()} to ${new_pos.floored()}.`);
    return true;
}

export async function moveAwayFromEntity(bot, entity, distance=16) {
    /**
     * Move away from the given entity.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to move away from.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     **/
    let goal = new pf.goals.GoalFollow(entity, distance);
    let inverted_goal = new pf.goals.GoalInvert(goal);
    await goToGoal(bot, inverted_goal);
    return true;
}

export async function avoidEnemies(bot, distance=16) {
    /**
     * Move a given distance away from all nearby enemy mobs.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     * @example
     * await skills.avoidEnemies(bot, 8);
     **/
    const movement = routeMovements(bot);
    movement.canDig = false;
    movement.allow1by1towers = false;
    const run = async hazardWatch => {
        const owner = operationContext() ?? getActionContext(bot);
        let key = null;
        let pathFailure = null;
        const { progress } = hazardWatch;
        // Time spent recovering from a hazard does not count against the retreat.
        const retreatLimit = progress.deadline('retreat', 30_000);
        const clearanceStall = progress.deadline('retreat_clearance', 5_000, ['clearance', 'hazard_recovered']);
        const onPath = result => {
            if (['noPath', 'timeout'].includes(result?.status)) pathFailure = result.status;
        };
        bot.on('path_update', onPath);
        try {
            while (!isActionCancelled(bot, owner)) {
                const beforeRecovery = Date.now();
                if (await hazardWatch.resume()) {
                    pathFailure = null;
                    retreatLimit.pause(Date.now() - beforeRecovery);
                }
                if (isActionCancelled(bot, owner)) return false;
                const enemies = await world.getNearbyThreats(bot, distance);
                if (isActionCancelled(bot, owner)) return false;
                if (!enemies.length) {
                    log(bot, `No threatening enemies remain within ${distance} blocks.`);
                    return true;
                }
                const clearance = Math.min(...enemies.map(enemy => bot.entity.position.distanceTo(enemy.position)));
                progress.closer('clearance', -clearance, 0.5, { first: true });
                if (pathFailure || retreatLimit.expired() || clearanceStall.expired()) {
                    return failSkill(bot, 'retreat_stopped', `Retreat stopped: ${pathFailure ?? (retreatLimit.expired() ? 'time limit' : 'no distance progress')}.`);
                }
                const nextKey = enemies.map(enemy => `${enemy.id}:${Math.floor(enemy.position.x)},${Math.floor(enemy.position.y)},${Math.floor(enemy.position.z)}`).sort().join(';');
                if (nextKey !== key) {
                    const goal = allRetreatGoals(enemies.map(enemy => {
                        const p = enemy.position;
                        return new pf.goals.GoalInvert(new pf.goals.GoalNear(p.x, p.y, p.z, distance + 1));
                    }));
                    if (key === null) await hazardWatch.recover(goal);
                    if (isActionCancelled(bot, owner)) return false;
                    hazardWatch.setGoal(goal);
                    key = nextKey;
                }
                await new Promise(resolve => setTimeout(resolve, 250));
            }
            return false;
        } catch (error) {
            if (error.name === 'ReachCancelledError' || isActionCancelled(bot, owner)) return false;
            return failSkill(bot, error.navigation?.code ?? 'runtime_error', error.message, { navigation: error.navigation });
        } finally {
            bot.removeListener('path_update', onPath);
        }
    };
    return navigate(bot, null, { movementOverride: movement, continuous: { run } });
}

export async function stay(bot, seconds=30) {
    /**
     * Stay in the current position until interrupted. Disables all modes.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} seconds, the number of seconds to stay. Defaults to 30. -1 for indefinite.
     * @returns {Promise<boolean>} true if the bot stayed, false otherwise.
     * @example
     * await skills.stay(bot);
     **/
    bot.modes.pause('self_preservation');
    bot.modes.pause('cowardice');
    bot.modes.pause('self_defense');
    bot.modes.pause('hunting');
    bot.modes.pause('torch_placing');
    bot.modes.pause('item_collecting');
    let start = Date.now();
    while (!bot.interrupt_code && (seconds === -1 || Date.now() - start < seconds*1000)) {
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    log(bot, `Stayed for ${(Date.now() - start)/1000} seconds.`);
    return true;
}

export async function useDoor(bot, door_pos=null, options={}) {
    /**
     * Use a wooden door or fence gate, optionally setting its open state without crossing.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Vec3} door_pos, the position of the door to use. If null, the nearest door will be used.
     * @param {object} options, optional { open: boolean }; omission keeps open/traverse/close behavior.
     * @returns {Promise<boolean>} true if the door was used, false otherwise.
     * @example
     * let door = world.getNearestBlock(bot, "oak_door", 16).position;
     * await skills.useDoor(bot, door);
     **/
    if (!options || typeof options !== 'object' || Array.isArray(options)
        || (Object.hasOwn(options, 'open') && typeof options.open !== 'boolean')) {
        throw new TypeError('skills.useDoor options.open must be a boolean when supplied.');
    }
    const species = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'bamboo', 'crimson', 'warped'];
    const usable = new Set(species.flatMap(name => [`${name}_door`, `${name}_fence_gate`]));
    if (!door_pos) {
        door_pos = [...usable].map(name => world.getNearestBlock(bot, name, 16)).filter(Boolean)
            .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))[0]?.position;
    } else {
        door_pos = Vec3(door_pos.x, door_pos.y, door_pos.z);
    }
    if (!door_pos) {
        return failSkill(bot, 'target_not_found', `Could not find a door to use.`);
    }

    let forwardEnabled = false;
    try {
        if (!await goToPosition(bot, door_pos.x, door_pos.y, door_pos.z, 1)) return false;
        let doorBlock = bot.blockAt(door_pos);
        const isOpen = block => block?.getProperties?.().open === true;
        if (!doorBlock || !usable.has(doorBlock.name)) {
            return failSkill(bot, 'target_not_found', `Could not find a wooden door or fence gate at ${door_pos}.`);
        }
        if (Object.hasOwn(options, 'open')) {
            if (typeof doorBlock.getProperties?.().open !== 'boolean') {
                return failSkill(bot, 'target_unknown', `Door or gate state is unknown at ${door_pos}.`);
            }
            if (isOpen(doorBlock) === options.open) return true;
            const changed = waitForBlockUpdate(bot, door_pos,
                block => block?.name === doorBlock.name && block.getProperties?.().open === options.open,
                INTERACTION_CONFIRM_TIMEOUT_MS);
            try {
                await bot.lookAt(door_pos);
                await bot.activateBlock(doorBlock);
                const confirmed = await changed.promise;
                if (!confirmed || bot.interrupt_code) {
                    return failSkill(bot, 'unconfirmed', `Could not confirm ${options.open ? 'opening' : 'closing'} the door or gate at ${door_pos}.`);
                }
                // A gate closes onto a mob standing in its cell; that mob is in the gateway, not on either side.
                const occupants = options.open ? [] : entitiesInCell(bot, door_pos);
                if (occupants.length) {
                    const reason = `Closed at ${door_pos}, but these entities overlap its cell and are not on either side: ${occupants.join('; ')}.`;
                    log(bot, reason);
                    reportSkillOutcome({ ok: true, status: 'complete', reason, occupants });
                }
                return true;
            } finally { changed.cleanup(); }
        }
        if (!isOpen(doorBlock)) {
            const opening = waitForBlockUpdate(bot, door_pos, isOpen, INTERACTION_CONFIRM_TIMEOUT_MS);
            try {
                await bot.lookAt(door_pos);
                await bot.activateBlock(doorBlock);
                if (!await opening.promise || bot.interrupt_code) {
                    return failSkill(bot, 'unconfirmed', `Could not confirm opening the door at ${door_pos}.`);
                }
            } finally {
                opening.cleanup();
            }
            doorBlock = bot.blockAt(door_pos);
        }
        if (bot.interrupt_code) return false;
        if (!isOpen(doorBlock)) return failSkill(bot, 'unconfirmed', `Could not confirm the door at ${door_pos} is open.`);

        bot.setControlState('forward', true);
        forwardEnabled = true;
        await new Promise(resolve => setTimeout(resolve, 600));
        if (bot.interrupt_code) return false;
        bot.setControlState('forward', false);
        forwardEnabled = false;
        doorBlock = bot.blockAt(door_pos);
        if (isOpen(doorBlock)) await bot.activateBlock(doorBlock);

        log(bot, `Used door at ${door_pos}.`);
        return true;
    } catch (err) {
        return failSkill(bot, 'action_error', `Failed to use door at ${door_pos}: ${err.message}.`);
    } finally {
        if (forwardEnabled) {
            try { bot.setControlState('forward', false); } catch (err) {}
        }
    }
}

const SKIP_NIGHT_BED_RADIUS = 64;
const SKIP_NIGHT_WAIT_MS = 60000;
const BED_SITE_RADIUS = 6;
const BED_SITE_ATTEMPTS = 3;
const BED_PICKUP_WAIT_MS = 3000;
// Cells a bed may replace; matches the plants block_placement accepts as empty.
const BED_SITE_OPEN = new Set(['air', 'cave_air', 'short_grass', 'tall_grass', 'fern', 'dead_bush', 'snow']);
const BED_FACINGS = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };

function bedSites(bot) {
    const origin = bot.entity.position.floored();
    const occupied = new Set([origin.toString(), origin.offset(0, 1, 0).toString()]);
    const open = position => {
        const block = bot.blockAt(position);
        return !!block && BED_SITE_OPEN.has(block.name) && !occupied.has(position.toString());
    };
    const clear = position => { const block = bot.blockAt(position); return !!block && block.boundingBox !== 'block'; };
    const floor = position => { const block = bot.blockAt(position); return !!block && block.boundingBox === 'block'; };
    const sites = [];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -BED_SITE_RADIUS; dx <= BED_SITE_RADIUS; dx++) for (let dz = -BED_SITE_RADIUS; dz <= BED_SITE_RADIUS; dz++) {
        const foot = origin.offset(dx, dy, dz);
        if (!open(foot) || !floor(foot.offset(0, -1, 0)) || !clear(foot.offset(0, 1, 0))) continue;
        for (const [facing, [fx, fz]] of Object.entries(BED_FACINGS)) {
            const head = foot.offset(fx, 0, fz);
            if (open(head) && floor(head.offset(0, -1, 0)) && clear(head.offset(0, 1, 0))) {
                const plants = [foot, head].filter(cell => bot.blockAt(cell).name !== 'air' && bot.blockAt(cell).name !== 'cave_air');
                sites.push({ position: foot, facing, plants, distance: Math.hypot(dx, dy, dz) });
            }
        }
    }
    // Plant-free floor first: the server refused beds clicked into short grass in isolated play.
    sites.sort((a, b) => (a.plants.length > 0) - (b.plants.length > 0) || a.distance - b.distance);
    // Each retry uses a different foot cell; a failed cell rarely works with another facing.
    const seen = new Set();
    return sites.filter(site => !seen.has(site.position.toString()) && seen.add(site.position.toString()));
}

function bedCount(bot, name) {
    return bot.inventory.items().filter(item => item.name === name).reduce((sum, item) => sum + item.count, 0);
}

export async function skipNight(bot, { waitMs = SKIP_NIGHT_WAIT_MS } = {}) {
    /**
     * Sleep through the night: use the nearest placed bed within 64 blocks, otherwise place a carried bed nearby. Gets up after waitMs if the night does not pass, and picks a bed it placed back up.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true only if the night passed.
     * @example
     * await skills.skipNight(bot);
     **/
    if (!world.isSleepableNight(bot)) {
        return failSkill(bot, 'not_night', `There is no night to skip: timeOfDay ${bot.time?.timeOfDay ?? 'unknown'} in ${bot.game?.dimension ?? 'an unknown dimension'}.`);
    }
    const context = getActionContext(bot);
    let bed = null;
    let placed = null;
    let unreachable = null;
    const found = bot.findBlocks({ matching: block => block.name.endsWith('_bed'), maxDistance: SKIP_NIGHT_BED_RADIUS, count: 1 });
    if (found.length) {
        if (await goToPosition(bot, found[0].x, found[0].y, found[0].z)) bed = bot.blockAt(found[0]);
        else unreachable = found[0];
    }
    if (!bed) {
        if (isActionCancelled(bot, context)) return failSkill(bot, 'cancelled', 'Going to bed was interrupted.');
        const carried = bot.inventory.items().find(item => item.name.endsWith('_bed'));
        if (!carried) {
            return unreachable
                ? failSkill(bot, 'route_failed', `Could not reach the bed at ${unreachable} and no bed is carried.`, { bedPosition: { x: unreachable.x, y: unreachable.y, z: unreachable.z } })
                : failSkill(bot, 'target_not_found', `No bed within ${SKIP_NIGHT_BED_RADIUS} blocks and no bed in inventory.`);
        }
        const before = bedCount(bot, carried.name);
        for (const site of bedSites(bot).slice(0, BED_SITE_ATTEMPTS)) {
            const { x, y, z } = site.position;
            for (const plant of site.plants) await breakBlockAt(bot, plant.x, plant.y, plant.z);
            if (await placeBlock(bot, carried.name, x, y, z, { facing: site.facing })) {
                placed = { name: carried.name, position: { x, y, z }, before };
                bed = bot.blockAt(site.position);
                break;
            }
            if (isActionCancelled(bot, context)) return failSkill(bot, 'cancelled', 'Placing the bed was interrupted.');
        }
        if (!bed) return failSkill(bot, 'placement_failed', `Could not place ${carried.name} on open floor within ${BED_SITE_RADIUS} blocks.`);
    }
    const bedDetail = () => ({ bed: { name: bed.name, position: { x: bed.position.x, y: bed.position.y, z: bed.position.z },
        placed: !!placed, recovered: placed ? placed.recovered ?? false : null } });
    const recover = async () => {
        if (!placed) return;
        const { x, y, z } = placed.position;
        if (await breakBlockAt(bot, x, y, z)) {
            // The dropped bed spawns as an item entity a moment after the break is confirmed.
            const deadline = Date.now() + BED_PICKUP_WAIT_MS;
            while (bedCount(bot, placed.name) < placed.before && Date.now() < deadline) {
                if (bot.nearestEntity(entity => entity.name === 'item' && bot.entity.position.distanceTo(entity.position) < 8)) await pickupNearbyItems(bot);
                else await new Promise(resolve => setTimeout(resolve, 100));
            }
        }
        placed.recovered = bedCount(bot, placed.name) >= placed.before;
        log(bot, placed.recovered ? `Picked the ${placed.name} back up.` : `The ${placed.name} at ${x}, ${y}, ${z} was not recovered.`);
    };
    try {
        await bot.sleep(bed);
    } catch (error) {
        await recover();
        return failSkill(bot, 'sleep_rejected', `Could not sleep: ${error?.message ?? error}.`, bedDetail());
    }
    log(bot, `You are in bed.`);
    const sleptAt = Date.now();
    let cancelled = false;
    while (bot.isSleeping) {
        if (isActionCancelled(bot, context)) { cancelled = true; break; }
        if (Date.now() - sleptAt >= waitMs) break;
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (bot.isSleeping) await bot.wake().catch(() => {});
    const inBedSeconds = Math.round((Date.now() - sleptAt) / 1000);
    if (cancelled) return failSkill(bot, 'cancelled', 'Sleeping was interrupted; left the bed.', bedDetail());
    // The skipped-time update can trail the wake packet.
    for (let i = 0; i < 4 && world.isSleepableNight(bot); i++) await new Promise(resolve => setTimeout(resolve, 250));
    const skipped = !world.isSleepableNight(bot);
    await recover();
    if (!skipped) {
        return failSkill(bot, 'night_not_skipped', `Got up after ${inBedSeconds}s in bed; the night did not pass, likely because other players are awake.`, bedDetail());
    }
    log(bot, `The night passed.`);
    reportSkillOutcome({ ok: true, status: 'complete', reason: 'The night passed.', ...bedDetail() });
    return true;
}

export async function tillAndSow(bot, x, y, z, seedType=null) {
    /**
     * Till the ground at the given position and plant the given seed type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to till.
     * @param {number} y, the y coordinate to till.
     * @param {number} z, the z coordinate to till.
     * @param {string} seedType, a seed item name or supported crop name. Defaults to none, which will only till the ground.
     * @returns {Promise<boolean>} true if tilling succeeded and any requested planting was confirmed, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.tillAndSow(bot, position.x, position.y - 1, position.z, "wheat_seeds");
     **/
    let pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
    let block = bot.blockAt(pos);
    const requestedPlant = seedType;
    const plantingItem = seedType
        ? (CROPS[seedType]?.seed ?? (seedType.endsWith('seed') && !seedType.endsWith('seeds') ? `${seedType}s` : seedType))
        : null;
    const cropName = seedType ? (CROPS[seedType] ? seedType : Object.entries(CROPS).find(([, crop]) => crop.seed === plantingItem)?.[0]) : null;
    log(bot, `Planting ${requestedPlant} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);

    if (bot.modes.isOn('cheat')) {
        if (block.name !== 'farmland' && !await performAndConfirmBlockUpdate(bot, pos, 'farmland', () => placeBlock(bot, 'farmland', x, y, z))) {
            return failSkill(bot, 'unconfirmed', `Could not confirm farmland at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
        }
        if (plantingItem) {
            const desiredCrop = cropName ?? plantingItem;
            const cropPosition = pos.offset(0, 1, 0);
            if (bot.blockAt(cropPosition)?.name !== desiredCrop &&
                !await performAndConfirmBlockUpdate(bot, cropPosition, desiredCrop, () => placeBlock(bot, desiredCrop, x, y+1, z))) {
                return failSkill(bot, 'unconfirmed', `Could not confirm planting ${plantingItem} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
            }
        }
        return true;
    }

    if (block.name !== 'grass_block' && block.name !== 'dirt' && block.name !== 'farmland') {
        return failSkill(bot, 'invalid_target', `Cannot till ${block.name}, must be grass_block or dirt.`);
    }
    let above = bot.blockAt(new Vec3(x, y+1, z));
    if (above.name !== 'air') {
        if (block.name === 'farmland') {
            if (!plantingItem || (cropName && above.name === cropName)) {
                log(bot, `Land is already farmed with ${above.name}.`);
                return true;
            }
            return failSkill(bot, 'blocked', `Land is already farmed with ${above.name}, not ${requestedPlant}.`);
        }
        let broken = await breakBlockAt(bot, x, y+1, z);
        if (!broken) {
            return failSkill(bot, 'blocked', `Cannot cannot break above block to till.`);
        }
    }
    // if distance is too far, move to the block
    if (bot.entity.position.distanceTo(block.position) > 4.5) {
        let pos = block.position;
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
    }
    if (block.name !== 'farmland') {
        let hoe = bot.inventory.items().find(item => item.name.includes('hoe'));
        let to_equip = hoe?.name || 'diamond_hoe';
        if (!await equip(bot, to_equip)) {
            return failSkill(bot, 'missing_tool', `Cannot till, no hoes.`);
        }
        await bot.activateBlock(block);
        log(bot, `Tilled block x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    
    if (plantingItem) {
        let equipped_seeds = await equip(bot, plantingItem);
        if (!equipped_seeds) {
            return failSkill(bot, 'missing_item', `No ${plantingItem} to plant.`, { itemName: plantingItem });
        }

        const cropPosition = pos.offset(0, 1, 0);
        const update = waitForBlockUpdate(bot, cropPosition, newBlock => cropName ? newBlock?.name === cropName : newBlock?.name !== 'air');
        try {
            await bot.activateBlock(block);
            if (!await update.promise) {
                return failSkill(bot, 'unconfirmed', `Could not confirm planting ${plantingItem} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
            }
        } finally {
            update.cleanup();
        }
        log(bot, `Planted ${plantingItem} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    return true;
}

export async function activateNearestBlock(bot, type, position=null) {
    /**
     * Activate the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} type, the type of block to activate.
     * @returns {Promise<boolean>} true if the block was activated, false otherwise.
     * @example
     * await skills.activateNearestBlock(bot, "lever");
     * **/
    let block = position == null ? world.getNearestBlock(bot, type, 16)
        : bot.blockAt(new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)));
    if (position != null && block?.name !== type) return failSkill(bot, 'target_not_found', `No ${type} at the requested position.`, { position });
    if (!block) {
        return failSkill(bot, 'target_not_found', `Could not find any ${type} to activate.`);
    }
    if (bot.entity.position.distanceTo(block.position) > 4.5) {
        const pos = block.position;
        if (position != null) {
            if (!await goToPosition(bot, pos.x, pos.y, pos.z, 4)) return false;
            block = bot.blockAt(pos);
            if (!block || block.name !== type) return failSkill(bot, 'target_changed', `The requested ${type} changed during approach.`, { position });
        } else {
            await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
        }
    }
    await bot.activateBlock(block);
    log(bot, `Activated ${type} at x:${block.position.x.toFixed(1)}, y:${block.position.y.toFixed(1)}, z:${block.position.z.toFixed(1)}.`);
    if (/_door$|_fence_gate$/.test(type)) {
        // A gate can close on a mob standing in its own cell; the mob is then neither inside nor
        // outside the pen (mindcraft-qa sheep-pen: a sheep at z=-309.6 in the gate at z=-310).
        const occupants = entitiesInCell(bot, block.position);
        if (occupants.length) log(bot, `Entities overlapping the ${type} cell: ${occupants.join('; ')}. They are in the gateway, not on either side.`);
    }
    return true;
}

/**
 * Helper function to find and navigate to a villager for trading
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager
 * @returns {Promise<Object|null>} the villager entity if found and reachable, null otherwise
 */
async function findAndGoToVillager(bot, id) {
    id = id+"";
    const entity = bot.entities[id];
    
    if (!entity) {
        log(bot, `Cannot find villager with id ${id}`);
        let entities = world.getNearbyEntities(bot, 16);
        let villager_list = "Available villagers:\n";
        for (let entity of entities) {
            if (entity.name === 'villager') {
                if (entity.metadata && entity.metadata[16] === 1) {
                    villager_list += `${entity.id}: baby villager\n`;
                } else {
                    const profession = world.getVillagerProfession(entity);
                    villager_list += `${entity.id}: ${profession}\n`;
                }
            }
        }
        if (villager_list === "Available villagers:\n") {
            failSkill(bot, 'target_not_found', `Cannot find villager with id ${id}; no villagers found nearby.`, { entityId: Number(id) });
            return null;
        }
        log(bot, villager_list);
        skillFailure('target_not_found', `Cannot find villager with id ${id}.`, { entityId: Number(id) });
        return null;
    }
    
    if (entity.entityType !== bot.registry.entitiesByName.villager.id) {
        failSkill(bot, 'wrong_target_type', 'Entity is not a villager', { entityId: Number(id) });
        return null;
    }
    
    if (entity.metadata && entity.metadata[16] === 1) {
        failSkill(bot, 'target_cannot_trade', 'This is either a baby villager or a villager with no job - neither can trade', { entityId: Number(id) });
        return null;
    }
    
    const distance = bot.entity.position.distanceTo(entity.position);
    if (distance > 4) {
        log(bot, `Villager is ${distance.toFixed(1)} blocks away, moving closer...`);
        try {
            const goal = new pf.goals.GoalFollow(entity, 2);
            await goToGoal(bot, goal);
            
            
            log(bot, 'Successfully reached villager');
        } catch (err) {
            failSkill(bot, 'route_failed', `Failed to reach villager - pathfinding error or villager moved: ${err?.message ?? err}`, { entityId: Number(id) });
            console.log(err);
            return null;
        }
    }
    
    return entity;
}

/**
 * Show available trades for a specified villager
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager to show trades for
 * @returns {Promise<boolean>} true if trades were shown successfully, false otherwise
 * @example
 * await skills.showVillagerTrades(bot, "123");
 */
export async function showVillagerTrades(bot, id, structured=false) {
    const villagerEntity = await findAndGoToVillager(bot, id);
    if (!villagerEntity) {
        return structured ? null : false;
    }
    
    try {
        const villager = await bot.openVillager(villagerEntity);
        
        if (!villager.trades || villager.trades.length === 0) {
            log(bot, 'This villager has no trades available - might be sleeping, a baby, or jobless');
            villager.close();
            return structured ? [] : false;
        }
        
        log(bot, `Villager has ${villager.trades.length} available trades:`);
        stringifyTrades(bot, villager.trades).forEach((trade, i) => {
            const tradeInfo = `${i + 1}: ${trade}`;
            console.log(tradeInfo);
            log(bot, tradeInfo);
        });
        
        const trades = villager.trades;
        villager.close();
        return structured ? trades.map((trade, index) => ({ index: index + 1, disabled: !!trade.disabled, uses: trade.uses ?? null,
            maxUses: trade.maxUses ?? null, input: (trade.inputItem1 ? [{ name: trade.inputItem1.name, count: trade.inputItem1.count }] : [])
                .concat(trade.inputItem2 ? [{ name: trade.inputItem2.name, count: trade.inputItem2.count }] : []),
            output: trade.outputItem ? { name: trade.outputItem.name, count: trade.outputItem.count } : null })) : true;
    } catch (err) {
        log(bot, 'Failed to open villager trading interface - they might be sleeping, a baby, or jobless');
        console.log('Villager trading error:', err.message);
        return structured ? null : false;
    }
}

/**
 * Trade with a specified villager
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager to trade with
 * @param {number} index - the index (1-based) of the trade to execute
 * @param {number} count - how many times to execute the trade (optional)
 * @returns {Promise<boolean>} true if trade was successful, false otherwise
 * @example
 * await skills.tradeWithVillager(bot, "123", "1", "2");
 */
export async function tradeWithVillager(bot, id, index, count) {
    const villagerEntity = await findAndGoToVillager(bot, id);
    if (!villagerEntity) {
        return false;
    }
    const tradeFailure = (villager, code, reason, detail = {}) => {
        villager?.close();
        return failSkill(bot, code, reason, { unit: 'trade', requestedQuantity: count, confirmedQuantity: 0, remainingQuantity: count, ...detail });
    };
    
    try {
        const villager = await bot.openVillager(villagerEntity);
        
        if (!villager.trades || villager.trades.length === 0) {
            return tradeFailure(villager, 'no_trades', 'This villager has no trades available - might be sleeping, a baby, or jobless');
        }
        
        const tradeIndex = parseInt(index) - 1; // Convert to 0-based index
        const trade = villager.trades[tradeIndex];
        
        if (!trade) {
            return tradeFailure(villager, 'trade_not_found', `Trade ${index} not found. This villager has ${villager.trades.length} trades available.`);
        }
        
        if (trade.disabled) {
            return tradeFailure(villager, 'trade_disabled', `Trade ${index} is currently disabled`);
        }

        const item_2 = trade.inputItem2 ? stringifyItem(bot, trade.inputItem2)+' ' : '';
        log(bot, `Trading ${stringifyItem(bot, trade.inputItem1)} ${item_2}for ${stringifyItem(bot, trade.outputItem)}...`);
        
        const maxPossibleTrades = trade.maximumNbTradeUses - trade.nbTradeUses;
        const requestedCount = count;
        const actualCount = Math.min(requestedCount, maxPossibleTrades);
        
        if (actualCount <= 0) {
            return tradeFailure(villager, 'trade_limit', `Trade ${index} has been used to its maximum limit`);
        }
        
        if (!hasResources(villager.slots, trade, actualCount)) {
            return tradeFailure(villager, 'missing_item', `Don't have enough resources to execute trade ${index} ${actualCount} time(s)`);
        }
        
        log(bot, `Executing trade ${index} ${actualCount} time(s)...`);
        
        const outputName = bot.registry?.items?.[trade.outputItem?.type]?.name ?? trade.outputItem?.name;
        const outputBefore = outputName ? inventoryItemCount(bot, outputName) : null;
        try {
            await bot.trade(villager, tradeIndex, actualCount);
            villager.close();
            // Executed trades are confirmed from the received output, never from the requested count.
            const perTrade = trade.outputItem?.count;
            const confirmed = outputName && Number.isInteger(perTrade) && perTrade > 0
                ? Math.min(actualCount, Math.floor((inventoryItemCount(bot, outputName) - outputBefore) / perTrade)) : null;
            log(bot, `Successfully traded ${actualCount} time(s)`);
            const complete = confirmed === requestedCount;
            reportSkillOutcome({ ok: complete, status: complete ? 'complete' : confirmed == null ? 'unknown' : confirmed > 0 ? 'partial' : 'failed',
                ...(complete ? {} : actualCount < requestedCount
                    ? { code: 'trade_limit', reason: `Trade ${index} allowed only ${actualCount} of ${requestedCount} requested uses.` }
                    : { code: 'trade_unconfirmed', reason: 'Received trade output did not confirm every requested trade.' }),
                unit: 'trade', requestedQuantity: requestedCount, confirmedQuantity: confirmed,
                remainingQuantity: confirmed == null ? null : requestedCount - confirmed });
            return true;
        } catch (tradeErr) {
            console.log('Trade execution error:', tradeErr.message);
            return tradeFailure(villager, 'trade_failed', `An error occurred while trying to execute the trade: ${tradeErr.message}`, { confirmedQuantity: null, remainingQuantity: null });
        }
    } catch (err) {
        console.log('Villager interface error:', err.message);
        return failSkill(bot, 'container_open_failed', `Failed to open villager trading interface: ${err.message}`,
            { unit: 'trade', requestedQuantity: count, confirmedQuantity: 0, remainingQuantity: count });
    }
}

function hasResources(window, trade, count) {
    const first = enough(trade.inputItem1, count);
    const second = !trade.inputItem2 || enough(trade.inputItem2, count);
    return first && second;

    function enough(item, count) {
        let c = 0;
        window.forEach((element) => {
            if (element && element.type === item.type && element.metadata === item.metadata) {
                c += element.count;
            }
        });
        return c >= item.count * count;
    }
}

function stringifyTrades(bot, trades) {
    return trades.map((trade) => {
        let text = stringifyItem(bot, trade.inputItem1);
        if (trade.inputItem2) text += ` & ${stringifyItem(bot, trade.inputItem2)}`;
        if (trade.disabled) text += ' x '; else text += ' » ';
        text += stringifyItem(bot, trade.outputItem);
        return `(${trade.nbTradeUses}/${trade.maximumNbTradeUses}) ${text}`;
    });
}

function stringifyItem(bot, item) {
    if (!item) return 'nothing';
    let text = `${item.count} ${item.displayName}`;
    if (item.nbt && item.nbt.value) {
        const ench = item.nbt.value.ench;
        const StoredEnchantments = item.nbt.value.StoredEnchantments;
        const Potion = item.nbt.value.Potion;
        const display = item.nbt.value.display;

        if (Potion) text += ` of ${Potion.value.replace(/_/g, ' ').split(':')[1] || 'unknown type'}`;
        if (display) text += ` named ${display.value.Name.value}`;
        if (ench || StoredEnchantments) {
            text += ` enchanted with ${(ench || StoredEnchantments).value.value.map((e) => {
                const lvl = e.lvl.value;
                const id = e.id.value;
                return bot.registry.enchantments[id].displayName + ' ' + lvl;
            }).join(' ')}`;
        }
    }
    return text;
}

export async function digDown(bot, distance = 10) {
    /**
     * Digs down a specified distance. Will stop if it reaches lava, water, or a fall of >=4 blocks below the bot.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {int} distance, distance to dig down.
     * @returns {Promise<boolean>} true if successfully dug all the way down.
     * @example
     * await skills.digDown(bot, 10);
     **/

    let start_block = bot.blockAt(bot.entity.position);
    if (!start_block) {
        recordUncertainty({ unit: 'block', target: 'digDown start position',
            reason: 'block observation is unknown; Mineflayer returned null', observedAt: new Date().toISOString() });
        return failSkill(bot, 'target_unknown', 'Cannot dig down: current block observation is unknown.');
    }
    let start_block_pos = start_block.position;
    for (let i = 1; i <= distance; i++) {
        const targetBlock = bot.blockAt(start_block_pos.offset(0, -i, 0));
        let belowBlock = bot.blockAt(start_block_pos.offset(0, -i-1, 0));

        if (!targetBlock || !belowBlock) {
            recordUncertainty({ unit: 'block', target: { position: { x: start_block_pos.x, y: start_block_pos.y - i, z: start_block_pos.z } },
                reason: 'digDown stopped because a target or lower block observation is unknown; Mineflayer returned null',
                observedAt: new Date().toISOString() });
            return failSkill(bot, 'unconfirmed', `Could not confirm the next block while digging down after ${i-1} blocks; stopping without treating it as completion.`);
        }

        // Check for lava, water
        if (targetBlock.name === 'lava' || targetBlock.name === 'water' || 
            belowBlock.name === 'lava' || belowBlock.name === 'water') {
            return failSkill(bot, 'hazard_stop', `Dug down ${i-1} blocks, but reached ${belowBlock ? belowBlock.name : '(lava/water)'}`);
        }

        const MAX_FALL_BLOCKS = 2;
        let num_fall_blocks = 0;
        for (let j = 0; j <= MAX_FALL_BLOCKS; j++) {
            if (!belowBlock || (belowBlock.name !== 'air' && belowBlock.name !== 'cave_air')) {
                break;
            }
            num_fall_blocks++;
            belowBlock = bot.blockAt(belowBlock.position.offset(0, -1, 0));
        }
        if (num_fall_blocks > MAX_FALL_BLOCKS) {
            return failSkill(bot, 'hazard_stop', `Dug down ${i-1} blocks, but reached a drop below the next block.`);
        }

        if (targetBlock.name === 'air' || targetBlock.name === 'cave_air') {
            log(bot, 'Skipping air block');
            console.log(targetBlock.position);
            continue;
        }

        let dug = await breakBlockAt(bot, targetBlock.position.x, targetBlock.position.y, targetBlock.position.z);
        if (!dug) {
            return failSkill(bot, 'action_error', 'Failed to dig block at position:' + targetBlock.position);
        }
    }
    log(bot, `Dug down ${distance} blocks.`);
    return true;
}

function isFullCubeSurfaceSupport(block, movements) {
    if (!block || block.boundingBox !== 'block' || block.name.includes('leaves')) return false;
    if (UNSAFE_SURFACE_BLOCKS.has(block.name) || movements?.blocksToAvoid?.has(block.type)) return false;
    return block.shapes?.some(shape => shape.length === 6 &&
        shape[0] === 0 && shape[1] === 0 && shape[2] === 0 &&
        shape[3] === 1 && shape[4] === 1 && shape[5] === 1) === true;
}

function isClearStandingSpace(block, movements) {
    if (!block || !Array.isArray(block.shapes)) return false;
    if (block.shapes.length !== 0 || UNSAFE_SURFACE_BLOCKS.has(block.name) ||
        movements?.blocksToAvoid?.has(block.type)) return false;
    return !block.name.includes('water') && !block.name.includes('lava');
}

function findLoadedSurfaceCandidate(bot, x, z, minY, maxY, movements) {
    let highestCollision = null;
    for (let y = maxY - 1; y >= minY; y--) {
        const block = bot.blockAt(new Vec3(x, y, z));
        if (!block) return null;
        if (block.shapes?.length) {
            highestCollision = block;
            break;
        }
    }
    if (!isFullCubeSurfaceSupport(highestCollision, movements)) return null;

    const feetY = Math.floor(highestCollision.position.y) + 1;
    for (const y of [feetY, feetY + 1]) {
        const block = bot.blockAt(new Vec3(x, y, z));
        if (!isClearStandingSpace(block, movements)) return null;
    }
    return { x, y: feetY, z, support: highestCollision };
}

function isConnectedSurfaceCandidate(candidate, candidates) {
    return candidates.some(neighbor =>
        Math.abs(neighbor.x - candidate.x) + Math.abs(neighbor.z - candidate.z) === 1 &&
        Math.abs(neighbor.y - candidate.y) <= SURFACE_CONNECTED_STEP_HEIGHT);
}

function hasLoadedSurfaceNeighbor(bot, candidate, minY, maxY, movements) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const neighbor = findLoadedSurfaceCandidate(bot, candidate.x + dx, candidate.z + dz, minY, maxY, movements);
        if (neighbor && Math.abs(neighbor.y - candidate.y) <= SURFACE_CONNECTED_STEP_HEIGHT) return true;
    }
    return false;
}

function isAtSurfaceCandidate(bot, candidate, minY, maxY, movements) {
    const position = bot.entity.position;
    if (Math.floor(position.x) !== candidate.x || Math.floor(position.z) !== candidate.z ||
        Math.abs(position.y - candidate.y) > SURFACE_ARRIVAL_Y_TOLERANCE) return false;
    const support = bot.blockAt(new Vec3(candidate.x, candidate.y - 1, candidate.z));
    if (!isFullCubeSurfaceSupport(support, movements)) return false;
    for (const y of [candidate.y, candidate.y + 1]) {
        const block = bot.blockAt(new Vec3(candidate.x, y, candidate.z));
        if (!isClearStandingSpace(block, movements)) return false;
    }
    return bot.entity.onGround === true && hasLoadedSurfaceNeighbor(bot, candidate, minY, maxY, movements);
}

function surfaceCandidateArrivalChecks(bot, candidate, minY, maxY, movements) {
    const position = bot.entity.position;
    const support = bot.blockAt(new Vec3(candidate.x, candidate.y - 1, candidate.z));
    const feet = bot.blockAt(new Vec3(candidate.x, candidate.y, candidate.z));
    const head = bot.blockAt(new Vec3(candidate.x, candidate.y + 1, candidate.z));
    return {
        candidate: { x: candidate.x, y: candidate.y, z: candidate.z },
        sameColumn: Math.floor(position.x) === candidate.x && Math.floor(position.z) === candidate.z,
        yWithinTolerance: Math.abs(position.y - candidate.y) <= SURFACE_ARRIVAL_Y_TOLERANCE,
        fullCubeSupport: isFullCubeSurfaceSupport(support, movements),
        clearFeetSpace: isClearStandingSpace(feet, movements),
        clearHeadSpace: isClearStandingSpace(head, movements),
        onGround: bot.entity.onGround === true,
        connectedLoadedNeighbor: hasLoadedSurfaceNeighbor(bot, candidate, minY, maxY, movements),
    };
}

export async function goToSurface(bot) {
    /**
     * Navigate to a loaded, safe surface within a bounded radius of the current position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true only after standing on a confirmed surface candidate.
     **/
    const context = getActionContext(bot);
    requireActiveTarget(bot);
    const { minY, height } = bot.game ?? {};
    if (!Number.isSafeInteger(minY) || !Number.isSafeInteger(height) || height <= 0) {
        return failSkill(bot, 'target_unknown', 'Cannot search for the surface: dimension height is unavailable.');
    }

    const position = bot.entity.position;
    const movements = routeMovements(bot);
    const centerX = Math.floor(position.x);
    const centerZ = Math.floor(position.z);
    const candidates = [];
    for (let dx = -SURFACE_SEARCH_RADIUS; dx <= SURFACE_SEARCH_RADIUS; dx++) {
        for (let dz = -SURFACE_SEARCH_RADIUS; dz <= SURFACE_SEARCH_RADIUS; dz++) {
            const candidate = findLoadedSurfaceCandidate(bot, centerX + dx, centerZ + dz, minY, minY + height, movements);
            if (candidate) candidates.push(candidate);
        }
    }
    if (candidates.length === 0) {
        return failSkill(bot, 'target_not_found', `No loaded safe surface candidate found within ${SURFACE_SEARCH_RADIUS} blocks.`);
    }

    const surfaceCandidates = candidates.filter(candidate => isConnectedSurfaceCandidate(candidate, candidates));
    if (surfaceCandidates.length === 0) {
        return failSkill(bot, 'target_not_found', `No connected loaded surface candidate found within ${SURFACE_SEARCH_RADIUS} blocks.`);
    }

    // Standing on a cliff edge, the floor of a ravine below is also a sky-exposed surface, and the
    // default movements treat any drop into water as safe: the bot jumped 65 blocks into a ravine it
    // could not climb out of (mindcraft-qa obstacle-recovery). Prefer surfaces not far below the feet.
    const feetY = Math.floor(position.y);
    const notBelow = surfaceCandidates.filter(candidate => candidate.y >= feetY - REACH_POSITION_MAX_SAFE_FEET_DROP);
    if (notBelow.length) surfaceCandidates.splice(0, surfaceCandidates.length, ...notBelow);
    surfaceCandidates.sort((a, b) =>
        Math.hypot(a.x + 0.5 - position.x, a.y - position.y, a.z + 0.5 - position.z) -
        Math.hypot(b.x + 0.5 - position.x, b.y - position.y, b.z + 0.5 - position.z));
    requireActiveTarget(bot);
    const goal = new pf.goals.GoalCompositeAny(surfaceCandidates.map(candidate =>
        new pf.goals.GoalBlock(candidate.x, candidate.y, candidate.z)));
    // From open water, a partial path toward an unreachable surface (the top of a floor overhead)
    // led the bot under it and stalled for minutes (mindcraft-qa chest-search). In water, follow
    // only a complete path; otherwise fail at once so the caller can swim or build its own way out.
    if (bot.entity.isInWater && typeof bot.pathfinder.getPathFromTo === 'function') {
        // getPathFromTo yields 'partial' after each tick of work; step it until the search settles.
        const search = bot.pathfinder.getPathFromTo(movements, bot.entity.position, goal, { timeout: SURFACE_WATER_PREVIEW_MS });
        // Nothing else steers during the search: without the swim input the bot sinks, and the
        // submerged reflex then cancels this very call before the search can answer.
        const releaseSwim = holdNavigationRecoverySwim(bot);
        let step;
        try {
            step = search.next();
            while (!step.done && step.value.result.status === 'partial') {
                await new Promise(resolve => setTimeout(resolve, 0));
                requireActiveTarget(bot);
                step = search.next();
            }
        } finally {
            releaseSwim();
        }
        const preview = step.done ? null : step.value.result;
        if (preview?.status !== 'success') {
            return failSkill(bot, 'route_not_found', `No complete path from the water to any of ${surfaceCandidates.length} surface candidates `
                + `(search ${preview?.status ?? 'unknown'}); swim toward land or place blocks to climb out.`);
        }
    }
    let moved = false;
    let routeFailure = null;
    let navigationCause = null;
    try {
        // A high candidate elsewhere in the search radius does not make the current
        // position underground: valleys and surface water can sit well below nearby
        // ridges. Start the costly ascent mode only when this column has no safe
        // surface at the bot's current level.
        const localSurface = candidates.some(candidate =>
            candidate.x === centerX && candidate.z === centerZ && Math.abs(candidate.y - feetY) <= 2);
        const ascentTarget = localSurface ? null : surfaceCandidates.find(candidate =>
            candidate.y > feetY + SURFACE_ASCENT_MIN_HEIGHT);
        // In the supported overworld, terrain near sea level can be far below a
        // nearby peak without being underground. Keep the segmented, edit-enabled
        // route for genuinely low underground starts while ordinary surface routes
        // use the same bounded behavior as navigation before the ascent extension.
        const belowOverworldSurfaceBand = bot.game.dimension === 'overworld'
            && feetY < minY + Math.floor(height / 3);
        const underground = !bot.entity.isInWater && belowOverworldSurfaceBand && ascentTarget;
        if (underground) {
            // A global surface search can repeatedly tunnel sideways at cave level.
            // Settle ascending segments, allowing the normal route executor to dig
            // or place confirmed scaffolds. A segment fails with its own code when its
            // level stops coming closer; one whose search ran out after climbing is continued.
            await withNativeNavigationEditScope(() => withEmergencyNavigation(bot,
                { allowDig: true, scaffold: 'leave', scaffoldBlocks: ['dirt', 'cobblestone'] }, async () => {
                    const ascent = routeMovements(bot);
                    ascent.canDig = true;
                    ascent.canPlaceOn = true;
                    ascent.allow1by1towers = true;
                    ascent.scafoldingBlocks = ['dirt', 'cobblestone'].map(name => bot.registry.itemsByName[name]?.id)
                        .filter(Number.isInteger);
                    while (Math.floor(bot.entity.position.y) < ascentTarget.y) {
                        requireActiveTarget(bot);
                        const current = bot.entity.position.floored();
                        const local = findLoadedSurfaceCandidate(bot, current.x, current.z, minY, minY + height, movements);
                        if (local && local.y > feetY + 24 && isAtSurfaceCandidate(bot, local, minY, minY + height, movements)) return;
                        const upward = new pf.goals.GoalY(Math.min(ascentTarget.y, current.y + 16));
                        // Compare walking and necessary edits by cost immediately;
                        // the open cave floor otherwise exhausts the search budget.
                        upward.requiresTerrainEdit = () => true;
                        try {
                            await goToGoal(bot, upward, ascent);
                        } catch (error) {
                            // A search that runs out after the bot climbed is continued from the new level.
                            if (error?.navigation?.code !== 'search_limit'
                                || Math.floor(bot.entity.position.y) <= current.y) throw error;
                        }
                    }
                }));
            const current = bot.entity.position.floored();
            const local = findLoadedSurfaceCandidate(bot, current.x, current.z, minY, minY + height, movements);
            if (local && local.y > feetY + 24 && isAtSurfaceCandidate(bot, local, minY, minY + height, movements)) return true;
        }
        moved = await goToGoal(bot, goal, movements);
        requireActiveTarget(bot);
        if (moved && bot.entity.onGround !== true && typeof bot.waitForTicks === 'function') {
            await bot.waitForTicks(SURFACE_SETTLE_TICKS);
            requireActiveTarget(bot);
        }
        if (moved && surfaceCandidates.some(candidate => isAtSurfaceCandidate(bot, candidate, minY, minY + height, movements))) {
            log(bot, `Reached a confirmed surface at ${bot.entity.position.floored()}.`);
            return true;
        }
    } catch (error) {
        if (isActionCancelled(bot, context)) return false;
        routeFailure = String(error?.message ?? error);
        navigationCause = error?.navigation ?? null;
    }
    const nearestCandidate = surfaceCandidates
        .map(candidate => ({
            distance: Math.hypot(candidate.x + 0.5 - bot.entity.position.x,
                candidate.y - bot.entity.position.y, candidate.z + 0.5 - bot.entity.position.z),
            checks: surfaceCandidateArrivalChecks(bot, candidate, minY, minY + height, movements),
        }))
        .sort((a, b) => a.distance - b.distance)[0] ?? null;
    const diagnostics = {
        moved, finalPosition: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
        onGround: bot.entity.onGround === true,
        safeCandidateCount: surfaceCandidates.length, nearestCandidate, navigationFailure: routeFailure,
    };
    return failSkill(bot, navigationCause?.code ?? 'arrival_unconfirmed', `Surface navigation ended without confirmed arrival at a safe surface. Diagnostic: ${JSON.stringify(diagnostics)}`,
        { diagnostics, ...(navigationCause ? { navigation: navigationCause } : {}) });
}

export async function useToolOn(bot, toolName, targetName) {
    /**
     * Equip a tool and use it on the nearest target.
     * @param {MinecraftBot} bot
     * @param {string} toolName - item name of the tool to equip, or "hand" for no tool.
     * @param {string} targetName - entity type, block type, or "nothing" for no target
     * @returns {Promise<boolean>} true if action succeeded
     **/
    if (toolName !== 'hand' && !bot.inventory.slots.find(slot => slot && slot.name === toolName) && bot.game.gameMode !== 'creative') {
        return failSkill(bot, 'missing_item', `You do not have any ${toolName} to use.`, { itemName: toolName });
    }

    targetName = targetName.toLowerCase();
    if (targetName === 'nothing') {
        const equipped = await equip(bot, toolName);
        if (!equipped) {
            return false;
        }
        await bot.activateItem();
        log(bot, `Used ${toolName}.`);
    } else if (world.isEntityType(targetName)) {
        const entity = world.getNearestEntityWhere(bot, e => e.name === targetName, 64);
        if (!entity) {
            return failSkill(bot, 'target_not_found', `Could not find any ${targetName}.`);
        }
        if (!await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z)) return false;
        if (toolName === 'hand') {
            await bot.unequip('hand');
        }
        else {
            const equipped = await equip(bot, toolName);
            if (!equipped) return false;
        }
        await bot.useOn(entity);
        log(bot, `Used ${toolName} on ${targetName}.`);
    } else {
        let block = null;
        if (targetName === 'water' || targetName === 'lava') {
            // we want to get liquid source blocks, not flowing blocks
            // so search for blocks with metadata 0 (not flowing)
            let blocks = world.getNearestBlocksWhere(bot, block => block.name === targetName && block.metadata === 0, 64, 1);
            if (blocks.length === 0) {
                return failSkill(bot, 'target_not_found', `Could not find any source ${targetName}.`);
            }
            block = blocks[0];
        }
        else {
            block = world.getNearestBlock(bot, targetName, 64);
        }
        if (!block) {
            return failSkill(bot, 'target_not_found', `Could not find any ${targetName}.`);
        }
        return await useToolOnBlock(bot, toolName, block);
    }

    return true;
 }

 export async function useToolOnBlock(bot, toolName, block) {
    /**
     * Use a tool on a specific block.
     * @param {MinecraftBot} bot
     * @param {string} toolName - item name of the tool to equip, or "hand" for no tool.
     * @param {Block} block - the block reference to use the tool on.
     * @returns {Promise<boolean>} true if action succeeded
     */

    const distance = toolName === 'water_bucket' && block.name !== 'lava' ? 1.5 : 2;
    if (!await goToPosition(bot, block.position.x, block.position.y, block.position.z, distance)) return false;
    await bot.lookAt(block.position.offset(0.5, 0.5, 0.5));

    // if block in view is closer than the target block, it is in our way. try to move closer
    const viewBlocked = () => {
        const blockInView = bot.blockAtCursor(5);
        const headPos = bot.entity.position.offset(0, bot.entity.height, 0);
        return blockInView && 
            !blockInView.position.equals(block.position) && 
            blockInView.position.distanceTo(headPos) < block.position.distanceTo(headPos);
    }
    const blockInView = bot.blockAtCursor(5);
    if (viewBlocked()) {
        log(bot, `Block ${blockInView.name} is in the way, moving closer...`);
        // choose random block next to target block, go to it
        const nearbyPos = block.position.offset(Math.random() * 2 - 1, 0, Math.random() * 2 - 1);
        if (!await goToPosition(bot, nearbyPos.x, nearbyPos.y, nearbyPos.z, 1)) return false;
        await bot.lookAt(block.position.offset(0.5, 0.5, 0.5));
        if (viewBlocked()) {
            const blockInView = bot.blockAtCursor(5);
            return failSkill(bot, 'blocked', `Block ${blockInView.name} is in the way, not using ${toolName}.`);
        }
    }

    const equipped = await equip(bot, toolName);

    if (!equipped) {
        return failSkill(bot, 'missing_item', `Could not equip ${toolName}.`, { itemName: toolName });
    }
    if (toolName.includes('bucket')) {
        const filledBucket = toolName === 'bucket'
            ? block.name === 'water' ? 'water_bucket' : block.name === 'lava' ? 'lava_bucket' : null
            : toolName === 'water_bucket' || toolName === 'lava_bucket' ? toolName : null;
        if (!filledBucket) {
            return failSkill(bot, 'invalid_target', `Cannot use ${toolName} on ${block.name} as a supported bucket interaction.`);
        }
        const inputBucket = toolName === 'bucket' ? 'bucket' : filledBucket;
        const outputBucket = toolName === 'bucket' ? filledBucket : 'bucket';
        const inventoryChange = trackBucketInventoryChange(bot, inputBucket, outputBucket);
        try {
            await bot.activateItem();
            if (!await inventoryChange.wait()) {
                return failSkill(bot, 'unconfirmed', `Could not confirm ${toolName} interaction with ${block.name}.`);
            }
            if (toolName === 'bucket') {
                const currentBlock = bot.blockAt(block.position);
                if (!['air', block.name].includes(currentBlock?.name)) {
                    return failSkill(bot, 'target_changed', `Bucket inventory changed, but target ${block.name} is now ${currentBlock?.name ?? 'unknown'}.`);
                }
            }
        } catch (err) {
            return failSkill(bot, 'action_error', `Failed to use ${toolName} on ${block.name}: ${err.message}.`);
        }
    }
    else {
        await bot.activateBlock(block);
    }
    log(bot, `Used ${toolName} on ${block.name}.`);
    return true;
 }

function selectFarmSoil(bot, { scope, searchRadius, radius, startPosition }) {
    if (scope === 'radius') {
        const soil = world.getNearestBlocks(bot, 'farmland', radius, FARM_SEARCH_LIMIT);
        if (soil.length === FARM_SEARCH_LIMIT) throw new Error('Farm search limit reached; reduce radius.');
        return soil;
    }
    let start;
    if (startPosition != null) {
        if (![startPosition.x, startPosition.y, startPosition.z].every(Number.isFinite)) {
            throw new Error('startPosition must contain finite x, y and z farmland coordinates.');
        }
        start = bot.blockAt(new Vec3(Math.floor(startPosition.x), Math.floor(startPosition.y), Math.floor(startPosition.z)));
        if (start?.name !== 'farmland') throw new Error('startPosition must point to farmland.');
    } else {
        start = world.getNearestBlock(bot, 'farmland', searchRadius);
        if (!start) return [];
    }
    const soil = [start];
    const visited = new Set([`${start.position.x},${start.position.z}`]);
    for (let index = 0; index < soil.length; index++) {
        for (const [dx, dz] of FARM_NEIGHBORS) {
            const position = soil[index].position.offset(dx, 0, dz);
            const key = `${position.x},${position.z}`;
            if (visited.has(key)) continue;
            visited.add(key);
            const neighbor = bot.blockAt(position);
            if (!neighbor) throw new Error('Farm boundary is not loaded; move closer and retry.');
            if (neighbor.name === 'farmland') soil.push(neighbor);
        }
    }
    return soil;
}

export async function useItem(bot, itemName, options = {}) {
    /**
     * Use a held item once: optional aim, equip, activate, hold, then always release.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item to use.
     * @param {object} options, { hand: 'main'|'off', holdMs, position, entity }. position and entity are exclusive aims.
     * @returns {Promise<boolean>} true if the use input was sent and released; game effects are not verified.
     * @example
     * await skills.useItem(bot, "bow", { holdMs: 1200, entity: target });
     **/
    const { hand = 'main', holdMs = 0, position = null, entity = null } = options;
    let target = null;
    if (entity) {
        target = bot.entities?.[entity.id];
        if (!target) return failSkill(bot, 'target_not_found', `Entity ${entity.id} is no longer observed.`, { entityId: entity.id });
    }
    if (hand === 'off') {
        const item = bot.inventory.findInventoryItem(itemName);
        if (!item) return failSkill(bot, 'missing_item', `You do not have any ${itemName} to use.`, { itemName });
        await bot.equip(item, 'off-hand');
    } else if (!await equip(bot, itemName)) return false;
    if (target) await bot.lookAt(target.position.offset(0, (target.height ?? 0) / 2, 0), true);
    else if (position) await bot.lookAt(new Vec3(position.x, position.y, position.z), true);
    const startedAt = Date.now();
    let held = true;
    try {
        await bot.activateItem(hand === 'off');
        if (holdMs > 0) held = await waitForActionOrTimeout(bot, getActionContext(bot), holdMs);
    } finally {
        // Release on completion, failure and cancellation so no use state outlives this call.
        if (bot.usingHeldItem) bot.deactivateItem();
    }
    const detail = { itemName, hand, heldMs: Date.now() - startedAt, released: bot.usingHeldItem !== true, effect: 'not_observed' };
    if (!held) return skillFailure('cancelled', `Use of ${itemName} was interrupted and released.`, detail);
    log(bot, `Used ${itemName}.`);
    reportSkillOutcome({ ok: true, status: 'complete', ...detail });
    return true;
}

export async function useToolOnBlockAt(bot, toolName, position) {
    const targetPosition = new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z));
    const observed = bot.blockAt(targetPosition);
    if (!observed) return failSkill(bot, 'target_unknown', `Block observation at ${targetPosition} is unknown.`);
    const expectedName = observed.name;
    if (!await goToPosition(bot, targetPosition.x, targetPosition.y, targetPosition.z,
        toolName === 'water_bucket' && expectedName !== 'lava' ? 1.5 : 2)) return false;
    if (bot.interrupt_code) return false;
    const current = bot.blockAt(targetPosition);
    if (!current || current.name !== expectedName) return failSkill(bot, 'target_changed', `Block at ${targetPosition} changed during approach.`);
    return useToolOnBlock(bot, toolName, current);
}

export async function tendNearbyFarm(bot, options = {}) {
    /**
     * Tend the nearest connected farmland plot by default: harvest mature crops, replant empty soil, and store produce in a chest.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {object} options, optional farm settings (use an object, not positional arguments).
     * @param {string} options.scope, 'connected' (default) or 'radius'. Connected means same-height farmland sharing an edge; water and diagonal contact do not connect plots.
     * @param {number} options.searchRadius, distance to search for the starting farmland in connected mode, default 32. Does not limit the selected plot's size.
     * @param {{x: number, y: number, z: number}} options.startPosition, optional farmland coordinates selecting the connected plot instead of searching.
     * @param {number} options.radius, working radius in radius mode only, default 32.
     * @param {number} options.seedReserve, number of each planting item to keep in inventory, default 1.
     * @param {{x: number, y: number, z: number}} options.chestPosition, optional exact chest coordinates. Legacy bot-first calls select a nearby chest when omitted; the native facade privately opts to keep harvested items in inventory.
     * @returns {Promise<object>} confirmed harvested, planted and stored counts. Unavailable seeds or unreachable crops can leave work unfinished; inspect counts and logs. An unloaded plot boundary throws before tending.
     * @example
     * await skills.tendNearbyFarm(bot);
     * await skills.tendNearbyFarm(bot, { startPosition: { x: 10, y: 64, z: -4 }, seedReserve: 1 });
     * await skills.tendNearbyFarm(bot, { scope: 'radius', radius: 32 });
     **/
    if (options == null || typeof options !== 'object' || Array.isArray(options)) {
        throw new Error('tendNearbyFarm expects an options object.');
    }
    const { scope = 'connected', searchRadius = FARM_SEARCH_RADIUS, radius = FARM_SEARCH_RADIUS,
        seedReserve = FARM_SEED_RESERVE, chestPosition = null, startPosition = null } = options;
    if (!['connected', 'radius'].includes(scope)) throw new Error('Unknown farm scope.');
    if (scope === 'connected' && options.radius != null) throw new Error('radius requires scope: radius; use searchRadius to find a connected plot.');
    if (scope === 'radius' && (options.searchRadius != null || startPosition != null)) throw new Error('searchRadius and startPosition require scope: connected.');
    if (![searchRadius, radius].every(value => Number.isFinite(value) && value > 0) || !Number.isInteger(seedReserve) || seedReserve < 0) {
        throw new Error('Farm distances must be positive and seedReserve must be a nonnegative integer.');
    }
    const crops = CROPS;
    const soil = selectFarmSoil(bot, { scope, searchRadius, radius, startPosition });
    const cropPositions = soil.map(block => bot.blockAt(block.position.offset(0, 1, 0)))
        .filter(block => block && crops[block.name])
        .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
    const workInitiallyPresent = cropPositions.some(block => {
        const crop = crops[block.name], age = block.getProperties?.().age;
        return crop && age != null && Number(age) >= crop.mature;
    }) || soil.some(block => bot.blockAt(block.position.offset(0, 1, 0))?.name === 'air');
    const harvestedItems = new Set();
    let harvested = 0;

    // Re-sort the remaining crops by current bot position before each pick, instead of
    // the one-time initial sort, so the harvest walk does not zig-zag back across the plot.
    // Each dig's drop-collection tracker is kept running (not awaited) and only resolved in
    // a finalize pass after all digging is done: drops get picked up passively while the bot
    // moves on to the next crop, so the per-block confirmation wait overlaps with that travel
    // instead of stalling the whole plot one block at a time.
    const pendingHarvests = [];
    const remainingCrops = [...cropPositions];
    while (remainingCrops.length > 0) {
        remainingCrops.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
        const cropBlock = remainingCrops.shift();
        const crop = crops[cropBlock.name];
        const age = cropBlock.getProperties?.().age;
        if (!crop || age == null || Number(age) < crop.mature) continue;
        if (!cropBlock.diggable) continue;
        if (bot.interrupt_code) break;
        if (bot.entity.position.distanceTo(cropBlock.position) > 2 &&
            !await goToPosition(bot, cropBlock.position.x, cropBlock.position.y, cropBlock.position.z, 2)) {
            log(bot, `Could not reach crop at ${cropBlock.position}.`);
            continue;
        }
        const current = bot.blockAt(cropBlock.position);
        const currentAge = current?.getProperties?.().age;
        if (current?.name !== cropBlock.name || currentAge == null || Number(currentAge) < crop.mature || bot.interrupt_code) continue;
        const expectedDropIds = itemIdsForNames(bot, [...crop.produce, crop.seed]);
        const collectionTracker = trackBlockCollection(bot, current, expectedDropIds);
        await trackNavigationSegment(bot, () => bot.dig(current), { workTarget: current.position });
        pendingHarvests.push({ crop, blockName: cropBlock.name, collectionTracker });
        if (bot.interrupt_code) break;
    }
    for (const { crop, blockName, collectionTracker } of pendingHarvests) {
        try {
            if (await collectionTracker.wait(HARVEST_CONFIRM_TIMEOUT_MS)) {
                for (const item of crop.produce) harvestedItems.add(item);
                harvestedItems.add(crop.seed);
                harvested++;
            } else {
                log(bot, `Could not confirm harvest of ${blockName}; crop items were not marked for storage.`);
            }
        } finally {
            collectionTracker.cleanup();
        }
    }

    const farmland = soil
        .filter(block => bot.blockAt(block.position)?.name === 'farmland' && bot.blockAt(block.position.offset(0, 1, 0))?.name === 'air')
        .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
    let planted = 0;
    const seedItems = new Set(Object.values(crops).map(crop => crop.seed));
    for (const seed of seedItems) {
        const stacks = bot.inventory.items().filter(item => item.name === seed);
        let available = stacks.reduce((total, item) => total + item.count, 0) - seedReserve;
        while (available > 0 && farmland.length > 0 && !bot.interrupt_code) {
            // Re-sort by current bot position before each pick, same reasoning as the harvest walk above.
            farmland.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
            const soil = farmland.shift();
            const ok = await tillAndSow(bot, soil.position.x, soil.position.y, soil.position.z, seed);
            if (ok) {
                planted++;
                available--;
            }
        }
    }

    let stored = 0;
    let storageStatus = 'not_needed';
    const deposits = [...harvestedItems].map(itemName => {
        const stacks = bot.inventory.items().filter(candidate => candidate.name === itemName);
        const itemCount = stacks.reduce((total, item) => total + item.count, 0);
        const reserve = seedItems.has(itemName) ? seedReserve : 0;
        return { itemName, item: stacks[0], count: Math.max(0, itemCount - reserve) };
    }).filter(deposit => deposit.item && deposit.count > 0);
    const hasChestResolver = typeof options.resolveChestPosition === 'function';
    // Preserve the legacy bot-first default; the native public adapter explicitly
    // sets this private flag when its caller omits chestPosition.
    const selectLegacyNearbyChest = chestPosition == null && !hasChestResolver && options.keepHarvestInInventory !== true;
    if (deposits.length > 0 && !bot.interrupt_code && (chestPosition != null || hasChestResolver || selectLegacyNearbyChest)) {
        let chest;
        let chestTargetBlock = null;
        let chestTargetReachable = true;
        let resolvedChestPosition = chestPosition;
        if (hasChestResolver) {
            const resolved = await options.resolveChestPosition();
            resolvedChestPosition = resolved?.position ?? null;
            storageStatus = resolvedChestPosition ? 'target_resolved' : (resolved?.status ?? 'target_unavailable');
        } else if (selectLegacyNearbyChest) {
            chest = world.getNearestBlock(bot, 'chest', FARM_CHEST_RADIUS);
            storageStatus = chest ? 'legacy_nearest_selected' : 'no_chest';
        }
        if (resolvedChestPosition && [resolvedChestPosition.x, resolvedChestPosition.y, resolvedChestPosition.z].every(Number.isFinite)) {
            const target = new Vec3(Math.floor(resolvedChestPosition.x), Math.floor(resolvedChestPosition.y), Math.floor(resolvedChestPosition.z));
            chestTargetBlock = bot.blockAt(target);
            if (!chestTargetBlock) {
                chestTargetReachable = await goToPosition(bot, target.x, target.y, target.z, 2);
                if (chestTargetReachable) chestTargetBlock = bot.blockAt(target);
            }
            chest = chestTargetBlock;
        }
        if (!chest || !['chest', 'trapped_chest'].includes(chest.name)) {
            if (storageStatus === 'target_resolved') storageStatus = !chestTargetReachable ? 'unreachable' : chestTargetBlock ? 'target_missing' : 'target_unloaded';
            else if (resolvedChestPosition == null) storageStatus = 'target_unavailable';
            if (chestTargetBlock && typeof options.onChestBlock === 'function') {
                await options.onChestBlock({ position: resolvedChestPosition, block: chestTargetBlock });
            }
            log(bot, storageStatus === 'no_chest' ? 'Could not find a nearby chest; harvested items remain in inventory.' : 'The selected chest is unavailable; harvested items remain in inventory.');
        } else if (await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2)) {
            const mustRecheckChest = resolvedChestPosition != null || typeof options.beforeFarmDeposit === 'function';
            const currentChest = mustRecheckChest ? bot.blockAt(chest.position) : chest;
            if (currentChest && typeof options.onChestBlock === 'function') {
                await options.onChestBlock({
                    position: { x: chest.position.x, y: chest.position.y, z: chest.position.z }, block: currentChest
                });
            }
            const stillAllowed = typeof options.beforeFarmDeposit !== 'function' || await options.beforeFarmDeposit({
                position: { x: chest.position.x, y: chest.position.y, z: chest.position.z }
            });
            if (!stillAllowed) {
                storageStatus = 'relation_changed';
                log(bot, 'Farm storage relation changed before deposit; harvested items remain in inventory.');
            } else if (!currentChest || !['chest', 'trapped_chest'].includes(currentChest.name)) {
                storageStatus = currentChest ? 'target_missing' : 'target_unloaded';
                log(bot, currentChest ? 'The requested chest is missing; harvested items remain in inventory.' : 'The requested chest is no longer loaded; harvested items remain in inventory.');
            } else {
                let depositFailed = false;
                for (const deposit of deposits) {
                    const operation = operationContext();
                    const factStart = operation?.facts.length ?? 0;
                    try {
                        const transferred = await putInChest(bot, deposit.itemName, deposit.count, {
                            chestPosition: { x: currentChest.position.x, y: currentChest.position.y, z: currentChest.position.z }
                        });
                        const confirmed = operation?.facts.slice(factStart).filter(fact => fact.phase === 'chest-deposit' && fact.target?.itemName === deposit.itemName)
                            .reduce((sum, fact) => sum + fact.quantity, 0) ?? (transferred ? deposit.count : 0);
                        stored += confirmed;
                        if (!transferred) { depositFailed = true; break; }
                    } catch (error) {
                        const confirmed = operation?.facts.slice(factStart).filter(fact => fact.phase === 'chest-deposit' && fact.target?.itemName === deposit.itemName)
                            .reduce((sum, fact) => sum + fact.quantity, 0) ?? 0;
                        stored += confirmed;
                        depositFailed = true;
                        log(bot, `Farm storage failed after confirmed stored count ${stored}: ${error.message}`);
                        break;
                    }
                }
                storageStatus = depositFailed ? (stored > 0 ? 'partial_storage_failed' : 'storage_failed') : 'stored';
            }
        } else {
            storageStatus = 'unreachable';
        }
    }
    const remainingMature = cropPositions.filter(original => {
        const current = bot.blockAt(original.position);
        const crop = current && crops[current.name];
        const age = current?.getProperties?.().age;
        return crop && age != null && Number(age) >= crop.mature;
    }).length;
    const remainingPlantable = soil.filter(block => bot.blockAt(block.position)?.name === 'farmland' &&
        bot.blockAt(block.position.offset(0, 1, 0))?.name === 'air').length;
    const remainingWork = { matureCrops: remainingMature, emptySoil: remainingPlantable };
    const seedAvailable = [...seedItems].some(seed => bot.inventory.items().filter(item => item.name === seed).reduce((n, item) => n + item.count, 0) > seedReserve);
    const storageIncomplete = storageStatus !== 'not_needed' && storageStatus !== 'stored' && deposits.length > 0;
    const status = storageIncomplete || remainingMature > 0 || remainingPlantable > 0 ? 'partial' : !workInitiallyPresent ? 'no_work' : 'complete';
    const reason = storageIncomplete ? `storage_${storageStatus}`
        : remainingMature > 0 ? 'mature_crops_remain'
            : remainingPlantable > 0 && !seedAvailable ? 'seed_shortage'
                : remainingPlantable > 0 ? 'empty_soil_remains' : undefined;
    const result = { ok: status === 'complete' || status === 'no_work', status, harvested, planted, stored, remainingWork,
        ...(reason ? { reason } : {}) };
    if (options.includeStorageStatus === true) result.storageStatus = storageStatus;
    log(bot, `Farm cycle complete: ${JSON.stringify(result)}. Call skills.tendNearbyFarm again to repeat.`);
    return result;
}

const TREE_SEARCH_RADIUS = 24;
const TREE_MAX_HEIGHT = 24;
const TREE_MAX_RADIUS = 6;
const TREE_MAX_LOGS = 192;
const TREE_REACH = 4.5;
const TREE_PHYSICS_TIMEOUT_MS = 5000;
const TREE_PILLAR_PACKET_DELAY_MS = 50;
const TREE_PICKUP_TIMEOUT_MS = 30000;
const TREE_SOILS = new Set(['grass_block', 'dirt', 'coarse_dirt', 'podzol', 'rooted_dirt', 'mud', 'moss_block']);
const TREE_LOGS = ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'cherry_log'];
const TREE_SCAFFOLD_ITEMS = ['dirt', 'cobblestone'];
const treePositionKey = p => `${p.x},${p.y},${p.z}`;
const treeAir = b => b && ['air', 'cave_air', 'void_air'].includes(b.name);

function inspectFellingTree(bot, root) {
    const first = bot.blockAt(root);
    if (!first || !TREE_LOGS.includes(first.name)) throw new Error('Select a loaded, unstripped overworld tree log.');
    const logName = first.name;
    // A supplied trunk block may be above its base.
    while (bot.blockAt(root.offset(0, -1, 0))?.name === logName) {
        root = root.offset(0, -1, 0);
        if (first.position.y - root.y >= TREE_MAX_HEIGHT) throw new Error('Trunk exceeds the tree height limit.');
    }
    const soil = bot.blockAt(root.offset(0, -1, 0));
    if (!soil || !TREE_SOILS.has(soil.name)) throw new Error('Tree base must be observed on natural soil.');
    const logs = [root];
    const seen = new Set([treePositionKey(root)]);
    let naturalLeaves = false;
    const leafName = logName.replace('_log', '_leaves');
    for (let index = 0; index < logs.length; index++) {
        const p = logs[index];
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
            if (dx === 0 && dy === 0 && dz === 0) continue;
            const neighbor = p.offset(dx, dy, dz);
            const block = bot.blockAt(neighbor);
            if (!block) throw new Error('Tree boundary is not loaded; move closer and retry.');
            if (block.name === leafName && [false, 'false'].includes(block.getProperties?.().persistent)) naturalLeaves = true;
            if (block.name !== logName || seen.has(treePositionKey(neighbor))) continue;
            if (Math.abs(neighbor.x - root.x) > TREE_MAX_RADIUS || Math.abs(neighbor.z - root.z) > TREE_MAX_RADIUS ||
                neighbor.y < root.y || neighbor.y - root.y >= TREE_MAX_HEIGHT || logs.length >= TREE_MAX_LOGS) {
                throw new Error('Connected logs exceed the single-tree limits.');
            }
            const below = bot.blockAt(neighbor.offset(0, -1, 0));
            if (!below) throw new Error('Tree base boundary is not loaded.');
            if ((neighbor.x !== root.x || neighbor.z !== root.z) && TREE_SOILS.has(below.name)) {
                throw new Error('Connected logs have multiple grounded trunks; one tree cannot be distinguished.');
            }
            seen.add(treePositionKey(neighbor));
            logs.push(neighbor);
        }
    }
    if (!naturalLeaves || logs.length < 2) throw new Error('No natural tree canopy was confirmed.');
    return { root, logName, leafName, logs };
}

export async function fellTree(bot, options = {}) {
    /**
     * Fell exactly one natural single-trunk tree, including tall branched oak, collect its logs, and remove/recover this call's temporary dirt/cobblestone pillars before returning to ground. 木一本の伐採と足場の片づけ。
     * @param {MinecraftBot} bot - Pass bot first.
     * @param {object} options - Optional settings; use an object, not positional coordinates.
     * @param {{x:number,y:number,z:number}} options.startPosition - Any log in the selected trunk; otherwise finds the nearest natural tree within searchRadius.
     * @param {number} options.searchRadius - Positive search radius, default 24, maximum 64.
     * @returns {Promise<object>} status complete/partial/cancelled/blocked/not_found, tree, logsBroken/logsCollected, scaffoldPlaced/scaffoldRemoved/scaffoldRecovered, remainingLogs, leftoverScaffolds, grounded, cleanupRequired and reason. Complete requires server-observed removal, this bot's drop pickups and ground return. Bring an axe, free inventory space and enough dirt/cobblestone for the height. Rejects connected multiple trunks (including 2x2 trees), unloaded boundaries and logs without natural leaves. Clears only obstructing natural leaves; remaining leaves decay normally. Stop does not initiate cleanup mutations; use returned leftoverScaffolds to recover after cancellation.
     * @example
     * log(bot, JSON.stringify(await skills.fellTree(bot)));
     * log(bot, JSON.stringify(await skills.fellTree(bot, { startPosition: { x: 10, y: 64, z: -4 } })));
     **/
    if (!bot?.entity?.position || typeof bot.blockAt !== 'function' || options == null ||
        typeof options !== 'object' || Array.isArray(options)) throw new TypeError('skills.fellTree(bot, options = {}): pass bot first and an options object.');
    const { startPosition = null, searchRadius = TREE_SEARCH_RADIUS } = options;
    if (!Number.isFinite(searchRadius) || searchRadius <= 0 || searchRadius > 64 ||
        (startPosition != null && ![startPosition.x, startPosition.y, startPosition.z].every(Number.isFinite))) {
        throw new TypeError('fellTree needs finite startPosition coordinates and searchRadius in (0, 64].');
    }
    const context = getActionContext(bot);
    const cancelled = () => isActionCancelled(bot, context);
    const active = () => { if (cancelled()) throw new Error('Tree felling cancelled.'); };
    const result = { status: 'blocked', tree: null, logsBroken: 0, logsCollected: 0,
        scaffoldPlaced: 0, scaffoldRemoved: 0, scaffoldRecovered: 0,
        remainingLogs: [], leftoverScaffolds: [], grounded: false, cleanupRequired: false, reason: null };
    let tree;
    try {
        active();
        if (startPosition) tree = inspectFellingTree(bot, new Vec3(startPosition.x, startPosition.y, startPosition.z).floored());
        else {
            const candidates = world.getNearestBlocksWhere(bot, b => TREE_LOGS.includes(b.name), searchRadius, 128);
            let lastReason = null;
            for (const candidate of candidates) {
                try { tree = inspectFellingTree(bot, candidate.position); break; }
                catch (error) { lastReason = String(error.message); }
            }
            if (!tree) { result.status = 'not_found'; result.reason = lastReason || 'No nearby natural tree logs.'; }
        }
    } catch (error) { result.reason = String(error.message); }
    if (!tree) {
        if (cancelled()) result.status = 'cancelled';
        log(bot, JSON.stringify(result));
        return result;
    }
    result.tree = { root: { ...tree.root }, logName: tree.logName, logCount: tree.logs.length };
    const remaining = () => tree.logs.filter(p => {
        const block = bot.blockAt(p);
        return !treeAir(block) && !scaffolds.some(entry => !entry.removed &&
            treePositionKey(entry.position) === treePositionKey(p) && block?.name === entry.name);
    });
    const movements = new pf.Movements(bot);
    movements.canDig = false;
    movements.canPlaceOn = false;
    movements.scafoldingBlocks = []; // Pathfinder bridges also consume these items.
    movements.allow1by1towers = false;
    movements.allowParkour = false;
    movements.allowFreeMotion = false;
    const scaffolds = [];
    const broken = [];
    const drops = new Map();
    let column = null;
    let leavesCleared = 0;
    const isNaturalLeaf = block => block?.name === tree.leafName &&
        [false, 'false'].includes(block.getProperties?.().persistent) &&
        Math.abs(block.position.x - tree.root.x) <= TREE_MAX_RADIUS &&
        Math.abs(block.position.z - tree.root.z) <= TREE_MAX_RADIUS &&
        block.position.y >= tree.root.y && block.position.y <= tree.root.y + TREE_MAX_HEIGHT;
    const eye = () => bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    const interaction = p => resolveBlockInteraction(bot, bot.blockAt(p), { reach: TREE_REACH });
    const reachable = p => interaction(p).status === 'ready';
    const nearby = p => {
        // Logs and leaves occupy a full cube. Use its nearest surface for the
        // range prefilter, so distant work does not trigger needless leaf digs.
        const origin = eye();
        const nearest = new Vec3(...['x', 'y', 'z'].map(axis => Math.max(p[axis], Math.min(origin[axis], p[axis] + 1))));
        return origin.distanceTo(nearest) <= TREE_REACH;
    };
    const onDrop = entity => {
        const item = entity.getDroppedItem?.();
        if (!item || drops.has(entity.id)) return;
        const source = broken.find(entry => entry.name === item.name && entity.position.distanceTo(entry.position.offset(0.5, 0.5, 0.5)) <= 1);
        if (source) drops.set(entity.id, { entity, count: item.count, kind: source.kind, collected: false });
    };
    const pendingWork = () => [...remaining(), ...[...drops.values()]
        .filter(drop => !drop.collected && bot.entities[drop.entity.id] && drop.entity.position.y > tree.root.y + 2)
        .map(drop => drop.entity.position.floored())];
    const onCollect = (collector, entity) => {
        if (collector.id !== bot.entity.id) return;
        const drop = drops.get(entity.id);
        if (drop && !drop.collected) {
            drop.collected = true;
            // Item entities may merge after itemDrop; use their current server metadata.
            const count = entity.getDroppedItem?.()?.count ?? drop.count;
            if (drop.kind === 'log') result.logsCollected += count;
            else result.scaffoldRecovered += count;
        }
    };
    const waitState = async predicate => {
        const deadline = Date.now() + TREE_PHYSICS_TIMEOUT_MS;
        while (!predicate()) {
            active();
            if (Date.now() >= deadline) throw new Error('Tree movement/block confirmation timed out.');
            await waitForActionOrTimeout(bot, context, 25);
        }
        active();
    };
    const navigate = async p => {
        active();
        const goal = new pf.goals.GoalBlock(p.x, p.y, p.z);
        if (!await goToGoal(bot, goal, movements)) throw new Error(`Cannot reach tree work position ${p}.`);
        active();
    };
    const dig = async (p, name, kind) => {
        active();
        let block = bot.blockAt(p);
        if (treeAir(block)) return false;
        if (block?.name !== name || !reachable(p) || !bot.canDigBlock(block)) throw new Error(`Cannot safely dig expected ${name} at ${p}.`);
        await bot.tool.equipForBlock(block);
        active();
        block = bot.blockAt(p);
        if (block?.name !== name) throw new Error(`Tree target changed at ${p}.`);
        const entry = { position: p, name, kind };
        if (kind !== 'leaf') broken.push(entry);
        try {
            await trackNavigationSegment(bot, () => bot.dig(block, true), { workTarget: block.position });
            await waitState(() => treeAir(bot.blockAt(p)));
        } finally {
            // Cancellation can arrive after the server removed the block.
            // Preserve that observation without starting another mutation.
            if (treeAir(bot.blockAt(p))) {
                if (kind === 'log') result.logsBroken++;
                if (kind === 'scaffold') result.scaffoldRemoved++;
                recordConfirmation({ phase: kind === 'scaffold' ? 'cleanup' : 'felling', quantity: 1, unit: 'block',
                    target: { name, position: { ...p } }, evidence: 'loaded server block state became air' });
            }
        }
        return true;
    };
    // Only discover an obstruction after surface targeting failed. The center ray
    // is a discovery hint, never a visibility requirement for digging.
    const clearRay = async (p, seen = new Set()) => {
        if (reachable(p) || !nearby(p)) return false;
        const key = treePositionKey(p);
        if (seen.has(key) || seen.size >= TREE_MAX_HEIGHT) return false;
        seen.add(key);
        const center = p.offset(0.5, 0.5, 0.5);
        const origin = eye();
        const delta = center.minus(origin);
        if (delta.norm() === 0) return false;
        const hit = bot.world.raycast(origin, delta.scaled(1 / delta.norm()), delta.norm());
        if (!hit || treePositionKey(hit.position) === key) return false;
        const block = bot.blockAt(hit.position);
        const ownLog = block?.name === tree.logName && tree.logs.some(log => treePositionKey(log) === treePositionKey(hit.position));
        if (!ownLog && !isNaturalLeaf(block)) return false;
        if (!reachable(hit.position)) return await clearRay(hit.position, seen);
        if (ownLog) return await dig(hit.position, tree.logName, 'log');
        if (leavesCleared >= TREE_MAX_LOGS * 2) return false;
        await dig(hit.position, block.name, 'leaf');
        leavesCleared++;
        return true;
    };
    const harvestReachable = async () => {
        let progress;
        do {
            progress = false;
            for (const p of remaining().sort((a, b) => a.y - b.y)) {
                active();
                if (bot.blockAt(p)?.name !== tree.logName) throw new Error(`Selected log changed at ${p}.`);
                if (!reachable(p)) {
                    if (await clearRay(p)) { progress = true; break; }
                    continue;
                }
                if (await dig(p, tree.logName, 'log')) progress = true;
            }
        } while (progress);
    };
    const approachInitialWork = async () => {
        // Try actual work first. Navigation is only needed while the ground-level
        // trunk remains; higher logs are reached later with recorded pillars.
        const attempts = new Set();
        const failures = [];
        const approach = async (p, depth = 0) => {
            active();
            const block = bot.blockAt(p);
            const ownLog = block?.name === tree.logName && tree.logs.some(log => treePositionKey(log) === treePositionKey(p));
            if (!ownLog && !isNaturalLeaf(block)) return false;
            const key = `${block.name}:${treePositionKey(p)}`;
            if (attempts.has(key) || attempts.size >= TREE_MAX_HEIGHT || depth >= TREE_MAX_HEIGHT) return false;
            attempts.add(key);
            if (!reachable(p)) {
                try {
                    await goToGoal(bot, makeBlockInteractionGoal(bot, p, { reach: TREE_REACH }), movements);
                    active();
                } catch (error) {
                    active();
                    failures.push(`interaction ${p}: ${error.message}`);
                }
            }
            if (reachable(p)) {
                if (ownLog) return await dig(p, tree.logName, 'log');
                if (leavesCleared >= TREE_MAX_LOGS * 2) return false;
                await dig(p, tree.leafName, 'leaf');
                leavesCleared++;
                return true;
            }
            const delta = p.offset(0.5, 0.5, 0.5).minus(eye());
            const hit = delta.norm() && bot.world.raycast(eye(), delta.scaled(1 / delta.norm()), delta.norm());
            const obstruction = hit && treePositionKey(hit.position) !== treePositionKey(p) ? hit.position : null;
            failures.push(`target ${p}: ${interaction(p).reason || 'No sampled surface aim'}${obstruction ? `; observed ray obstruction ${obstruction}` : ''}`);
            // A failed route does not prove which block blocked the route. Only
            // the observed ray may nominate an owned log or in-scope natural leaf.
            return obstruction ? await approach(obstruction, depth + 1) : false;
        };
        while (remaining().some(p => p.y <= tree.root.y + 1)) {
            let progress = false;
            for (const p of remaining().filter(p => p.y <= tree.root.y + 1).sort((a, b) => a.y - b.y)) {
                if (await approach(p)) { progress = true; break; }
            }
            if (!progress) throw new Error(`Cannot approach selected tree work; ${failures.join('; ') || 'No permitted interaction candidate remains.'}`);
            // Every retry follows a confirmed owned removal; never retry an
            // identical route against the same world state.
            attempts.clear();
            await harvestReachable();
        }
    };
    const clearColumnCell = async p => {
        while (await clearRay(p)) { active(); }
        const block = bot.blockAt(p);
        if (treeAir(block)) return;
        if (isNaturalLeaf(block) && leavesCleared < TREE_MAX_LOGS * 2) {
            await dig(p, block.name, 'leaf'); leavesCleared++;
        } else if (block?.name === tree.logName && tree.logs.some(log => treePositionKey(log) === treePositionKey(p))) {
            await dig(p, tree.logName, 'log');
        } else throw new Error(`Unowned obstruction in tree pillar at ${p}.`);
    };
    const settleDrop = async drop => {
        let previous = drop.entity.position.clone();
        let stableSince = Date.now();
        const deadline = Date.now() + TREE_PHYSICS_TIMEOUT_MS;
        while (!drop.collected && bot.entities[drop.entity.id]) {
            active();
            await waitForActionOrTimeout(bot, context, 100);
            const current = drop.entity.position;
            if (current.distanceTo(previous) > 0.05) stableSince = Date.now();
            else if (Date.now() - stableSince >= 300) return;
            if (Date.now() >= deadline) return;
            previous = current.clone();
        }
    };
    const releaseCanopyDrops = async () => {
        // Branch drops can rest on leaves. Release them while we still have
        // height access, rather than dismantling the pillar and losing reach.
        for (const drop of drops.values()) {
            if (drop.collected || !bot.entities[drop.entity.id]) continue;
            await settleDrop(drop);
            while (!drop.collected && bot.entities[drop.entity.id]) {
                active();
                const supportPosition = drop.entity.position.offset(0, -0.1, 0).floored();
                const support = bot.blockAt(supportPosition);
                if (!isNaturalLeaf(support) || leavesCleared >= TREE_MAX_LOGS * 2) break;
                while (await clearRay(supportPosition)) { active(); }
                if (!reachable(supportPosition)) break;
                await dig(supportPosition, tree.leafName, 'leaf');
                leavesCleared++;
                await settleDrop(drop);
            }
        }
    };
    const descend = async () => {
        if (!column) return;
        await withSkillPhase('cleanup', async () => {
            for (const entry of [...scaffolds].reverse()) {
                if (entry.removed) continue;
                active();
                if (Math.abs(bot.entity.position.x - entry.position.x - 0.5) > 0.4 ||
                    Math.abs(bot.entity.position.z - entry.position.z - 0.5) > 0.4) throw new Error('Bot left its owned pillar; cleanup requires a new safe approach.');
                if (await dig(entry.position, entry.name, 'scaffold')) entry.removed = true;
                else entry.removed = treeAir(bot.blockAt(entry.position));
                await waitState(() => bot.entity.onGround && bot.entity.position.y <= entry.position.y + 0.1);
            }
        });
        column = null;
    };
    bot.on('itemDrop', onDrop);
    bot.on('playerCollect', onCollect);
    try {
        const requiredHeight = Math.max(...tree.logs.map(p => p.y)) - tree.root.y;
        const available = TREE_SCAFFOLD_ITEMS.reduce((sum, name) => sum + inventoryItemCount(bot, name), 0);
        if (requiredHeight > 4 && available < requiredHeight) throw new Error(`Bring at least ${requiredHeight} dirt/cobblestone blocks for this tree (have ${available}); collect them first, for example with collectBlock({blockType:"dirt"}).`);
        if (bot.inventory.emptySlotCount() < 2) throw new Error('Need two free inventory slots for logs and recovered materials.');
        await harvestReachable();
        await approachInitialWork();
        await harvestReachable();
        await releaseCanopyDrops();
        const attemptedColumns = new Set();
        while (pendingWork().length) {
            const target = pendingWork().sort((a, b) => a.y - b.y)[0];
            let base = tree.root;
            if (attemptedColumns.has(`${base.x},${base.z}`)) base = new Vec3(target.x, tree.root.y, target.z);
            if (attemptedColumns.has(`${base.x},${base.z}`)) throw new Error('Remaining branches or canopy drops are unreachable from the selected pillars.');
            attemptedColumns.add(`${base.x},${base.z}`);
            if (!TREE_SOILS.has(bot.blockAt(base.offset(0, -1, 0))?.name)) throw new Error('Branch pillar has no same-level natural ground.');
            // The base must already be clear; approach from the ground without auto-digging.
            await clearColumnCell(base);
            await clearColumnCell(base.offset(0, 1, 0));
            await navigate(base);
            column = base;
            const topY = Math.max(...pendingWork().map(p => p.y));
            while (pendingWork().length && bot.entity.position.y < topY) {
                await harvestReachable();
                if (!remaining().length) await releaseCanopyDrops();
                if (!pendingWork().length) break;
                const feet = new Vec3(base.x, Math.round(bot.entity.position.y), base.z);
                await clearColumnCell(feet.offset(0, 1, 0));
                await clearColumnCell(feet.offset(0, 2, 0));
                if (!treeAir(bot.blockAt(feet))) throw new Error('Pillar placement target is no longer air.');
                const item = bot.inventory.items().find(stack => TREE_SCAFFOLD_ITEMS.includes(stack.name));
                if (!item) throw new Error('Ran out of recoverable pillar material.');
                const support = bot.blockAt(feet.offset(0, -1, 0));
                if (support?.boundingBox !== 'block') throw new Error('Pillar support is not a full block.');
                active();
                await bot.equip(item, 'hand');
                active();
                // Finish turning before jumping: a gradual turn during placeBlock
                // can otherwise consume the brief window above the target's hitbox.
                await bot.lookAt(support.position.offset(0.5, 1, 0.5));
                active();
                const entry = { position: feet, name: item.name, removed: false };
                // Track even ambiguous placement so an error cannot silently abandon a placed block.
                scaffolds.push(entry);
                bot.setControlState('jump', true);
                try {
                    await waitState(() => bot.entity.position.y >= feet.y + NAVIGATION_SCAFFOLD_CLEARANCE_HEIGHT);
                    await waitForActionOrTimeout(bot, context, TREE_PILLAR_PACKET_DELAY_MS);
                    active();
                    await bot.placeBlock(support, new Vec3(0, 1, 0));
                    await waitState(() => bot.blockAt(feet)?.name === item.name);
                } finally {
                    bot.setControlState('jump', false);
                    if (bot.blockAt(feet)?.name === item.name) {
                        result.scaffoldPlaced++;
                        recordConfirmation({ phase: 'pillar', quantity: 1, unit: 'block', target: { name: item.name, position: { ...feet } }, evidence: 'loaded server block state matches placed pillar' });
                    } else if (treeAir(bot.blockAt(feet))) scaffolds.pop();
                }
                await waitState(() => bot.entity.onGround && Math.abs(bot.entity.position.y - feet.y - 1) < 0.1);
            }
            await harvestReachable();
            await releaseCanopyDrops();
            await descend();
        }
    } catch (error) {
        result.reason = String(error.message);
    } finally {
        bot.setControlState('jump', false);
        if (!cancelled()) {
            try { await releaseCanopyDrops(); }
            catch (error) { result.reason = [result.reason, `Canopy pickup: ${error.message}`].filter(Boolean).join('; '); }
        }
        if (!cancelled()) {
            try { await descend(); }
            catch (error) { result.reason = [result.reason, `Cleanup: ${error.message}`].filter(Boolean).join('; '); }
        }
        if (!cancelled() && !scaffolds.some(entry => !treeAir(bot.blockAt(entry.position)))) {
            try {
                // Collect only drops produced by our recorded digs; movement cannot make new terrain changes.
                const deadline = Date.now() + TREE_PICKUP_TIMEOUT_MS;
                await waitForActionOrTimeout(bot, context, 300);
                const pickupOrder = [...drops.values()].sort((a, b) =>
                    bot.entity.position.distanceTo(a.entity.position) - bot.entity.position.distanceTo(b.entity.position));
                for (const drop of pickupOrder) {
                    active();
                    if (result.logsCollected >= result.logsBroken && result.scaffoldRecovered >= result.scaffoldPlaced) break;
                    if (drop.collected || !bot.entities[drop.entity.id]) continue;
                    if (Date.now() >= deadline) throw new Error('Owned drop pickup exceeded its time budget.');
                    await settleDrop(drop);
                    if (drop.collected || !bot.entities[drop.entity.id]) continue;
                    // Follow the actual item, not the corner of its floored block:
                    // reaching that corner can still leave the drop outside pickup reach.
                    await goToGoal(bot, new pf.goals.GoalFollow(drop.entity, 1), movements);
                    active();
                    await waitForActionOrTimeout(bot, context, 300);
                }
            } catch (error) { result.reason ||= `Pickup: ${error.message}`; }
        }
        bot.removeListener('itemDrop', onDrop);
        bot.removeListener('playerCollect', onCollect);
    }
    result.remainingLogs = remaining().map(p => ({ ...p }));
    result.leftoverScaffolds = scaffolds.filter(entry => !treeAir(bot.blockAt(entry.position)))
        .map(entry => ({ position: { ...entry.position }, name: entry.name }));
    const underfoot = bot.blockAt(bot.entity.position.offset(0, -0.1, 0).floored());
    result.grounded = !!bot.entity.onGround && !!underfoot && TREE_SOILS.has(underfoot.name);
    result.cleanupRequired = result.leftoverScaffolds.length > 0;
    result.status = cancelled() ? 'cancelled' : !result.remainingLogs.length && !result.cleanupRequired && result.grounded &&
        result.logsCollected >= result.logsBroken && result.scaffoldRecovered >= result.scaffoldPlaced ? 'complete' : 'partial';
    if (result.status === 'complete') result.reason = null;
    if (result.status !== 'complete') {
        result.reason ||= 'Logs, pillar pickup, or safe ground return remain unconfirmed.';
        recordUncertainty({ phase: 'tree-felling', target: result.tree, reason: result.reason,
            remainingLogs: result.remainingLogs, leftoverScaffolds: result.leftoverScaffolds });
    }
    log(bot, `Tree felling: ${JSON.stringify(result)}`);
    return result;
}

// Replace exported bindings so internal delegation and direct command callers share ownership.
craftRecipe = trackSkill("skills.craftRecipe", craftRecipe);
craftItem = trackSkill("skills.craftItem", craftItem);
wait = trackSkill("skills.wait", wait);
smeltItem = trackSkill("skills.smeltItem", smeltItem);
clearNearestFurnace = trackSkill("skills.clearNearestFurnace", clearNearestFurnace);
attackNearest = trackSkill("skills.attackNearest", attackNearest);
attackEntity = trackSkill("skills.attackEntity", attackEntity);
defendSelf = trackSkill("skills.defendSelf", defendSelf);
collectBlock = trackSkill("skills.collectBlock", collectBlock);
pickupNearbyItems = trackSkill("skills.pickupNearbyItems", pickupNearbyItems);
breakBlockAt = trackSkill("skills.breakBlockAt", breakBlockAt);
placeBlock = trackSkill("skills.placeBlock", placeBlock);
equip = trackSkill("skills.equip", equip);
discard = trackSkill("skills.discard", discard);
putInChest = trackSkill("skills.putInChest", putInChest);
takeFromChest = trackSkill("skills.takeFromChest", takeFromChest);
approachBlock = trackSkill("skills.approachBlock", approachBlock);
inspectChestAt = trackSkill("skills.inspectChestAt", inspectChestAt);
inspectChest = trackSkill("skills.inspectChest", inspectChest);
viewChest = trackSkill("skills.viewChest", viewChest);
consume = trackSkill("skills.consume", consume);
giveToPlayer = trackSkill("skills.giveToPlayer", giveToPlayer);
receiveFromPlayer = trackSkill("skills.receiveFromPlayer", receiveFromPlayer);
goToGoal = trackSkill("skills.goToGoal", goToGoal);
goToPosition = trackSkill("skills.goToPosition", goToPosition);
reachPosition = trackSkill("skills.reachPosition", reachPosition);
goToNearestBlock = trackSkill("skills.goToNearestBlock", goToNearestBlock);
goToNearestEntity = trackSkill("skills.goToNearestEntity", goToNearestEntity);
goToPlayer = trackSkill("skills.goToPlayer", goToPlayer);
followPlayer = trackSkill("skills.followPlayer", followPlayer);
moveAway = trackSkill("skills.moveAway", moveAway);
moveAwayFromEntity = trackSkill("skills.moveAwayFromEntity", moveAwayFromEntity);
avoidEnemies = trackSkill("skills.avoidEnemies", avoidEnemies);
stay = trackSkill("skills.stay", stay);
useDoor = trackSkill("skills.useDoor", useDoor);
skipNight = trackSkill("skills.skipNight", skipNight);
tillAndSow = trackSkill("skills.tillAndSow", tillAndSow);
activateNearestBlock = trackSkill("skills.activateNearestBlock", activateNearestBlock);
showVillagerTrades = trackSkill("skills.showVillagerTrades", showVillagerTrades);
tradeWithVillager = trackSkill("skills.tradeWithVillager", tradeWithVillager);
digDown = trackSkill("skills.digDown", digDown);
goToSurface = trackSkill("skills.goToSurface", goToSurface);
useToolOn = trackSkill("skills.useToolOn", useToolOn);
useItem = trackSkill("skills.useItem", useItem);
useToolOnBlock = trackSkill("skills.useToolOnBlock", useToolOnBlock);
useToolOnBlockAt = trackSkill("skills.useToolOnBlockAt", useToolOnBlockAt);
tendNearbyFarm = trackSkill("skills.tendNearbyFarm", tendNearbyFarm);

fellTree = trackSkill("skills.fellTree", fellTree);
