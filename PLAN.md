# PLAN — 移動層の作り直し

## 背景

2026-10-28以降の挙動修正131件のうち、約半分が移動・経路探索に関するものだった。2026-11-06に移動を統合した（`b6a28d8`・`5d7b3ad`・`744c119`・`dcbeea6`）後も、移動の修正が32件入っている。分類すると次のとおり。

| 分類 | 件数 |
|---|---:|
| A 実行器の操作と物理のずれ | 9 |
| B 途中経路（partial）と進捗の時計 | 5 |
| C 危険・反射と移動の主導権の競合 | 6 |
| D 経路の選び方（落下・足場・掘削） | 8 |
| E 呼び出し側の目標の作り方 | 4 |

mindcraft-qa の compare6（2026-12-01、`6c14292`、35 run）で見つかった未修正の兆候のうち、2件は B・C に入る。
- 外洋の水面で、self_preservation の submerged が1.2秒ごとに空振りする。
- 探索が途中までの経路で、素手の石掘りを始める。

この計画は B・C を仕組みごと減らす。A は一部だけ、D・E は対象外とする。

## 目的

移動（静的な移動・追従・戦闘中の移動・退避・危険脱出）の実行を、次の形にする。
- pathfinder の goal と Movements を設定する箇所を、移動層の1か所にする。
- 進捗の出来事は1つの記録に集め、判定の期限は目的ごとに持つ。
- 掘削・設置は、探索で確定した経路でだけ行う。
- 深い水では、浮上を保つことを基本の状態にし、脱出は本当に必要なときだけ行う。

## 制約

- pathfinder fork の A*（`src/vendor/mineflayer-pathfinder/lib/astar.js`）と Movements（`lib/movements.js`）、そこに積み重ねた経路選びの修正（D）は残す。pathfinder は置き換えない。
- native SDK の公開契約は変えない：引数、`{ok,status,code,reason,...}`、`search_limit` と `route_not_found` の区別、`followPlayer` は中断まで追従、`protectArea` は危険脱出中も守る。内部・legacy 呼び出しの boolean 契約も保つ。
- mode が action を置き換えるときの取消・settle 契約（`action_manager.js` の `superseded` と直列化）は保つ。
- 親 AGENTS の「ゲーム内の失敗と復旧」に従う。脱出では編集と資源消費を許す。保護区画は例外として守る。
- 依存（node_modules）は変更しない。物理の補正は `src/utils/` の方式で行う。

## 現状（`1ce6400`）

- **goal を設定する者が複数いる**
  - `skills.js` の `navigate` 系：`runNavigationSegment`（静的な移動）と、`navigate` 内の helper `watchDynamicNavigation`（追従・退避・戦闘の動的 goal）。
  - `escapeHazard`（`observedEscape` goal）。`navigate` の経路（`skills.js` 3114・3188行付近）、`followPlayer`（4698行付近）、退避（4859行付近）、mode から直接呼ばれる。
  - `withEmergencyNavigation`（`navigation_policy.js`、`skills.js` 4189・4250行付近）が緊急時の Movements を差し替える。
  - mineflayer-pvp（`PVP.js`）：`attack()` が Movements と `GoalFollow` を設定し、`stop()`・`forceStop()`・対象消失時・`checkExplosion()` で `pathfinder.stop()` を呼ぶ。
  - mode（`modes.js`）：self_preservation・cowardice・self_defense などが `interrupts: ['all']` で実行中 action を取消して置き換え、skill を直接呼ぶ。idle の mode は `clearControlStates` を呼ぶ。
  - 主導の判定は `navigationOwners`、`ownsNavigationHazardRecovery`、`allowSubmerged` の切り替えに散っている。
  - 誰が勝つかの順序（mode の並び順、action 内では脱出が先）は決まっている。壊れるのは引き継ぎのほうで、次の3つが起きる。
    - 全員が共有の `bot.pathfinder` に直接書くので、負けた側は負けたことを知らない。負けた側の後始末が、勝った側の移動を止めたり上書きしたりする。例：PVP の `stop()`・`checkExplosion()` の `pathfinder.stop()`、`attack()` の `GoalFollow`。今はそれぞれに個別の防御を足している（`watchDynamicNavigation` の `goal === ownedGoal` 確認、`fightEntity` の `motionKey` 再設定と `entityGone` の先回り、`lifeGenerations`）。
    - 同じ危険を、mode と action 内の監視の両方が検知する。`ownsNavigationHazardRecovery` で片方に寄せているが、確認のない分岐が残っている。
    - skill が生存の mode を丸ごと止め、順序が逆転する（`avoidEnemies` 中は溺れても脱出しない）。
- **進捗の時計が約10個ある**（意味はそれぞれ違う）
  - pathfinder：stuck 3500ms、think timeout 5000ms（`index.js`）
  - skills：停滞 `DEFAULT_NAVIGATION_STALL_TIMEOUT_MS` 8000、到着予測の遅れによる再計画、`REACH_POSITION_MAX_DURATION_MS` 180s、`REACH_POSITION_MAX_SEGMENTS` 32、`REACH_POSITION_NO_PROGRESS_LIMIT` 3、危険への再進入3回、復旧の上限 `NAVIGATION_RECOVERY_MAX_DURATION_MS` 30s
  - 戦闘：`COMBAT_NO_PROGRESS_MS` 15s
  - 探索：方角ごとの判定（`EXPLORE_STEP_FAILURE_CODES`）
- **探索が二重で、途中経路で編集する**
  - `runStaticNavigation` が `reachPositionPath`（1.2s）で経由点を決め、`pathfinder.goto` の中で再び探索する。checkpoint を使うのは `positionRoute` の場合だけ。
  - 内側の `monitorMovement` は、partial の経路上の `toBreak` / `toPlace` をすぐ実行する。
  - 既にあるもの：`waitForFullPath`、partial からの探索の継続、未確認の足場（unconfirmed scaffold）の再探索・取消。
