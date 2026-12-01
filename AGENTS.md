# MindCraft autonomy — Codex Project Instructions

## 所有と入口

- `hashtagakiaki/mindcraft` の `autonomy` branchが開発source。`origin` のみpushし、upstream `mindcraft-bots/mindcraft` はread-only。
- upstream stable base `b36eaf7e61b3f6bd031fdb531812b2e3c42b6c73`、履歴、`LICENSE` を保つ。`develop`へ切替・依存更新・upstream checkoutのコピーをしない。
- 開発者向け入口はこのrepoの [`README.md`](README.md)。bot共通指示の正本は [`src/process/codex/AGENTS.md`](src/process/codex/AGENTS.md) で、開発用root `AGENTS.md` はbot専用Codex cwdへコピーしない。
- bot用AGENTSには行動方針・遅延文書の読み方・共通の実行境界を記す。個別SDKの引数・動作・戻り値・固定経路方針は `src/agent/library/native_sdk.js` の遅延文書を正本とし、bot用AGENTSへ追加・重複記載しない。実行時のSDK一覧は自動生成したメソッド名だけにする。
- native botはCodex標準Web検索を `web_search="disabled"` で止め、ゲーム仕様はSDKの `wiki` namespace（`src/agent/library/wiki.js`）で読む。記事はserver versionの次のMojang版公開日時より前の版に固定する。作業の基本仕様を読む方針はbot用AGENTSが正本。Wiki取得をゲーム外のシェル・ファイル・MCP操作の許可へ広げない。
- native SDKは名前付きobject 1つを受け、actionは判断箇所で作った原因・数量を `{ok,status,code,reason,...}` で返す。要求量に満たない結果を成功にせず、未確認量は `null` にする。別名・型推測・ログ解析・別対象への自動代替を追加せず、内部・legacy呼び出しのboolean契約は保つ。

## ゲーム内の失敗と復旧

