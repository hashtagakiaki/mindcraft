# PLAN.md レビュー

レビュー日: 2026-12-02（JST）

- 対象: [PLAN.md](PLAN.md)「移動層の作り直し」
- 照合した実装: `autonomy` / `1ce64005a52edfbd630ed07b7781a1c7ef02edb4`
- 対象PLANのSHA-256: `8da533572bae9e34405f9d128294e7198f16f078b645a33d2b130ec93e46f2c0`

## 判定

**実装前に計画の修正が必要。** 所有者と探索の整理は有望だが、action の取消と戦闘 plugin の実際の操作を含む主導権の移行、探索状態の寿命と予算切れ、深い水の成功条件が未解決。段階0は指定 runner のままでは測れず、後続段階の受入条件も契約違反を見逃す。P1が4件、P2が4件。

## 指摘

### 1. [P1] 移動だけの一時停止では action の取消と競合を解消できない

**対象:** PLAN 56〜61、92〜98、117行。

現在の mode は移動要求を置換するだけでなく、`runAction` が実行中 action を `superseded` として abort し、settle を待ってから新 action を開始する。元の SDK 呼び出しとその周辺作業は取消済みなので、移動 handle を再開しても元の action は続かない。逆に action 全体を生かすなら、移動以外の掘削・設置・攻撃、操作入力、非同期処理や policy context と reflex が同時に動かない設計が必要。self_preservation には水バケツ設置、cowardice には退避、self_defense には戦闘があり、移動要求だけに変換しても競合は消えない。idle 時の `clearControlStates` もコントローラの入力と競合し得る。

**修正案:** 段階2の前に action と locomotion の責務を決める。推奨は既存 action の取消・settle 契約を保ち、同一 action 内の危険脱出だけ既存の suspend/resume を一般化すること。mode 介入時に必ず元の作業を再開する要件があるなら、action 全体の協調的一時停止と所有権移譲を別途設計する。self_preservation、cowardice、self_defense を含め、同優先度・入れ子・失敗・ユーザー停止・新指示・死亡時の処理と、古い要求の再開禁止を定義する。移動中だけでなく作業中にも介入し、編集の settle、停止後の再開なし、元 action の結果を確認する。

