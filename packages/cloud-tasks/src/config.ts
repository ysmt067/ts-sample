/**
 * 環境変数から読み込む設定
 *
 * - CLOUD_TASKS_EMULATOR_HOST: 設定されているとエミュレーターに接続する（例: localhost:8123）。
 *   Pub/Sub と違い、@google-cloud/tasks はこの変数を自動では読まないので、createCloudTasksClient で切り替える
 * - CLOUD_TASKS_PROJECT_ID: プロジェクト ID（エミュレーターでは任意の文字列でよい）
 * - CLOUD_TASKS_LOCATION: キューを置くリージョン（エミュレーターでは任意の文字列でよい）
 * - QUEUE_PREFIX: キュー名の接頭辞（同じプロジェクトで複数の環境を分けたいとき）
 * - TASK_TARGET_BASE_URL: Cloud Tasks から見たハンドラーのベース URL。
 *   エミュレーターを docker compose で動かしている場合は http://host.docker.internal:8080
 * - TASK_OIDC_SERVICE_ACCOUNT: タスクに OIDC トークンを付けるサービスアカウント（本物の GCP で Cloud Run の認証を通すため）
 * - REMINDER_DELAY_SECONDS: リマインダーを実行するまでの秒数（既定は24時間。手元で試すときは短くする）
 * - MAIL_FAIL_FIRST: フェイクのメール送信 API が、最初の N 回だけ 503 で失敗する（再試行を試すため）
 */
export const config = {
	emulatorHost: process.env.CLOUD_TASKS_EMULATOR_HOST,
	projectId:
		process.env.CLOUD_TASKS_PROJECT_ID ??
		process.env.GOOGLE_CLOUD_PROJECT ??
		'demo-project',
	location: process.env.CLOUD_TASKS_LOCATION ?? 'asia-northeast1',
	queuePrefix: process.env.QUEUE_PREFIX ?? '',
	port: Number(process.env.PORT ?? 8080),
	targetBaseUrl:
		process.env.TASK_TARGET_BASE_URL ??
		`http://localhost:${process.env.PORT ?? 8080}`,
	oidcServiceAccount: process.env.TASK_OIDC_SERVICE_ACCOUNT,
	reminderDelaySeconds: process.env.REMINDER_DELAY_SECONDS
		? Number(process.env.REMINDER_DELAY_SECONDS)
		: undefined,
	mailFailFirst: Number(process.env.MAIL_FAIL_FIRST ?? 0),
};