- **成功の判定**
  - 静的な到着は、既に「2tick続けて接地し安全」を条件にしている。
  - 脱出は一瞬の観測：`observedEscape`（目の位置が空気）。`safeEscapeCell` は、水中で support がなくても true を返す。
- **水面の過去の試み**：`1349f83`（酸素が減ったときだけ submerged を発火）は、浮上入力のないまま実際に沈んで酸素が減ったため、`0db7796` で取り消した。浮上入力を保つ仕組みが先に要る。

## 決定事項（目標の構成）

### 1. 責務の境界

- **action と mode**：今の取消・settle 契約を保つ。mode が介入すると元の action は取消され、再開しない。mode の介入後に元の作業を自動で続ける仕組みは作らない（必要なら bot が次の判断で再指示する）。
- **同じ action の中での危険脱出**：既存の `watchDynamicNavigation` の suspend/resume を一般化し、静的な移動・追従・退避・戦闘のどれでも同じ形で使う。脱出が終わったら元の移動を再開する。
  - 入れ子にしない。脱出中に別の脱出が要れば、同じ脱出の続きとして扱う。
  - 脱出が失敗したら、元の移動は再開せず、脱出の失敗理由で action を終える。
  - ユーザーの停止・新しい指示・mode による取消・死亡では、保留中の移動を破棄する。再開を予約した古い要求は、世代番号で無効にする（`modes.js` の `lifeGenerations` と同じ方式）。
- **pathfinder の goal・Movements を設定するのは移動層だけ**：`navigate` 系（`navigate` / `runNavigationSegment` / 動的 goal の helper）を唯一の設定箇所にする。`escapeHazard` と `withEmergencyNavigation` はこの層への要求に変える。新しい優先度つき調停の module は作らない。主導権の競合は「mode は action ごと置き換える」「action 内の脱出は suspend/resume」の2つで解く。
- **mode の扱い**：self_preservation（水・溶岩・火）、cowardice（退避）、self_defense（戦闘）は、今のまま action を置き換える。その action の中の移動は、上の移動層を通す。
- **優先度の決まり方**：数値の優先度は持たず、次の3段で決まる。
  1. **mode の並び順**（`modes.js` の `modes_list`、`ModeController.update` は実行中の mode で走査を止める）：self_preservation > cowardice > self_defense > その他。上位の mode は下位の mode の action を置き換えられ、逆はできない。`interrupts: ['all']` の3つは bot の指示による action も置き換える。hunting などは idle か `followPlayer` 中だけ動く。
  2. **同じ危険を担当するのは1者**：action の移動が危険脱出を担当している間（`ownsNavigationHazardRecovery`）は、self_preservation は同じ危険で発火しない。担当していなければ mode が発火する。今この確認がない分岐（頭上の落下ブロック、水バケツでの消火）も同じ規則に揃える。
  3. **action の中**：危険脱出 > その action の移動。戦闘の中では、creeper の defuse > 距離取り > 接近（`fightEntity` の goal の選び方）。
- **skill による mode の停止**：skill が自分と同じ役割の mode を止めるのは認める（`fightEntity` が self_defense・cowardice を止める、`stay`）。生存の mode を丸ごと止めるもの（`avoidEnemies`・`moveAwayFromEntity` が self_preservation を止める、水の mob を攻撃するときに self_preservation を止める）は、止める理由だけを外す形に変える。例：潜る戦闘では水の発火だけを止め、溶岩・火・窒息は残す。
- **idle の `clearControlStates`**：移動層が保持している入力（水中の浮上など）は消さないようにする。idle が呼ぶ前に、移動層の状態を確認する。

### 2. 戦闘（pvp plugin を使わない）

- 戦闘中の移動は、事前に計画しない。今の `fightEntity` と同じく、対象の位置・距離・creeper の着火を見て、接近・距離取り・defuse の goal をその場で決め直し、移動層の動的 goal（`hazardWatch.setGoal`）に渡す。この部分は変えない。
- 置き換えるのは `PVP.js` の攻撃部分だけ：攻撃の間隔（`meleeAttackRate`）、照準、振り、盾の上げ下げ。この部分は pathfinder に触れない。
- `PVP.js` をやめる理由：攻撃部分だけを使うことができない。`attack()` が自分の `GoalFollow` と Movements を設定して戦闘側の goal を上書きし、`stop()`・`forceStop()`・対象の消失・`viewDistance` 超え・`checkExplosion()` で pathfinder を止める。今の `fightEntity` は、`motionKey` の再設定・`entityGone` の先回り・`forceStop` でこれを回避している。
- 対象：`defendSelf`・`attackEntity`・`attackNearest`、self_defense の mode。
- 戦闘の部品が終了したあとに古い callback が移動を止めないよう、世代番号で無効にする。

### 3. 探索の世代と、確定後の編集

- **探索の世代**：1回の A* を「1世代」とし、tickをまたいで続ける。次のときは世代を捨てて新しく始める。
  - goal の変化（追従相手の移動を含む）
  - 近くのブロック・chunk の更新、確定した設置（経路自身が掘ったマスが空気になる更新は除く）
  - policy の変化（緊急時への切替など）
  - 取消、危険からの復帰
