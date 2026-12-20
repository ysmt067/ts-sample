# cloud-tasks

Google Cloud Tasks と TypeScript で、**失敗時のリトライ**を中心に、HTTP タスクの扱い方を確かめる技術検証です。
ユーザー登録（[`../shared/user-domain`](../shared/user-domain)）の後に、2つのキューへタスクを積みます。

```
POST /users ──▶ registerUser ──enqueue──▶ [queue: welcome-mail]  ──▶ POST /tasks/welcome-mail
                                │         すぐ実行。レート制限し、失敗したら間隔を空けて再試行する
                                └─schedule─▶ [queue: reminder]   ──▶ POST /tasks/profile-reminder
                                          24時間後に実行（ユーザーごとの名前付きタスク）
POST /users/:id/profile ──▶ プロフィールを入力済みにする ──delete──▶ reminder のタスクを取り消す
```

GCP のプロジェクトがなくても、コミュニティ製のエミュレーターで動かせます。本物の GCP で動かす手順は[後半](#本物の-gcp-で動かす)にあります。

## Pub/Sub（[`../pubsub`](../pubsub)）との違い

| 観点 | Pub/Sub | Cloud Tasks |
|---|---|---|
| 宛先 | 購読側が決める（1対多） | タスクごとに投入側が決める（1対1） |
| 実行時刻 | すぐ | `scheduleTime` で遅らせられる |
| 流量制御 | ほぼなし | キュー単位でレート・同時実行数を絞れる |
| 重複排除 | 受信側で行う | タスク名で投入時に重複を防げる |
| 取り消し | できない | タスクを削除すれば実行されない |
| Dead Letter | あり | なし（最後の失敗は自分で扱う） |

## 検証していること

| 観点 | このサンプルでの扱い | テスト |
|---|---|---|
| 型安全なペイロード | zod スキーマ（`payloads.ts`）で、積むときに作り、受けたときに検証する | 単体 |
| Cloud Tasks のヘッダー | `X-CloudTasks-*` を zod で検証する（`task-headers.ts`）。2回目以降だけ付くヘッダーは任意 | 単体 |
| 失敗の分類 | 一時的（503・429・408・ネットワークエラーなど）→ 503 を返して再試行させる。恒久的（400 など）→ 200 を返して捨て、記録する | 単体 / エミュレーター |
| 再試行のタイミング | `RetryConfig` から待ち時間を計算する関数（`retry/retry-policy.ts`）で、予定をテストに固定する | 単体 |
| 最後の試行での失敗 | `X-CloudTasks-TaskRetryCount` で最後の試行と判断したら記録する（Dead Letter の代わり） | 単体 / エミュレーター |
| 少なくとも1回の実行 | キューとタスクの名前を、メール送信 API の冪等キーにする | 単体 |
| レート制限 | welcome-mail キューを 5件/秒・同時に10件までに絞る | （エミュレーターでは確かめられない） |
| 遅延実行と取り消し | `scheduleTime` で24時間後に実行し、プロフィールを入力したらタスクを削除する。取り消しが間に合わなくても、実行時に状態を確かめ直す | 単体 / エミュレーター |
| 二重投入の防止 | ユーザーごとの名前付きタスク（ハッシュ化した ID）。2回目は `ALREADY_EXISTS` | 単体 / エミュレーター |

## 構成

```
src/
├── config.ts                  # 環境変数
├── client.ts                  # Cloud Tasks のクライアント（エミュレーター / 本物を切り替える）
├── payloads.ts                # タスクの本文のスキーマ（zod）と、作成・検証
├── task-headers.ts            # X-CloudTasks-* ヘッダーの検証
├── retry/
│   ├── retry-policy.ts        # 再試行の待ち時間・予定の計算、最後の試行の判断
│   └── decide.ts              # 失敗の分類と、Cloud Tasks に返す応答の決定
├── queues.ts                  # キューの定義（再試行・レート制限）と作成
├── task-queue.ts              # タスクの投入と取り消し（名前付きタスク・遅延実行）
├── process-task.ts            # 受けたタスクの処理（検証 → ハンドラー → 応答 → 記録）
├── handlers/
│   ├── welcome-mail.ts        # ウェルカムメール（冪等キー付きで送る）
│   └── profile-reminder.ts    # リマインダー（実行時に状態を確かめ直す）
├── services.ts                # メール送信 API・プロフィール・失敗の記録（インターフェースとフェイク）
├── app.ts                     # HTTP アプリ（Hono）。ユーザー向けの API と Cloud Tasks の受け口
├── cli/
│   ├── setup-queues.ts        # キューを作る
│   ├── server.ts              # HTTP サーバーを起動する
│   └── probe-emulator.ts      # エミュレーターがどこまで本物と同じように動くかを確かめる
├── schemas.test.ts / retry/*.test.ts / app.test.ts   # 単体テスト（エミュレーター不要）
└── emulator.test.ts           # 結合テスト（エミュレーターが必要）
```

## 手元で動かす（エミュレーター）

Google は Cloud Tasks の公式エミュレーターを出していないため、コミュニティ製の [aertje/cloud-tasks-emulator](https://github.com/aertje/cloud-tasks-emulator)（v1.2.0）を使います。

```bash
# リポジトリのルートでエミュレーターを起動
docker compose up -d cloud-tasks-emulator

cd packages/cloud-tasks
export CLOUD_TASKS_EMULATOR_HOST=localhost:8123

pnpm setup:queues   # キューを作る

# 別のターミナルで: HTTP サーバー（:8080）を起動する
# - タスクの宛先は、コンテナから見たホスト上のサーバー
# - リマインダーは30秒後に実行し、メール送信 API は最初の2回だけ 503 で失敗させる
CLOUD_TASKS_EMULATOR_HOST=localhost:8123 \
TASK_TARGET_BASE_URL=http://host.docker.internal:8080 \
REMINDER_DELAY_SECONDS=30 MAIL_FAIL_FIRST=2 pnpm start

# ユーザーを登録する（ウェルカムメールとリマインダーのタスクが積まれる）
curl -X POST localhost:8080/users -H 'content-type: application/json' \
  -d '{"email":"alice@example.com","name":"Alice"}'
# 恒久的な失敗を起こす（invalid.example 宛ては、メール送信 API が 400 を返す）
curl -X POST localhost:8080/users -H 'content-type: application/json' \
  -d '{"email":"carol@invalid.example","name":"Carol"}'
# プロフィールを入力する（リマインダーが取り消される）
curl -X POST localhost:8080/users/user-1/profile

curl localhost:8080/sent-mails     # 送ったメール（30秒ほどで、再試行の末にウェルカムメールが届く）
curl localhost:8080/failed-tasks   # 捨てた・諦めたタスクの記録
```

エミュレーターがどこまで本物と同じように動くかは、`pnpm probe:emulator` で確かめられます（結果は[下](#エミュレーターでわかったこと)にまとめています）。

```bash
PROBE_TARGET_HOST=host.docker.internal pnpm probe:emulator
```

テスト:

```bash
pnpm test   # 単体テスト。CLOUD_TASKS_EMULATOR_HOST があれば結合テストも実行する
# エミュレーターを docker compose で動かしている場合は、タスクの宛先をホストに向ける
CLOUD_TASKS_TARGET_HOST=host.docker.internal pnpm test
```

CI（`.github/workflows/ci.yml`）では、エミュレーターをホストネットワークで起動して結合テストまで実行しています。

`@google-cloud/tasks` は Pub/Sub のクライアントと違い、エミュレーター用の環境変数を自動では読みません。
そのため `src/client.ts` で、`CLOUD_TASKS_EMULATOR_HOST` があれば TLS なしの gRPC で接続するように切り替えています。

## 失敗時のリトライの設計

### 応答の決め方

Cloud Tasks は、ハンドラーが 2xx 以外を返すか、`dispatchDeadline` 内に応答しないと失敗とみなし、キューの設定に従って再試行します。
ハンドラーは失敗を分類して、返すステータスコードを決めます（`retry/decide.ts`）。

| 結果 | 例 | 応答 | 記録 |
|---|---|---|---|
| 成功 | | 200 | なし |
| 一時的な失敗 | メール送信 API の 503・429・408、ネットワークエラー、分類できないエラー | 503（再試行させる） | なし |
| 最後の試行での一時的な失敗 | 上が `maxAttempts` 回続いた | 503 | `gave-up` |
| 恒久的な失敗 | メール送信 API の 400 など、`PermanentError` | 200（再試行させない） | `dropped` |
| 本文が不正 | JSON でない、スキーマに合わない | 200（再試行させない） | `dropped` |
| Cloud Tasks のヘッダーがない | Cloud Tasks 以外からのリクエスト | 400 | なし |

- 分類できないエラーは一時的として扱います。再試行で済むものを捨ててしまうより、無駄な再試行のほうが害が小さいためです。
- 最後の試行での失敗にも 2xx ではなく 503 を返します。Cloud Tasks 側でも失敗したタスクとして見えるようにするためと、判断が外れていて再試行が残っていた場合に、その再試行を潰さないためです。

### 再試行の予定

`welcome-mail` キューの設定（`queues.ts`）では、次のように再試行されます（`retrySchedule` の結果で、単体テストで固定しています）。

| 設定 | 値 |
|---|---|
| `maxAttempts` | 5（最初の試行を含む） |
| `minBackoff` / `maxBackoff` | 10秒 / 300秒 |
| `maxDoublings` | 3 |
| `maxRetryDuration` | 0（無制限。回数だけで止める） |

| 試行 | 前の試行からの待ち時間 | 最初の試行からの経過 | `X-CloudTasks-TaskRetryCount` |
|---|---|---|---|
| 1 | | 0秒 | 0 |
| 2 | 10秒 | 10秒 | 1 |
| 3 | 20秒 | 30秒 | 2 |
| 4 | 40秒 | 70秒 | 3 |
| 5（最後） | 80秒 | 150秒 | 4 |

### 最後の試行の判断と `maxRetryDuration`

Cloud Tasks は、`maxAttempts` と `maxRetryDuration` の**両方**を満たしたときに再試行をやめます。回数を使い切っても、期限までは再試行が続きます。

期限を判断するには最初の試行の時刻が必要ですが、Cloud Tasks はそれをヘッダーで渡しません（`X-CloudTasks-TaskETA` は「この」試行の予定時刻です）。
そのため `judgeFinality` は、期限が設定されていると `unknown` を返すことがあり、そのときは再試行が残っているものとして扱います。
このサンプルでは、ハンドラーで最後の試行を確実に判断できるように、`maxRetryDuration` を 0（無制限）にしています。

## エミュレーターでわかったこと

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

## 本物の GCP で動かす

コードはそのままで動きます。`CLOUD_TASKS_EMULATOR_HOST` を外すと、クライアントライブラリが Application Default Credentials（ADC）で本物の Cloud Tasks に接続します。

### 1. プロジェクトと API

```bash
export PROJECT_ID=your-project-id
export REGION=asia-northeast1
gcloud config set project $PROJECT_ID
gcloud services enable cloudtasks.googleapis.com run.googleapis.com
```

- 課金アカウントの紐付けが必要です。Cloud Tasks には毎月の無料枠があり、この検証の規模なら費用はほぼかかりません（最新の料金は公式の料金ページで確認してください）。
- 検証が終わったら、キューと Cloud Run サービスを削除してください。

### 2. 認証と権限

| 実行する場所 | 認証方法 |
|---|---|
| 手元 | `gcloud auth application-default login`（自分のアカウントで ADC を作る） |
| Cloud Run | サービスに割り当てたサービスアカウント（キーファイル不要） |

必要なロールの目安:

| 用途 | ロール |
|---|---|
| キューを作る（`setup:queues`） | `roles/cloudtasks.queueAdmin` |
| タスクを積む（`POST /users`） | `roles/cloudtasks.enqueuer` |
| タスクを削除して取り消す（`POST /users/:id/profile`） | `roles/cloudtasks.taskDeleter` |
| OIDC トークン付きのタスクを積む | 上記に加えて、トークン用のサービスアカウントに対する `roles/iam.serviceAccountUser` |
| タスクを受ける（Cloud Run の呼び出し） | トークン用のサービスアカウントに、Cloud Run サービスの `roles/run.invoker` |

### 3. キューを作る

```bash
cd packages/cloud-tasks
unset CLOUD_TASKS_EMULATOR_HOST
export CLOUD_TASKS_PROJECT_ID=$PROJECT_ID CLOUD_TASKS_LOCATION=$REGION
pnpm setup:queues

gcloud tasks queues describe welcome-mail --location=$REGION   # 再試行とレート制限の設定を確かめる
```

既にあるキューの設定は変えません。設定を変えたいときは `gcloud tasks queues update` で更新します。

### 4. Cloud Run にデプロイしてタスクを受ける

タスクの宛先は、Cloud Tasks から届く URL である必要があります（`localhost` には届きません）。
`src/cli/server.ts` は Cloud Run にそのままデプロイできる形です（`PORT` 環境変数で待ち受けます）。デプロイ用の Dockerfile はまだ用意していません。

Cloud Tasks 以外からの呼び出しを防ぐため、Cloud Run 側で認証を必須にし、タスクに OIDC トークンを付けさせます。

```bash
gcloud iam service-accounts create cloud-tasks-invoker
INVOKER=cloud-tasks-invoker@${PROJECT_ID}.iam.gserviceaccount.com

# Cloud Run は --no-allow-unauthenticated --max-instances=1 でデプロイし、次の環境変数を渡す
# （状態をメモリーに持つので、インスタンスを1つにする）
#   CLOUD_TASKS_PROJECT_ID=$PROJECT_ID CLOUD_TASKS_LOCATION=$REGION
#   TASK_TARGET_BASE_URL=https://<SERVICE_URL> TASK_OIDC_SERVICE_ACCOUNT=$INVOKER
#   MAIL_FAIL_FIRST=4 REMINDER_DELAY_SECONDS=300

# トークン用のサービスアカウントに Cloud Run の呼び出しを許可する
gcloud run services add-iam-policy-binding <SERVICE> --region=$REGION \
  --member=serviceAccount:$INVOKER --role=roles/run.invoker

# Cloud Run のサービスアカウントが、トークン用のサービスアカウントとしてトークンを発行させられるようにする
gcloud iam service-accounts add-iam-policy-binding $INVOKER \
  --member=serviceAccount:<CLOUD_RUN_SERVICE_ACCOUNT> --role=roles/iam.serviceAccountUser
```

- トークンの検証は Cloud Run が行うので、アプリのコードでの検証は不要です。
- 本番では、ユーザー向けの API（認証なしで公開したい）と `/tasks/*`（Cloud Tasks からだけ呼ばせたい）を別のサービスに分けると、認証の設定を分けられます。このサンプルでは1つのアプリにまとめているので、まとめて認証必須にしています。

### 5. 実際の再試行のタイミングを確かめる

エミュレーターでは待ち時間の並びと `maxRetryDuration` が再現されないので、本物で確かめます。

```bash
curl -X POST https://<SERVICE_URL>/users -H "Authorization: Bearer $(gcloud auth print-identity-token)" \
  -H 'content-type: application/json' -d '{"email":"alice@example.com","name":"Alice"}'
```

`MAIL_FAIL_FIRST=4` にしているので、ウェルカムメールは5回目（最後）の試行で成功します。
Cloud Run のログで各試行の時刻と `retryCount` を確かめ、[再試行の予定](#再試行の予定)の表（10秒, 20秒, 40秒, 80秒）と見比べます。
リマインダー（5分後）も同じく失敗し続け、`maxAttempts`（3回）を使い切って `GET /failed-tasks` に `gave-up` として記録されます。
ウェルカムメールも `MAIL_FAIL_FIRST=5` にすると、最後の試行でも失敗して `GET /failed-tasks` に `gave-up` として記録されることも確かめられます。

## 設計メモ（本番に向けて）

- **投入の取りこぼし**: `POST /users` は、登録（DB への保存）とタスクの投入が1つのトランザクションになりません。保存後・投入前に落ちるとタスクが失われるため、本番では Outbox パターン（DB に保存したイベントを別プロセスが投入する）などで補います。
- **失敗の記録**: `InMemoryFailedTaskStore` はプロセス内だけの記録です。本番では DB や Cloud Logging（ログベースのアラート）に残し、本文からやり直せるようにします。
- **最後の試行の判断**: ハンドラーは `X-CloudTasks-TaskRetryCount` と `maxAttempts` を比べて判断します。キューの設定とアプリの設定（`queues.ts`）がずれると判断も外れるため、キューの設定はアプリのコードから作り、`gcloud` で直接変えないようにします。タスク単位で再試行の設定を上書きする（`Task.retryConfig`）場合も、同じ設定をハンドラーに渡す必要があります。
- **冪等性**: 再試行では、送信には成功したのに応答を返せず失敗に見える、ということが起きます。メール送信 API にはキューとタスクの名前を冪等キーとして渡し、何度実行されても1通にしています。冪等キーを受け付けない外部 API では、処理済みの記録（[`../pubsub`](../pubsub) の `ProcessedEventStore` のようなもの）が必要です。
- **名前付きタスク**: 削除・実行済みのタスクの名前は、最大24時間は再利用できません。「取り消した後にもう一度積み直す」使い方をするなら、名前に世代（例: 何回目の登録か）を含めます。また、名前は順に並ぶ値ではなく、ハッシュにします（レイテンシーとエラー率を上げないため）。
- **取り消しの競合**: タスクの削除は、配信が始まった後では間に合いません。そのため、先に状態を保存してからタスクを削除し、ハンドラーでは実行時に状態を確かめ直しています。
- **レート制限と外部 API**: 外部 API が 429 を返すときは、一時的な失敗として 503 を返し、再試行に任せています。外部 API の上限が分かっているなら、キューの `maxDispatchesPerSecond` をそれより低くしておくのが先です。
