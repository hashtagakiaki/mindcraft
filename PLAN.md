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
  - 近くのブロック・chunk の更新、確定した編集
  - policy の変化（緊急時への切替など）
  - 取消、危険からの復帰
- 古い世代の結果が後から届いても捨てる。
- **途中経路での実行**：partial の経路で実行してよいのは、歩くだけのノードに限る。`toBreak` / `toPlace` を持つノードは、探索が `success` になった経路でだけ実行する。
- **予算を使い切ったとき**：編集はしない。歩けるところまで進んで新しい世代を始めるか、`search_limit` で返す。最良経路の編集を実行すると B が再発するため。
- **分類を保つ**：最良ノードが空のとき、コスト上限（`pathSearchCostCap`）の下での `noPath` は `search_limit`、上限なしで探索し尽くしたときだけ `route_not_found` にする。`searchRadius` はコストの上限であり、空間の半径ではない。
- **危険脱出**は今の探索完了の規則（局所探索の上限と着地条件）を保つ。この段の変更から外す。
- **経由点の探索との統合**：`runStaticNavigation` の `reachPositionPath` と goto 内の探索を1つにまとめるかは、地下の場面で動き出しまでの時間と掘削数を測ってから決める。

### 4. 水中の基本動作

- **先に浮上入力を保つ**：水中で、潜る要求がないときは、移動層が浮上（jump）入力を保つ。これが入るまで、酸素による発火の制限はしない（`0db7796` の教訓）。
- **そのうえで発火を絞る**：self_preservation の water は、酸素が減ったとき（`watchNavigationHazard` の `NAVIGATION_DROWNING_OXYGEN_DROP` を流用）か、頭上にふたがあって息のできる列がないときだけ脱出を要求する。酸素が分からないときは今の条件で発火する。
- **水面で息ができる状態**：浮上入力を保ち、頭が空気にあり、酸素が減っていない状態を、水からの脱出の成功（安定状態）とする。陸への到着とは分ける。陸への到着は今の「2tick接地」を保つ。
- **深い水で陸へ上がる脱出**の成功は、support のあるマスに立てたこととする。`safeEscapeCell` を、水中で support がないマスを成功にしないよう分ける。
- 持続の長さは、到着・脱出・水面ごとに別に持つ。最低2tick。値は段階0で決める。

### 5. 進捗の記録と期限

- **出来事の記録（新module、例：`src/agent/library/navigation_progress.js`）**：1つの移動につき記録を1つ持ち、次を集める。ノード到達、目標距離の改善、確定した編集、純増のある危険脱出、戦闘のダメージ・接近、経路のリセット（理由つき）。
- **期限は目的ごとに独立させる**：stuck、think、停滞、全体の上限、戦闘の無進捗などは意味が違うので、1つにまとめない。それぞれが同じ記録を読んで判定する。
- `track`（追従・戦闘）には全体の期限を置かない。中断まで続ける。
- 段階1では、記録と診断への出力だけを入れ、判定の意味は変えない。

## 段階と完了条件

### 各段で共通すること

- 順番：offline の fixture → 隔離 server での確認 → `autonomy` に commit/push → qa の compare → 手動play への bot-only apply（親の継続指示に従う）。段階0は bot の挙動を変えないので apply しない。
- 必須の offline suite（`tests/run-tests.cjs`）と、関連する fixture（`reach_position`、`pathfinder_fork`、`recovery_replanning`、`enemy_retreat`、`interaction_confirmation`、`surface_navigation`）を通す。
- **受入の決め方**：場面ごとに、期待する結果・`code`・終了時の状態・編集の数を先に書く。比較は同じ seed・同じ初期位置・同じ試行数・同じ `--jobs` で行い、悪化のしきい値は比較の前に決める。
- qa の compare：`python3 -m mindcraft_qa run --commit <前> --commit <後>`、`summary`・`verdict`。

### 段階0：移動ベンチ

- **方式**：mindcraft-eval の `run_mindcraft.py --scripted` を使う。生成した case に `.mjs` の台本（`run(execute, signal)`）を並べ、本物の agent・mode・diagnostics・native の編集方針で動かす。`--seed` / `--repeat` で繰り返す。LLM には判断させない。
  - `isolated_smoke.py` は使わない。seed で生成する world を扱えず、mode が止まり、`nativeNavigationNoEdits` が固定で、手順が順番実行だけで、diagnostics の記録がないため。