- 古い世代の結果が後から届いても捨てる。
- **途中経路での実行**：`partial` では最初の `toBreak` / `toPlace` の手前まで歩く。`success` の経路は編集も実行する。
- 探索結果の差し替えで実行できるノードがなくなったら、移動入力と水平速度を止めて探索を続ける。空中で掘削の開始を待つ場合も水平移動を止める。液体中では浮上入力を維持する。
- **探索の順序**：通常移動は、同じA*で掘削を含まない候補を先に展開する。歩行と足場設置は同じ候補群に入り、移動コストとヒューリスティックで順序を決める。掘削が許可され、`GoalBlock`・`GoalNear`・`GoalFollow` の立ち位置がすべてフルブロックでふさがっている場合は、最初から掘削を含めて探索する。
- **時間予算を使い切ったとき**：`timeout` では未展開の歩行候補が残っていても、目標に最も近い経路を編集込みで進める。途中の到達点で実際の目標を再判定し、満たしていれば残りの編集を行わない。経路が掘ったマスが空気になっても世代を捨てず、その経路の編集を最後まで実行する。`timeout` の経路を進み切って未到着なら、現在地から新しい世代を始める。残り経路が空で世代内の進捗がなければ `search_limit` で返す。水面で探索開始位置と同じ列の到着許容範囲に浮いているだけでは進捗に数えない。
- **通常移動の落下**：水への落下にも `maxDropDown` を適用する。大きな落下で谷底に入る経路は、探索の状態にかかわらず通常移動の候補から外す。
- **分類を保つ**：最良ノードが空のとき、コスト上限（`pathSearchCostCap`）の下での `noPath` は `search_limit`、上限なしで探索し尽くしたときだけ `route_not_found` にする。`searchRadius` はコストの上限であり、空間の半径ではない。
- **危険脱出**は今の探索完了の規則（局所探索の上限と着地条件）を保つ。この段の変更から外す。
- **経由点の探索との統合**：`runStaticNavigation` の `reachPositionPath` と goto 内の探索を1つにまとめるかは、地下の場面で動き出しまでの時間と掘削数を測ってから決める。

### 4. 水中の基本動作

- **先に浮上入力を保つ**：水中で、潜る要求がないときは、移動層が浮上（jump）入力を保つ。これが入るまで、酸素による発火の制限はしない（`0db7796` の教訓）。
- **そのうえで発火を絞る**：self_preservation の water は、酸素が減ったとき（`watchNavigationHazard` の `NAVIGATION_DROWNING_OXYGEN_DROP` を流用）か、頭上にふたがあって息のできる列がないときだけ脱出を要求する。酸素が分からないときは今の条件で発火する。
- **水面で息ができる状態**：浮上入力を保ち、頭が空気にあり、酸素が減っていない状態を、水からの脱出の成功（安定状態）とする。陸への到着とは分ける。陸への到着は今の「2tick接地」を保つ。
- **深い水で陸へ上がる脱出**の成功は、support のあるマスに立てたこととする。`safeEscapeCell` を、水中で support がないマスを成功にしないよう分ける。
- 持続の長さは、到着・脱出・水面ごとに別に持つ。最低2tick。値は段階2で測って決める。

### 5. 進捗の記録と期限

- **出来事の記録（新module、例：`src/agent/library/navigation_progress.js`）**：1つの移動につき記録を1つ持ち、次を集める。ノード到達、目標距離の改善、確定した編集、純増のある危険脱出、戦闘のダメージ・接近、経路のリセット（理由つき）。
- **期限は目的ごとに独立させる**：stuck、think、停滞、全体の上限、戦闘の無進捗などは意味が違うので、1つにまとめない。それぞれが同じ記録を読んで判定する。
- `track`（追従・戦闘）には全体の期限を置かない。中断まで続ける。
- 記録は段階3で探索の世代と一緒に入れ、各期限がそれを読んで判定する形にする。

## 段階と完了条件

### 各段で共通すること

- 順番：offline の fixture → 隔離 server での確認 → `autonomy` に commit/push → qa の compare → 手動play への bot-only apply（親の継続指示に従う。診断の記録だけの変更も対象）。
- 必須の offline suite（`tests/run-tests.cjs`）と、関連する fixture（`reach_position`、`pathfinder_fork`、`recovery_replanning`、`enemy_retreat`、`interaction_confirmation`、`surface_navigation`）を通す。
- **受入の決め方**：場面ごとに、期待する結果・`code`・終了時の状態・編集の数を先に書く。比較は同じ seed・同じ初期位置・同じ試行数・同じ `--jobs` で行い、悪化のしきい値は比較の前に決める。
- qa の compare：`python3 -m mindcraft_qa run --commit <前> --commit <後>`、`summary`・`verdict`。

### 段階0：移動ベンチ（2026-12-02 実施）

- **置き場所と実行**：場面は mindcraft-eval の `cases/movement/`（地形を置く宣言的 scenario と、同名の `.mjs` 台本）。台本は `skills.goToPosition` で目標へ順に移動する。モデルは呼ばない。実行と集計は mindcraft-qa から行う。
  - `python3 -m mindcraft_qa run --scripted --commit <前> --commit <後> --case cases/movement/<場面>.json ... --repeat 3 --jobs 2 --results-root <空のdir>`
  - `python3 -m mindcraft_qa summary --results <dir> --movement`
  - `isolated_smoke.py` は使わない。seed の world や mode・diagnostics を扱えないため。
- **足したもの**：
  - mindcraft：脱出の開始と結果（`hazard_egress_started` / `hazard_egress_finished`）、path update の探索状態。pathfinder の掘削を、どの skill の中でも経路の掘削（`navigation`）に分類する（`cd790ce`。これまで `goToPosition` 中の掘削は `explicit_skill` になり、拒否された経路の掘削を次の経路から外していなかった）。
  - mindcraft-eval：scenario の採点に `position`（目標マスへの到着）。`--scripted` / `--repeat` を宣言的 scenario の case でも使える。
  - mindcraft-qa：`run --scripted`、移動の指標（経路の掘削、探索状態ごとの経路更新、理由ごとの経路リセット、脱出の開始・成功・失敗、移動の SDK 呼び出しごとの結果と時間）、`summary --movement`。
- **基準値**（`cd790ce`、各3回、`--jobs 2`。移動時間は1回の試行の移動呼び出しの合計。値は3回の範囲）：

