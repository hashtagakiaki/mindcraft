import { randomUUID } from 'node:crypto';
import * as skills from './library/skills.js';
import * as world from './library/world.js';
import * as mc from '../utils/mcdata.js';
import settings from './settings.js'

// Ground mobs self_defense fights instead of fleeing when the bot is healthy.
// Creepers are fought from outside their ignition distance (skills.fightEntity).
const selfDefenseMobs = new Set(['zombie', 'husk', 'zombie_villager', 'drowned', 'spider', 'creeper']);
// Retreat only from threats that endanger the bot now; distant creepers and
// ranged mobs that are merely visible would otherwise cancel every action.
const CREEPER_RETREAT_DISTANCE = 7;
const RANGED_RETREAT_DAMAGE_MS = 3000;
// Melee mobs are imminent at the same range self_defense engages them.
const MELEE_RETREAT_DISTANCE = 8;
// A melee enemy this close can hit the bot within a step or two.
const CORNERED_FIGHT_DISTANCE = 3;
const RANGED_RETREAT_HEALTH = 10;
// self_defense engages enemies this close and admits new ones within it.
const SELF_DEFENSE_RADIUS = 8;
const failedRetreats = new WeakMap();
const failedFlights = new WeakMap();
const failedDefenses = new WeakMap();
const terrainRevisions = new WeakMap();
const lifeGenerations = new WeakMap();

// A failed retreat is retried after the bot moves, the terrain changes, it takes
// new damage, or a different set of enemies appears. Enemy positions and
// regenerating health are excluded: they change every tick, which turned one
// failed retreat into a retry loop.
function encounterKey(bot, enemies) {
    const cell = p => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    return `${cell(bot.entity.position)}:${terrainRevisions.get(bot) ?? 0}:${bot.lastDamageTime}:` +
        enemies.map(enemy => enemy.id).sort().join(';');
}

// A failed self-defense is retried once an enemy in range moves to another
// block, arrives or leaves, the bot takes damage or moves, or the terrain
// changes. Unlike a retreat, enemy cells are part of the key: a fight that
// stalled against a spider wedged below the bot restarted for 617 s with
// nothing changed (mindcraft-qa seeded-night-bones, 2026-11-29), while an enemy
// that moves or attacks must still be fought.
function defenseKey(bot, enemies) {
    const cell = p => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
    return `${cell(bot.entity.position)}:${terrainRevisions.get(bot) ?? 0}:${bot.lastDamageTime}:` +
        enemies.map(enemy => `${enemy.id}@${cell(enemy.position)}`).sort().join(';');
}