- **足りないものを足す**：diagnostics に、脱出の開始・成功・失敗、経路のリセットとその理由、探索の世代、編集の実行を出す。
- **場面**：平地と自然地形の歩行（4方向×3）、角・斜め、蔦の下り、深い水面での待機（mode を動かした状態）、ふたのある水、素手の石壁と歩ける遠回り、柱登り、裂け目の縁、追従中の危険脱出、戦闘中の脱出、作業中のユーザー停止。同時に起きる場面と停止は台本で起こす。
- **記録するもの**：case・seed・初期位置・mode・policy、結果と `code`、時間、経路の掘削数、stuck リセット、脱出の回数、timeout、取れなかった値。
- **完了**：今の `autonomy` での基準値を、場面ごとに3回以上記録する。各場面の期待値と、以降の段の悪化しきい値を決める。

### 段階1：進捗の記録を一本化する

- 出来事の記録を入れ、各時計がそこから読むようにする。しきい値と判定の意味は変えない。
- **完了**：ベンチの結果と `code` が同じで、時間が段階0で決めた範囲内。qa の regression 17 case が悪化しない。

### 段階2：責務の境界・戦闘・水中の基本動作

- 決定事項 1・2・4 を入れる。
- **完了**（契約を確かめる fixture と、ベンチ・qa）：
  - 一時停止・再開・取消：脱出後の再開、脱出失敗時の非再開、ユーザー停止・新指示・mode 取消・死亡での破棄、古い再開要求の無効化。
  - mode の介入：移動中と作業中（掘削・設置中）に介入し、編集が settle し、元の action が取消の結果で終わり、再開しないこと。
  - 追従：範囲内で待機 → 相手が移動 → 追従を再開 → 途中で危険脱出 → 取消。
  - `protectArea`：通常時と、脱出中の両方で守られる。
  - 戦闘：戦闘中の脱出、対象の消失、creeper、盾、戦闘終了後の古い callback が次の移動を止めないこと。
  - 水：酸素が減る、ふたがある、酸素が分からない、意図して潜る、陸へ戻る。深い水面で60秒待機したときの脱出の繰り返しが0回。
  - 到着：陸への到着は2tick接地のまま。
  - legacy の boolean 契約と native の結果の形が変わらない。
  - qa の night-bones・cooked-mutton×6 で `reflex_conflict` と水中の `survival` が悪化しない。`regress-underwater-exit` が通る。

### 段階3：探索の世代と、確定後の編集

- 決定事項 3 を入れる。
- **完了**：
  - fixture：探索の完了と予算切れの区別、予算切れで編集しないこと、古い世代の結果を捨てること、未確認の足場の再探索・取消、`search_limit` と `route_not_found` の分類。
  - ベンチで、歩ける遠回りがあるときは素手の石壁を掘らない。
  - qa の cooked・night・white-bed で、1 run あたりの経路の掘削数が増えない。
  - 最初に動き出すまでの時間の悪化が、段階0で決めた上限以内。

## 対象外

- D・E の個別修正（経路のコスト、目標の作り方）。
- A* の置き換え。
- `protectArea` の意味の変更。
- native SDK の結果の形の変更。
- mode の介入後に元の action を自動で再開する仕組み。

## 未確定事項

- 予算切れで歩けるところまで進んでから新しい世代を始めるか、すぐ `search_limit` で返すか。地下の場面の測定で決める。
- `runStaticNavigation` の経由点の探索と goto 内の探索を1つにまとめるか（決定事項3）。
- 戦闘の部品で盾をどう使うか（今の pvp の動作を保つか、使わないか）。段階2の最初に `PVP.js` と既存の戦闘 skill を読んで決める。
- 水面・脱出・到着の持続の長さ（段階0で決める）。
- `--scripted` は `world_seed` の case が前提で、宣言的な `scenario`（地形を置く case）とは組み合わせられない。ふたのある水・石壁などを seed の world で作れない場合は、台本の中でブロックを置くか、`scenario` 側で台本を動かせるようにする。段階0の最初に決める。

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