| 場面 | 到着 | 移動時間 | 経路の掘削 | 経路リセット | 途中経路の更新 | 脱出 |
|---|---|---|---|---|---|---|
| `flat-square`（4区間） | 3/3 | 15.2〜15.4秒 | 0 | 0 | 0 | 0 |
| `stone-wall-detour` | 3/3 | 15.1〜20.2秒 | 3〜4 | 3〜4 | 22〜26 | 0 |
| `corners` | 3/3 | 25.6〜25.8秒 | 2 | 2 | 75〜79 | 0 |
| `vine-descent` | 3/3 | 59.2〜59.3秒 | 7 | 7 | 26〜30 | 0 |
| `pillar-climb` | 3/3 | 5.8〜5.9秒 | 0 | 4 | 6〜9 | 0 |
| `ravine-edge` | 3/3 | 6.5〜7.2秒 | 0 | 0 | 8〜12 | 0 |
| `lidded-water` | 3/3 | 11.9〜12.0秒 | 0 | 2 | 7〜9 | 2 |
| `deep-water-wait`（60秒待機＋岸へ） | 3/3 | 6.3〜7.0秒 | 0 | 50〜51 | 0〜1 | 51〜52（mode の発火 50〜52） |

- **観測**：
  - `stone-wall-detour` と `corners` は、歩ける経路があるのに素手で石を掘る（B）。
  - `vine-descent` は蔦を使わず、高台の石を素手で7段掘り下げる（1段約7.7秒）。
  - `deep-water-wait` は compare6 の水面ループを再現する。約1.2秒ごとに submerged が発火し、目が水面に出た約0.14秒後に脱出が「成功」して、また沈む。qa は3回とも `reflex_conflict` と `survival` を出す。
- **各場面の期待値**（作り直しの後）：
  - 段階2の後：`deep-water-wait` の脱出が0回。`lidded-water` の脱出は1回で終わる。
  - 段階3の後：`stone-wall-detour` と `corners` の経路の掘削が0回。
  - `vine-descent` の蔦の使い方は経路のコスト（D）の問題でもあるため、この計画では経路の掘削が増えないことだけを求める。
- **悪化の判定**（段階2以降の比較。前後を同じ `--jobs 2`・3回以上で流す）：
  - 到着が1回でも減ったら悪化。
  - 移動時間の平均が基準値の平均より20%を超えて長ければ悪化。ただし `stone-wall-detour` は試行間の幅が大きいので、最大値（20.2秒）の20%増しまでは許す。
  - 期待値で減らす場面を除き、経路の掘削・脱出の回数が基準値の最大値を超えたら悪化。
- **測れていない場面**：追従中の危険脱出、戦闘中の脱出、作業中のユーザー停止、自然地形の歩行。この段階の比較では mob や相手のプレイヤーを置けず、台本から停止も送れなかった。戦闘場面は後から追加した。

### 段階1：進捗の記録を一本化する（省略、2026-12-03）

- 試作（`plan/stage1` の `1e9d753`、未 merge）は、ベンチの結果は変わらなかったが、時計の変数を Map に移しただけで、記録した出来事から判定する形にならなかった。判定を変えない段では挙動も良くならないため、独立した段としては行わない。
- 出来事の記録（決定事項5）は、段階3で探索の世代と一緒に、判定を変える形で入れる。

### 段階2：水中の基本動作・責務の境界・戦闘

ベンチで効果が見える水中から入れ、1つずつ検証・反映する。

#### 2a：水中の基本動作（決定事項4）

- **完了**：
  - fixture：酸素が減る、ふたがある、酸素が分からない、意図して潜る、陸へ戻る。idle の `clearControlStates` が浮上入力を消さない。
  - ベンチ：`deep-water-wait` の脱出が0回、`lidded-water` の脱出が1回で終わる。ほかの場面は段階0の悪化の判定に入らない。陸への到着は2tick接地のまま。
  - qa：night-bones・cooked-mutton×6 で水中の `survival` と `reflex_conflict` が悪化しない。`regress-underwater-exit` が通る。
  - 水面・脱出の持続の長さをベンチで測って決め、未確定事項から外す。

#### 2b：責務の境界（決定事項1）

- **完了**（契約を確かめる fixture と、ベンチ・qa）：
  - 一時停止・再開・取消：脱出後の再開、脱出失敗時の非再開、ユーザー停止・新指示・mode 取消・死亡での破棄、古い再開要求の無効化。
  - mode の介入：移動中と作業中（掘削・設置中）に介入し、編集が settle し、元の action が取消の結果で終わり、再開しないこと。
  - 追従：範囲内で待機 → 相手が移動 → 追従を再開 → 途中で危険脱出 → 取消。
  - `protectArea`：通常時と、脱出中の両方で守られる。
  - skill が生存の mode を丸ごと止めない（`avoidEnemies` 中に溺れたら脱出する）。
  - legacy の boolean 契約と native の結果の形が変わらない。
  - ベンチ全場面が段階0の悪化の判定に入らない。qa の regression 17 case が悪化しない。

#### 2c：戦闘（決定事項2）

- **完了**：
  - fixture：戦闘中の脱出、対象の消失、creeper、盾、戦闘終了後の古い callback が次の移動を止めないこと。`PVP.js` が pathfinder に触れないこと。
  - qa の night-bones・cooked-mutton×6 で `reflex_conflict` と戦闘の結果が悪化しない。

### 段階3：探索の世代と、確定後の編集

- 決定事項 3 を入れる。
- **完了**：
  - fixture：途中経路の編集を保留し、予算切れの経路は自身の掘削で世代を捨てずに編集を続けること、それ以外の更新で始まった世代は再び保留すること、歩き終えた世代の予算切れで再探索すること、進捗のない予算切れで終了すること、古い世代の結果の破棄、未確認の足場の再探索・取消、`search_limit` と `route_not_found` の分類。
  - 回帰 fixture：水面で同じ位置を保ったまま時間切れになった探索は終了し、長い着水は通常移動で横からも真下からも計画しない。足場不足の案内は実行時の探索失敗でも返す。
  - 移動ベンチ：`stone-wall-detour` と `corners` の掘削は0回。`stone-cavity-escape` は掘削で目標に到着し、移動時間は段階3前の `68d80bc`（34.4秒）の120%以内。
  - qa の cooked・night・white-bed で、1 run あたりの経路の掘削数が増えない。
  - 移動時間が段階0の悪化の判定に入らない（確定後に編集することで動き出しが遅れる分も、移動時間に含まれる）。

