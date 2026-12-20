/**
 * 環境変数から読み込む設定
 *
 * - CLOUD_TASKS_EMULATOR_HOST: 設定されているとエミュレーターに接続する（例: localhost:8123）。
 *   Pub/Sub と違い、@google-cloud/tasks はこの変数を自動では読まないので、createCloudTasksClient で切り替える
 * - CLOUD_TASKS_PROJECT_ID: プロジェクト ID（エミュレーターでは任意の文字列でよい）
 * - CLOUD_TASKS_LOCATION: キューを置くリージョン（エミュレーターでは任意の文字列でよい）
 */
export const config = {
	emulatorHost: process.env.CLOUD_TASKS_EMULATOR_HOST,
	projectId:
		process.env.CLOUD_TASKS_PROJECT_ID ??
		process.env.GOOGLE_CLOUD_PROJECT ??
		'demo-project',
	location: process.env.CLOUD_TASKS_LOCATION ?? 'asia-northeast1',
	port: Number(process.env.PORT ?? 8080),
};