// The critical-health flight is retried only once the bot has moved or the
// nearby terrain has changed. Damage arrives every second or so while health is
// critical; when moveAway failed at once from the same cell, the flight re-fired
// on every 300 ms update (18-28 times in 60 s, mindcraft-qa seeded-glass,
// 2026-11-28). Being knocked into another cell by an attacker allows a retry.
function flightKey(bot) {
    const p = bot.entity.position;
    return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}:${terrainRevisions.get(bot) ?? 0}`;
}

function imminentThreats(bot, enemies) {
    const recentlyDamaged = Number.isFinite(bot.lastDamageTime) && Date.now() - bot.lastDamageTime <= RANGED_RETREAT_DAMAGE_MS;
    return enemies.filter(enemy => {
        if (enemy.name === 'creeper') return bot.entity.position.distanceTo(enemy.position) <= CREEPER_RETREAT_DISTANCE;
        if (world.isRangedThreat(enemy)) return recentlyDamaged || bot.health < RANGED_RETREAT_HEALTH;
        return bot.entity.position.distanceTo(enemy.position) <= MELEE_RETREAT_DISTANCE;
    });
}

// Vanilla kicks a client for spam once its chat counter (+20 per message, -1
// per tick) passes 200: about ten messages sent faster than one per second.
// Modes update every 300 ms and a failing reflex re-fires on each update, so a
// repeated "I'm dying!" got the bot kicked (mindcraft-qa seeded-glass,
// 2026-11-28). Narration is throttled in game chat only; the behavior log keeps
// every line.
const NARRATION_INTERVAL_MS = 2000;
const NARRATION_REPEAT_MS = 30000;
const lastNarration = new WeakMap();

async function say(agent, message) {
    agent.bot.modes.behavior_log += message + '\n';
    if (agent.shut_up || !settings.narrate_behavior) return;
    const now = Date.now();
    const last = lastNarration.get(agent);
    if (last && (now - last.at < NARRATION_INTERVAL_MS || last.message === message && now - last.at < NARRATION_REPEAT_MS)) return;
    lastNarration.set(agent, { at: now, message });
    agent.openChat(message);
}

function modeObservation(bot) {
    const position = bot?.entity?.position;
    return {
        position: position && [position.x, position.y, position.z].every(Number.isFinite)
            ? { x: position.x, y: position.y, z: position.z } : null,
        health: Number.isFinite(bot?.health) ? bot.health : null,
        food: Number.isFinite(bot?.food) ? bot.food : null,
        isInWater: bot?.entity?.isInWater === true,
        lastDamageAgeMs: Number.isFinite(bot?.lastDamageTime) && bot.lastDamageTime > 0 ? Math.max(0, Date.now() - bot.lastDamageTime) : null,
        lastDamageTaken: Number.isFinite(bot?.lastDamageTaken) ? bot.lastDamageTaken : null,
    };
}

function entityEvidence(bot, entity) {
    if (!entity) return null;
    const position = entity.position;
    const botPosition = bot?.entity?.position;
    const validPosition = position && [position.x, position.y, position.z].every(Number.isFinite);
    const name = entity.type === 'player' ? 'player' : typeof entity.name === 'string' ? entity.name.slice(0, 80) : null;
    return { id: Number.isSafeInteger(entity.id) ? entity.id : null, name,
        type: typeof entity.type === 'string' ? entity.type.slice(0, 40) : null,
        position: validPosition ? { x: position.x, y: position.y, z: position.z } : null,
        distance: validPosition && botPosition ? botPosition.distanceTo(position) : null };
}

function modeDecision(mode, bot, reason, { target, ...evidence } = {}) {
    return { sourceMode: mode.name, reason, observed: modeObservation(bot),
        ...(target ? { target: entityEvidence(bot, target) } : {}), ...evidence };
}

// a mode is a function that is called every tick to respond immediately to the world
// it has the following fields:
// on: whether 'update' is called every tick
// active: whether an action has been triggered by the mode and hasn't yet finished
// paused: whether the mode is paused by another action that overrides the behavior (eg followplayer implements its own self defense)
// update: the function that is called every tick (if on is true)
// when a mode is active, it will trigger an action to be performed but won't wait for it to return output

// the order of this list matters! first modes will be prioritized
// while update functions are async, they should *not* be awaited longer than ~100ms as it will block the update loop
// to perform longer actions, use the execute function which won't block the update loop
const modes_list = [
    {
        name: 'self_preservation',
        description: 'Respond to drowning, burning, and damage at low health. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        fall_blocks: ['sand', 'gravel', 'concrete_powder'], // includes matching substrings like 'sandstone' and 'red_sand'
        update: async function (agent) {
            const bot = agent.bot;
            let block = bot.blockAt(bot.entity.position);
            let blockAbove = bot.blockAt(bot.entity.position.offset(0, 1, 0));
            if (!block) block = {name: 'air'}; // hacky fix when blocks are not loaded
            if (!blockAbove) blockAbove = {name: 'air'};
            const hazard = skills.observedHazard(bot);
            if (hazard === 'water') {
                if (skills.ownsNavigationHazardRecovery(bot)) return;
                if (!skills.waterNeedsRecovery(bot)) return;
                execute(this, agent, () => skills.escapeHazard(bot), -1, modeDecision(this, bot, 'submerged'));
            }
            else if (hazard === 'suffocation') {
                if (skills.ownsNavigationHazardRecovery(bot)) return;
                execute(this, agent, () => skills.escapeHazard(bot), -1,
                    modeDecision(this, bot, 'hazard_egress', { hazard, blockAbove: blockAbove.name }));
            }
            else if (this.fall_blocks.some(name => blockAbove.name.includes(name))) {
                if (skills.ownsNavigationHazardRecovery(bot)) return;
                execute(this, agent, async () => {
                    await skills.moveAway(bot, 2);
                }, -1, modeDecision(this, bot, 'falling_block_overhead', { block: blockAbove.name }));
            }
            else if (hazard === 'lava' || block.name === 'fire' || blockAbove.name === 'fire') {
                if (skills.ownsNavigationHazardRecovery(bot)) return;
                say(agent, 'I\'m on fire!');
                // if you have a water bucket, use it
                let waterBucket = bot.inventory.findInventoryItem('water_bucket');
                if (waterBucket) {
                    execute(this, agent, async () => {
                        let success = await skills.placeBlock(bot, 'water_bucket', block.position.x, block.position.y, block.position.z);
                        if (success) say(agent, 'Placed some water, ahhhh that\'s better!');
                    }, -1, modeDecision(this, bot, 'fire_or_lava_with_bucket', { block: block.name, blockAbove: blockAbove.name }));
                }
                else {
                    execute(this, agent, () => skills.escapeHazard(bot), -1,
                        modeDecision(this, bot, 'hazard_egress', { block: block.name, blockAbove: blockAbove.name }));
                }
            }
            else if (hazard === 'contact' || hazard === 'powder_snow') {
                if (skills.ownsNavigationHazardRecovery(bot)) return;
                execute(this, agent, () => skills.escapeHazard(bot), -1, modeDecision(this, bot, 'hazard_egress', { hazard }));
            }
            else if (Date.now() - bot.lastDamageTime < 3000 && (bot.health < 5 || bot.lastDamageTaken >= bot.health)) {
                if (failedFlights.get(bot) === flightKey(bot)) return;
                say(agent, 'I\'m dying!');
                execute(this, agent, async () => {
                    try {
                        await skills.moveAway(bot, 20);
                    } catch (error) {
                        if (error?.name !== 'ReachCancelledError') failedFlights.set(bot, flightKey(bot));
                        throw error;
                    }
                    failedFlights.delete(bot);
                }, -1, modeDecision(this, bot, 'recent_damage_critical_health', { damageAgeMs: modeObservation(bot).lastDamageAgeMs,
                    damageTaken: bot.lastDamageTaken }));
            }
            else if (agent.isIdle()) {
                if (!skills.surfaceSwimmingHeld(bot)) bot.clearControlStates();
            }
        }
    },
    {
        name: 'cowardice',
        description: 'Run away from dangerous encounters (creepers within 7 blocks; melee mobs within 8 blocks; visible ranged mobs only after recent damage or below 10 health); let self-defense handle unarmed ground melee enemies and creepers when healthy and able to sprint. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        update: async function (agent) {
            const bot = agent.bot;
            const enemies = imminentThreats(bot, await world.getNearbyThreats(bot, 16));
            const enemy = enemies[0];
            if (!enemy) {
                failedRetreats.delete(bot);
                return;
            }
            const maxEnemies = bot.health >= 20 ? 3 : 1;
            const groundMelee = enemies.length > 0 && enemies.length <= maxEnemies && enemies.every(opponent => {
                const block = selfDefenseMobs.has(opponent.name) ? bot.blockAt(opponent.position) : null;
                return block && !opponent.heldItem && !['water', 'lava', 'bubble_column'].includes(block.name);
            });
            // One shared encounter rule, independent of this bot's equipment or
            // the opponents' age. Poison, ranged weapons and water remain risks.
            if (modes_map.self_defense.on && !modes_map.self_defense.paused &&
                groundMelee && !bot.entity.isInWater &&
                bot.health >= 10 && bot.food > 6) return;
            if (enemy && failedRetreats.get(bot) !== encounterKey(bot, enemies)) {
                say(agent, `Aaa! A ${enemy.name.replace("_", " ")}!`);
                execute(this, agent, async () => {
                    try {
                        if (!await skills.avoidEnemies(bot, 24))
                            throw new Error('Retreat failed; waiting for a changed encounter or terrain before retrying.');
                    } catch (error) {
                        failedRetreats.set(bot, encounterKey(bot, imminentThreats(bot, await world.getNearbyThreats(bot, 16))));
                        throw error;
                    }
                    failedRetreats.delete(bot);
                }, -1, modeDecision(this, bot, 'dangerous_encounter', { target: enemy, enemyCount: enemies.length,
                    enemies: enemies.slice(0, 8).map(item => entityEvidence(bot, item)), groundMelee,
                    maxEnemies, selfDefenseEnabled: modes_map.self_defense.on,
                    selfDefensePaused: modes_map.self_defense.paused === true }));
            }
        }
    },
    {
        name: 'self_defense',
        description: 'Attack nearby enemies. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        update: async function (agent) {
            const bot = agent.bot;
            const enemies = await world.getNearbyThreats(bot, 16);
            // After a failed retreat, leave unreachable enemies alone so work is not
            // interrupted, but fight one that closes to attack range: the bot
            // cannot escape it.
            const cornered = enemies.some(enemy => bot.entity.position.distanceTo(enemy.position) <= CORNERED_FIGHT_DISTANCE);
            if (modes_map.cowardice.on && !cornered && failedRetreats.get(bot) === encounterKey(bot, imminentThreats(bot, enemies))) return;
            const inRange = threats => threats.filter(enemy => bot.entity.position.distanceTo(enemy.position) <= SELF_DEFENSE_RADIUS);
            const engaged = inRange(enemies);
            const enemy = engaged[0];
            if (!enemy) {
                failedDefenses.delete(bot);
                return;
            }
            if (failedDefenses.get(bot) === defenseKey(bot, engaged)) return;
            say(agent, `Fighting ${enemy.name}!`);
            execute(this, agent, async () => {
                const context = agent.actions.getCancellationContext();
                if (await skills.defendSelf(agent.bot, SELF_DEFENSE_RADIUS)) {
                    failedDefenses.delete(bot);
                    return;
                }
                // An interrupted defense is not a failed one.
                if (!context?.signal?.aborted && !bot.interrupt_code)
                    failedDefenses.set(bot, defenseKey(bot, inRange(await world.getNearbyThreats(bot, 16))));
            }, -1, modeDecision(this, bot, 'nearby_threat', { target: enemy, enemyCount: enemies.length }));
        }
    },
    {
        name: 'sleeping',
        description: 'Skip the night in a bed when idle, once per night. Busy bots get a nightfall notice instead.',
        interrupts: [],
        on: true,
        active: false,
        cooldown: 30, // seconds before retrying after failing to get into a bed
        last_attempt: 0,
        update: function (agent) {
            const bot = agent.bot;
            if (!world.isSleepableNight(bot) || bot.isSleeping || agent.nightHandledDay === bot.time.day) return;
            if (Date.now() - this.last_attempt < this.cooldown * 1000) return;
            this.last_attempt = Date.now();
            execute(this, agent, async () => {
                say(agent, 'Going to bed.');
                await skills.skipNight(bot);
            }, -1, modeDecision(this, bot, 'idle_at_night', { timeOfDay: bot.time.timeOfDay, day: bot.time.day }));
        }
    },
    {
        name: 'hunting',
        description: 'Hunt nearby animals when idle.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,
        update: async function (agent) {
            const huntable = world.getNearestEntityWhere(agent.bot, entity => mc.isHuntable(entity), 8);
            if (huntable && await world.isClearPath(agent.bot, huntable)) {
                execute(this, agent, async () => {
                    say(agent, `Hunting ${huntable.name}!`);
                    await skills.attackEntity(agent.bot, huntable);
                }, -1, modeDecision(this, agent.bot, 'nearby_huntable_entity', { target: huntable }));
            }
        }
    },
    {
        name: 'item_collecting',
        description: 'Collect nearby items when idle.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,

        wait: 2, // number of seconds to wait after noticing an item to pick it up
        prev_item: null,
        noticed_at: -1,
        update: async function (agent) {
            let item = world.getNearestEntityWhere(agent.bot, entity => entity.name === 'item', 8);
            let empty_inv_slots = agent.bot.inventory.emptySlotCount();
            if (item && item !== this.prev_item && await world.isClearPath(agent.bot, item) && empty_inv_slots > 1) {
                if (this.noticed_at === -1) {
                    this.noticed_at = Date.now();
                }
                if (Date.now() - this.noticed_at > this.wait * 1000) {
                    say(agent, `Picking up item!`);
                    this.prev_item = item;
                    execute(this, agent, async () => {
                        await skills.pickupNearbyItems(agent.bot);
                    }, -1, modeDecision(this, agent.bot, 'nearby_item_after_notice_delay', { target: item,
                        emptyInventorySlots: empty_inv_slots, noticeDelayMs: Date.now() - this.noticed_at }));
                    this.noticed_at = -1;
                }
            }
            else {
                this.noticed_at = -1;
            }
        }
    },
    {
        name: 'torch_placing',
        description: 'Place torches when idle and there are no torches nearby.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,
        cooldown: 5,
        last_place: Date.now(),
        update: function (agent) {
            if (world.shouldPlaceTorch(agent.bot)) {
                if (Date.now() - this.last_place < this.cooldown * 1000) return;
                execute(this, agent, async () => {
                    const pos = agent.bot.entity.position;
                    await skills.placeBlock(agent.bot, 'torch', pos.x, pos.y, pos.z, 'bottom', true);
                }, -1, modeDecision(this, agent.bot, 'torch_placement_condition', {}));
                this.last_place = Date.now();
            }
        }
    },
    {
        name: 'elbow_room',
        description: 'Move away from nearby players when idle.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,
        distance: 0.5,
        moveDistance: 2,
        update: async function (agent) {
            const player = world.getNearestEntityWhere(agent.bot, entity => entity.type === 'player', this.distance);
            if (player) {
                execute(this, agent, async () => {
                    // wait a random amount of time to avoid identical movements with other bots
                    const wait_time = Math.random() * 1000;
                    await new Promise(resolve => setTimeout(resolve, wait_time));
                    if (player.position.distanceTo(agent.bot.entity.position) < this.distance) {
                        // Pathfinder goals compare block nodes. A sub-block range is
                        // already satisfied when stacked bots stand on a chest or
                        // slab, so move a full node clear of the other player.
                        await skills.moveAwayFromEntity(agent.bot, player, this.moveDistance);
                    }
                }, -1, modeDecision(this, agent.bot, 'nearby_player_elbow_room', { target: player,
                    threshold: this.distance }));
            }
        }
    },
    {
        name: 'idle_staring',
        description: 'Animation to look around at entities when idle.',
        interrupts: [],
        on: true,
        active: false,

        staring: false,
        last_entity: null,
        next_change: 0,
        update: function (agent) {
            const entity = agent.bot.nearestEntity();
            let entity_in_view = entity && entity.position.distanceTo(agent.bot.entity.position) < 10 && entity.name !== 'enderman';
            if (entity_in_view && entity !== this.last_entity) {
                this.staring = true;
                this.last_entity = entity;
                this.next_change = Date.now() + Math.random() * 1000 + 4000;
            }
            if (entity_in_view && this.staring) {
                let isbaby = entity.type !== 'player' && entity.metadata[16];
                let height = isbaby ? entity.height/2 : entity.height;
                agent.bot.lookAt(entity.position.offset(0, height, 0));
            }
            if (!entity_in_view)
                this.last_entity = null;
            if (Date.now() > this.next_change) {
                // look in random direction
                this.staring = Math.random() < 0.3;
                if (!this.staring) {
                    const yaw = Math.random() * Math.PI * 2;
                    const pitch = (Math.random() * Math.PI/2) - Math.PI/4;
                    agent.bot.look(yaw, pitch, false);
                }
                this.next_change = Date.now() + Math.random() * 10000 + 2000;
            }
        }
    },
    {
        name: 'cheat',
        description: 'Use cheats to instantly place blocks and teleport.',
        interrupts: [],
        on: false,
        active: false,
        update: function (agent) { /* do nothing */ }
    }
];

async function execute(mode, agent, func, timeout=-1, decision = {}) {
    const bot = agent.bot;
    const generation = lifeGenerations.get(bot);
    if (!bot.isAlive || !(bot.health > 0)) return;
    if (agent.self_prompter.isActive())
        agent.self_prompter.stopLoop();
    let interrupted_action = agent.actions.currentActionLabel;
    const activeAction = agent.actions.currentAction;
    const interruptionContext = { decisionId: randomUUID(), sourceMode: mode.name,
        reason: decision.reason ?? 'mode_trigger', replacementActionLabel: `mode:${mode.name}`,
        ...(activeAction ? { interruptedActionId: activeAction.id, interruptedActionLabel: activeAction.label } : {}),
        evidence: decision };
    try { agent.bot?._mindcraftDiagnosticRecord?.('mode_action_triggered', interruptionContext); } catch {}
    let code_return = null;
    let started = false;
    mode.active = true;
    try {
        code_return = await agent.actions.runAction(`mode:${mode.name}`, async () => {
            if (!bot.isAlive || !(bot.health > 0) || lifeGenerations.get(bot) !== generation) return;
            started = true;
            const context = agent.actions.getCancellationContext();
            if (context) agent.actions.setPhase(`recovering:${mode.name}`, context.actionId);
            await func();
        }, { timeout, interruptionContext, reflex: mode.interrupts.includes('all') });
        console.log(`Mode ${mode.name} finished executing, code_return: ${code_return.message}`);
    } finally {
        mode.active = false;
    }

    let should_reprompt = 
        started && // an obsolete queued action never ran
        interrupted_action && // it interrupted a previous action
        !agent.actions.resume_func && // there is no resume function
        !agent.self_prompter.isActive() && // self prompting is not on
        code_return?.success && // failed recovery should not trigger another plan
        !code_return.interrupted; // this mode action was not interrupted by something else

    if (should_reprompt) {
        // auto prompt to respond to the interruption
        let logs = agent.bot.modes.flushBehaviorLog();
        agent.handleMessage('system', `(AUTO MESSAGE)Your previous action '${interrupted_action}' was interrupted by ${mode.name}.
        Your behavior log: ${logs}\nRespond accordingly.`);
    }
    return code_return;
}

const NIGHTFALL_NOTICE = 'Night has fallen in the overworld. If you want to sleep through it, call skills.skipNight; whether to stop or continue the current work is your call for this task. If you do not sleep, you will go to bed automatically once you are idle.';

// A busy task gets a single notice per night; the sleeping mode still puts the
// bot to bed once it is idle, and getting into a bed by any path settles the night.
function notifyNightfall(agent) {
    const bot = agent.bot;
    if (!modes_map.sleeping.on || !agent.codexRuntime?.active) return;
    if (!world.isSleepableNight(bot) || bot.isSleeping || !(bot.health > 0) || agent.nightHandledDay === bot.time.day || agent.nightNoticedDay === bot.time.day) return;
    if (agent.codexRuntime.acceptSystemEvent(NIGHTFALL_NOTICE).accepted) agent.nightNoticedDay = bot.time.day;
}

let _agent = null;
const modes_map = {};
for (let mode of modes_list) {
    modes_map[mode.name] = mode;
}

class ModeController {
    /*
    SECURITY WARNING:
    ModesController must be reference isolated. Do not store references to external objects like `agent`.
    This object is accessible by LLM generated code, so any stored references are also accessible.
    This can be used to expose sensitive information by malicious prompters.
    */
    constructor() {
        this.behavior_log = '';
    }

    exists(mode_name) {
        return modes_map[mode_name] != null;
    }

    setOn(mode_name, on) {
        modes_map[mode_name].on = on;
    }

    isOn(mode_name) {
        return modes_map[mode_name].on;
    }

    pause(mode_name) {
        modes_map[mode_name].paused = true;
    }

    unpause(mode_name) {
        const mode = modes_map[mode_name];
        //if  unpause func is defined and mode is currently paused
        if (mode.unpause && mode.paused) {
            mode.unpause();
        }
        mode.paused = false;
    }

    unPauseAll() {
        for (let mode of modes_list) {
            if (mode.paused) console.log(`Unpausing mode ${mode.name}`);
            this.unpause(mode.name);
        }
    }

    getMiniDocs() { // no descriptions
        let res = 'Agent Modes:';
        for (let mode of modes_list) {
            let on = mode.on ? 'ON' : 'OFF';
            res += `\n- ${mode.name}(${on})`;
        }
        return res;
    }

    getDocs() {
        let res = 'Agent Modes:';
        for (let mode of modes_list) {
            let on = mode.on ? 'ON' : 'OFF';
            res += `\n- ${mode.name}(${on}): ${mode.description}`;
        }
        return res;
    }

    async update() {
        if (!_agent.bot.isAlive || !(_agent.bot.health > 0)) return;
        notifyNightfall(_agent);
        if (_agent.isIdle()) {
            this.unPauseAll();
        }
        for (let mode of modes_list) {
            let interruptible = mode.interrupts.some(i => i === 'all') || mode.interrupts.some(i => i === _agent.actions.currentActionLabel);
            if (mode.on && !mode.paused && !mode.active && (_agent.isIdle() || interruptible)) {
                await mode.update(_agent);
            }
            if (mode.active) break;
        }
    }

    flushBehaviorLog() {
        const log = this.behavior_log;
        this.behavior_log = '';
        return log;
    }

    getJson() {
        let res = {};
        for (let mode of modes_list) {
            res[mode.name] = mode.on;
        }
        return res;
    }

    loadJson(json) {
        for (let mode of modes_list) {
            if (json[mode.name] != undefined) {
                mode.on = json[mode.name];
            }
        }
    }
}

export function initModes(agent) {
    _agent = agent;
    skills.initSurfaceSwimming(agent.bot);
    // the mode controller is added to the bot object so it is accessible from anywhere the bot is used
    agent.bot.modes = new ModeController();
    lifeGenerations.set(agent.bot, 0);
    agent.bot.on?.('death', () => {
        lifeGenerations.set(agent.bot, lifeGenerations.get(agent.bot) + 1);
        agent.bot.lastDamageTime = 0;
        agent.bot.lastDamageTaken = 0;
    });
    agent.bot.on?.('sleep', () => { agent.nightHandledDay = agent.bot.time?.day; });
    agent.bot.on?.('blockUpdate', (_old, block) => {
        if (block?.position && agent.bot.entity.position.distanceTo(block.position) <= 28)
            terrainRevisions.set(agent.bot, (terrainRevisions.get(agent.bot) ?? 0) + 1);
    });
    if (agent.task) {
        agent.bot.restrict_to_inventory = agent.task.restrict_to_inventory;
    }
    let modes_json = agent.prompter.getInitModes();
    if (modes_json) {
        agent.bot.modes.loadJson(modes_json);
    }
}