## 実施結果（2026-12-04、`aa61b7b`）

段階2a・2b・2c・3を `autonomy` に入れた（`21c2706..aa61b7b`）。比較の前は、段階2より前の `21c2706`。

- **移動ベンチ**（各3回、`--jobs 2`）：全場面で到着3/3。
  - `corners`：移動時間 25.6秒 → 14.1秒。経路の掘削 2 → 0。
  - `stone-wall-detour`：移動時間 15.1〜20.2秒 → 11.6秒。経路の掘削 3〜4 → 0。
  - `deep-water-wait`：脱出 51〜52回 → 0回。
  - `lidded-water`：脱出 2回 → 1回。
  - `stone-cavity-escape`：37.5秒。段階3前の `68d80bc` の 34.4秒に対し +9%。
  - `vine-descent`：64.6秒。`68d80bc` の 59.8秒に対し +8%。
  - ほかの場面は、段階0の悪化の判定に入らない。
- **qa**（`21c2706` → `aa61b7b`）：
  - cooked-mutton×6：
    - clean success 3 → 4。
    - `reflex_conflict` 2 → 0。
    - 脱出は1 runあたり 27.8 → 1.3回、mode の発火は 21.8 → 6.7回。
    - 溺死 7 → 0。
  - night-bones×6：
    - 溺死 5 → 0。
    - 戦闘死は14件で、過去の commit の幅（6 runで7〜25件）の中。
  - regression 17：16件が通った。
    - 失敗の1件目は `regress-tall-tree` の時間切れ。段階3より前の commit でも 15 run 中 5 run で起きている。
    - 失敗の2件目は `recover-after-pickaxe-breaks`。モデルが丸石をツルハシの製作に使い、数え違えて完了を報告した。移動とは関係しない。
  - 高所からの落下死は0件。
- **段階3の途中で見つけて直した回帰**：
  - 予算切れで編集を保留したまま止まる（`c46e92f`）。
  - 歩き終えた世代の Timeout（`83d6f10`）。
  - 空洞からの脱出が4倍遅い。予算切れを goal 単位にして直した（`235c2e9`）。この方式は後続世代の数十msの `partial` で掘らせ、qa の掘削を増やしたため、次の節の方式に置き換えた。
  - 谷への下降と、進捗のない再探索（`9869dc6`）。
  - 粉雪を足場の設置先として扱い、サーバーに拒否された設置を繰り返す（`d09c437`）。
  - 実行する経路が空になっても前進入力が残り、崖から落ちる（`aa61b7b`）。
- **残る懸念**：
  - qa の経路の掘削は cooked で1 runあたり 45 → 64回、night で 43 → 47回に増えた。移動の呼び出しも増えており（cooked 129 → 162）、1回あたりでは 2.1 → 2.3。runごとの幅（0〜157）が大きく、悪化かどうかは決めていない。原因と対応は次の節。
  - `vine-descent` で `nav_stall` が出て、途中経路の更新が増えている（26〜30 → 約140）。
  - legacy の `goToPosition` は、今も手で掘る。
  - 戦闘の退避距離が以前より長い。
  - `TimingSolver` の内部経路に依存している。
  - 本当に届かない目標は、今も Timeout で失敗する。
  - ツルハシなしで石を経路に含める（予算切れ後の最良経路）。

### 戦闘中の退避と近接射程

- 原因：戦闘中の退避は距離4.4まで継続する一方、攻撃の射程は3.5。ノックバック後にその間で敵が止まると、退避先には到着しているのに攻撃も追跡もしない。弓を装備させる前の隔離予備試行 `20261204T104137-20d925fb` では15.1〜25.1秒に距離4.39のまま静止し、29.2秒に `no_progress` で終了した。段階2前はpvpのfollowが併存していた。
- 修正：退避目標の距離を3.9から3.2へ縮め、敵が射程3.5を超えたら追跡へ切り替える。危険脱出と移動の優先度は維持する。
- **モデルなし対照実験**：eval `8e9f1c4` の夜・通常難易度・鉄の剣。平地は弓を持つ1体に `attackNearest`、深さ3の池は岸に留まる弓持ち2体に `defendSelf`。各版3回、`--jobs 2`。値は `21c2706` / `194d100` / 修正 `55f48e0` の順。
  - 平地：撃破3/3・3/3・3/3、死亡はいずれも0。撃破まで4.0〜5.8 / 6.6〜8.1 / 2.9〜5.0秒、被ダメージ4〜8 / 4〜7 / 4。modeによる実行中断はいずれも0。
  - 水中：撃破3/3・2/3・3/3、死亡はいずれも0。撃破まで17.1〜19.3 / 15.8〜17.5（成功2件）/ 15.4〜16.6秒、被ダメージ14〜17 / 12〜24 / 11〜15。最初の観測から終了までの水中時間は5.5〜7.1 / 3.2〜4.2 / 3.8〜3.9秒相当のserver tick、modeによる実行中断は計0 / 2 / 0。
  - `20261204T105237-c704092e` は17.2秒と28.1秒に体力低下で `self_preservation` が戦闘を中断し、未撃破のまま終わった。水中時間は現行版の方が短く、この対照では水中滞在の長期化を原因とする仮説を支持しない。中断は体力低下の後に起きており、相互中断が先に停滞を作った証拠はない。今回の例では戦闘中の経路掘削はなく、段階3の編集保留が原因という証拠もない。