**根拠:** [modeの実行](src/agent/modes.js#L433)、[mode判定](src/agent/modes.js#L557)、[actionのabort](src/agent/action_manager.js#L155)、[置換の直列化](src/agent/action_manager.js#L245)、[動的移動の復帰](src/agent/library/skills.js#L3032)。

### 2. [P1] PVP は follow 以外にも移動を止めるため、攻撃だけには使えない

**対象:** PLAN 56〜61、92〜98、116〜117行。

`PVP.attack()` は Movements と goal を設定し、`stop()`・`forceStop()`・対象消失時にも pathfinder を止める。さらに爆発防御の `checkExplosion()` も `pathfinder.stop()` を呼ぶ。follow を外すだけでは所有者が複数のままで、古い戦闘終了処理が脱出や次の移動を停止し得る。攻撃は照準・盾操作・tick の攻撃間隔も持つ。self_defense を対象外にすれば同じ経路が残る。

**修正案:** 依存を変更しない制約の下、攻撃タイミング等を移動に触れない自前の戦闘部品へ切り出す方針を推奨する。plugin の一部利用を選ぶ場合も attack/stop/entityGone/viewDistance/爆発防御の全経路を実際に遮断し、盾・攻撃の挙動を保つ方法を先に明示する。self_defense と通常戦闘の両方を段階2に含め、戦闘中の脱出、対象消失、クリーパーと盾、停止後の古い callback が新 goal を消さないことを fixture と隔離確認で測る。

**根拠:** [PVP.attack / stop](../mindcraft-eval/runtime/upstream/node_modules/mineflayer-pvp/lib/PVP.js#L60)、[forceStop / update / 爆発防御](../mindcraft-eval/runtime/upstream/node_modules/mineflayer-pvp/lib/PVP.js#L129)、[戦闘](src/agent/library/skills.js#L1247)、[self_defense](src/agent/modes.js#L240)。

### 3. [P1] A* を要求ごとに固定すると変化した世界と動的目標を扱えない

**対象:** PLAN 66〜70、99〜103行。

空の partial で同一探索を継続する決定は正しいが、「1要求につき1インスタンス」は長時間の追従、歩行中の位置変化、目標移動、block/chunk 更新、編集・設置未確認、方針変更や危険復帰と両立しない。現 fork はこれらで探索を破棄し、partial の経路を現在位置から切り詰める。また探索予算切れ後の「最良経路」は目的地まで確定しておらず、そこで編集を許すと、別の遠回りが後で見つかる可能性を残したまま素手で石を掘るという B の原因が再発する。timeout の bestNode が空の場合もある。`noPath` は探索範囲・コスト制限下の枯渇で、上限到達を無条件で `route_not_found` にできない。

**修正案:** 「1探索世代につき1 A*」とし、partial は event loop に制御を返し継続、目標・環境・方針変更、確認された編集、取消や復帰時の無効化と新開始位置を定義する。探索中に歩いた経路との整合と古い非同期結果の破棄も必要。探索予算切れ時に編集を許すかは未確定経路で掘る問題とのトレードオフを明示し、Bを防ぐなら編集せず `search_limit` を返す。編集を認めるなら目的を弱め、距離・時間・資源の判断と検証を明記する。空 partial→継続→成功、目標移動・block/chunk変更、timeout/noPath、取消後の編集なしを段階3に追加する。

**根拠:** [A*のpartial・timeout・noPath](src/vendor/mineflayer-pathfinder/lib/astar.js#L68)、[pathfinderの更新・切詰め](src/vendor/mineflayer-pathfinder/index.js#L427)、[静的経路の結果分類](src/agent/library/skills.js#L3204)、[危険脱出の境界](README.md#hazard-recovery-evidence-and-remaining-boundary)。

### 4. [P1] 深い水で足場を必須にすると水面での生存と矛盾する

**対象:** PLAN 62〜65、75〜76、96行。

`safeEscapeCell` は足元が水なら支持ブロックなしでも true であり、計画の「support あり」と同義ではない。現行 `observedEscape` も水中なら目が空気に出たことを成功とする。外洋で水面に浮いた bot は息を継げても足場がなく、足場必須なら脱出を完了できず長時間探索・編集し、60秒間の脱出開始0回という条件とも整合しない。到着の「浮上入力で保てる」を無条件に広げると、SDK が要求する安全な接地・同じ足元マスで2 tick の契約も弱まる。

**修正案:** 水面の呼吸可能な安定状態と陸上の接地を別条件にし、水面では浮上保持と空気・酸素の観測を使う。移動先到着は現行の接地・2 tick 契約を維持する。浮上を維持しても酸素低下、ふた、酸素未受信、意図的潜水、陸上への復帰を各々確認し、成功後の再侵入を含む実時間の挙動を測る。Nは到着と脱出で別に定め、既存の2 tick を下限とする。

**根拠:** [safeEscapeCell / observedEscape](src/agent/library/skills.js#L4113)、[水中監視](src/agent/library/skills.js#L2979)、[到着の公開契約](src/agent/library/native_sdk.js#L116)、[現行復旧契約](README.md#hazard-recovery-evidence-and-remaining-boundary)。

### 5. [P2] 段階0は既存 smoke spec だけでは実行・計測できない

**対象:** PLAN 85〜89、119〜120、127行。

CaseServer は seed world を生成できるが、smoke は `world_template` が `None` の seed case に対して無条件に `template_fingerprint` を呼び、`None.is_dir()` で server 起動前に失敗する。actor は `bot.modes` を常に off の stub にし Agent を起動しないので水面の mode ループを再現できない。さらに通常移動は `nativeNavigationNoEdits = true` であり、素手の石掘りや経路足場の比較にならない。runner は各 call の終了を待って次 step に進むので、継続 follow 中に他者を動かす・取消するといった並行シナリオも spec だけでは書けない。

actor は所要時間・前後観測・SDK結果・`bot.output` を記録し、確認済み経路掘削は結果の `routeDigging` で得られる場合がある。しかし diagnostics recorder を接続しておらず、`navigation_path_reset` を取得しない。`[navigation-recovery]` は成功ログで、失敗・開始を含む脱出要求回数ではない。0件の観測だけでは呼吸や mode が稼働した証拠にもならない。

**修正案:** 段階0に tools 側の seed fingerprint 対応と、実際の mode/action を動かし、native の本番と同じ編集権限・diagnostics を持つ専用 harness を追加するか、既存 CaseServer と Mineflayer を直接使う専用 harness に統一する。並行操作・停止、呼吸と移動の連続観測、経路編集の確認数、`path_reset` の reason、脱出の開始・成功・失敗を構造化イベントで数える。ケース・seed・初期位置・mode・policy・結果・タイムアウトと欠測を記録し、既存 smoke の通常用途は維持する。

**根拠:** [smoke のcaseとfingerprint](../mindcraft-tools/scripts/isolated_smoke.py#L198)、[fingerprint](../mindcraft-eval/scripts/evaluation_observation.py#L24)、[seed world](../mindcraft-eval/mindcraft_eval/server.py#L220)、[actor](../mindcraft-tools/scripts/isolated_smoke_actor.mjs#L20)、[逐次step](../mindcraft-tools/scripts/isolated_smoke.py#L221)、[reset記録](src/agent/library/skills.js#L3392)、[脱出成功ログ](src/agent/library/skills.js#L4249)。

### 6. [P2] 進捗を一つの時計へ集めるだけでは B を解消できない

**対象:** PLAN 44〜48、71〜75、90〜91、118行。

think timeout は探索予算、3500ms は pathfinder のノード停滞、180秒と32区間は全体予算、戦闘15秒はダメージや接近、方角の失敗は探索の結果処理であり、同じ時計ではない。現在も確認待ちの編集中は停滞時計を止め、同じマスの編集反復は進捗扱いせず、危険再侵入を別に数える。全イベントで単一時計をリセットすると、目標に近づかない往復、攻撃できない接近、繰り返す脱出や同一セル編集が互いの停滞を隠す。正常な追従範囲内の待機に全体タイムアウトを課しても契約違反になる。

**修正案:** 共通のイベント記録と、目的別の独立した期限・進捗判定を分ける。track は追従中に全体期限を持たず、範囲内待機は正常、対象消失・取消と追跡中の失敗を明示する。戦闘・退避は現行の終了条件と有限予算を維持する。探索計算時間、停止中、確認待ちと再開時の予算を定義し、往復・同じマス編集・脱出再侵入・探索中の空 partial・長い正常掘削を個別に検証する。段階1は既存意味を変えない観測の整理として扱い、基準値だけでなく既存 fixture の振る舞いを要求する。

**根拠:** [静的移動の予算と再侵入](src/agent/library/skills.js#L3156)、[確認待ちと停滞](src/agent/library/skills.js#L3491)、[追従](src/agent/library/skills.js#L4680)、[退避の契約](src/agent/library/native_sdk.js#L139)、[探索の結果](tests/run-tests.cjs#L379)。

### 7. [P2] 各段の合格条件では公開契約と回帰を測り切れない

**対象:** PLAN 78〜105行。

到着数の合計が同じでも別のケースが失敗し、平均時間が同じでも長時間停止が隠れる。「誤差」「悪化しない」「fixture が通る」「ベンチで決めた上限」は判定方法が未定。段階2の追従 fixture は正常待機に全体期限がないことや介入失敗時の結果を測らず、段階3には保護区画・足場未確認・探索結果コードの受入条件がない。段階4の件数だけでは一瞬の誤成功も、呼吸可能な水面で進まないことも通る。既存 suite の列挙は有用だが、新設計の条件を証明するとは限らない。

**修正案:** 各ケース単位で期待する結果・原因コード・実際の到着状態と編集を指定し、前後同一 seed・初期状態・試行回数・実行並列数で比較する。時間は上限と外れ値、欠測・timeout を事前に定める。追従、保護区画の通常・危険脱出、探索完了と予算切れ、未確認足場からの再探索・取消、到着の連続 tick、legacy boolean と native 構造化結果を明示する。実挙動の修正では各段の同じ操作の修正前後を隔離 server で比べる。QA は push 済み commit が前提なので、各段は offline/隔離確認→commit/push→同条件 QA→結果を確認して apply の順にする。段階0自体は baseline 作成であり、前後比較と bot-only apply を一律に課さない。

**根拠:** [追従・到着の契約](src/agent/library/native_sdk.js#L116)、[保護区画](src/agent/library/native_sdk.js#L206)、[未確認足場](README.md#L597)、[QAの前提と比較](../mindcraft-qa/README.md#L11)、[必須の隔離比較](AGENTS.md#完了条件)。

### 8. [P2] 現状と前回指摘の解決状況を正確に分ける必要がある

**対象:** PLAN 38〜52、65、125〜126行。

`watchDynamicNavigation` は直接の所有者というより `navigate` 内の helper で、静的な外側の checkpoint 探索は `positionRoute` の場合に限る。到着は中心±0.175だけではなく、native 座標移動で読み込み・接地・安全を2 tick確認する。危険脱出の水面判定も目が空気なら成功、乾いた場所では安全支持面への接地が必要。pathfinder は既に `waitForFullPath` と継続探索を持ち、経路検証・未確認セル除外・policy のサーバー確認も存在する。既存機構を使う設計と全面的な新コントローラの比較がまだない。

前回の5点は、継続追従と保護区画を制約へ明記し、空 partial の継続と `searchRadius` のコスト上限も明記した点で方向は修正済み。ただし追従と探索世代・完了条件は上記のとおり不足する。未確認足場は現在すでに履歴と未解決セルを分けて再探索する実装があり、前回の「外側が履歴だけで必ず失敗」という指摘を現 HEAD にそのまま当てはめられない。一方、新設計への移行時にはその契約を保持する必要がある。

**修正案:** 現状記述を上記の範囲に直し、前回指摘の状態を「明記済み／実装済みだが移行時の検証が必要」と整理する。先に既存 `navigate`・`getPathFromTo`・fork の実行器と policy を使い、partial 編集のゲートと mode/action 境界だけを整理する案を、提案された新 module と比較する。新 module の数ではなく、同じ公開契約・失敗分類・取消を実現する責務の数で選ぶ。

**根拠:** [navigate](src/agent/library/skills.js#L3134)、[checkpoint](src/agent/library/skills.js#L3204)、[到着契約](src/agent/library/native_sdk.js#L116)、[A* generator](src/vendor/mineflayer-pathfinder/index.js#L86)、[未確認セルと観測](src/agent/library/navigation_policy.js#L270)、[再探索](src/agent/library/skills.js#L3268)、[water判定](src/agent/library/skills.js#L4113)。

## 確認した範囲と限界

- 指定のPLAN、前回レビュー、repoと親の指示、READMEの移動・危険復旧、SDK遅延文書、skills・navigation policy・modes・action manager、pathfinder fork、PVP、関連fixture、isolated smoke と CaseServer、QA の比較手順を静的に照合した。
- 前回の未確認足場は現 HEAD の実装を確認した。前回レビューの実験は今回再実行していない。移動修正の件数、compare6 の元ログ、各 QA case の実測は再集計していない。
- Node実験、offline suite、隔離 server、QA、手動play は実行していない。seed の fingerprint 失敗や計測不能はコードからの判断であり、実行結果ではない。PLANとコードは変更していない。
