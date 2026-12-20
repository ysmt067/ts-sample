# cloud-tasks

Google Cloud Tasks と TypeScript で、**失敗時のリトライ**を中心に、HTTP タスクの扱い方を確かめる技術検証です。
ユーザー登録（[`../shared/user-domain`](../shared/user-domain)）の後に、2つのキューへタスクを積みます。

```
registerUser ──enqueue──▶ [queue: welcome-mail]  すぐ実行。外部メール API に合わせてレート制限し、失敗したら再試行する
             └─enqueue──▶ [queue: reminder]      24時間後に実行。プロフィールを入力したらタスクを削除して取り消す
          どちらも HTTP ターゲット → Hono のハンドラー（Cloud Run 向け）
```

> 実装は段階的に進めています。今はエミュレーターの検証、再試行の判断（`src/retry/`）、キューの作成・タスクの投入・HTTP アプリ（`src/app.ts`）、エミュレーターでの結合テスト（`src/emulator.test.ts`）まで終わっています。

## Pub/Sub（[`../pubsub`](../pubsub)）との違い

| 観点 | Pub/Sub | Cloud Tasks |
|---|---|---|
| 宛先 | 購読側が決める（1対多） | タスクごとに投入側が決める（1対1） |
| 実行時刻 | すぐ | `scheduleTime` で遅らせられる |
| 流量制御 | ほぼなし | キュー単位でレート・同時実行数を絞れる |
| 重複排除 | 受信側で行う | タスク名で投入時に重複を防げる |
| 取り消し | できない | タスクを削除すれば実行されない |
| Dead Letter | あり | なし（最後の失敗は自分で扱う） |

## エミュレーター

Google は Cloud Tasks の公式エミュレーターを出していないため、コミュニティ製の [aertje/cloud-tasks-emulator](https://github.com/aertje/cloud-tasks-emulator)（v1.2.0）を使います。

```bash
# リポジトリのルートでエミュレーターを起動
docker compose up -d cloud-tasks-emulator

cd packages/cloud-tasks
export CLOUD_TASKS_EMULATOR_HOST=localhost:8123

# エミュレーターがどこまで本物と同じように動くかを確かめる（20秒ほどかかる）
PROBE_TARGET_HOST=host.docker.internal pnpm probe:emulator
```

`@google-cloud/tasks` は Pub/Sub のクライアントと違い、エミュレーター用の環境変数を自動では読みません。
そのため `src/client.ts` で、`CLOUD_TASKS_EMULATOR_HOST` があれば TLS なしの gRPC で接続するように切り替えています。

### エミュレーターでわかったこと

[`src/cli/probe-emulator.ts`](src/cli/probe-emulator.ts) で確かめた結果です（エミュレーターの v1.2.0 をソースからビルドして実行）。
「本物」の列は、`@google-cloud/tasks` に同梱されている proto 定義のコメント（API リファレンスの元になっている文章）に基づいています。本物の GCP ではまだ確かめていません。

| 観点 | エミュレーター | 本物（proto のコメント） | このサンプルでの扱い |
|---|---|---|---|
| 最大試行回数（`maxAttempts`） | ✅ 指定した回数で止まる | 最初の試行を含む回数。`-1` は無制限 | 結合テストで確かめる |
| バックオフ（`minBackoff` / `maxBackoff` / `maxDoublings`） | ⚠️ 1s, 2s, 4s, 4s…（倍にする回数を使い切ると、そこで一定になる） | 1s, 2s, 4s, 8s, 10s…（倍にした後は線形に伸び、`maxBackoff` で頭打ち） | 待ち時間は単体テスト（計算する関数）で確かめ、結合テストでは回数だけを見る |
| 再試行の期限（`maxRetryDuration`） | ❌ 無視される（`maxAttempts` だけで止まる） | `maxAttempts` と `maxRetryDuration` の**両方**を満たすまで再試行する。回数を使い切っても、期限までは続く | 単体テストと本物の GCP の手順で扱う |
| 上限に達した後のタスク | ⚠️ 残り続ける（`getTask` で取れる） | 削除される | 最後の失敗はハンドラーで記録する（タスクの残りには頼らない） |
| `X-CloudTasks-TaskRetryCount` | ✅ 0, 1, 2… | （proto には記載なし） | 最後の試行の判断に使う |
| `X-CloudTasks-TaskExecutionCount` | 0, 1, 2…（5xx の応答も数える） | （proto には記載なし） | 判断には使わない（ログに残すだけ） |
| `X-CloudTasks-TaskPreviousResponse` / `TaskRetryReason` | ❌ 付かない | （proto には記載なし） | あれば使う（必須にしない） |
| 応答しないハンドラー（`dispatchDeadline`） | ✅ タイムアウトすると再試行される。1秒のような短い値も受け付ける | HTTP タスクでは 15秒〜30分（既定は10分） | 本物の範囲の値を使う |
| レート制限（`maxDispatchesPerSecond`） | ⚠️ 最初の100件は一気に配信され、その後は指定どおりの間隔になる（バースト枠が100に固定） | バースト枠（`maxBurstSize`）はレートから自動で決まる（読み取り専用） | 結合テストでは確かめない |
| 遅延実行（`scheduleTime`） | ✅ 指定した時刻に配信される | 同じ | 結合テストで確かめる |
| 同じ名前のタスク | ✅ `ALREADY_EXISTS` で弾かれる | 同じ | 二重投入の防止に使う |
| タスクの削除 | ✅ 削除したタスクは配信されない | 同じ | 取り消しに使う |
| 削除・実行済みの名前の再利用 | ⚠️ エミュレーターを再起動するまで使えない | 最大24時間は使えない | テストではキュー名に実行ごとの接頭辞を付ける |

まとめると、**回数・ヘッダー（RetryCount）・遅延・名前・削除はエミュレーターで確かめられ、待ち時間と期限は確かめられません**。
そこで、再試行のタイミングは設定から計算する関数を用意して単体テストで固定し、実際のタイミングは本物の GCP の手順で確かめる方針にします。

ほかに、proto のコメントからわかったこと:

- **名前付きタスクは、ハッシュ化した ID が推奨されています**。連番や時刻のように順に並ぶ ID は、レイテンシーとエラー率を上げます。
- 再試行の設定はキュー単位のほか、**タスク単位でも上書きできます**（`Task.retryConfig`）。このサンプルではキュー単位だけを使います。