- **移動ベンチ**：修正 `55f48e0`、全11場面で各1回・`--jobs 2`、全て到達または撃破。`pillar-climb` 4.6秒、`corners` 13.4秒・掘削0、`stone-wall-detour` 10.5秒・0、`stone-cavity-escape` 37.4秒・38、`vine-descent` 62.4秒・7。指定された `194d100` の値から悪化なし。

### 経路の掘削の増加への対応（2026-12-04、`91eede1`）

- **原因**：`235c2e9` の goal 単位の予算切れ。予算切れの経路の最初の掘削で経路近くのブロックが変わり、世代が捨てられる。次の世代は数十msの `partial` で、その最良ノード（目標に最も近いノード）への経路を編集込みで実行していた。遠回りより目標へ向けて掘る経路になる。
  - qa の cooked-mutton×6（`aa61b7b`）の経路の掘削 381回のうち 207回が、ブロック更新（ほぼ経路自身の掘削）で始まった世代の `partial` の経路だった。night-bones×6 では 279回のうち 192回。多い run は `20261204T021645-d4ce20a9`（116回）と `20261204T023256-613f286c`（101回）。
  - 例：`d4ce20a9` の 17:20:16 の `goToGoal`。世代96が5秒で予算切れ、以後、掘削ごとに新しい世代の40msの `partial` で掘った。
- **変更**：経路自身が掘ったマスが空気になる更新では、経路と世代を捨てない。予算切れの経路は、自身の掘削を最後まで実行する。goal 単位の予算切れの記録は消し、どの世代でも `partial` の編集を保留する。
  - 設置の確認で世代を捨てるのは今のまま。未確認の足場の扱いと、着地を待ってからの再探索がこれに依っているため。
- **隔離確認**（seed 1626273322563988、qa の run の座標を再生。`0eec4a3` → `91eede1`）：
  - 尾根：掘削 19 → 14回、到着まで 156 → 119秒。
  - 崖・斜面：掘削 21 → 20回、21 → 20回。どちらも素手の石で180秒の予算切れ。歩ける経路は5秒の探索の外にある（12秒の探索で、掘削7回の59歩の経路）。
  - 洞窟から真上の目標へ：どちらも失敗。`0eec4a3` は足場の設置先の不一致で65秒で失敗。`91eede1` は、下が空気で浮いたままの位置から足場の経路を5秒ごとに探し直し、180秒の予算で終わる。空中の開始位置を足場の支えとして計画することは、この変更の前からある。
- **移動ベンチ**（各3回、`--jobs 2`）：全場面で到着3/3。`stone-cavity-escape` 37.4秒・掘削38回、経路リセット0回。`vine-descent` 62.7秒・掘削7回、途中経路の更新 約140 → 88.7回。ほかの場面も段階0の悪化の判定に入らない。
- qa の再測定（各6 run、`21c2706` → `b3bf3d1`）では、経路の掘削が cooked 272 → 344、night 258 → 235、white-bed 44 → 178。次の節で時間切れに残っていた掘削を扱う。

### 歩ける候補が残る探索の時間切れ

- `c46e92f` は、予算切れに目標までの推定距離が最短の候補を編集込みで実行する。採掘時間のコストは展開順に使うが、この候補の選定には使わない。このため、歩ける経路の探索が終わる前にトンネルを掘り始める。時刻は diagnostics の UTC。
  - cooked `20261204T042402-15a49880` は132掘削中94回が `timeout` 後。たとえば `19:41:38.108`、`goToGoal` の世代32が5秒で終了し、`19:41:38.109` に掘削を要求した。この呼び出しは22回掘った。ほかに `reachPosition` の21回と `goToSurface` 内の18回が `timeout` 後に起きた。同 seed の `21c2706` でも地下移動や `goToSurface` の `partial` が掘る例はあった。
  - white-bed `20261204T052745-9e3e8271` では、`20:36:07.333` の世代66が `timeout` を返し、1ms後に砂を掘り始めた。合計40回の掘削は `collectBlock(dirt)` が `pickupNearbyItems` に渡した2つの `GoalFollow`。同 seed の旧版2 run は経路掘削2回・5回。呼び出し開始の引数が大きく省略されたため、親の呼び出しIDと終了イベントで回収経路を特定した。
  - white-bed `20261204T050721-b9a58647` では `goToGoal`・`reachPosition` のほか、`goToSurface` 内で18回、`collectBlock(oak_log)` の接近で15回掘った。後者の各掘削に対応する探索状態は stream に残っていない。cooked `20261204T043145-e27c8aa0` では、`goToGoal` の2呼び出しが `timeout` 経路を計45回掘り、`goToSurface` の完了経路が計27回掘った。これらの移動は SDK の呼び出しIDに属する。
- 通常移動のA*は、各マスについて編集なしで着ける経路を優先して記録する。歩ける候補が残っていれば時間切れでも歩ける経路だけを返す。歩ける候補を探索し尽くした場合は編集を含む経路も扱い、`partial` の編集は引き続き保留する。
- 隔離CaseServerで white-bed の同 seed と開始座標から、水中の回収目標を近似する `GoalFollow` を実行した。`21c2706` は0回・停滞、`b3bf3d1` は14回・29.9秒で到着、修正後の2試行はどちらも0回で、6.3秒の到着と13.0秒の時間切れ。所要時間にはチャンク待ちを含む。
- cooked の世代32を開始座標と同じ目標で再生すると、初回の時間切れで選んだ経路は2掘削を含む53歩から、編集なしの48歩になった。修正後も次の世代が完了した経路では掘削し、48秒で打ち切った時点では未到着だった。
- 必須offline suiteは通過。遠回りが安い掘削経路に優先すること、歩ける候補が残る時間切れ、閉じた空洞での `partial` 保留と時間切れ後の掘削をfixtureで確認した。

### 立ち位置がすべてふさがっている座標目標

