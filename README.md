<h1 align="center">🧠mindcraft⛏️</h1>

## この fork について

これは [Mindcraft](https://github.com/mindcraft-bots/mindcraft) の個人開発 fork です。Minecraft の bot に目的を渡し、Codex を使って作業と失敗からの回復を自律的に進める実験を行っています。upstream の stable commit `b36eaf7e61b3f6bd031fdb531812b2e3c42b6c73` を基に、native Codex session、Minecraft 操作用 SDK、移動・採掘・設置、管理 UI などを拡張しています。詳細は [Codex task session](#opt-in-codex-task-session) と以下の各節を参照してください。

この fork のデフォルトブランチは `autonomy` です。[導入手順](#install-and-run)では upstream のリリースではなく、このリポジトリを取得してください。通常の Mindcraft の起動方法は引き続き利用でき、Codex session は明示的に選択します。

評価基盤、手動運用ツール、world と実行記録は別管理です。この README 中の `../mindcraft-eval/`、`../mindcraft-tools/`、`../play/` やそれらへのリンクは開発環境の参照であり、公開 clone には含まれません。実験結果は記載された個別条件での観測です。

## Change entrypoints

| Change area | Main source | Focused existing check | Final check |
|---|---|---|---|
| Native session, thread and context | `src/process/codex_session.js`, `src/agent/codex_runtime.js` | `tests/codex_session.test.cjs` | `tests/run-tests.cjs` |
| Public native SDK contract | `src/agent/library/native_sdk.js` | `tests/native_sdk.test.cjs` | `tests/run-tests.cjs` |
| Mining, movement and placement | `src/agent/library/` | Matching existing fixture, such as `tests/block_interaction.test.cjs` or `tests/block_placement.test.cjs` | `tests/run-tests.cjs` |
| Pathfinder fork | `src/vendor/mineflayer-pathfinder/` | `tests/pathfinder_fork.test.cjs`, `tests/climbable_navigation.test.cjs`, `tests/reach_position.test.cjs` | `tests/run-tests.cjs` |

From the `mindcraft/` repository root, set the existing Node 20 binary once in the current shell, then copy the relevant fixture command:

```sh
MINDCRAFT_NODE=/home/akito/.cache/mindcraft-play/node-npm-cache/_npx/337e068089ca04e3/node_modules/node-linux-x64/bin/node
"$MINDCRAFT_NODE" tests/codex_session.test.cjs
"$MINDCRAFT_NODE" tests/native_sdk.test.cjs
"$MINDCRAFT_NODE" tests/block_interaction.test.cjs
"$MINDCRAFT_NODE" tests/block_placement.test.cjs
```

Run focused fixtures while iterating and the required suite once for final verification. The runner summarizes passing fixtures as `[ok]` and keeps failure detail. See [development instructions](AGENTS.md) for command boundaries; this README's later sections describe contracts and historical evidence when relevant.

## Personal development fork

`main.js --ui-only` はprofileを未接続のagentとして登録し、UIのConnectで初めて起動する。通常起動は従来どおり全agentを接続する。手動playでは [`../play/start.sh --ui-only`](../play/README.md) を使う。

操作者はbotに目的と明示的な制約を渡し、方法・準備・実行・失敗からの回復を自律的に判断させる。bot共通指示は6-lunaでの利用を前提に、最優先の方針と「未達の成果を確認 → 次の作業と不足を選択 → 不足だけ補って実行 → 結果から続行・回復・完了を判断」の循環を中心にする。道具の準備や原因別の回復には具体例を残し、確認や準備は次の行動に必要な範囲で終える。個別場面の方法・経路は固定せず、SDKの実行境界と確認済みの操作結果を使う。正本は [bot用AGENTS.md](src/process/codex/AGENTS.md)。

管理UIの状態APIと `!stats` は、HP・空腹度を丸めずに返す。統括役とbotが同じ実測値でしきい値を判定でき、HP 9.5 が管理側だけ10になることを防ぐ。

管理UIのヘッダーは、接続中のbotから取得したMinecraft内の時刻を24時間表記で表示する。最新の状態を取得できないときは `--:--` と表示する。

bot用AGENTSには行動方針・SDK文書の読み方・共通の実行境界を置く。個別メソッドの引数・動作・戻り値・固定経路方針は [`native_sdk.js`](src/agent/library/native_sdk.js) の遅延文書に集約し、使用前に必要な文書を読む。実行時にAGENTSへ追加するSDK一覧はメソッド名のみとする。

native botはSDKの `wiki.search` / `wiki.read`（`src/agent/library/wiki.js`）で [Minecraft Wiki](https://minecraft.wiki/) と[日本語版](https://ja.minecraft.wiki/) のゲーム仕様を参照する。`wiki.read` は接続中のserver version（mineflayerの `bot.version`）を [Mojangのversion manifest](https://piston-meta.mojang.com/mc/game/version_manifest_v2.json) で引き、次に公開された版（releaseまたはsnapshot）の日時より前の最新revisionをMediaWiki APIで取得する。例えば1.21.1では24w33a（2024-08-15）より前の版になる。最新版のserverでは現在の記事を読む。取得結果はrevision単位でprocess内にcacheする。Wikiのrobots.txtはAI検索crawlerを拒否するため、Codex標準Web検索は `web_search="disabled"` で止めている。検索 (`wiki.search`) は現在のindexを使い、本文だけが版に固定される。ページ・section・該当版がなければ `WikiError` を返し、最新版へ自動で切り替えない。

2026-10-30の隔離確認ではCLI 0.166.0 / gpt-6-lunaでWiki検索の完了と、耕地の水和・維持条件を参照URL付きで回答することを確認した。実ゲームでの畑づくりと1.21.1の個別差分確認は行っていない。

The native SDK uses one explicit method registry for execution, argument validation, deferred documentation, completion metadata and code linting. Legacy SDK documentation retains its `places`/`vision` method map. The opt-in native Codex runtime uses deferred SDK documentation and direct image results; see [Opt-in Codex task session](#opt-in-codex-task-session). The selection and helper-model description below applies to legacy tasks. Relevant place methods are selected by task relevance; vision methods remain in the always-shown docs. Native `lookAtPosition` aims at the exact requested coordinates and returns structured aim, timestamp and image analysis; legacy `lookAtPosition(x, y, z)` retains its `y + 2` camera offset. `lookAtBlock` resolves a loaded block and aims at its center. Native `codex-session` skips embedding model construction and example/skill embedding initialization; legacy selection retains its embedding path and text-overlap fallback.

Legacy generated vision calls use `await vision.lookAtPosition(x, y, z)` or `await vision.lookAtPlayer("Steve", "at")`, without a `bot` argument. Position coordinates must be finite numbers; player names must be nonempty strings and direction is `"at"` (default) or `"with"`. Invalid arguments fail before changing the view or capturing an image, so an owned operation can report the error and continue with a corrected call in the same task. Log the returned analysis, for example `log(bot, await vision.lookAtPosition(75, 73, -292));`.

Minecraft disconnect reasons are decoded with the version-specific chat component decoder, including modern NBT reasons. The offline `tests/vision_sdk_validation.test.cjs` fixture checks Coder/SES/ActionManager rejection and continuation, chat commands, disabled vision, and reason decoding. Isolated vanilla 1.21.1 verification records are in [the LoginGuard investigation](../mindcraft-tools/docs/login-guard-invalid-rotation-20261006.md); camera/image analysis is stubbed in these checks.

`blocked_actions` disables named chat commands and removes those commands from command documentation. It does not prohibit equivalent operations through the SDK, raw bot access, or plugins.

### Native SDK arguments

With `agent_runtime: "codex-session"`, every SDK method binds the current bot on the host. Pass one named argument object, or omit it when all fields are optional. Internal functions, legacy generated code and chat commands retain their existing signatures; the bot-first examples in the following sections describe those paths.

```js
const position = world.getPosition();
const target = world.inspectBlockAt({ position: { x: 10, y: 64, z: -3 } });
const chests = world.getNearestBlocks({ blockTypes: ['chest'], radius: 16, limit: 3 });
const saved = await places.find({ kind: 'storage' });
const made = await skills.craftItem({ itemName: 'stick', quantity: 5 });
const chest = await skills.inspectChest();
const farm = await places.tendFarm({ farmId: 'farm-1', seedReserve: 1 });
const moved = await skills.goToPosition({ position });
log(bot, JSON.stringify({ target, chests, saved, made, chest, farm, moved }));
```

Absolute block coordinates use `position`; native `world.getBlockAtOffset` takes a relative `offset`. Item transfers use a required positive `quantity` or explicit `'all'`; `craftItem.quantity` is the minimum number of new output items, rounded up to whole recipe executions. Collection uses `count` for blocks. Unknown fields, missing fields and invalid values throw `SdkArgumentError` before calling the internal SDK. The settled result and previous-task diagnostic retain `argumentError` with the method, field, expectation, signature and corrected example. A prior valid mutation in compound code remains effective.

Read each selected method's deferred documentation for its fields, defaults, result and availability. The canonical definitions are in [`native_sdk.js`](src/agent/library/native_sdk.js). Native actions return a structured result: boolean skills become `{ok,status,code?,reason?,...}` with the cause reported where the skill decided (for example `missing_item`, `target_not_found`, `route_failed`), and a delegated failure keeps its child's cause. `collectBlock`, `discard`, `giveToPlayer` and `tradeWithVillager` also report `unit`, `requestedQuantity`, `confirmedQuantity` and `remainingQuantity`; fewer than requested is `partial`/`unknown`, never success, and unknown quantities are `null`. The same result reaches `skillResults`, `sdkFailure` and `diagnostics.lastTask()`. Actions stop the current code batch on failure or incomplete results; query values such as `false`, `null`, and `unknown` remain data. Internal and legacy bot-first callers keep their boolean returns. Crafting, smelting, chest transfers and farm tending return domain quantities and statuses where available. Native chest transfers return `{ok,status,itemName,requestedQuantity,confirmedQuantity,remainingQuantity}` from server-confirmed inventory changes; partial and unknown results stop the current batch. For example:

```js
const transfer = await skills.putInChest({
  itemName: 'cobblestone', quantity: 3,
  chestPosition: { x: 10, y: 64, z: -3 }
});
log(bot, JSON.stringify(transfer));
```

`inspectChest({position?})` gives one structured observation; an explicit position never falls back to a nearby chest. Places return structured records, and `places.find` can filter by `kind` or `purpose` without `text`. `log(bot, message)` is the output helper; native `skills.log` is not exposed. `consume()` selects the inventory food with the most food points, excluding harmful, teleporting and golden foods; an explicit `itemName` is never substituted. `useItem({itemName, hand?, holdMs?, position?|entity?})` aims, activates, holds and always releases, including on cancellation; completion means the input was sent, not that it hit. Players are named with `playerName`. This SDK contract increments the native context protocol to 11: old-contract threads start fresh once, then matching tasks resume normally.

Native block search is `world.getNearestBlocks({blockTypes?, predicate?, radius?, limit?})`: pass either names or a Block predicate, use `limit:1` and `[0]` for the nearest block, and expect `[]` when nothing is found. The default radius is 8, so pass `radius` for wider searches. Predicates apply to loaded Blocks with coordinates, so conditions on `block.position` are supported; they use Mineflayer's slower full-block search. Internal `world.getNearestBlocksWhere` keeps numeric block IDs and ID arrays on the palette optimization. Retired native names (`world.getNearestBlock`, `world.getNearestBlocksWhere`, `world.isEntityType`, `skills.log`) fail lint with their replacement. Keep the search radius small and log compact summaries instead of dumping thousands of Blocks. Entity targets use the observation range: `skills.attackNearest({mobType, kill?, radius?})` and `skills.goToNearestEntity` search `radius` (default 64, capped by `max_search_radius`). A miss returns `target_not_found` with `searchRadius` and `nearestBeyond` (the nearest loaded match farther away, or `null`) and never substitutes another type. `skills.exploreUntilEntity({entityTypes})` wanders like `exploreUntilBlock` until a listed entity type is observed and returns `entity:{id,name,position,distance}`.

ベッド・半ブロック・チェストなどの上を通る途中地点には、pathfinderが保持する元の整数探索座標を使います。描画・移動用に補正された足元座標を切り捨てて探索目標に戻さず、到着時も接地中の段差を探索と同じ座標系で判定します。利用者が指定する最終到着マスと、安全な接地の確認条件は従来どおりです。

### Inspect an explicit target and continue after a failure

Use absolute coordinates to distinguish nearby targets:

```js
const target = world.inspectBlockAt(bot, 10, 64, -3);
const chest = await skills.inspectChestAt(bot, 10, 64, -3); // legacy bot-first API
log(bot, JSON.stringify(chest));
log(bot, JSON.stringify(await vision.lookAtBlock(10, 64, -3)));
```

`inspectBlockAt` returns loaded state, position/name/properties, corner distance, legacy eye-to-center `interactionDistance` and Mineflayer `visible`, installed bot `canDig` admission, dimension and observation time. With `mining_sync`, `canDig` requires a diggable block and uses the same surface resolver as SDK approach and digging. Its `interaction` field independently reports `status` (`ready`, `unknown`, `blocked`), a reachable surface `aim`, intersection `face`, eye-to-hit `distance`, and `reason`. A block may have `visible: false` with `interaction.status: "ready"`; center visibility is not required. Unavailable raycasting, unloaded ray cells and unloaded targets remain unknown. Native `skills.inspectChest({position?})` returns the actual selected position, contents and time; omission chooses the nearest chest, while an explicit position never substitutes another. Double chest contents are combined. Legacy `inspectChestAt` and `viewChest` retain their bot-first compatibility APIs. An opened container is closed on success, failure or cancellation. Container observations are historical reads, not inventory transfers.

Use `skills.putInChest(bot, itemName, num = -1, options = {})` and `skills.takeFromChest(bot, itemName, num = -1, options = {})` to transfer items. `num: -1` means all matching items available for that transfer; a positive safe integer is the exact requested quantity. A larger request moves only the available amount and returns `false` so callers do not mistake a partial transfer for completion. Pass `{ chestPosition: { x, y, z } }` to select one explicit chest; without it, the legacy nearest chest is used. Both methods retain boolean results and log a compact JSON record with `requestedQuantity`, `confirmedQuantity`, `remainingQuantity`, and the actual `chestPosition`; `confirmedQuantity` and `remainingQuantity` are `null` when server snapshots cannot confirm the transfer. For example:

```js
const deposited = await skills.putInChest(bot, 'wheat_seeds', 262, {
  chestPosition: { x: 10, y: 64, z: -3 }
});
log(bot, `deposit complete: ${deposited}`);

const withdrawn = await skills.takeFromChest(bot, 'wheat_seeds', -1, {
  chestPosition: { x: 10, y: 64, z: -3 }
});
log(bot, `withdraw complete: ${withdrawn}`);
```

`skills.approachBlock(bot, x, y, z)` uses the existing owned pathfinder and a `GoalLookAtBlock` with surface-ray completion, on the same segmented route as `reachPosition` (`positionRoute` with `interaction: true`): the route follows the native navigation policy, so it may dig and place and leave dirt/cobblestone scaffolds. It never digs the target block itself, nor blocks the route excludes by default (a normal `chest`, undiggable blocks) or the policy protects (such as a `places.protectArea` section). When a scaffold-allowed search finds no next segment and no allowed scaffold block is in the inventory, the `blocked` `reason` says so ("No scaffold blocks (dirt/cobblestone) ... collect some first"). The drop limit is the same as `reachPosition`'s. A failed approach is not reported as `target_obstructed`, since the target is not a standing cell. `inspectChest` with its position omitted moves with `goToPosition` first only when the nearest chest is more than 4.5 blocks away, then approaches the same way; `craftRecipe`'s approach to a crafting table uses the same route. A path node is a goal only if the target is in reach both from its centre and from the far corner of the pathfinder's 0.175-block arrival window; judged from the centre alone, the bot stopped 4.66 blocks from a chest on flat ground and reported `blocked` (mindcraft-qa regress-chest-deposit, 2026-11-22; isolated reproduction 3/3 blocked before, 3/3 ready after). It rechecks the actual eye ray to a target surface within 4.5 blocks and returns `ready`, `unknown` or `blocked` with a fresh target observation and reason. Movement alone is not successful interaction. The shared shape-aware resolver checks face centers and bounded interior/edge samples; an aim not found is not proof that every tiny visible sliver is occluded. `breakBlockAt`, tree work and explicit chest operations use reachable surface points, including when the center or face centers are hidden. Installed native mining also uses the 4.5-block surface reach; its old center-distance veto is removed. When this check rejects a block that the pathfinder planned to break, the rejection is recorded as `bot_dig_rejected` and that block is excluded from the active route's breaks, so the pathfinder replans instead of retrying every tick. `breakBlockAt` は採取可能な道具を優先し、道具がなくても素手で破壊できるブロックなら採掘する。この場合ドロップは得られないことがある。ブロックの採取が目的なら、対応道具を使う `collectBlock` を利用する。`forceLook: "ignore"` must already point at the target. The target state and ray are checked again before the start packet. `goToPosition`, `breakBlockAt` and legacy placement reject invalid Bot/finite coordinates before side effects, with a corrected example; strict orientation placement keeps its existing `false` validation contract. `collectBlock(bot, blockType, num, exclude)` validates its Bot/name/count/exclusions; `exclude` means positions to skip, not positions to collect. Mineflayer palette entries have `position:null`, so coordinate and terrain checks run only on the subsequent positioned match.

`vision.lookAtBlock(x,y,z)` takes no Bot argument. It returns `{status, target, aim, observedAt, analysis}`; unknown targets cause no view change or capture. Existing position commands/SDK retain the `y+2` aim. Offline fixtures stub image interpretation; live image quality and chest/build correctness require dedicated trusted templates and observers.

Native tasks can read `diagnostics.lastTask()` to explain the previous task's exact error and code without replaying it. The bounded snapshot is saved in existing `memory.json`, scoped by Bot name and configured `place_world_id`; no scope, missing records, old format or mismatches return `available:false` with a reason. It retains the latest six operations plus the latest failure, bounded skill results and confirmed/unconfirmed changes with timestamps. Code/error/output limits are 6000/4000/3000 characters; structural entries and depth are also bounded. Raw Bot/plugin changes may be untracked. The initial model input lists availability and task identity; details are read only when requested. Bundle handoff can carry the existing memory file; old trace files are never automatically replayed. Save success is recorded separately in `diagnosticSaveSucceeded`.

Native decision instructions require comparing the entire request with observed state, checking a cause before changing the failing conditions, and verifying again after the last mutation. Resumed turns repeat the accepted request alongside the completed operation result. A failed method or recovery-only inspection is not treated as sufficient evidence of an impossible task. These are model instructions, not an automatic goal validator; the existing task budgets still apply. [The isolated recovery verification](docs/native-goal-recovery-20261006.md) records actual chest repair and occluded harvesting with `gpt-6-luna` at medium effort.

資材探索では必要量の所在が分かったら回収へ移り、不足分だけ追加探索します。操作失敗後は、原因を変えられる別手段を次の実行で試し、その結果または試せない具体的な根拠を確かめてから未達を報告します。共通指示による行動方針であり、モデルが必ず従う保証ではありません。

`skills.useDoor({position?, open?})` は木製ドアと柵のゲートに対応します。`open:true` は開けたまま、`open:false` は閉じた状態にし、サーバーのblock更新を確認します。状態指定時は自動で通過しないため、動物の誘導中も開けておけます。省略時は従来の「開ける→通過→閉じる」を保ちます。legacyは `skills.useDoor(bot, position, {open:true})`。既に要求状態なら再クリックせず成功し、状態が不明・未確認なら失敗します。

The Node20 `tests/targeted_sdk.test.cjs`, `tests/vision_sdk_validation.test.cjs` and `tests/codex_session.test.cjs` fixtures exercise the real Coder/SES/ActionManager boundary. They cover distinct targets, validation before side effects, unknown/occluded/unreachable targets, cancellation and close, compatibility, and diagnosis in a new task after a saved TypeError.

### 隔離評価用の台本

評価runnerは `agent_runtime: "codex-session"` の設定に、信頼済みES moduleの絶対パスを `evaluation_script` として渡せます。Minecraftの接続先は `127.0.0.1:25569` または `127.0.0.1:25570` に限り、Goalsとworldを指定した永続セッションには使えません。moduleの `run(execute, signal)` は通常と同じ操作経路で `await execute(code)` を呼び、終了メッセージを返します。module自体はrunnerと同じ権限で動くため、評価側が管理する台本だけを指定します。

### Fell one tree and clean up its pillars

Use `skills.fellTree(bot)` for a complete single-tree job rather than collecting a requested number of logs:

```js
const result = await skills.fellTree(bot, {
    startPosition: { x: 10, y: 64, z: -4 }
});
log(bot, JSON.stringify(result));
```

`startPosition` selects a trunk log; omission searches within `searchRadius` (default 24, maximum 64). The skill follows touching same-species logs, including diagonal branches in tall oak, and verifies natural leaves and soil before cutting. It rejects unloaded boundaries, connected trees with different grounded trunks, and 2×2 trunks. Its limits are 24 blocks of height, 6 blocks of horizontal reach from the root, and 192 connected logs. Supported log families are oak, birch, spruce, jungle, acacia, dark oak and cherry; only single-trunk trees qualify.

The skill harvests reachable selected logs from its current position first, then approaches a reachable surface rather than requiring the east neighbor of the root. If needed, it approaches and clears only selected logs or matching natural leaves within the selected tree bounds. Visible surface points are used before clearing a center-ray obstruction; a blocked east side alone does not end the job. Pillar bases still require exact standing positions.

Bring an axe, two free inventory slots, and dirt/cobblestone. Taller trees require a reserve at least as large as the highest log's height above the root. The skill climbs temporary single-block pillars, clears obstructing natural leaves, and removes pillars from the top down to return to soil. A branch pillar needs natural ground at the root's height. Pathfinder digging, bridging and towers are disabled: only the selected logs, obstructing matching natural leaves, and this call's recorded pillar blocks may be dug. Leaves that do not obstruct work remain to decay naturally; planting a replacement sapling is a separate task.

`status: "complete"` requires all selected logs and placed pillar blocks to be observed removed, this bot's log/pillar drop pickups to be confirmed, and the bot to be back on ground. Inspect `logsBroken`, `logsCollected`, `scaffoldPlaced`, `scaffoldRemoved`, `scaffoldRecovered`, `remainingLogs`, `leftoverScaffolds`, `grounded` and `reason`. Item merging uses the drop's current metadata at collection time. Failure attempts pillar cleanup while the operation is still active. Stop starts no further world changes; a cancelled result can contain pillar positions needing later recovery. Partial work is never reported as complete.

The offline `tests/tree_felling.test.cjs` covers ordinary and leaf-obscured tall branched trees, scope/load/material checks, merged drops, failed-placement cleanup and cancellation. Live verification details are in [the tree-felling record](docs/tree-felling-20261007.md). Surface interaction and east-blocked approach verification are recorded in [the surface interaction record](docs/surface-interaction-20261008.md). Adding source does not activate a new skill in an already-running manual-play bundle.

### Placement with a requested orientation

Oriented placement uses the pathfinder's existing interactive-support classification to choose posture. It normally stands on ordinary supports, crouches to bypass support activation or when face geometry requires it, and restores the original crouch state while it still owns the operation. This preserves ordinary adjacent-chest merging when placing on a floor; the caller must still observe both chest halves to verify a double chest.

Ask the bot to place a block with a world direction, for example “place a furnace facing north” or “place an upside-down stair facing west.” Generated code uses an options object as the sixth `placeBlock` argument:

```js
const placed = await skills.placeBlock(bot, 'oak_stairs', x, y, z, {
    facing: 'west', half: 'top'
});
if (!placed) {
    log(bot, 'Placement failed; inspect the reported state before continuing.');
    return;
}
```

| Option | Meaning |
|---|---|
| `facing` | Resulting Minecraft block state: `north` (-Z), `south` (+Z), `east` (+X), `west` (-X). Six-direction blocks also accept `up` / `down`. This specifies the block state; the helper chooses the bot's look direction. |
| `axis` | Log/wood/stem/hyphae axis: `x` (east-west), `y` (vertical), `z` (north-south). |
| `half` | Stairs/slabs occupying the `top` or `bottom` half. Slabs map this option to block state `type`. |
| `attachTo` | Side of the target containing its support: `bottom`, `top`, or a horizontal direction. An explicit support is required and never falls back to another side. |

For example, use `{axis:'x'}` for a horizontal log, or `{attachTo:'north', facing:'south'}` with inventory `torch` for a south-facing `wall_torch`. A wall `facing` can infer its required support. Button/lever `attachTo` selects wall, floor, or ceiling; floor/ceiling default to `bottom` when omitted. Unspecified look/axis/half choices use north, vertical, and bottom respectively, with axis/half adjusted for an explicit support. Only requested or implied state properties are checked; stair corner shape and waterlogging are not requested by this API.

| Block family | Supported orientation |
|---|---|
| Furnace, blast furnace, smoker, chest, trapped chest, repeater, comparator | Horizontal facing |
| Stairs / slabs | Stairs: horizontal facing and half; slabs: half |
| Logs, wood, stems, hyphae (including stripped variants) | Axis |
| Torch, soul torch, redstone torch and their wall names; ladder | Wall facing / support; torches also support the floor |
| Buttons / lever | Wall, floor, ceiling and horizontal facing |
| Observer, piston, sticky piston, dispenser, dropper | Six-direction facing; observer `facing` names its detecting face, while piston/dispenser/dropper name their output face |
| Doors / beds | Horizontal facing and confirmation of both halves/parts |
| Stone, cobblestone, dirt, crafting table, planks | Strict placement without orientation properties |

Literal commands can use `!placeBlockFacing("furnace", x, y, z, "north")`. Axis, half, and combined options use generated code through the existing natural-language action flow. The original `!placeHere(type)` and string `placeOn` calls retain their existing syntax and behavior. The seventh `dontCheat` argument also remains available.

Object placement returns `true` only when the loaded server state matches all required properties, including both door/bed blocks. An already matching target is a successful no-op and consumes no item. Occupied or differently oriented blocks return `false` without being broken or replaced; the output includes the observed state. Air, fluids (water, lava, bubble columns) and replaceable plants (grass, fern, dead bush, snow, seagrass) count as unoccupied: placement overwrites them as vanilla does and the server waterlogs eligible blocks placed in water. Fluids cannot act as a support. Unloaded targets, incompatible options, missing support, unreachable placement faces, server refusal, confirmation timeout, and cancellation fail explicitly. A server refusal or confirmation timeout also names any entity whose bounding box overlaps a target cell, since the server does not place a collidable block into a mob and its error does not say so (a sheep standing in a pen gateway; mindcraft-qa 2026-11-24). The helper uses existing pathfinding without digging or scaffolding, checks transmitted yaw/pitch before placing, and restores its sneak/movement settings. Each call sends at most one normal placement and never automatically breaks or retries a wrong-facing result. Every failure also reports its code and reason as the skill outcome where the check decided it (occupying block, observed supports, the approach's navigation code and details, unconfirmed server state), so native `skills.placeBlock` returns that cause instead of `returned_false`; the codes are listed in its SDK description.

When cheat mode is explicitly enabled, object placement uses registry-validated `/setblock` commands (`keep` over air, `replace` over other unoccupied targets) and the same server-state confirmation. It does not enable cheat mode to work around normal-placement failure. Unsupported families/properties (for example rail shapes, sign rotation, door hinge, chest joining, or stair corner shape) are rejected before placement. A placement confirmation describes the observed moment; another player can later change the block. See [the placement verification record](docs/oriented-placement-20261006.md) for Minecraft 1.21.1 evidence and limits. Source updates require a separately selected play bundle to reach existing bots.

Stage-four navigation evidence is in [the D03 report](docs/navigation-progress-stage4-20261005.md); existing lifecycle admission and priority behavior is summarized in [the D07 report](docs/lifecycle-priority-stage4-20261005.md).

`goToSurface` searches loaded columns within 16 blocks for safe standing surfaces connected to an adjacent column at the same height or one block up/down. It reports success only after confirming the bot is on the support block with clear feet/head space, `onGround`, and a loaded connected standing neighbor; this avoids treating an isolated shaft as the surface. In water it first runs the path search to completion (3 s) and follows only a complete path; otherwise it fails with `route_not_found` at once, because a partial path toward the top of a floor overhead led the bot under that floor and stalled for minutes (mindcraft-qa chest-search, 2026-11-21). It holds the swim-up input during that search: without it the bot sank while nothing steered, and the submerged reflex cancelled the call before the search settled (2026-11-22). When any candidate is no more than three blocks below the feet, candidates farther below are dropped: from a ledge above a ravine the ravine floor is also sky-exposed, and the default movements treat a drop into water as safe, so the bot jumped from y=64 to y=0 and could not climb out (mindcraft-qa obstacle-recovery, 2026-11-21; the same isolated call ended at (827,0,-123) before and (829,68,-123) after). Native skills use fixed route policies from the SDK registry: ordinary work and target access preserve the route, `collectBlock` and `goToSurface` may dig and leave confirmed scaffolds, and combat/retreat can leave confirmed scaffolds but cannot dig. ただし観測された危険状態からの脱出中は生存を優先し、サーバー確認付きで採掘・足場設置を行ってから通常方針へ戻ります。 These rules also apply inside movement plugins; selected work targets retain their skill's own permissions and return values are unchanged. Recipes that need a crafting table first approach the selected loaded table and require a fresh `ready` surface interaction result before opening it. An unknown, blocked, or changed table target returns `false` without opening a crafting window; cancellation keeps the existing cancellation contract. See [the surface and crafting confirmation record](docs/surface-and-crafting-confirmation-20261010.md).

Segmented `goToSurface` ascent is reserved for the overworld below the surface-height band (`minY + height / 3`, y=64 in 1.21.1) when a safe candidate is at least 48 blocks higher. A safe candidate in the current column within two blocks of the bot's height keeps the ordinary surface route, even if a distant ridge is higher. Segmented ascent allows route digging and confirmed scaffolding and continues after a segment whose search ran out only if the bot gained height. Neither route has a time limit of its own: like every static navigation, each ends with `no_progress` once its goal stops getting closer (see the goal-progress deadline below). No-progress and runtime errors keep their own result codes, and success still requires confirmed arrival at a safe surface.

経路の足場設置は支持面へ視線を合わせてから、プレイヤーが設置先の上端を超えたことを確認して送信する。旋回待ちで送信時のクリアランス確認が古くなることを防ぐ。Navigation中の装備・採掘・設置が失敗した場合は、その移動が所有するgoalを解除し、元のエラーで終了する。pathfinderが装備失敗を内部で握りつぶす場合も、ジャンプ入力や設置中状態を保持したまま停滞させない。

pathfinderは `src/vendor/mineflayer-pathfinder/` のfork（mineflayer-pathfinder 2.4.5、MIT）を使う。共有のread-only `node_modules` は変更せず、sourceは相対pathでforkを読み込む。collectblock・toolは先に読み込んだforkの `bot.pathfinder` を使う（goalsとMovementsは各自の依存のものをそのまま渡す）。mineflayer-pvpはpluginとして読み込まず、戦闘の攻撃間隔の計算（`MaxDamageOffset`）だけを使う。upstreamからの変更は次のとおりで、以前sourceが外側から補っていた処理もforkへ移した。

- 足場設置・掘削を伴うノードは座標がブロック中央に補正されないため、その手前の移動ノードを「通過済み」と誤判定して捨て、隣の列から足場を積んでは掘るループになっていた（2026-10-30の手動play）。編集ノードの手前の移動は実際に到着したときだけ捨てる（`lib/trim.js`）。ジャンプ中の再探索でも、botより高いノードは通過済みにしない（捨てると次のノードがジャンプで届かない高さになり、動けなくなった）。ただし次のノードが下にある落下の起点は、botが踏み出した時点で通過済みにする（残すと落下中のbotが崖の上へ向き直って操作を止め、水の列の隣に着地して止まった。2026-12-01のseed 42台本歩行）。
- 掘削・設置を伴うノードは、その編集が終わった時点で後続の移動ノードと一緒にブロック中央へ補正する。upstreamは経路の最後まで角の座標のままで、葉を壊して下へ落ちる移動ではbotが角へ向かい、隣の葉に乗ったまま落ちなかった（2026-11-10の段階別ベンチ、seed 42の樹冠）。再探索でもbotより1ブロック以上低いノードは通過済みにしない（落下の前は真下の水中ノードの方が近く見え、落下先を捨てていた。`lib/trim.js`）。掘削予定のブロックが実行時にすでに通行可能なら掘らずに進む。掘削の完了前に始まった探索がそのブロックを掘削予定に残し、空気を掘ろうとして経路が失敗していた。
- 固定目標の最初の探索では `partial` の移動を保留する。時間切れ後の延長探索と、目標が動き続ける追従・戦闘では、編集と `maxDropDown` を超える落下より手前の歩行部分を使う。液体中の浮上入力は維持する。
- 1回のA*を探索の1世代とし、partialの間はtickをまたいで同じ探索を続ける。goal・Movementsの変更、経路近くのブロック更新（確定した設置を含む。経路自身が掘ったマスが空気になる更新は除く）、隣接chunkの読み込み、停止・取消、stuckなど `resetPath` の理由で世代を捨て、次の世代はその理由で始まる（`path_search_started` / `path_search_discarded` イベント、`path_update` の結果に `generation`）。固定目標の最初の探索中の `partial` は全体を保留し、延長探索中と動的目標では編集と深い落下以降を保留する（保留したノード数は `withheldNodes`）。`success` と `timeout` では返された経路を進み、経路が掘ったマスが空気になっても世代を続けて残りの編集を実行する。upstreamは経路上の掘削のたびに探索をやり直したため、時間切れの経路の続きは数十msの `partial` の最良経路になり、遠回りより目標へ向けて掘っていた（2026-12-04のmindcraft-qa、cooked-muttonの崖で同じ移動が素手で石を22個掘って180秒の予算を使い切った）。`timeout` の経路を進み切っても未到着なら、現在地から次の探索を始める。進捗がなく残り経路が空なら `goto` は `Timeout` を返し、移動実行器は `search_limit` として扱う。危険脱出の局所探索は着地・浮上までの `success` を待つ。upstreamはpartialの最良経路上の掘削をすぐ実行し、歩ける遠回りのある石壁を素手で掘っていた（2026-12-02の移動ベンチ、stone-wall-detour・corners）。`path_update` のlistenerが報告中に世代を終えた（`goto` が失敗した探索でgoalを解除するなど）結果は実行しない。upstreamはgoalの消えた後もその結果の経路を実行していた。公開の `getPathTo` は独立に探索し、進行中の世代を置き換えない（upstreamは到達確認の探索が実行中の経路探索を乗っ取った）。`isSearching()` は現世代の探索がpartialの間trueを返す。目標への到着でも世代を終える（理由 `goal_reached`）。upstreamはpartialの探索を続け、`goto` の完了後も次の経路を実行し得た。
- 通常移動のA*は、掘削のない候補を先に展開する。歩行と足場設置は同じ候補群に入り、移動コストとヒューリスティックで順序を決める。固定目標の最初の探索中は経路を保留する。時間切れには、未展開の候補のうち開始位置より目標に近く、推定到着コスト（そこまでのコスト＋残りの推定距離×そこへ入った移動の1ブロックあたりのコスト）が最小の候補への経路を、編集込みで実行する。ただし歩行候補が未展開のまま選んだ経路が掘削を含むなら、その経路は実行せず、同じ探索を掘削も含めた移動コスト順に切り替えて、さらに `thinkTimeout` の5倍まで続ける（切替後は `partial`）。延長中は編集と深い落下より前の歩行部分を進む。動的目標、退避、および16ブロック以内に敵がいる場合は延長せず、延長中に敵が近づいた場合も予算を切り上げる。歩行を先に展開すると、開始位置の隣の掘削候補は小さいコストのまま未展開で残る。歩行の前線は展開が進むほど推定到着コストが大きくなるので、歩行の探索を延ばしても時間切れではこの掘削が選ばれる。切替前は、時間切れのたびに隣の1〜3ブロックを掘って探索をやり直し、180秒の予算を使い切ることがあった（2026-12-05のmindcraft-qa、white-bed。移動ベンチ `qa-whitebed-valley`）。切替後の探索が完了すれば、その経路を編集込みで実行する。再び時間切れになれば、その時点の経路を実行する。時間切れの経路は、最初の編集より手前の歩行部分が探索開始位置より目標に近い地点で終わるなら、その歩行部分だけを進み、そこから次の探索を始める。編集は、歩いてそれ以上近づけない地点でだけ実行する。以前は探索し尽くした地面の端まで歩いてそこで足元を掘り、地下から水の下へトンネルを掘り続けていた（2026-12-05のmindcraft-qa、white-bed。水の向こうの座標へ180秒で39掘削。同じ場面を再生すると、端からの探索は経路なしで終わる）。掘削を含む移動のコストは採掘時間を含むので、素手で石を掘る候補は歩ける探索の前線に負け、掘るしかない場合は掘削の候補を選ぶ。以前は目標への推定距離が最短の候補を選び、cooked-muttonの雪山では素手で石を21個掘る経路に180秒の予算を使い切っていた（2026-12-04のmindcraft-qa）。展開済みの候補は選ばない。その先は探索済みで、歩いて入った窪地の出口が遅い掘削しかないことがあるため。経路の途中で実際の目標が満たされたら、残りの編集を始めずに到着する。`GoalBlock`・`GoalNear`・`GoalFollow` では、掘削が許可され、目標範囲の立ち位置がすべて足元か頭の高さのフルブロックでふさがっていると確認できた場合、初回から掘削を含めて移動コスト順に探索する。`GoalLookAtBlock` でも対象の六面すべてがフルブロック（視線を遮る葉を含む）で囲まれ、編集なしでは見えない場合は同様に探索する。対象を見る到着判定（`makeBlockInteractionGoal`）は、その経路が掘る予定のブロックを視線の遮蔽に数えない。葉に囲まれた原木では、この2点がないと探索が到着を認識できず時間切れを繰り返した（2026-12-04のwhite-bed）。A*はコスト上限（`searchRadius`）で近傍を捨てたかを結果の `costCapped` で返す。
- 水面で探索開始位置と同じ列の到着許容範囲に浮いている間は、最良ノードに到着しても移動の進捗に数えない。そのまま時間切れになり残り経路が空なら `search_limit` で返す。通常移動の標準の `Movements`（`goToGoal`・探索・`goToSurface`・追従・戦闘・退避）は、`maxDropDown` を超える高さからでも水への落下を経路に使う。この落下は戻れないため、実行するのは確定した経路（`success` と `timeout`）だけで、追従・戦闘および延長探索中の `partial` はその手前で止まる。水への長い落下を外して歩行経路だけを探すと、雪山の山頂から谷の湖へ下りる経路は5秒の探索予算で見つからず、未到着で終わった（移動ベンチ `qa-cooked-descent`）。位置指定の経路（`reachPosition`・`approachBlock`）は、`safeWater` と3ブロックの落下上限で液体への落下も制限する。
- 次ノード到達予測（`lib/physics.js`）は、実際の移動制御と同じく水中ではジャンプ入力を押し続けて模擬する。upstreamの予測は水中でジャンプしないため、片側が壁の斜めの段差へ水から上がる移動を、跳ねた後の空中で到達不能と判定した。そのたびに前進入力が離れ、botは水の隅で上下するだけになっていた（2026-11-10の段階別ベンチ、seed 42の岸）。
- 真上への足場設置は先に対象列の中央へ移動し、設置確認後は着地してから次の経路を探索する。ジャンプ中の高さから探索して次の足場を飛ばすことを防ぐ。水中では着地待ちをしない。到着判定は探索と同じ足元座標を使い、通常のブロック上で無条件に1段上を到着扱いしない。
- つた・はしご: 全探索で同じ高さのまま登れるブロックへ入る移動にコスト2を加え（A*で適用するので他pluginのMovementsにも効く）、実行中は登れるブロック内で次ノードが上にない場合にジャンプ入力を、空中で次ノードより0.5ブロックを超えて上にずれた場合は前進・ダッシュ入力も解除する。接地中は下りの次ノードまで進む必要があるため前進を止めない。予定された登りは変えない（`lib/climbable.js`、旧 `climbable_navigation.js`）。
- `goto` は観測した結果だけで終わる。noPath・残り経路のないtimeout・goalを満たさない空のsuccess経路・botの切断/死亡で失敗して自分のgoalを解除し、別goalのgoal_reachedや空のpartial経路では終わらない（`lib/goto.js`、旧mining_syncの契約）。
- 経路上の装備・採掘・設置の失敗を握りつぶさず `path_edit_error` を出し、`goto` は元のエラーで失敗する。装備失敗で装備ロックと設置中状態が残り続ける問題も解消した（旧 `navigateWithEditErrors`）。
- 既定のMovementsは粉雪を歩ける空間から外し、経路方針が許す場合は掘削候補にする。足場を置くマスの掘削は、そのマスが設置可能になった場合にだけ省略する。危険脱出でも掘削を確定してから足場を置く。設置先が粉雪などで埋まっていれば、設置要求を送る前に失敗理由を返す。
- parkourは、跳び越す隙間の下に `maxDropDown`（4ブロック）以内の足場も液体もなければ計画しない。upstreamは隙間の深さを見ないため、裂け目の上の4ブロックの跳躍に失敗してy69からy0まで落下死した（2026-11-21のmindcraft-qa、obstacle-recovery）。浅い穴の跳躍と、足場を置いて渡る経路は従来どおり。
- 経路の停止（`fullStop`）で位置を列の中央へ寄せるのは、接地中なら移動先の列の下にブロックがある場合だけにする（`lib/recenter.js`）。upstreamは0.2ブロック以上ずれていれば無条件に寄せるため、足場を置きながらしゃがんで縁から身を乗り出した状態で経路がリセットされると、botを空中の列の中央へ動かして裂け目へ落とした（2026-11-21のmindcraft-qa、obstacle-recoveryで同じ経緯の転落死を3回観測）。
- `bot.pathfinder.tickPaused()` がtrueの間は移動ループを止める。navigation policyは所有する経路編集のサーバー確認待ちの間これを使う（旧 `bot.on` の差し替え）。
- 死亡したら経路の掘削状態を解除する。mineflayerは死亡時に `diggingAborted` のlistenerを外してから掘削を取り消すため、upstreamでは掘削中に死ぬと、respawn後も別の掘削が終わるまで移動ループが何もしない。
- 次ノード到達予測用に `Physics` を公開する。
- 斜め移動（平地・1段の跳び上がりとも）は、両側の列とも掘らずに体の高さが通れるときだけ計画する。upstreamは片側が空いていれば角を横切れるとみなすが、移動制御は目標へまっすぐ向かうので体は両側の列にかかる。草の段と頭の高さの原木に挟まれた角や、樹冠の葉の角に押し付けられて動けなくなり、停滞で失敗していた（2026-12-01、seed 42の自然地形で80ブロック歩く台本。修正前は東へ8回中3回失敗、修正後は4方向24回すべて到着）。ふさがった側を掘って斜めに通す形は、角ごとに掘削が増えた（mindcraft-qaのcooked-muttonで経路の掘削が1回あたり8〜23回から82〜146回）ため採らず、縦横の移動で同じマスへ進む。
- 既定のMovementsは、頭のマスが水で満たされたノード（水・海草・昆布・気泡柱・waterloggedのブロック。判定は `Movements.isWaterFilled`）を計画しない（`allowSubmerged=false`）。足だけの渡渉と水面の泳ぎは計画し、水没したノードからは上へ向かう移動だけを残す。`allowSubmerged=true` にするのは危険脱出と水生mobとの戦闘だけ。危険脱出が真上だけに探索を絞るのは、掘らずに息のできる開いた水柱のときだけ。ふたのある列は、横の出口と掘削時間込みのcostで比べる（石のふたを素手で掘ると溺れるため）。2026-11-06のBot3溺死（`collectBlock` が天井まで水で満たされた横穴を経路に選んだ）の対策。
- `bot.navigationProtection.contains(position)` が真の位置では、経路の掘削（`safeToBreak`）と足場・塔の設置候補を作らない。保護範囲は後述の共有 protected area で、forkのMovementsを使う探索（危険脱出の探索を含む）に効く。他依存のMovementsを渡すpluginの経路編集は、navigation policyの編集ゲートが同じ範囲で拒否する。
- `GoalCompositeAny.isEnd` はA*が渡す探索nodeを各goalへ渡す。upstreamはnodeの座標だけを渡すため、経路が掘る予定のブロックを視線の遮蔽から除く `makeBlockInteractionGoal` を束ねると、掘って届く候補を到着と認識できなかった（`collectBlock` の候補選択）。

移動の物理（Mineflayerの物理、pathfinderの次ノード到達予測、`navigation_prediction`）が共有するprismarine-physicsの `AABB` は、`src/utils/physics_collision.js` がvanillaと同じ1e-7の許容差で衝突を判定するよう補正する（`mcdata.js` が読み込む）。prismarine-physicsは毎tick位置から当たり判定の箱を作り直すため、面に接して止まると丸め誤差で箱が面の内側に入り（z=2の面に接すると位置2.2999999999999998、箱の端1.9999999999999998）、厳密な比較ではその面と衝突しなくなる。botはブロックへめり込み、重なった列に横移動を止められていた（2026-12-01、seed 42の自然地形で草ブロックや葉に0.02〜0.17めり込んで停滞）。隔離serverで同じ面に押し付けて斜めに進む操作は、補正前は3回とも横へ動けず、補正後は3回とも面に沿って約4ブロック進んだ。丸め誤差が面の内側に入るのは特定の座標の面だけで、あらかじめ試算した範囲では約0.1%だった。

MindServer state polling is single-flight with a per-bot 750ms acknowledgement deadline and explicit fresh/stale/unknown state labels. Late state from a replaced connection or removed listener is discarded. Vision camera capture waits for a ready world view, permits one capture at a time, enforces a 2 MiB JPEG limit, and reports bounded shutdown drain status. See [the D13 lifecycle report](docs/state-polling-camera-lifecycle-stage4-20261005.md); offline fixtures do not measure live rendering performance.

World block helpers preserve Mineflayer's `null` result for unloaded blocks as unknown; they do not reinterpret it as air. Full-state and native Codex observations include an observation time, dimension, and separately labeled management connection/readiness metadata. The Minecraft world-connection generation remains unknown because the management socket generation does not identify a world connection. Place, break, and dig helpers reject a null target before starting the corresponding block mutation. See [the D08 observation report](docs/unknown-block-observation-stage4-20261005.md) for scope and limitations.

Native Codex sessions checkpoint the model's final text and generation time before memory handling; successful routing and its report time are recorded separately, followed by one task terminal. The turn is atomically saved in the existing `memory.json` format before any long natural-language summary runs. Native summaries are single-flight background work; a new intent or shutdown invalidates stale work without dropping pending turns. Existing `memory.json` loading remains supported, and task JSONL records are not automatically resumed. Trace write failures remain separate from memory-save status and are not described as persisted; see [the D10 checkpoint report](docs/long-summary-checkpoint-stage4-20261005.md).

Ollama model errors are surfaced as failures instead of ordinary answer text. `params.request_timeout_ms` sets the request timeout in milliseconds (default 120000); the reserved parameter is not sent to Ollama as a generation option. Cancellation reaches Ollama chat/vision fetches for coding, superseded conversations, vision, and memory summaries. Usage diagnostics include only provider-supplied prompt/completion counts and the request-start purpose/task/action scope; missing counts remain absent. Legacy Codex vision requests use the same owned-process cancellation and cleanup boundary as coding requests. See [the D11 model request report](docs/model-request-ownership-stage4-20261005.md).

`generated_code_fail_on_false` selects SDK functions whose `false` return throws inside generated newAction code; its default is empty, and direct skill/command boolean results keep their normal meaning. Navigation stall monitoring reads `navigation_stall_timeout_ms` and `navigation_check_interval_ms` when each path starts (defaults 8000 and 250). Goal-distance improvement, arrival at a new node in the active path, or a completed dig or server-confirmed route placement at a block not edited before in that call counts as navigation progress (pathfinder can place and dig the same block in a loop); a path recalculation or revisiting the same node does not. While a dig is inside its own finite ground/look/break deadline (`bot.miningSync.activeDeadline()` from `mining_sync.js`), the navigation clock pauses, as it does while a route placement awaits server confirmation; the paused time is excluded rather than restarting the clock, so a place/dig loop on one cell that keeps an edit pending most of the time still ends in `no_progress`. Once an edit repeats a cell already edited in that call, pending edits stop pausing the clock until goal or first-edit progress, because a tight loop keeps an edit pending almost all the time. A path search still in progress (`bot.pathfinder.isSearching()`) pauses the clock the same way, since a pending search can withhold route edits and its think timeout bounds the wait. Each route records its search generations (`navigation_search_started` / `navigation_search_discarded` with generation and reason), path updates with generation and withheld edit nodes, resets with their reason, and confirmed route edits (`navigation_edit_confirmed`, with whether it was the first edit at that cell) under its route ID and the calling task/action/call scope. An expired deadline does not hold the clock. Each time the pathfinder's next node changes, `navigation_prediction.js` predicts the time to reach it from the current state with the pathfinder's `Physics.simulateUntil` (current input, then its walk/sprint/jump inputs, 80-tick horizon); overrunning that by `max(250ms, 50%)` replans the same goal once, re-armed only by real progress. An unpredictable segment is not replanned early, and the prediction never fails navigation by itself. A stall fails with `NavigationStallTimeoutError` carrying `error.navigation` (`code: no_progress`, phase, final position, last path status), which reaches `skillResults`. Each navigation call keeps one progress record (`navigation_progress.js`); every deadline counts only its own kinds of event from it, so the segment stall clock above, the goal-progress deadline, combat's 15-second no-progress limit and the retreat's limits do not renew one another. A static navigation has no overall time limit: it ends with `no_progress` (`deadline: goal_progress`) when for `navigation_goal_progress_timeout_ms` (default 90000) the goal heuristic has not improved by 0.5 and the bot has reached no new node of a complete route to the goal. A complete route counts even where it first leads away from the goal; walking or editing along an unfinished (`timeout`/`partial`) route does not. Time spent escaping a hazard is not counted. A caller may still pass its own budget (`maxDurationMs`, `search_limit` with `deadline: caller_budget`); exploration passes its remaining time so a step ends with the exploration. Expired goal-progress deadlines are recorded as `navigation_stall` with outcome `stalled`; a cancellation is no longer recorded as a stall. `collectBlock` does not scaffold its approach or its drop pickups with the item it collects (collecting stone, a cobblestone scaffold left three confirmed pickups at +2 in inventory; mindcraft-qa 2026-11-21); route movements list the allowed scaffold names rather than those carried when the call starts, since each path search counts the carried scaffolds (a bot that dug dirt out of a water lid could not pillar out of the pit with it; mindcraft-qa 2026-11-24); `collectBlock` stops at its first approach or collection failure and reports that cause with the confirmed counts; `exploreUntilBlock` and `exploreUntilEntity` share one wander loop and trail; a step that fails with `route_not_found`, `search_limit` or `no_progress` (a stall, or a route that keeps entering water or powder snow) turns to the next heading, `blocked` needs seven consecutive headings without progress, results carry `failedSteps` and `lastStepFailure` (code, reason, navigation), and other errors are raised (a single stalled step used to end the search; mindcraft-qa 2026-11-29). A step that returns to ground already visited is not search progress, so shuttling between visited points exhausts the headings and returns `search_limit`; consecutive explore calls also carry over the visited points. A configured `generated_code_fail_on_false` error names the code and reason the skill reported. There is no action-wide stall timer: navigation and dig deadlines own stall decisions, and a stale `codex_session.stall_timeout_ms` setting is rejected. When a stopped action clears the navigation goal, the call fails with `ActionStopped` naming the stop reason (for example `superseded`) instead of the pathfinder's `GoalChanged`. The operation hard timeout remains active. Navigation and smelting waits record their phase, reason, finite deadline and result under the owning SDK call. Smelting keeps its existing 11000ms quiet period, reset by a confirmed output. The legacy Codex CLI adapter forwards its selected profile model with `--model`; the native Codex session keeps its existing model negotiation. `src/agent/source_capabilities.json` lists individually versioned source features that runtime preparers may use to skip matching overlays; unsupported versions fail closed, and a declaration does not imply support for undeclared features.

Native generated code may use `communication.sendToBot(recipient, message)` in legacy or protected management. The hub stamps the sender from the bot's credential (protected) or from its registered agent socket (legacy); unregistered clients cannot send native peer messages. Its ACK means the recipient retained a bounded message in an already-active native task inbox; the message appears once as context on a following turn. When the recipient has no running task on the same connection, the message is queued (ACK `acceptance: receiver-next-task`) and delivered as context on its next task's first turn; a reconnect discards it. The operator `context` CLI uses the existing operator management boundary and the same task inbox for factual updates in legacy or protected management. Both preserve the original task and do not confirm that the recipient acted. The current task ID, message ID and content are checked; same-ID/same-content retries dedupe, while conflicting content and stale task scopes are rejected. Normal completion closes admission and drains accepted messages into another judgment turn before reporting. Host events such as a death report enter the same inbox as `system` context, so the running task sees them on its next turn. Stop, task replacement, management replacement, and completion discard the running task's queued messages; messages arriving after completion go to the next task. Legacy bot conversations keep their existing chat route. Per-process message and dispatch-ID retention has finite caps and fails closed when full; it does not provide crash recovery or exactly-once delivery. Offline fixtures do not measure gameplay benefit.

The native bot's basic instructions and common gameplay policy live in [`src/process/codex/AGENTS.md`](src/process/codex/AGENTS.md). CodexSession copies the bundle's file into its dedicated workspace at each new task or thread resume, adds the generated SDK method catalog, and uses Codex's standard workspace instruction loader. There is no separate rules file, configuration key, CLI option, or per-decision policy injection. Edit the bot file in source and update the manual bot bundle to activate it; edits to a bundle's instruction file are read at its next session start or resume. Instructions guide the model and do not mechanically enforce game actions. This repository's root `AGENTS.md` contains development instructions and is not passed to the bot.

This repository is the `hashtagakiaki/mindcraft` development fork used as the source owner for craft synchronization, farm skills, and server-confirmed mining. The `autonomy` branch is the fork's default branch and starts from upstream stable commit `b36eaf7e61b3f6bd031fdb531812b2e3c42b6c73`. Evaluation exports the full SHA pinned in `mindcraft-eval/mindcraft-source.json`; manual play exports its independent pin in `play/mindcraft-source.json` through [mindcraft-tools](../mindcraft-tools/README.md). Craft synchronization, `tendNearbyFarm`, and mining sync are maintained here as normal source; play overlays are owned by `mindcraft-tools`.

Recipes that need a crafting table are not sent to the player inventory's 2×2 grid unless a table is found after placement or already present nearby. If table placement fails and no table is observed, `craftRecipe` returns `false` before moving ingredients. Before using an observed table, it also requires a fresh reachable-surface approach (`approachBlock`, with the same digging and scaffolding route policy as other native movement) and rechecks that the same loaded block is still a crafting table; movement failure never proceeds to window activation.

When Mineflayer's packet parser raises `PartialReadError`, the bot records up to eight distinct failing inbound frames per process at `bots/<bot>/logs/partial-read-errors.jsonl`. Records include the protocol state, packet ID when readable, frame length and SHA-256, a frame capture (up to 256 KiB), and the parser stack. These files are private runtime data and may contain item metadata or book text; do not commit or share them without inspecting and redacting the contents.

`tillAndSow` accepts a seed item name or a supported crop name (for example, `wheat` maps to `wheat_seeds`). In both survival and cheat modes it reports planting success only after the requested crop is observed; an existing different crop is not treated as success. Farm harvest counts require the target block to become air and this bot to collect a matching nearby drop. Bucket interactions require the expected inventory change, and bucket placement also checks the destination block. Door traversal waits for the open state, and lethal attacks report success only for the target entity's death event.

`tendNearbyFarm(bot, options = {})` defaults to one connected plot: it selects the nearest farmland within `searchRadius` (default 32), then follows all same-height edge-adjacent farmland, including empty soil. Water gaps and diagonal contacts do not connect plots. The selected plot can extend beyond `searchRadius`; an unloaded boundary throws before work starts. Use `startPosition: {x, y, z}` to select a particular farmland block. Use `{scope: 'radius', radius: 32}` to tend all farmland within a working radius instead. `radius` is only valid for radius scope; `searchRadius` and `startPosition` are only valid for connected scope. Both modes accept `seedReserve` (default 1) and `chestPosition`; legacy bot-first calls without chest coordinates select a nearby chest within 32 blocks, while the native facade keeps harvested items in inventory unless an exact `chestPosition` is supplied. One call performs one cycle and returns confirmed `{harvested, planted, stored}` counts; missing seeds or unreachable crops are not a claim of completion. This options object replaces the old positional arguments.

For local development, keep this full-history clone separate from the read-only upstream checkout at `mindcraft-eval/runtime/upstream`. Reuse the existing compatible `node_modules` only as a read-only dependency input; do not run `npm install`, `npm ci`, or postinstall in the shared dependency tree. See [AGENTS.md](AGENTS.md) for repository, runtime, and live-server boundaries.

Optional shared place memory is configured at MindServer startup in the root `settings.js` with both `place_state_dir` (an absolute path) and `place_world_id` (a UUID). Leave both `null` to keep place memory disabled. These are process-wide settings and are not editable through individual agent settings; agent processes receive only the enabled flag and world ID, not the state path. MindServer stores each namespace in `place_state_dir/worlds/<place_world_id>.json`; place state loads independently of `load_memory` and survives bundle changes that reuse the same state root and world ID. Changing the world ID selects a separate ledger and keeps the prior ledger. The state root has an exclusive `.place-store.lock`; only one MindServer may use that root at once. Normal SIGINT/SIGTERM and UI shutdown release the lock. After a crash, the next MindServer start reclaims the lock only when the process recorded in it no longer exists; a live owner, an unreadable lock, or a lock without a PID still fails with `STORE_LOCKED`. Never remove a lock while a writer may be active.

Protected areas are inclusive block boxes stored in the same world ledger (`protectedAreas`, at most 64; older ledgers load with none). Native code adds one with `places.protectArea({name, from, to, dimension?})`, lists them with `places.listProtectedAreas()` and removes one with `places.unprotectArea({areaId})`; any bot may change them and the registered bot name is recorded. MindServer broadcasts the full list to every connected bot after each change, and each bot rereads it at login and after a management reconnect. Navigation never plans route digging, scaffolds or towers inside a box in the bot's dimension, including hazard egress; a route that needs such an edit ends as `route_not_found`. Walking, doors and explicit work targets (`breakBlockAt`, `placeBlock`, collected blocks) are unaffected. With place memory disabled there are no protected areas.

Saved places can be searched with `!findPlace("forest")`, inspected by stable ID with `!inspectPlace("<id>")`, and visited with `!goToPlace("<id>")`. `!rememberHere("name")` keeps its existing syntax and records the bot's current point as observed when persistent memory is enabled; otherwise it remains a session bookmark. `!recordPlaceHere("name", "shelter")` records a general point and purpose. A `base` record is a representative point, not proof that a structure exists around it. Use `!recordPlaceBlock("name", "farm", "food", x, y, z)` for a loaded target block; farm records require farmland and storage records require a chest or trapped chest. `!recordReportedPlace(...)` explicitly stores user-provided coordinates as unverified. Place IDs, personal aliases, home preferences, death bookmarks, observation timestamps, and explicit output-storage relations survive restart. Ambiguous search results must be selected by ID. Persistent travel checks dimension and reports the adapter's actual movement result; reaching an unverified coordinate does not make the place observed. Related storage must have the same dimension. NewAction receives only a limited async `places` SDK (search, inspect, record, verify, travel, farm, relation, and personal alias operations), never the RPC socket or state path. Useful resource locations should be recorded only from the bot's current position or a loaded target block matching the place kind; stale and user-reported coordinates remain visibly unverified until checked.

Run the offline craft, farm, mining, navigation, interaction, cancellation, furnace, management-reconnect, and process-lifecycle fixtures with `/home/akito/.cache/mindcraft-play/node-npm-cache/_npx/337e068089ca04e3/node_modules/node-linux-x64/bin/node tests/run-tests.cjs`. The runner builds disposable fixtures and does not start Minecraft, call an LLM API, or modify shared dependencies. Test-only dependency resolution prefers `node_modules` inside the source/runtime root and falls back to the read-only eval upstream tree in the development checkout. The mining fixture uses real Mineflayer digging, plugin loader, Block, and Tool implementations and checks target air plus this bot's server `playerCollect` event. Farm harvesting, planting, reserve handling, and chest storage, as well as bucket, door, and combat interactions, use mocks; eval's live smoke only invokes the farm skill in a surveyed no-target area. Furnace tests use actual Mineflayer inventory/furnace plugins. Process tests spawn only disposable fixture-owned Node processes and clean them up in `finally`. Shutdown fixtures exercise actual `Agent.shutdown` and `ActionManager` behavior, task and Cooking setup guards, init signal/IPC handling, parent supervisor task-ending and owned-process cleanup, and MindServer hub/PlaceStore drain and close behavior. They distinguish successful task completion (exit code 0), retained abnormal exit codes, owned-process cleanup results, and shutdown-record save failures.

The aggregate runner captures each child fixture's combined stdout/stderr in a temporary file. Successful fixtures print one summary line; a failed fixture prints its full captured output, reports the child exit code or signal, and fails the suite. Directly running an individual fixture still prints its own diagnostics.

An eval-owned isolated CaseServer smoke on 2026-10-02, using source pin `d549e73` ([eval smoke record](https://github.com/hashtagakiaki/mindcraft-eval#verify-crafting-synchronization)), verified same-connection smelt→craft→equip with a disposable world and direct skill calls (without background mode control): smelt one ingot, fill all 36 storage slots, abort after opening a furnace with confirmed inventory and no residue, then craft a shield and auto-equip it in the offhand. The bot kept the same PID and login, spawned once, did not end, and the Minecraft connection remained open. Other covered cases included tree crafting/recovery, a no-op farm target, and crafting with the tool-break-recovery template. Templates, shared dependencies, and the previous runtime hash remained unchanged, and all three owned client/server processes were cleaned up. This isolated skill smoke does not verify production play, full Agent orchestration, or LLM-driven behavior; offline fixtures and the isolated live smoke describe separate scopes.

### Action cancellation and reconnect behavior

移動中断は所有するpathfinder goalを直ちに解除し、実際の`goto`終了と子操作のsettleを待ってから後続actionへ移る。次の経路地点まで待つsoft stopで、移動不能時の停止待ちを継続しない。停止watchdog自体は維持し、発火時の`action_stop_watchdog`と`agent_shutdown_started`で理由・task/action・割込を追跡できる。

管理状態の`taskAdmission`はworker受付可能性、拒否理由、worker/runtime/intentのtask IDと現在actionを返す。`action.isIdle`はゲーム操作の状態であり、推論や受付処理の終了を意味しない。`action.phase`は`acting`（SDK actionを実行中）、`thinking`（native task中でSDK actionの間、つまり推論待ち）、`idle`（どちらでもない）を返し、管理UIのaction欄はこれで表示を分ける。task-startの拒否理由は`outcome.admission`にも保存し、task-readで照会できる。受付不明・未settleの任務を重複実行しない契約は維持する。

native操作結果の`operationsWithoutProgress`は確認済みの変更や移動進捗がない連続操作数を返し、3回以降はモデルへ進捗の見直しを促す。観測による新情報の取得を認め、追加の回数制限・強制終了・任務差替えは行わない。container開封失敗は元の例外に対象、操作面、上部ブロック、sneak/手持ち等の観測を添える。操作面への到達や起動要求の成功は開封・精錬の成功とは区別する。

自己防衛 `defendSelf` は50msごとに近い脅威を選び直し、複数の敵すべてから距離を取る移動と攻撃を一つの戦闘ループで管理する。打撃は戦闘専用の部品（`skills.js` の `meleeStriker`）が行い、照準・振り・盾の上げ下げだけを担当してpathfinderには触れない。攻撃間隔はmineflayer-pvpと同じ武器別の値（`MaxDamageOffset`）を最後の振りから数えるため、対象を切り替えても短くならない。攻撃範囲は足元間3.5ブロック。左手に盾があれば、pvpと同じく振る直前に下げて振った後に上げ、戦闘の終了・中断・危険脱出・導火中のクリーパーからの後退では下げる。戦闘中の移動目標は戦闘ループが移動層（動的goal）へ渡す。打撃部品は対象ごとの世代を持ち、戦闘の終了後に残った照準・振り・盾の手順は何もしないため、次の移動を止めない。新しい敵は指定radius内で受け入れ、交戦済みの敵は `max(radius,24)` ブロック以内で追跡する。吹き飛ばしや退避で索敵範囲を出ただけでは中断しない。死亡確認後も1.5秒間は分裂などによる追加の敵を確認し、全対象の死亡を確認してから成功する。消失だけ・自分の死亡・切断・取消は成功扱いせず、終了時に戦闘目標と専用listenerを解除する。明示攻撃 `attackEntity` / `attackNearest` も同じ処理を使うが、攻撃対象は指定されたEntityだけとし、遠くで選んだ対象でも読み込まれている間は追跡する。クリーパーは標的が3ブロック以内に入ると導火を始め、7ブロック超へ離れるか見えなくなるまで30tickかけて導火が進み・同じ速さで戻るため、汎用の間合い（2.9ブロックへ接近、3.4ブロック未満で3.9ブロックへ後退）では導火の開始と継続を避けられない。2026-11-06のplayではBot3が `defendSelf` で3〜5.5ブロックを往復するうちにクリーパーが撃破記録なしで消滅した。そのためクリーパーへは、ブロック中心の足元からの距離が3.2〜3.5ブロック（着火距離の外かつ攻撃範囲内）の位置を経路目標にして打撃する。対象のクリーパーの `swell_dir` が導火を示したら攻撃を止め、8ブロック以上離れる（盾で爆発を受ける動作は持たない）。導火の進み具合は経過時間で推定し、0に戻るまで再接近しない。武器・防具は必須ではなく、自己防衛中のドロップ回収は行わない。経路編集方針と足場設置後の装備復元は維持する。15秒間、どの対象もダメージを受けず倒れもせず、最寄りの対象との距離がそれまでの最短より1ブロック以上縮まない戦闘は、`no_progress` で失敗する。結果には対象・距離・最短距離・攻撃範囲と、欠けていたもの（`reach`: 攻撃範囲外でより近い経路がない、`lastPath` に最後の経路探索の状態。`damage`: 範囲内の打撃が効かない）を含める。2026-11-29のqa（seeded-night-bones）では、2ブロック下に挟まって動かないクモが4.3ブロック先の攻撃範囲外に留まり、`defendSelf` が617秒立ち止まって次のactionが反射行動の終了を待ち続けた。被弾・撃破・接近のたびに判定期間を延長するため、打撃が当たり続ける引き撃ちや後退、遠くの対象への接近は打ち切らない。`self_defense` modeは、中断ではなく失敗した自己防衛を、8ブロック以内の敵が別のブロックへ動く・増減する、botが被弾する・移動する、近傍の地形が変わるまで再開しない。退避の失敗と違い敵のブロック位置を条件に含めるのは、動いたり攻撃してきたりする敵には反撃し続けるためである。[mode fixture](tests/recovery_replanning.test.cjs) と [interaction fixture](tests/interaction_confirmation.test.cjs) で確認する。

`cowardice` が退避の対象にするのは差し迫った敵だけである。クリーパーは7ブロック以内、見通しのある遠隔攻撃の敵は直近3秒以内に被弾したかHP10未満のときに限り、近接の敵は経路で到達できる8ブロック以内（`self_defense` が反撃する距離と同じ）とする。2026-10-28のplayでは近接の敵による退避310件のうち271件が8ブロック超の敵で、作業が中断され続けた。対象外の敵では実行中の行動を中断しない。`cowardice` と `self_defense` が両方有効なら、HP10以上・空腹度6超で、ゾンビ（子供を含む）、ハスク、村人ゾンビ、地上のドラウンド、クモ、クリーパーへ共通の条件で反撃する。HP20なら最大3体、HP20未満なら単独を対象とする。退避対象の敵全てがこの種類で、手にアイテムを持たず、既知の乾いた地面にいて、自分も泳いでおらず、自己防衛が一時停止されていないことが条件。毒・遠隔を持つ敵、武器持ち、水中、これを超える群れや低体力では退避を選ぶ。これは自動modeの開始判断であり、SDKの `defendSelf` 自体には3体の上限を設けない。

自動modeの遭遇判断と `avoidEnemies` は、敵からbotへの接近経路を採掘・足場・タワー・パルクールなしで最大25msずつ探索する。壁や高低差で接近できない敵を距離だけで退避対象にせず、遠隔・飛行型の敵は読み込み済みブロックによる射線も確認する。探索が未完了なら接近可能とは判定しない。これは読み込み済み地形と通常歩行モデルによる判定で、敵固有の全移動能力を再現するものではない。`isClearPath` も足場を使わない経路だけを成功とする。

`avoidEnemies` は対象全体から離れる一つの目標を使い、敵の位置がマスをまたいだときに更新する。最寄りの敵だけを交互に避けたり、退避中に敵を追って攻撃したりしない。経路探索の失敗、5秒間距離を稼げない状態、または30秒の上限で `false` を返し、取消を含め終了時には移動目標とlistenerを解除する。自動退避が失敗した場合は、その場の位置、近傍地形、最終被弾時刻、または退避対象の敵の顔ぶれが変わるまで同じ退避や自己防衛で作業を再中断しない。追ってくる敵は毎tick位置が変わり、自然回復でHPも変わるため、これらを条件に含めると失敗した退避の再試行が繰り返された（2026-10-28のplayで約400回）。ただし退避に失敗した後でも、敵が3ブロック以内に来たら `self_defense` が反撃する。逃げられない状態で殴られ続けないためである。[退避fixture](tests/enemy_retreat.test.cjs) は実際のpathfinderによる壁・足場・高低差・複数敵の経路と、射線・進捗停止・取消を確認する。自動modeの再試行条件は [recovery fixture](tests/recovery_replanning.test.cjs) で確認する。

死亡中は全modeの更新を止め、死亡時の被ダメージ情報と待機中の反射行動を次の生へ持ち越さない。リスポーン後は通常どおりmodeを再開する。[回帰fixture](tests/recovery_replanning.test.cjs)で確認する。

全actionを中断する危険対応mode（`self_preservation`、`cowardice`、`self_defense`）の実行中に、Codexのコードやコマンドなどmode以外のactionが届いても、その反射行動は上書きされない。届いたactionは反射行動の終了を待ってから開始し、待機開始時に `action_waiting_for_reflex` を記録する。2026-10-28のplayでは、退避・反撃・瀕死退避の計152件が、Codexの次のコードに上書きされて途中で止まっていた。新しいoperator指示は実行中の `self_preservation` の完了を待ち、`cowardice` と `self_defense` は従来どおり置き換える。明示的な `stop()`、shutdown、management停止は `self_preservation` も取り消す。待機に新しい時間上限は設けず、脱出の既存上限を使う。[action manager fixture](tests/action_manager.test.cjs) で確認する。

`self_preservation` の瀕死退避（直近3秒以内に被弾し、HP5未満または直前の被弾がHP以上）は、`moveAway` が失敗したら、botのいるマスか近傍の地形が変わるまで同じ退避を再実行しない。瀕死の間は被弾がほぼ毎秒続くので、被弾を再試行の条件にすると、その場で即座に失敗する退避がmode更新ごとに再発火した（2026-11-28のmindcraft-qa seeded-glassで60秒に18〜28回）。敵に押し出されてマスが変われば再試行し、成功した退避は条件なしに続ける。

modeの実況（`narrate_behavior`。「I'm dying!」など）はゲーム内チャットへ2秒に1回まで、同じ文は30秒に1回まで送る。behavior logには全行を残す。失敗した反射行動はmode更新（300ms）ごとに再発火するため、2026-11-28のmindcraft-qa（seeded-glass）では同じ文が4秒で約25回送られ、サーバーにspamとしてkickされた（vanillaはおおむね1秒1通を超える連投を10通程度でkickする）。[recovery fixture](tests/recovery_replanning.test.cjs) で確認する。

overworldの夜（`timeOfDay` 12541〜23458）は1晩に1回だけ扱う。Codex taskが動いていればそのtaskへ日没を1回通知し、寝るか作業を続けるかはbotが判断する。通知した夜は、その後待機に戻っても自動では寝ない。待機中なら `sleeping` modeが作業に割り込まずに `skills.skipNight` を実行し、model turnは始めない。ベッドに入る前に失敗したら30秒後に再試行し、ベッドに入った時点でその夜は終わる。profileの `modes.sleeping: false` で通知と自動睡眠の両方を止める。`skipNight` は64ブロック以内の置かれたベッドを使い、なければ持っているベッドを6ブロック以内の空いた床に置いて、起きた後に回収する。設置は草のない床を優先し、草しかなければ刈ってから置く。再試行では毎回別のマスを使う（隔離serverで草のマスへの設置が拒否され、同じマスで向きを変えた再試行が移動停止で90秒止まったため）。ドロップ品の出現は破壊の確認より遅れるので、回収は最大3秒待つ。60秒で夜が明けなければ起きて `night_not_skipped` を返す。[skip night fixture](tests/skip_night.test.cjs) で確認する。

`collectBlock` は通常ブロックでも mineflayer-collectblock の `collect()` を使わず、移動（鉱石は `GoalNear` 2、その他は掘削の可否と同じ視線判定を使う `makeBlockInteractionGoal`）、道具の装備、`bot.dig`、`pickupNearbyItems` を順に実行する。対象は直線距離で最も近い1個に決め打ちせず、近い順の最大12個を候補にする。候補のどれかに今の位置から届けば動かずにそれを掘り、届かなければ候補ごとの接近goalをまとめた `GoalCompositeAny` で1回探索し、歩行・掘削・足場の経路costが最も安く届いた候補を掘る。直線距離だけで選ぶと、草地で丸石を集めるとき土の下の石へ縦穴を掘り、柱で出て別の縦穴を掘るのを繰り返していた（play 2026-12-14、20個に経路の掘削31回）。`pickupNearbyItems` はドロップの報告位置ではなく、その真下で最初に支えのあるcell（落下先）へ向かい、着いた時点でまだ落下中なら最大2.5秒待つ。clientに届く落下中のitemの位置は間引かれており、高い幹から落ちる原木は割った高さの空中にあるように見える。そこを目標にすると、届かないcellを探して5秒の経路探索の時間切れを原木ごとに繰り返していた（mindcraft-qa regress-tall-tree、2026-11-22。隔離再現で原木6個の採取が修正前2/2で失敗5〜6回・約44秒、修正後5/5で失敗0回・約15秒）。足元のブロックも採集対象だが、その下に `maxDropDown`（既定4）以内の足場がなければ対象から外し、ほかに候補がなければ理由付きの `not_found` で返す（1ブロックの土の橋で土を集めようとして32ブロック落ちたため）。プラグインの `collect()` はドロップの消失を期限も取消もなく待つため、2026-10-28のplayでは土の採取が2回止まり、停止watchdogによるbot再起動に至った。

到着後に視線を遮るブロックがあれば先に掘る（`GoalNear` は視線を保証しないため）。接近中に対象が消えたら数量を消費せず次へ進み、状態変化は掘る直前の再取得で吸収する。液体に接した対象も候補に含める。ドロップのエンティティを最大1秒待つ。落ち着く位置がvanillaの拾える範囲（プレイヤーの当たり判定を横に1、上下に0.5広げた箱）に入っていれば動かずに待ち、拾えなかったときだけ移動する。石の層の上端で隣の石を掘るたびにそのマスへ入ると、頭の高さの土を1個ずつ掘っていた（移動ベンチ surface-cobblestone、20個で経路の掘削22回）。移動するときはそのアイテムと同じマスまで入って回収し（距離1では掘った穴の縁で止まり、拾える範囲に入らないことがある）、耕地やハーフブロックの上のアイテムはそのブロックの上に立って回収する（同じマスを目標にするとブロックを掘ってしまう）。回収の失敗では採取を止めず、その1個を未確認として数える。registryにドロップがないブロックはサーバーのブロック更新だけで確認し、水に置き換わるブロック（昆布・氷など）も撤去として扱う。所持品に空きがなければ掘る前に `inventory_full` で止まる。

auto-eatの設定（`foodPoints` 優先、空腹度14以下で開始、除外食料）はプラグインの既定値に上書きして足す。以前はoptionsをオブジェクトごと置き換えていたため `eatingTimeout` などが消え、食事が完了前に打ち切られていた。

2026-10-22の隔離vanilla 1.21.1 / Normalで、素手・防具なし・自然回復なしの単独戦と複数戦を確認した。旧処理ではゾンビ2体で死亡したが、新処理では2体・3体やクモとの混在を討伐できた。条件別の勝敗・残HPと限界は[戦闘検証記録](docs/melee-combat-20261022.md)を参照。個別の少数試行であり、全地形・全敵編成の勝率を保証する結果ではない。

The `unstuck` mode has been removed. Staying at the same position no longer interrupts an action or starts an automatic escape movement. Mode listings and default profiles omit it; existing saved `unstuck` settings are ignored. Navigation progress checks and action deadlines still apply.

Normal successful work, including smelting and furnace clearing, keeps the current Minecraft connection. A cooperative stop also keeps that connection. `!stop` suppresses automatic resume and goal retries; a later explicit user instruction may start new work after the old action settles. A replacement instruction waits for the prior action to settle before its body can mutate the world.

Timeouts, movement stalls, and rapid repeated failures request a bounded stop and recovery. When the old action settles safely, the bot checks confirmed state and tries one recovery/replan; unchanged repeated failures do not loop indefinitely. At the recovery limit, it pauses and reports the blocker while staying connected. A management-socket disconnect also pauses work; after Socket.IO reconnect, settings and place namespace are checked before registration and login resume, and autonomous/action execution stays gated until a fresh explicit human instruction arrives. Old commands and uncertain RPC mutations are not replayed. An interrupted container transaction (for example a death or a lost furnace window during smelting) marks the inventory unconfirmed; the next action first takes a fresh full player-inventory snapshot and runs only if it succeeds, instead of rejecting every action as `inventory-unconfirmed` until reconnect. The furnace is observed again by the next smelt. A process restart sends the bot a notice asking it to continue the interrupted operator request from current state, rather than a bare restart message that it would report as a finished goal.

LLM cancellation is a programmatic request cancellation, not a natural-language request for the model to stop. Cancelled or stale responses and staged code cannot execute. The Codex adapter waits for its registered helper/CLI process group to close before removing the request directory; process ownership guarantees apply to groups recorded by the live bot supervisor. An unsupported provider may continue computing remotely, but its stale answer is discarded.

The MindCraft UI's `Last Message` field shows each bot's latest outgoing reply, including replies sent as whispers to the configured allowed players.

Minecraft reconnect is reserved for an already lost connection, an old action/process that cannot be safely stopped or isolated, or an explicit restart initiated by a literal human `!restart` command or the management UI. LLM-generated `!restart` is rejected; recovery prompts are told not to restart. A normal success, cooperative cancellation, recovery attempt, or temporary management-socket loss does not reconnect the bot. A forced stop is reported as a stop failure until the old action or owned process is actually gone; a timeout or race alone is not treated as proof of settlement.

Mining sync corrects affected block-instance material data per bot so Mineflayer, Tool, and pathfinder use consistent pickaxe speeds without changing shared registries. It requires a reachable, current target; waits a bounded time for ground contact where applicable; and treats server block updates as authoritative for break completion. Collection requires both target-block air and a server `playerCollect` event for a tracked expected drop near that block. See [the investigation and implementation record](docs/mining-investigation-2026-09-30.md) for offline and isolated live results.

To publish a source update, make the source change on `autonomy`, run the offline test command, and push the reviewed commit to this fork. Then update the eval manifest to that exact full SHA and run the eval tests and isolated live smoke against the pin. Review and commit/push the eval change after those checks, then prepare a new play bundle. Keep the eval dependency tree read-only; do not reinstall packages as part of a source-only update. Bot-only activation follows the applicable project instructions. For changes originating in this parent project, its continuing instruction authorizes apply after the required checks and push; it preserves the Minecraft server, world and saved memory/thread, and keeps Ollama stopped while `codex-session` is selected.

### Group operator instructions

In Minecraft public chat, use `@all gather wood` to instruct every connected, in-game bot, or `@Bot2,@Bot3 gather wood` to instruct a group. `@Bot2 @Bot3 ...` and `@Bot2,Bot3 ...` also work; names are case-insensitive and duplicates are removed. Addressing must be at the start, followed by whitespace and the instruction. Unknown names, an explicitly named disconnected bot, or mixing `@all` with names rejects the message. Ordinary individual whispers and the existing single-bot public-chat behavior remain supported. The `only_chat_with` allowlist still applies.

The UI is a chat view with a bot status column. Right-click the chat (or a status card), or tap/click the recipient button above the input, to open the recipient menu; it lists every bot with a check mark and stays open so several bots can be toggled, and offers **Select all connected** and **Clear selection**. Shift+right-click keeps the browser menu, and a touch long-press in the input keeps the native paste menu. On phones, use the recipient button. Narrow screens (900px or less) show Chat and Bots as separate tabs, with an unread count on Chat; the bulk Disconnect/Shutdown/New Agent buttons appear on the Bots tab. The page is sized to the visible viewport so the on-screen keyboard keeps the latest messages and the composer in view, the input uses a 16px font to avoid iOS focus zoom and grows with its text, and tapping Send keeps the keyboard open. Clicking or tapping a status card outside its buttons also toggles that bot. The composer shows the current recipients; Enter sends to all of them and Shift+Enter inserts a newline. Sent operator messages appear in the chat beside bot replies for that page session only; the server history still holds only bot replies. Stop/Stay and lifecycle buttons on the status cards keep their individual-bot scope. An explicit address prefix in a message overrides the selection and can be sent without one. Disconnected or removed bots are dropped from the selection. Successful UI sends display the resolved recipient names; errors retain the input. `@all` resolves the connected bots at send time. Explicit selections are validated together before dispatch, so an invalid selection is not partly sent. This is simultaneous dispatch, not synchronized action starts or guaranteed delivery through a later disconnect; management recovery does not replay instructions.

Every recipient receives the same instruction plus the full recipient list, recorded as operator context in its history before handling the instruction. This lets bots know who else was instructed and coordinate when useful; it does not itself allocate roles or prove that others completed the work. Literal commands such as `@all !stop` retain their normal command semantics. Existing bot-conversation routing is separate from operator addressing.

<h1 align="center">
  <a href="https://trendshift.io/repositories/9163" target="_blank"><img src="https://trendshift.io/api/badge/repositories/9163" alt="kolbytn%2Fmindcraft | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</h1>

<p align="center">Crafting minds for Minecraft with LLMs and <a href="https://prismarinejs.github.io/mineflayer/#/">Mineflayer!</a></p>

<p align="center">
  <a href="https://github.com/mindcraft-bots/mindcraft/blob/main/FAQ.md">FAQ</a> | 
  <a href="https://discord.gg/mp73p35dzC">Discord Support</a> | 
  <a href="https://www.youtube.com/watch?v=gRotoL8P8D8">Video Tutorial</a> | 
  <a href="https://kolbynottingham.com/mindcraft/">Blog Post</a> | 
  <a href="https://mindcraft-minecollab.github.io/index.html">Paper Website</a> | 
  <a href="https://github.com/mindcraft-bots/mindcraft/blob/main/minecollab.md">MineCollab</a>
</p>

> [!Caution]
Do not connect this bot to public servers with coding enabled. This project allows an LLM to write/execute code on your computer. The code is sandboxed, but still vulnerable to injection attacks. Code writing is disabled by default, you can enable it by setting `allow_insecure_coding` to `true` in `settings.js`. Ye be warned.

# Getting Started
## Requirements

- [Minecraft Java Edition](https://www.minecraft.net/en-us/store/minecraft-java-bedrock-edition-pc) (up to v1.21.11, recommend v1.21.6)
- [Node.js Installed](https://nodejs.org/) (Node v18 or v20 LTS recommended. Node v24+ may cause issues with native dependencies)
- At least one API key from a supported API provider. See [supported APIs](#model-customization). OpenAI is the default.

> [!Important]
> If installing node on windows, ensure you check `Automatically install the necessary tools`
>
> If you encounter `npm install` errors on macOS, see the [FAQ](FAQ.md#common-issues) for troubleshooting native module build issues

## Install and Run

1. Make sure you have the requirements above.

2. Clone this fork's default `autonomy` branch:

   ```sh
   git clone https://github.com/hashtagakiaki/mindcraft.git
   cd mindcraft
   ```

3. Rename `keys.example.json` to `keys.json` and fill in your API keys (you only need one). The desired model is set in `andy.json` or other profiles. For other models refer to the table below.

4. In terminal/command prompt, run `npm install` from the installed directory

5. Start a minecraft world and open it to LAN on localhost port `55916`

6. Run `node main.js` from the installed directory

If you encounter issues, check the [FAQ](https://github.com/mindcraft-bots/mindcraft/blob/main/FAQ.md) or find support on [discord](https://discord.gg/mp73p35dzC). We are currently not very responsive to github issues. To run tasks please refer to [Minecollab Instructions](minecollab.md#installation)


# Configuration
## MindServer management access

MindServer keeps its historical unauthenticated local control behavior when `management_auth_mode` is `legacy` (the default). Launchers that advertise the `management-auth-bootstrap` source capability can select `protected`. Protected mode requires `MINDCRAFT_SESSION_FILE` to point outside `src/mindcraft/public`, inside a directory accessible only to its owner. MindServer creates that file with mode `0600`, containing separate operator and read-only observer tokens; it refuses to replace an existing file and removes its own file during graceful shutdown.

The operator UI stores the operator token in that browser profile's `localStorage` after entry, so page reloads do not prompt again. Use **Forget saved token** to remove it. The token is readable by scripts running on the UI origin, so use this only in a browser profile you control; the server-side session file remains private and bundle-scoped. Do not paste the token into settings, profiles, shell history, logs, or source files. Agent processes receive distinct, spawn-bound bot tokens over their existing private parent-child IPC channel; reconnects within a spawn keep the token, while stopping or replacing a spawn revokes it. Protected Socket.IO clients must authenticate at connection and management handlers derive the sender from the authenticated identity. An observer can call named `readiness` only and receives no agent status or viewer-port broadcasts. A process signal triggers graceful agent and hub cleanup; after a crash, a stale private session file is unusable with a new hub and must not be copied or reused. A new bundle creates a new operator token, so the saved browser token must be replaced after a bundle update.

The explicit Python API option is `Mindcraft.init(port=8080, session_file="/private/path/session.json")`. Benchmark and play launchers create a fresh private session path per run/bundle and select protected mode only for a verified source capability. A source checkout without that capability remains on the legacy path.

## Model Customization

You can configure project details in `settings.js`. [See file.](settings.js)

You can configure the agent's name, model, and prompts in their profile like `andy.json`. The model can be specified with the `model` field, with values like `model: "gemini-2.5-pro"`. You will need the correct API key for the API provider you choose. See all supported APIs below.

<details>
<summary><strong>⭐ VIEW SUPPORTED APIs ⭐</strong></summary>

| API Name | Config Variable| Docs |
|------|------|------|
| `openai` | `OPENAI_API_KEY` | [docs](https://platform.openai.com/docs/models) |
| `google` | `GEMINI_API_KEY` | [docs](https://ai.google.dev/gemini-api/docs/models/gemini) |
| `anthropic` | `ANTHROPIC_API_KEY` | [docs](https://docs.anthropic.com/claude/docs/models-overview) |
| `xai` | `XAI_API_KEY` | [docs](https://docs.x.ai/docs) |
| `deepseek` | `DEEPSEEK_API_KEY` | [docs](https://api-docs.deepseek.com/) |
| `ollama` (local) | n/a | [docs](https://ollama.com/library) |
| `qwen` | `QWEN_API_KEY` | [Intl.](https://www.alibabacloud.com/help/en/model-studio/developer-reference/use-qwen-by-calling-api)/[cn](https://help.aliyun.com/zh/model-studio/getting-started/models) |
| `mistral` | `MISTRAL_API_KEY` | [docs](https://docs.mistral.ai/getting-started/models/models_overview/) |
| `replicate` | `REPLICATE_API_KEY` | [docs](https://replicate.com/collections/language-models) |
| `groq` (not grok) | `GROQCLOUD_API_KEY` | [docs](https://console.groq.com/docs/models) |
| `huggingface` | `HUGGINGFACE_API_KEY` | [docs](https://huggingface.co/models) |
| `novita` | `NOVITA_API_KEY` | [docs](https://novita.ai/model-api/product/llm-api?utm_source=github_mindcraft&utm_medium=github_readme&utm_campaign=link) |
| `openrouter` | `OPENROUTER_API_KEY` | [docs](https://openrouter.ai/models) |
| `glhf` | `GHLF_API_KEY` | [docs](https://glhf.chat/user-settings/api) |
| `hyperbolic` | `HYPERBOLIC_API_KEY` | [docs](https://docs.hyperbolic.xyz/docs/getting-started) |
| `vllm` | n/a | n/a |
| `cerebras` | `CEREBRAS_API_KEY` | [docs](https://inference-docs.cerebras.ai/introduction) |
| `mercury` | `MERCURY_API_KEY` | [docs](https://www.inceptionlabs.ai/) |

</details>

For more comprehensive model configuration and syntax, see [Model Specifications](#model-specifications).

For local models we support [ollama](https://ollama.com/) and we provide our own finetuned models for you to use. 
To install our models, install ollama and run the following terminal command:
```bash
ollama pull sweaterdog/andy-4:micro-q8_0 && ollama pull embeddinggemma
```

## Online Servers
To connect to online servers your bot will need an official Microsoft/Minecraft account. You can use your own personal one, but will need another account if you want to connect too and play with it. To connect, change these lines in `settings.js`:
```javascript
"host": "111.222.333.444",
"port": 55920,
"auth": "microsoft",

// rest is same...
```
> [!Important]
> The bot's name in the profile.json must exactly match the Minecraft profile name! Otherwise the bot will spam talk to itself.

To use different accounts, Mindcraft will connect with the account that the Minecraft launcher is currently using. You can switch accounts in the launcher, then run `node main.js`, then switch to your main account after the bot has connected.

## Tasks

Tasks automatically start the bot with a prompt and a goal item to aquire or blueprint to construct. To run a simple task that involves collecting 4 oak_logs run 

`node main.js --task_path tasks/basic/single_agent.json --task_id gather_oak_logs`

Here is an example task json format: 

```
{
    "gather_oak_logs": {
      "goal": "Collect at least four logs",
      "initial_inventory": {
        "0": {
          "wooden_axe": 1
        }
      },
      "agent_count": 1,
      "target": "oak_log",
      "number_of_target": 4,
      "type": "techtree",
      "max_depth": 1,
      "depth": 0,
      "timeout": 300,
      "blocked_actions": {
        "0": [],
        "1": []
      },
      "missing_items": [],
      "requires_ctable": false
    }
}
```

The `initial_inventory` is what the bot will have at the start of the episode, `target` refers to the target item and `number_of_target` refers to the number of target items the agent needs to collect to successfully complete the task. 

If you want more optimization and automatic launching of the minecraft world, you will need to follow the instructions in [Minecollab Instructions](minecollab.md#installation)

## Docker Container

If you intend to `allow_insecure_coding`, it is a good idea to run the app in a docker container to reduce risks of running unknown code. This is strongly recommended before connecting to remote servers, although still does not guarantee complete safety.

```bash
docker build -t mindcraft . && docker run --rm --add-host=host.docker.internal:host-gateway -p 8080:8080 -p 12000-12010:12000-12010 -e SETTINGS_JSON='{"auto_open_ui":false,"profiles":["./profiles/gemini.json"],"host":"host.docker.internal"}' --volume ./keys.json:/app/keys.json --name mindcraft mindcraft
```
or simply
```bash
docker-compose up --build
```

When running in docker, if you want the bot to join your local minecraft server, you have to use a special host address `host.docker.internal` to call your localhost from inside your docker container. Put this into your [settings.js](settings.js):

```javascript
"host": "host.docker.internal", // instead of "localhost", to join your local minecraft from inside the docker container
```

To connect to an unsupported minecraft version, you can try to use [viaproxy](services/viaproxy/README.md)

# Bot Profiles

Bot profiles are json files (such as `andy.json`) that define:

1. Bot backend LLMs to use for talking, coding, and embedding.
2. Prompts used to influence the bot's behavior.
3. Examples help the bot perform tasks.

## Model Specifications

LLM models can be specified simply as `"model": "gpt-4o"`, or more specifically with `"{api}/{model}"`, like `"openrouter/google/gemini-2.5-pro"`. See all supported APIs [here](#model-customization).

The `model` field can be a string or an object. A model object must specify an `api`, and optionally a `model`, `url`, and additional `params`. You can also use different models/providers for chatting, coding, vision, embedding, and voice synthesis. See the example below.

```json
"model": {
  "api": "openai",
  "model": "gpt-4o",
  "url": "https://api.openai.com/v1/",
  "params": {
    "max_tokens": 1000,
    "temperature": 1
  }
},
"code_model": {
  "api": "openai",
  "model": "gpt-4",
  "url": "https://api.openai.com/v1/"
},
"vision_model": {
  "api": "openai",
  "model": "gpt-4o",
  "url": "https://api.openai.com/v1/"
},
"embedding": {
  "api": "openai",
  "url": "https://api.openai.com/v1/",
  "model": "text-embedding-ada-002"
},
"speak_model": "openai/tts-1/echo"
```

`model` is used for chat, `code_model` is used for newAction coding, `vision_model` is used for image interpretation, `embedding` is used to embed text for example selection, and `speak_model` is used for voice synthesis. `model` will be used by default for all other models if not specified. Not all APIs support embeddings, vision, or voice synthesis.

All apis have default models and urls, so those fields are optional. The `params` field is optional and can be used to specify additional parameters for the model. It accepts any key-value pairs supported by the api. Is not supported for embedding models.

## Embedding Models

Embedding models are used to embed and efficiently select relevant examples for conversation and coding.

Supported Embedding APIs: `openai`, `google`, `replicate`, `huggingface`, `novita`

If you try to use an unsupported model, then it will default to a simple word-overlap method. Expect reduced performance. We recommend using supported embedding APIs.

## Voice Synthesis Models

Voice synthesis models are used to narrate bot responses and specified with `speak_model`. This field is parsed differently than other models and only supports strings formatted as `"{api}/{model}/{voice}"`, like `"openai/tts-1/echo"`. We only support `openai` and `google` for voice synthesis.

## Specifying Profiles via Command Line

By default, the program will use the profiles specified in `settings.js`. You can specify one or more agent profiles using the `--profiles` argument: `node main.js --profiles ./profiles/andy.json ./profiles/jill.json`


# Contributing

We welcome contributions to the project! We are generally less responsive to github issues, and more responsive to pull requests. Join the [discord](https://discord.gg/mp73p35dzC) for more active support and direction.

While AI generated code is allowed, please vet it carefully. Submitting tons of sloppy code and documentation actively harms development.

## Patches

Some of the node modules that we depend on have bugs in them. To add a patch, change your local node module file and run `npx patch-package [package-name]`

## Development Team
Thanks to all who contributed to the project, especially the official development team: [@MaxRobinsonTheGreat](https://github.com/MaxRobinsonTheGreat), [@kolbytn](https://github.com/kolbytn), [@icwhite](https://github.com/icwhite), [@Sweaterdog](https://github.com/Sweaterdog), [@Ninot1Quyi](https://github.com/Ninot1Quyi), [@riqvip](https://github.com/riqvip), [@uukelele-scratch](https://github.com/uukelele-scratch), [@mrelmida](https://github.com/mrelmida)


## Citation:
This work is published in the paper [Collaborating Action by Action: A Multi-agent LLM Framework for Embodied Reasoning](https://arxiv.org/abs/2504.17950). Please use this citation if you use this project in your research:
```
@article{mindcraft2025,
  title = {Collaborating Action by Action: A Multi-agent LLM Framework for Embodied Reasoning},
  author = {White*, Isadora and Nottingham*, Kolby and Maniar, Ayush and Robinson, Max and Lillemark, Hansen and Maheshwari, Mehul and Qin, Lianhui and Ammanabrolu, Prithviraj},
  journal = {arXiv preprint arXiv:2504.17950},
  year = {2025},
  url = {https://arxiv.org/abs/2504.17950},
}
```


## Opt-in Codex task session

The [20×20 terrain trial](https://github.com/hashtagakiaki/mindcraft-eval/blob/main/docs/compound-loop-20261009.md) records the compound-loop checks, a failed protection attempt and its correction. The final trial completed all 400 columns with no protected changes, using 82 operations versus 179 for the baseline; total time fell from 16m35s to 14m58s. These are single trials, not a success-rate estimate.

The subsequent [SDK safety trial](https://github.com/hashtagakiaki/mindcraft-eval/blob/main/docs/sdk-owned-safety-20261009.md) completed 400/400 columns with no protected changes or human follow-ups. Generated code fell from 59,212 to 32,349 characters and total time from 14m58s to 13m42s; operations increased from 82 to 100. Action failure stops, cancellation, navigation restrictions and the soft execution window are now managed by the native SDK/host. Manual play was not updated by this trial.

The follow-up [surface admission correction](docs/surface-admission-20261009.md) reproduces that trial's seven distance errors and aligns approach, installed `canDigBlock` and dig-packet admission on the shared surface resolver. The permanent bot instructions also require continuing known work across fresh batches within one execution; batch size remains a model choice, with host failure/cancellation/time boundaries active.

Native生成コードでは、SDK操作を短い有限ループで呼び出せます。actionが例外または`ok:false`で終わると実行ホストは停止し、catch後のSDK呼び出しも拒否して途中結果を保持します。観測値はデータとして扱います。`approachBlock`が`unknown`/`blocked`を返す場合と`fellTree`が未完了の場合も、構造化結果を保持して操作を停止します。native guardはSDK呼び出し前に取消状態と`codex_session.execution_window_ms`（既定45,000ms）を確認し、上限到達時は実行中の呼び出しがsettleした後に通常終了します。SDKが確認した結果を重ねて確かめるための時計、安全編集回数、重複したapproach/equip、直後の再確認は不要です。既存のhard deadline、移動の無進捗判定、task予算は引き続き適用されます。nativeの座標移動APIはpositionを受け取り、Minecraftのマス目で到着を判定します。要求座標とbot足元の`floor(x)`、`floor(y)`、`floor(z)`がすべて一致する必要があり、負座標も同じです。たとえば`(44,33,-70)`はx `[44,45)`、y `[33,34)`、z `[-70,-69)`の範囲です。成功には、読み込み済みの身体・足場観測、安全な接地、連続する2回のphysics tickでの確認が必要です。`already_at_goal`は既に指定マスにいたことを示し、移動したことは意味しません。`skills.goToPosition({position:{x,y,z}})`は採掘やdirt/cobblestoneの足場設置を行う場合があり、サーバーで確認した足場を残します。`{ok,status,arrivalReached,finalPosition,reason,code,diagnostics}`を返します。`route_not_found`は現在読み込まれたchunk、移動方針、探索上限のもとで経路が見つからなかったという意味で、world内で到達不能とは断定しません。その他のcodeは不正な目標、観測不足、探索上限、進捗停止、安全でない状態、到着または編集の未確認を区別します。移動を伴うnative SDK（`breakBlockAt`、チェスト操作、crafting、farming、tree作業、combat、follow、保存地点への移動など）はすべて同じ固定経路方針を使い、採掘と確認済みdirt/cobblestone足場の設置・残置を許可します。保全したい建物は`places.protectArea`で保護区画にし、その内部では経路の採掘・足場設置を行いません。各skillが内部で独自に移動制限を持つ場合（`fellTree`、`avoidEnemies`など）はその制限が優先します。内部・legacy呼び出しのskillは通常のboolean、観測結果、作業要約を保ち、native呼び出しでは同じ判断箇所の原因・数量を構造化結果として返します。作業対象にはそのskillで定義された権限を使います。native呼び出し元は経路overrideや生の`goToGoal` objectを渡せません。legacyのbot-first形式は既存signatureと結果を保ちます。`skills.digDown`は別操作です。

座標移動、その他の単発移動、プレイヤー追従、戦闘、退避は同じ移動実行器を使います。単発移動は180秒の予算で、native座標移動はさらに512ブロックと32経路区間の範囲で再探索します。追従は範囲内で待機し、相手が離れれば再開して、取消まで続きます。戦闘では打撃部品が照準・振り・盾を担当し、戦闘中の移動目標は共通の実行器が管理します。危険脱出中は打撃を止め、脱出後に戦闘の移動と打撃を再開します。開始時に危険を観測した場合は脱出してから元の目標に進みます。pathfinderのgoal・Movements・探索時間を設定するのはこの実行器（`navigate`、`runNavigationSegment`、動的goalのhelper）だけで、ほかのskillはgoalとMovementsを渡します。危険脱出も緊急時の編集方針と探索時間をこの実行器に要求し、脱出の判定後に呼び出し前のMovementsと探索時間へ戻ります。戦闘の打撃部品もpathfinderに触れません（`tests/navigation_ownership.test.cjs`）。legacyの`goToPosition(x, y, z)`も、手持ちの道具で回収できないブロックを経路で掘るときに移動を止めず、座標移動と同じ経路方針で進みます。落下中に始まった移動は最大5秒、取消可能な状態で着地を待ちます。

移動方針は呼び出し元の流体・落下ブロック条件と、経路・掘削・設置の除外条件を引き継ぎます。座標移動のparkourと重力ブロックの制限は従来どおりです。通常移動の掘削コストは既定値を使い、採掘を許可した探索には、距離ではなくコストの上限になるpathfinderの `searchRadius` を適用しません。座標移動の経由点の探索（1.2秒）が予算内に終わらず、目標のマスが読み込まれている場合は、経由点を作らず目標のまま移動の探索に引き継ぎ、その探索が完了するか時間切れになるまで待ちます。1.2秒の経由点探索が返した最良ノードまで歩いてから探し直すと、そこからは遠回りより壁を掘る方が安くなっていた（移動ベンチstone-wall-detour）。目標が読み込まれていない場合と、読み込み済みの地形を探索し尽くした（noPath）場合は、最良経路の最初の編集の手前までを経由点にして進み、地形の読み込みを待って探し直します。次の一歩もない探索は、コスト上限で近傍を捨てていれば `search_limit`、捨てずに探索し尽くしたときだけ `route_not_found` です。目標マスへの到着（`arrivalMode: 'block'`）では、目標の足元か頭の高さのフルブロックを経路が壊せない（掘削禁止、砂などの保護ブロック、上に落下ブロックがある、液体に接する）場合、探索せずに `target_obstructed` を返します。以前は初回から掘削を含めた探索が時間切れを繰り返し、砂丘の中の目標へ砂岩を掘り続けて180秒の予算を使い切っていました（2026-12-05のmindcraft-qa、night-bones）。目標マスへの到着の探索はGoalBlockと同じヒューリスティック（斜め1歩を√2）を使い、完了した探索が安い経路を返すようにしています（以前の各軸の差の和は斜めを2と数え、遠回りより0.4高い掘削経路を返した）。経路編集はサーバーで確認します。足場を置く前は、プレイヤーの当たり判定の箱（幅0.6・高さ1.8）が設置先のマスと重なる場合だけジャンプで抜けてから置きます（上昇中は上面から0.1上まで待つ）。橋のように設置先の上面に立ったまま身を乗り出している場合は重ならないので跳びません。足場の設置が未確認なら、そのマスを経路や足場の支点に使わず再探索します。新しいサーバーのブロック更新でマスの状態を確定します。再探索でも進めなければ `no_progress` を返します。足場を許可した探索が経路を見つけられず、許可された足場ブロック（既定はdirt/cobblestone）を1個も持っていない場合は、失敗理由にそのことを書き、`scaffold: {allowed, inInventory}` を診断に含めます（2026-11-21のmindcraft-qa、chest-searchで水面から板材しか持たずに `search_limit` を繰り返した）。経路を使うnative SDKの結果は、その呼び出しの経路がサーバー確認付きで掘ったブロックを `routeDigging: {blocks, digMs, slowBlocks}` で返します（成功時も含む）。`slowBlocks` は1ブロック1秒以上かかった種類ごとの数と1ブロックあたりの実測時間で、適した道具を手にも持ち物にも持っていなければ `missingTool`（例: `pickaxe`）を付けます。`search_limit` と `no_progress` で止まった移動は、掘削がその移動の経過時間の半分以上を占めたとき、失敗理由にも掘削数・時間・遅い種類を書きます（2026-11-28のmindcraft-qa、cooked-muttonで素手の石の掘削に180秒の予算を6回使い切り、理由に掘削が出ないため同じ移動を繰り返した）。

2026-10-27の[隔離確認](../mindcraft-tools/results/surface-egress-20261027/README.md)では、石中y50から地表y99へ、旧版は素手で即`noPath`、石のツルハシでもツルハシが壊れたy93で`noPath`でした。修正後はツルハシ（途中から素手）で195秒で地表に到達しました。素手の`reachPosition`は180秒の予算内にy57まで進み、`stalled`を返します。素手で深い位置から脱出するのは遅く、1回の呼び出しで完了するとは限りません。

#### Hazard recovery evidence and remaining boundary

水没時はまず真上の列を観測し、空気まで水か掘削可能なブロックで通じるならその列を浮上します。真上に出られない水没、溶岩、火やサボテンなどでは、半径32ブロックの局所A*で息を継げる位置か安全な足場を探します。範囲はノードの座標で制限し、掘削コストと分けます。探索は40msを目安に時間分割し、`partial` は同じ探索を継続します。30秒の探索上限は `search_limit`、範囲内の探索を終えて経路がなければ `route_not_found` を返します。探索時間と展開ノード数は経路診断に含めます。

目の位置がブロックの当たり判定の内側にある状態（頭の周りで水が凍った、落下したブロックが頭に入ったなど）は `suffocation` の危険として扱います。体は当たり判定の中へ移動しないので、この状態はブロック側の変化でしか起きません。ブロックの内側からはそのブロック自身の面しか狙えず、pathfinderは開始マスの頭の位置を空いているものとして経路を作るため、脱出はまず目の位置のブロックを掘ります（保護区画、掘れないブロック、呼び出し元の掘削除外は `unsafe_state` で失敗）。続けて落ちてきたブロックも掘り、水の上の氷が水に変わった場合は残った水からの脱出を続けます。経路の掘削は、掘ったブロックが空気になった場合に加え、氷・昆布・水没ブロックのように水へ置き換わった場合も撤去の確認とします。2026-11-28のmindcraft-qa（seeded-glass）では、水中で頭が氷に埋まったbotがダメージを受け続け、経路の最初の掘削が毎回 `No reachable surface aim point found.` で失敗していました。

`reachPosition`（nativeの `goToPosition`）は足が水の中から始まった場合、`safeWater` の指定がなくても底のある水を歩ける（立っている水を回避対象にすると最初の1手がなく、溝の底の水深1から即座に `route_not_found` になっていたため）。水の外から始まる経路は従来どおり水へ入らない。

水からの脱出は浮上入力を保ち、目が空気にあり酸素が減っていない状態が連続2 physics tick続くか、安全な支持面への接地が連続2 tick続くことで完了します。陸への到着は別に連続2 tickの安全な接地で確認します。水中の支持面のないマスは陸上の脱出先にしません。移動が危険（水など）で中断されて脱出した後、目標に1ブロック以上近づかないまま3回続けて同じ危険に入った場合は、`no_progress`（「目標へ近づかないまま危険に入り続けた」）で終わります。水没したチェストへの `approachBlock` が脱出と再進入を46回繰り返して180秒の予算を使い切っていた（2026-11-21のmindcraft-qa、tool-break-recovery。同じ地点の隔離確認で180秒→46秒）。接近の対象自体が水を含むブロック（水没チェスト）でも、脱出後は操作面までの経路を探し直します。立つマスを指定する `reachPosition` だけが、そのマスが水中のままなら `unsafe_state` で終わります。水中の探索と掘削中は浮上入力を維持します。pathfinderは水中掘削前に届く可視面を確認し、水没・浮遊中の掘削時間を経路コストに含めます。水面より高い岸には、所持する足場と設置可能な支点があれば水のマスに足場を設置して上がります。水への足場設置が許可されない通常経路では、その設置を必要とする経路を探索時に除外します。取消後は次の編集を開始しません。

水中では意図的な潜水を除き移動層が浮上入力を維持し、idleの入力消去もこれを保ちます。self_preservationは目が水中で酸素が2段階低下した場合、真上の呼吸可能な列がふさがれた場合、または酸素が未報告の場合に脱出します。移動中に目が水に入って酸素が2段階低下するか、溶岩・接触危険を観測すると、経路を止めて脱出を実行します。単発移動、プレイヤー追従、戦闘、敵からの退避は、脱出を確認後に元の目標を再探索します。水生mob戦闘では意図した潜水を許します。失敗時は位置、酸素、体力、周囲の観測を添えます。

敵からの退避や水生mobの探索は self_preservation 全体を停止しません。意図的な潜水中は水の脱出だけを抑え、火などの危険への応答は残します。移動が危険脱出を担当している間、self_preservation は頭上の落下ブロックや水バケツによる消火を含めて重複介入しません。

同じ action 内の危険脱出は静的移動と追従・退避・戦闘で共通に管理します。脱出が成功した場合だけ元の移動を再開し、脱出の失敗はその理由を返します。停止、新しい指示、mode による取消、死亡では保留中の移動を破棄し、古い再開要求は無効にします。

2026-10-27の隔離vanilla 1.21.1 CaseServerでは、頭まで水没した深い縦穴から石の蓋2個を掘り、約25秒・HP20で乾いた石支持に接地して目標へ到達しました。別の深い水のケースでも足場を設置して水面より高い岸へ上がり、約6秒・HP20で到達しました。旧版では同じ地形で`route_not_found`でした。設置のサーバー確認、未確認マスからの再探索、通常移動方針の復元はoffline fixtureで確認します。[実ゲームの記録と適用検証](../mindcraft-tools/results/hazard-recovery-20261027/README.md)を参照してください。これは特定の地形での確認で、すべての危険状態からの生還を保証するものではありません。

2026-10-20の[水・溶岩・接触危険の記録](../mindcraft-tools/results/nav-common-hazard-recovery-20261020/)と[浅瀬の足場設置記録](../mindcraft-tools/results/nav-water-exit-staging-20261020/)は、当時の実装の物理確認です。現在の実装の新しい設置・破壊動作を検証した記録としては扱いません。

本番の通常移動中に新しい危険領域へ入る許可はない。復旧候補が見つからない場合、別skillへの暗黙fallbackや危険許可の再発行はしない。

`goToSurface` failures include the final position, grounded state, and safe candidate count in action output. If navigation returns without confirmed arrival, the output also records the nearest candidate's individual support, clearance, and connection checks. A navigation error retains its own code and details; `arrival_unconfirmed` describes an otherwise settled route whose surface arrival could not be confirmed.

The bot still selects authorized targets, interprets observations and verifies the entire operator request. It refreshes bounded target queries per batch or after movement/failure, rather than scanning the whole work area for each edit. Protection boundaries are not inferred automatically from prose. These guarantees cover public native SDK calls; raw bot/plugins and pure busy loops remain outside the guard. Internal/legacy/chat callers keep their existing return contracts and navigation behavior. A change to the generated SDK list or its deferred documentation changes the native thread scope; old-contract threads start fresh once.

Root `settings.js` の `agent_runtime: "codex-session"` と `allow_insecure_coding: true`、profileの明示的な `codex/<model>` で使用する。既定値は `legacy`。`code_model` による判断・実行の役割分離はこの経路では使わない。Codex app-serverのexperimental dynamic toolsを使用するため、対応するCLIが必要（標準待機・遅延SDK読込・画像・永続thread再開・圧縮を隔離確認したCLIは0.160.1）。モデルとreasoning effortの一致を確認し、fallbackは拒否する。reasoning effortはprofile model objectの `params.reasoning_effort`、既定は `medium`。

`minecraft_execute` で複数skillをまとめたJavaScriptを既存Coder/SES/lintとActionManagerへ渡す。native runtimeの同期照会はダミーの `await` を必要とせず、非同期操作のawait・所有・取消と他のlint規則は維持する。初期観測と操作結果には、観測時刻・dimensionとともに `timeOfDay`（欠測は `null`）を渡す。Codex標準のdynamic tool応答待機を使い、settleした結果をその呼出しへ返す。操作ごとのturn interrupt・次turnへの結果手渡し・実行中のLLM pollingは行わない。現在のshared bot rulesと受理済みoperator/peer contextを結果に添え、読込失敗や取消後に判断を再開しない。

 botの基本指示と共通方針は [`src/process/codex/AGENTS.md`](src/process/codex/AGENTS.md) が正本。sessionの新規開始・thread再開前にbundle内の同ファイルを専用cwdへ `AGENTS.md` としてコピーし、生成SDK一覧を付けてCodex標準workspace instruction loaderで読む。`baseInstructions` の独自上書きやtool resultごとの規約追加は行わない。指示更新は次のsession開始・再開時に読み込む。現在の能力・予算・受理したoperator requestはhostが各判断に渡す。開発用root `AGENTS.md` はbotへ渡さない。native SDK契約変更でcontext protocolを10へ更新し、旧context contractのthreadは一度だけ新規開始する。保存済みの会話・要約とworld namespaceは維持する。

SDK全量をbaseInstructionsへ埋め込まず、既存文書を `minecraft_sdk` namespaceの `deferLoading: true` ツールとして登録する。ツールは説明を読むだけで、ゲーム操作は `minecraft_execute` が所有する。SDK文書のmethod名から一覧を自動生成し、bot専用cwdのAGENTSへ固定指示と合わせて一度配置する。名前一覧から使うmethodを選び、code modeで選んだ説明を読む。例えば `world.getPosition` の説明toolは `tools.minecraft_sdk__world_getPosition({})`。CLI 0.160.1には `tools.tool_search` がない。名前を先頭3件ずつ探索する旧経路は使わず、複数の説明は一度に取得できる。[SDK一覧の比較記録](docs/native-sdk-catalog-20261006.md)を参照する。実行ツールはprocess限定の `features.code_mode.direct_only_tool_namespaces=["functions"]` で直接公開し、code modeの外で呼ぶ。`--strict-config` で無効な設定キーを起動時に拒否する。独自検索indexや説明選択modelは追加しない。CLIへ仕様を登録するサイズと、モデルに常時公開するcontextサイズは区別する。

bot専用CLIではApps/plugins/skill searchを無効化し、`skills.max_context_tokens=1` で無関係なskill一覧を抑える。multi-agentは `features.multi_agent=false` に加え `agents.enabled=false` で説明文も止める。専用cwd内の一時 `CODEX_HOME` へ、元の `CODEX_HOME`（未指定なら `~/.codex`）の `auth.json`、`config.toml` と `MINDCRAFT_CODEX_SESSIONS_DIR` のrollout保存先だけをsymlinkし、グローバルAGENTSを読込対象から外す。保存先が未指定の場合は元home直下の `mindcraft-sessions/` を使い、通常のCodex一覧へbot threadを混ぜない。bot用AGENTSはcwdの標準loaderで読む。既存のfile認証を `cli_auth_credentials_store="file"` で利用し、通常の認証更新は同じファイルへ届く。keyringだけの認証はこの経路の対象外。設定・AGENTSを編集したり認証内容を複製したりしない。手動playと評価runnerは各bot-run/実験run専用の保存先を渡し、保存threadは一時home削除後も再開できる。traceの `instructionSources` に実際の読込元を記録する。検証と内訳は[context分離記録](docs/native-context-isolation-20261006.md)を参照する。

各判断に本人名、task ID、受理済み依頼、最新規約、残り時間・操作数・host decision数を渡す。decision数は初回入力とtool応答のhost counterで、Codex内部の推論回数ではない。在庫は種類別合計と個々の道具・装備の残り耐久をモデルへ渡し、実行trace/診断は生観測を保持する。スロット詳細はSDKで読む。executor成功、domain false、部分変更、確認範囲、観測scope/時刻、settlement、exact errorを保ったまま、空の補助fieldと重複説明を省く。

native入力は既知の定型shutdown通知だけを除く。未送信のraw sequenceを選んでから除外するため、依頼・宛先・behavior/failure情報やcursorをずらさない。旧memoryの生通知は保持する。新shutdown通知は既存archiveへ保存し、保存失敗時はmemoryへ残す。通常のnative会話trimもarchive成功後に行う。legacyのshutdown経路は従来どおり。context contract更新時は旧threadを一度新規化し、以後は同じscopeで再開する。[今回の観測・検証範囲](docs/native-context-revision-20261006.md)を参照する。

world scope（root `place_world_id`）がある場合、同じbot/world/model/effort/SDK仕様のthreadをoperator request間で再開する。既存 `memory.json` の `codex_thread` にversion・thread ID・scope・ローカル履歴cursorを保存し、会話・画像と標準compactionはCodexのCODEX_HOME側が所有する。再開時は未送信のローカルcontext（最新依頼・recipient context・behavior logなど）だけを渡し、過去会話全量を再注入しない。bot/world/model/SDK・vision設定の不一致、history clear、再起動時の `load_memory: false` は新しいthreadにする。world scopeがない場合はtask限定のephemeral threadを使う。保存threadがCodex側にない場合は明示的なtask errorとなり、ゲーム操作は自動replayしない。

Codex app-serverには `model_auto_compact_token_limit=180000` を指定し、モデル既定のしきい値より前に標準自動compactionを開始する。値はtoken使用量通知が示すcontext windowの範囲内で設定し、大きなtool結果が続く長時間threadでも上限まで余裕を保つ。

native taskのvisionはJPEGをtool resultの `inputImage` として判断中のCodexへ直接返す。`allow_vision` と画像対応のnative modelが必要で、別の `vision_model` は不要。既存vision SDKの戻り値・`analysis` は画像添付markerと観測metadataになり、画像はモデルが解釈する。上限は1操作4枚、各2 MiB。失敗前に取得できた画像は部分結果として保持し、取消後の画像は次taskへ渡さない。Mindcraft JSONL/diagnosticsにはmetadataだけを残しbase64を入れない。legacyの画像解釈・自然言語memory要約は従来どおり。

`codex_session` の既定値は、`execution_window_ms: 45000`、`action_timeout_ms: 600000`、`output_limit: 16000`、`max_search_radius: 64`、`task_budget_ms: null`、`max_operations: null`、`max_turns: null`。この3つだけは`null`で上限を無効化でき、既定では長時間taskを時間・操作・判断回数で打ち切らない。有限の上限を使う場合は正の数（操作・判断回数は整数）を設定する。各判断の残りbudgetも無制限は`null`を返す。

`codex_session.goals: true` は標準Codex Goalsを使う明示opt-in（既定false）。受理した依頼をthreadの目標に設定し、最初の応答後の自動続行も同じtask・操作ownerで受け取る。CLI 0.162.0で模擬課題の2ターン実行を確認した。Goalsはephemeral threadでは使えないため、world scopeがない場合も保存可能な新規threadを作るが、次の依頼へ自動再開しない。依頼は標準APIの4,000文字上限に従い、上限超過やAPI非対応を通常実行へfallbackしない。自動続行もhostの時間・操作・判断予算、Stop・差替え・shutdownの対象になる。bot指示は依頼全体の達成を現在の証拠で確認した同じturn内でGoalをcompleteにし、更新成功後に最終回答するよう定める。完了更新だけの次turnを避けるための指示であり、未達Goalの自動続行は維持する。[隔離した実モデル比較](docs/goal-completion-20261026.md)では、時刻観測・同期照会lintの改善と合わせて追加実行の削減を確認した。goal statusを終了記録へ残すが、モデルのcompleteはゲーム上の達成を独立検証した意味ではない。次のターンが発生しないactive goalにも既存model待機期限を適用する。単独 `skills.stay` の成功だけでGoalを完了させず、任務途中の待機と独立した待機依頼の終了を通常のGoal判断で扱う。[標準Goals API](https://learn.chatgpt.com/docs/app-server#manage-a-thread-goal)

task budgetの経過時間はmodel待ち・再試行・operation待ちを含み、operation数は受理した実行要求、旧名 `max_turns` はhostの判断再開数（turn開始と各SDK tool resultによる再開）を数え、Codex内部の検索・圧縮回数は含めない。先に達した上限は停止を要求し、実operationのsettlementを代替しない。

action全体の停滞timerはない（`codex_session.stall_timeout_ms` は廃止し、設定に残っていればエラーにする）。停滞の判定は各所有者が持つ。`goToGoal` は既定8秒（250ms間隔で検査）の無進捗期限を保ち、同じnodeの再到達、同じマスへの再度の設置・掘削、path再計算だけでは時計を更新しない。採掘が自身の有限期限内にある間は時計が止まり、採掘の終了時から数え直す。採掘・設置確認・到着確認などは各実装の有限waitを持つ。1操作のhard timeoutは既定10分で、task全体の制限と独立して働く。settleしたtimeoutや `no_progress` の結果は同じtaskへ返し、状態確認と修正を続けられる。

失敗した同じcode・error・観測状態が進捗なしで3回繰り返された場合は、次の実行を拒否してtask errorとして報告する。途中の読み取り成功だけではこの回数を消さず、異なる失敗条件・観測状態、確認済み変更、または観測された操作進捗で更新する。同期のblock検索はこのruntimeに限り指定半径を超えるとerrorを返す。任意の同期codeや協調停止しない操作をtimerで強制停止できる保証はない。既存10秒stop watchdogと親process回収が最終境界となる。

Codex app-serverから受信した確定済み `agentMessage` は、Codex turnが終わるのを待たず、MindServer operator UIのチャット欄へ時刻・bot名・本文付きで追記する。ページ接続時は保存済み `bots/<bot>/histories/codex-*.jsonl` とmanifest付きdiagnostics streamから確定済み回答を読み込み、旧bundleに残る履歴も含めて直近200件を表示する。diagnostics root/segmentが壊れている場合は旧形式へfallbackせず履歴APIを失敗させる。履歴APIは回答本文とtask失敗だけを返し、内部推論や実行traceは返さない。ログ本体はサーバーに残るCodex task traceを使い、ブラウザーlocalStorageには保存しない。保護モードのobserver接続には配信しない。

経路診断は次ノードの掘削・設置予定、pathfinderの採掘・設置状態、操作入力と周辺ブロックを経路更新・状態変化・停止時に記録する。消費済みの直近編集予定、実際の設置呼出しと結果、path resetの理由も残す。設置呼出しの成功はserver確認そのものを意味せず、内部で待機している理由をpathfinderが公開しない場合は不明として扱う。

返却結果には位置、在庫、耐久度、health/food、部分output、error、停止理由を含める。executor成功はskillのboolean結果と別fieldで返す。skill call ID/parent ID、task ID、確認できた事実と未確認部分をoperation resultへ載せる。navigation route ID、bounded route/path update（探索の`status`と経路長を含む）、movement policy、reset、arrival、stall、危険脱出の開始と結果（`hazard_egress_started` / `hazard_egress_finished`。結果は`escaped`・`failed`・`cancelled`、失敗の`code`、所要時間）も同じtask/action/call scopeへ記録する。navigation/smeltingの有限waitは同じskill callへphase、理由、timeout、outcomeを記録する。Codex app-server request/response/timeout、tool request/response、session interruptionもcall IDで結ぶ。公開SDK呼出しとその未await子処理はsettleまで所有するが、raw bot/plugin操作全体の停止や回収は保証しない。Codex session closeはhelper processを回収した時点で完了し、未終了のgame tool workのdrainを待たない。未終了操作はActionManagerの所有下に残り、協調停止できなければ既存watchdogからagent shutdownへ進むため、同じ接続で次操作を重ねない。management経由の次taskは旧actionの停止を最大4秒待つ。MindServerの5秒ACK期限より前にsettleしない場合はtask IDと理由を返して明示拒否し、後で旧actionがsettleしてもそのtaskを実行しない。旧actionは元の停止watchdogとagent shutdownに従う。4,232文字のoutputは既定で省略しない。16,000文字を超えるoutputは明示して先頭/末尾を残す。既定のnative task traceは `bots/<name>/histories/codex-<uuid>.jsonl` に保存する。`settings.diagnostics` が有効なmanual/eval runtimeでは同じtask eventを `diagnostics/stream/segments/` のmanifest付きsegmentへ保存し、`bot.dig` の要求・admission・packet・server確認・結果、SDK/navigation、lifecycle、model境界を共通IDへ記録する。manual runtimeはbotごとに120秒または8MiB ringを持ち、異常triggerまたはoperator captureでincidentへ退避して30秒追記する。ringの退避は1回のlockとquota確認でまとめて書き込む（1件ずつの書込みでは約1,200件に10秒以上かかり、サーバー接続がtimeoutした）。owner root配下のdiagnostics rootの探索（深さ6までの全ディレクトリ）は10秒間再利用し、segment fileは毎回読み直す。自分のrootは常に含める。1回の追記で最大3回探索していたため、約70 runを置いたowner rootでは追記1件に約140msかかってquota lockをほぼ占有し、evalの読み取りが1秒で失敗した（2026-11-21のmindcraft-qa。同じ構造で140.8ms→4.0ms）。open中のsegmentは容量全体を予約済みなので、探索とquota確認・期限切れsegmentの削除はsegmentを開く・切り替えるときだけ行い、同じsegmentへの追記では行わない。約390 segmentのowner rootでは追記ごとの確認が1件約61msかかってbotのevent loopを止め、柱を積むジャンプの頂点で足場を置けなかった（2026-11-24のmindcraft-qa。同じ構造の複製で中央値61ms→1.6ms）。root探索はディレクトリを列挙するだけで結果を10秒再利用するため、共有lockを取る前に行う。lock内で行うと、qaの結果tree（約2万ディレクトリ）の探索に約430msかかり、並行する別runの書込みがlock待ちの上限500msを超えてtaskが失敗した（同じ複製でlock保持489ms→72ms）。共有lockを取るのもsegmentを開く・切り替えるときだけで、同じsegmentへの追記では取らない。open中のsegmentとそのmanifest（rename置換）は書き手だけが書き、容量の見積もりは予約済みの大きさで変わらないため。lock待ちの上限は5秒。evalの並行run（4並列）が開始時に順に行うretention整理（qa resultsで1回約0.27秒）が重なると、500msでは追記が失敗し、失敗した応答の記録が待ち合わせ中のrequestを解決しないまま残してbotが600秒止まった（2026-11-24のmindcraft-qa、regress-door-room）。親とbotのstdout/stderrはsecret patternを除去してconsole poolへteeする。readerはroot manifestで保存形式を選択し、新形式のsegmentが壊れていても旧traceへ暗黙fallbackしない。task terminalは受理task IDで絞り込み、reported/unknown、終了理由、operation settlement、保存結果を別々に記録する。shared bot rulesはturn開始・SDK tool resultによる判断再開ごとに読み直す。現在のvision設定を古いmemoryより優先する。Stop、新しい人間の指示、management切断、shutdownは現在のturnと操作を取り消し、旧結果による判断再開を拒否する。取消済みthreadを次のtaskで使う場合も新しい依頼と現在観測から判断し、取消操作の自動replayはしない。native task中は旧recovery actorを並行起動しない。既存literal commandも使用できる。

確認eventはserver由来の観測を根拠にする。chest transferは前後のfull `window_items` snapshotがstatistics fence内で揃い、containerとplayer inventoryの差分が一致した量だけを記録する。Mineflayerのoptimistic slot表示だけ、片側差分、またはsnapshot欠落はunknownとして在庫操作gateを維持する。legacy command/historyには同じsettled operation resultから状態と確認事実を短く投影する。domain `false` や `returned_true` は依頼全体の達成確認を意味しない。

native Codexではphaseが `commentary` の途中説明をUIへ流し、最終回答には含めない。最終文章と生成時刻をcheckpointし、route完了時刻とtask terminalを分けて記録する。nativeのローカルturnは `max_messages` 件に制限して古い分をfull historyへ保存し、補助modelで要約しない。既存memoryの読込形式とlegacy `History.add()` / single-flight要約を保ち、task JSONLから自動再開しない。JSONL保存失敗はmemory保存成否と分離し、保存済みと報告しない。旧要約方式の検証は[D10記録](docs/long-summary-checkpoint-stage4-20261005.md)、標準harness移行は[今回の記録](docs/codex-standard-harness-20261006.md)を参照。

OllamaのHTTP/model失敗は通常回答文字列にせず失敗として返し、`params.request_timeout_ms`（既定120000ms）と実fetch cancellation signalを適用する。会話差替え、vision、memory要約、codingの既存owner signalを使い、要約epoch invalidationは現在の要約requestもcancelする。usageはproviderが返した数値だけをrequest開始時のpurpose/task/action scopeへ記録し、欠測値は省略する。Codex legacy visionもowned CLI cancellationを共有する。[D11記録](docs/model-request-ownership-stage4-20261005.md)。

Offline fixtureは `node tests/codex_session.test.cjs`（上記Node20）で実行し、通常suiteにも含まれる。fake app-serverと所有helperで専用homeの共有範囲、file認証更新、削除後のthread再開とbot指示更新、AGENTS配置と標準読込設定、SDK名前一覧と遅延説明の分離・再開時の一覧復元、同一turn内のtool result待機、phase、thread再開とscope/reset、native画像と上限、高速完了、部分失敗、停滞、停止/差替え/管理切断/shutdownの結果破棄、本体message入口を確認する。実ゲーム結果はbenchmark repoの記録を参照。manual playのsource pinや稼働botはこの追加で自動更新されない。

manual `settings.diagnostics` は空き10GiB未満をmaintenance eventへ記録し、5GiB未満では新しいCodex taskを拒否する。実行中のtaskはこの閾値だけでは停止しない。

診断poolの共有排他にはLinux `flock` を使う。診断を有効にするruntime hostには既存のutil-linux `flock` コマンドが必要で、lock待ちは有限時間で明示エラーになる。共有inodeを保つためlock fileは残り、process異常終了時はOSがlockを解放する。