- Minecraft内の失敗は容易に復旧できるため、損失予防の安全性より目的達成・試行速度・実装の単純さを優先する。復旧するより高くつく行動制限・事前確認・保全機構をSDKやbot指示へ追加しない。判断の正本は親の [ゲーム内の失敗と復旧の判断](../AGENTS.md#ゲーム内の失敗と復旧の判断)。
- 危険脱出では必要な設置・破壊・資源消費・一時的な設備損傷を許容する。浅瀬専用条件や通常移動の地形保全方針をそのまま復旧の制約にせず、脱出を優先して後から修復する。これは設計・判断原則であり、現在のSDKの対応範囲や探索上限を変更済みとは扱わない。
- 認証情報、ホスト、保存データの境界と明示的な個別指示は維持する。確認は実際の成功・失敗を判別して次の行動を選ぶために行い、ゲーム内の損傷予防だけを目的に重複させない。

## よく使う確認

Node 20と既存read-only dependenciesを使う。pathfinderだけはこのrepoの `src/vendor/mineflayer-pathfinder/` のforkを使い、修正はそこで行う（変更点はREADME）。ほかの依存の不具合は `node_modules` を変えず、`src/utils/` の補正module（`minecraft_protocol_overrides.js`、`physics_collision.js`）で読み込み時に補正する。diagnostics quota lockはNode helperがLinux util-linux `flock` commandを呼び出す。install/ciやpackage postinstallは禁止。共有quota lock inodeは使用中にunlinkしない。

| 目的 | コマンド |
|---|---|
| 必須offline regression suite | `/home/akito/.cache/mindcraft-play/node-npm-cache/_npx/337e068089ca04e3/node_modules/node-linux-x64/bin/node tests/run-tests.cjs` |
| Diagnostics/ring/capture/navigation fixtures | 同じNodeで `tests/diagnostics_store.test.cjs`, `tests/reach_position.test.cjs`, `tests/codex_session.test.cjs` |
| Shared CLI fast fixtures | `/home/akito/workspace/project/test-manager/bin/codex-test run --scope fast --project mindcraft` |
| 関連fixtureを単独実行 | 同じNodeで `tests/<fixture>.test.cjs` |
| Syntax | 同じNodeで `--check main.js` |
| 差分 | `git diff --check`、`git status --short` |

Runnerはdisposable fixtureを使いMinecraft serverを起動しない。fixtureの依存解決はrepo内 `node_modules` を優先し、`../mindcraft-eval/runtime/upstream/node_modules` をread-only fallbackにする。`npm test` は未設定。suiteの構成と動作契約はREADMEの[検証範囲](README.md#action-cancellation-and-reconnect-behavior)を参照。

## パスと保護境界

- sourceはこのrepo。`../mindcraft-eval/` はbenchmarkとread-only第三者入力、`../mindcraft-tools/` はplay運用code/tests、`../play/` は稼働設定・保存dataのowner。
- OAuth credentials、keys、`.env` は読取・コピーしない。`mindcraft-eval/runtime/upstream/codex-oauth.json` も開かない。既存profiles、bot logs/conversations/memory、worlds、server jars、runtime modules、生成resultsは必要ならread-onlyで調査できるが、Gitへ追加・stageしない。
- `runtime/upstream/` のdependency/jar/EULAとuser world template/saveはread-only。fixture/live smokeでtemplateを生成・変更しない。
- 通常確認では稼働play server `40973`、UI `8098`、tmux、4 bots、Ollamaを操作せず、play起動scriptをtestで実行しない。isolated Minecraft確認はCaseServerのloopback `25569`〜`25572`のみ。`25566`は禁止。production/system serviceも変更しない。
- PlaceStore scopeはroot `settings.js` の `place_state_dir` と `place_world_id` に限る。絶対pathとUUIDを両方設定するか両方null。Protected MindServerのsessionはprivate 0700 dir/0600 file、tokenを保存・複製せず、crash後のfileは再利用しない。PlaceStore lockはwriter不在を確認せず削除しない。
- sourceの公開・再検証に必要な詳細（SDK、navigation、placement、session、Goals等）はREADMEの該当節とリンク先docsを参照し、ここでは重複させない。
- ドア・ゲート操作は `tests/interaction_confirmation.test.cjs`、native引数は `tests/native_sdk.test.cjs`、チェスト接近失敗の原因保持は `tests/targeted_sdk.test.cjs` で確認する。危険状態の脱出は通常navigationのno-edit方針より生存を優先し、設置/破壊は既存のserver-confirmation境界を通す。有限な局所探索の`search_limit`と探索完了後の`route_not_found`を区別し、移動失敗理由を呼び出し元で失わない。探索上限と着地条件は[READMEの危険復旧契約](README.md#hazard-recovery-evidence-and-remaining-boundary)を参照する。

## 完了条件

- 該当する既存fixtureと必須offline suiteを実行し、full diffとsecret/runtime dataの不在を確認する。
- Botの実挙動の不具合修正は、offline fixtureだけで済ませず隔離serverで再現と修正後を確認する。`../mindcraft-eval/` の `CaseServer`（loopback 25569〜25572、稼働play serverは使わない）とMineflayer clientで、修正前後の同じ操作を比べる。イベント順や遅延など実serverで変わる条件は、その順序を再現して両方確認する。使い捨てharnessはscratchに置き、repoへ追加しない。
- task差分だけをstageし、`autonomy`からown `origin`へcommit/pushする。upstreamへpushしない。
- evalのsource manifestはpush済みfull SHAだけをpinし、eval側でread-only dependenciesを使って再検証する。手動play pinは別管理。通常の機能追加だけでは自動反映しない。ただし親 `minecraft-autonomy/AGENTS.md` の継続指示が有効な横断作業では、そこに定めた検証後bot-only applyを行い、個別承認条件は適用しない。
- bot指示snapshot、SDK一覧、tool境界、Codex home/session保存、action cancellation、Goalsの契約はbot instruction正本とREADMEに従う。変更時は関連する既存fixtureと隔離確認を更新する。