- `7ddc8e7` の追加QA（各1試行）は cooked 7掘削・時間切れ、night 0掘削・成功、white-bed 20掘削・成功。white-bed `20261204T060157-70c621c3` の `collectBlock(iron_ore)` は、地下の目標に歩いて着ける候補がないまま `21:06:11 UTC` に時間切れ。モデルが `digDown` を2回要求して縦穴へ入り、`goToSurface` の探索完了経路が17回掘った。
- 同じ座標・鉄鉱石を隔離CaseServerで指定すると、`21c2706` と `b3bf3d1` は経路で掘って採取に進み、`7ddc8e7` は編集なしの候補を探し続けて時間切れになった。掘削可能な座標目標は、立ち位置がすべてフルブロックでふさがっていると確認できれば、初回の探索から編集を含める。確認は最初の探索スライス内で行う。対象を追う `GoalFollow` は歩ける候補を先に探す。
- 同じ再生で、足元の草ブロックを掘った直後に上の草が消えた。掘削完了イベントが先に出ていたため、後から経路を破棄した際に次の完了イベントを待ち続け、接地しても二つ目の掘削を始めなかった。経路の破棄時に、その経路が保持していた掘削状態も解除する。
- 鉄の採取を同じ開始位置から再度実行し、`b3bf3d1` は掘削18回、修正後は16回で採取できた（対象鉱石の掘削を含む）。砂地の回収目標は再確認でも掘削0回で時間切れ。目標がすべてふさがっている場合の探索と、掘削完了に続く別のブロック更新をfixtureに追加し、必須offline suiteが通過した。

### 足場を使う経路の探索と砂地の回収目標

- `f42fa6e` の `pillar-climb` は3回とも到着し、平均9.2秒、`partial` 平均107回。診断では最初の経路が1,380ノード、足場設置直後の世代が成功まで1,018〜1,062ノードを展開していた。足場を使う候補が平地の歩行候補の後に並び、設置で世代が変わるたびに平地を再探索していた。
- 通常移動では歩行と足場設置を同じ候補群として移動コスト順に探索し、掘削を含む経路をその後に探索する。掘削のない候補が残る間、`timeout` で実行できるのは編集なしの経路。全世代の `partial` で編集は保留する。
- 同じケースをCaseServerで再生し、`f42fa6e` → 修正後で6.86 → 4.74秒、経路更新67 → 11回。足場4個、掘削0回で両方到着した。初回の展開は1,380 → 504ノード、最初の設置後は1,030 → 19ノード。fixtureでも、平地に歩行候補が残る間に足場経路が確定し、途中経路が編集しないことを確認した。
- 砂地の `GoalFollow` 再生（seed `8279484405959481`）で、到着範囲7マスの足元がすべてフルブロックだった。前に0掘削で着いた試行は、14ブロックを掘った試行と同じワールドを使っていた。新規ワールドの `f42fa6e` は2回とも約13秒で時間切れ。修正後は `GoalFollow` も範囲目標の同じ判定を使い、新規ワールドで14掘削・29.9秒で目標に到着した。回収対象は固定位置で近似した。

## 対象外

- D・E の個別修正（経路のコスト、目標の作り方）。
- A* の置き換え。
- `protectArea` の意味の変更。
- native SDK の結果の形の変更。
- mode の介入後に元の action を自動で再開する仕組み。

## 未確定事項

- `runStaticNavigation` の経由点の探索と goto 内の探索を1つにまとめるか（決定事項3）。
- 戦闘の部品で盾をどう使うか（今の pvp の動作を保つか、使わないか）。段階2の最初に `PVP.js` と既存の戦闘 skill を読んで決める。
- 水面・脱出の持続の長さ。段階0のベンチでは決められる値が出なかった（今は一瞬の観測で成功している）。段階2で浮上入力を入れたあと、`deep-water-wait` と `lidded-water` で測って決める。

## レビューへの対応（PLAN_REVIEW.md、2026-12-02）

| 指摘 | 対応 |
|---|---|
| P1-1 移動だけの一時停止では action の取消と競合を解消できない | 反映：決定事項1。取消・settle 契約を保ち、action 内の脱出だけ suspend/resume を一般化。入れ子・失敗・停止・死亡・古い再開を定義。idle の入力消去を扱う。 |
| P1-2 PVP は follow 以外でも移動を止める | 反映：決定事項2。pvp をやめ、自前の戦闘部品にする。self_defense を含める。 |
| P1-3 要求ごとに A* 1つは追従や更新と合わない／予算切れの編集で B が再発 | 反映：決定事項3。探索の世代と無効化の条件、古い結果の破棄、予算切れで編集しない、分類の保持。 |
| P1-4 深い水の成功条件 | 反映：決定事項4。浮上入力を先に入れ、水面で息ができる状態と陸への到着を分ける。持続は目的ごと、最低2tick。 |
| P2-5 `isolated_smoke.py` では測れない | 反映：段階0を `run_mindcraft.py --scripted` に変更。diagnostics を足す。 |
| P2-6 時計の意味が違う | 反映：決定事項5。記録は共有、期限は目的ごと、`track` は全体の期限なし、段階1は観測だけ。 |
| P2-7 受入条件が契約違反を見逃す | 反映：「各段で共通すること」と各段の完了条件。apply は段階0では行わない。 |
| P2-8 現状の記述の誤り／既存の仕組みとの比較 | 反映：「現状」を修正。新しい調停 module を作らず、既存の `navigate` 系を唯一の設定箇所にする案を採った。持続判定の段は、到着が既に2tickのため水の段に統合した。 |

## 再利用する既存のもの

- `navigate` / `watchDynamicNavigation` / `watchNavigationHazard` / `escapeHazard` / `safeEscapeCell`（`src/agent/library/skills.js`）
- 編集のゲートとサーバーでの確認：`runWithNavigationPolicy` / `withEmergencyNavigation`（`src/agent/library/navigation_policy.js`）
- A* を継続する仕組み：`astarContext` と `getPathFromTo`（`src/vendor/mineflayer-pathfinder/index.js`）
- 世代番号による無効化：`modes.js` の `lifeGenerations`
- 台本ベンチ：`../mindcraft-eval/scripts/run_mindcraft.py --scripted`（例：`cases/progression/*.mjs`）
- qa の比較：`../mindcraft-qa` の `run --commit A --commit B`・`summary`・`verdict`

### 埋まった採集対象と探索予算（2026-12-04）

- cooked `20261204T110545-b7535794` の 248.5秒、stone `(-113,117,-185)` への `GoalLookAtBlock` は世代18で7,702ノードを展開し、5秒で空経路の `timeout`、`collectBlock` は `search_limit` を返した。開始位置は `(-113,122,-185)`。この記録には未展開候補の内訳はない。
- 通常探索は掘削なしを先に展開するが、従来は候補が残ると予算切れでも歩行経路のみを返した。開始位置より目標へ近い歩行マスがない場合、掘削候補があっても空経路となる。固定時計の pathfinder fixture では壁の歩行遠回りを探索中に時間切れになり、旧版は歩行の末端 x=2、新版は最良候補 x=3 の掘削込み経路を返す。十分な探索予算があれば従来どおり遠回りを優先する。
- 別の原因として、timeout の確定経路を最後まで実行すると、途中で見えるようになった採集対象まで経路として壊し、消えた対象への次の探索が失敗する。CaseServer の `movement-buried-log`（原木の上に4層、鉄のツルハシ、各2回・jobs 2）では、`21c2706` と `aa61b7b` は採集成功2/2、`b3bf3d1` と `bff1ab7` は採集の `search_limit` 2/2。現行版は最初の timeout で5,596・7,356ノード、対象を経路上で掘った後の世代2は9,014・9,930ノードで空経路。採集対象のドロップを持つため scenario の在庫採点自体は成功となり、SDK結果を別に確認する必要がある。`91eede1` の「確定経路を自身の掘削後も続行」以後に再現する。
- 修正：予算切れは編集込みの最良経路を返し、経路の各到達点で実際の目標を再判定する。途中で目標が見えたら残りの経路編集を実行しない。partial は編集手前で止め、経路自体の掘削確認では世代を維持する。目標への到着ではその探索世代を終え、partial の探索が `goto` 完了後に次の経路を入れないようにする。現行 source に修正を重ねた同じ隔離場面では、対象の上まで4ブロックを経路として掘った時点で到着し、対象は採集操作で掘って成功した。
- `goToSurface` の180秒事例は探索待ちだけではない。`bff1ab7` の cooked では、素手の石掘りが21〜22ブロック・166秒を占めた。さらに呼び出し元が移動失敗を一律 `arrival_unconfirmed` に変換していたので、移動の `search_limit` 等と詳細を保持する。

### 時間切れと歩行候補（2026-12-04）

- `1243240` は時間切れ時に未展開の歩行候補があっても、目標に最も近い掘削経路を返していた。固定時計の石壁fixtureでは、遠回りがあるのに掘削を含むx=3の経路になり、歩行優先では編集なしのx=2になる。
- night `20261204T145203-eceb0281` は90回中少なくとも66回が `reachPosition` / `GoalBlock` の時間切れ経路で、地下へ `digDown` した後の操作だった。white-bed `20261204T152120-f4b49b02` の59回中49回は `collectBlock` の直接呼び出しに属し、経路イベントとの対応を確定できない。行動差や記録欠落もあるため群の単純な合計差をコードの影響とは扱わない。
- 未展開の歩行候補が残る間は時間切れでも歩行経路を返す。採集対象が不透明なフルブロック6面で囲まれ、歩行だけでは見えないと確認できる `GoalLookAtBlock` は初回から掘削候補を含めて探索する。未知・透明・非立方の隣接ブロックは囲まれている根拠にしない。
- 対象6 runずつの経路掘削を記録された世代の `path_update` に対応づけると、night の bff1ab7 → 1243240 は計113 → 287回、内訳は timeout 78 → 221回、success 29 → 33回、対応不明6 → 33回。新版の timeout は `GoalBlock` / `reachPosition` 135、`GoalNear` / `goToGoal` 57、`GoalCompositeAny` / `goToSurface` 27、`GoalLookAtBlock` / `goToGoal` 2回。white-bed は計4 → 83回で、新版は timeout 27、success 7、`collectBlock` 中で経路状態不明49回。cooked は計661 → 188回で、timeout 456 → 115、success 199 → 18、対応不明6 → 55回。世代・状態が記録されない掘削は不明とし、LLMの行動が異なる集計差を変更の因果量としない。night eceb0281 の世代107は `05:57:48.477 UTC` に `GoalBlock` / `reachPosition` が掘削を含む timeout を返し、`05:57:49.261` に最初のブロックを掘った。目標の再判定は経路を途中で止める変更で、掘削開始の出どころではない。
- CaseServer の同一石壁（100msの探索予算、LLMなし）では bff1ab7 / 1243240 / 修正後の経路掘削が0 / 2 / 0回。旧版と修正後は壁の手前で `Timeout`、1243240は壁を掘って到着した。十分な探索時間で掘削を禁止すると76歩・0掘削の遠回りが成功し、歩行経路の存在を確認した。
- 修正後 `799a429` の移動ベンチ12場面は全成功。柱4.6秒・0、角13.4秒・0、壁10.6秒・0、空洞37.3秒・38、ツタ62.7秒・7、深水5.7秒、平地3.8秒、蓋3.8秒、崖6.3秒。スケルトン2場面撃破、埋没原木は採集API成功・経路掘削4。壁は指定比較値10.4秒より0.2秒長く、探索世代は timeout なしの success 1回だった。1回の測定で時間の悪化がないとは断定しない。
- 必須offline suiteと指定関連fixtureは成功。`interaction_confirmation` は単独起動に引数が必要なため、既存suite内で実行した。
