import { z } from 'zod';
import { formatIssues } from './payloads';

/**
 * Cloud Tasks が HTTP タスクに付けるヘッダー
 *
 * - QueueName / TaskName / TaskRetryCount / TaskExecutionCount / TaskETA は必ず付く
 * - TaskPreviousResponse / TaskRetryReason は2回目以降にだけ付く（エミュレーターでは付かない）
 *
 * ヘッダーは誰でも付けられるので、これだけで「Cloud Tasks からのリクエスト」とは言えない。
 * 本物の GCP では、Cloud Run 側で認証を必須にし、タスクに OIDC トークンを付けさせて区別する（README 参照）。
 */
const count = z.coerce.number().int().nonnegative();

export const TaskHeadersSchema = z
	.object({
		'x-cloudtasks-queuename': z.string().min(1),
		'x-cloudtasks-taskname': z.string().min(1),
		/** これまでに再試行した回数（1回目の試行では 0） */
		'x-cloudtasks-taskretrycount': count,
		/** ハンドラーから応答を受け取った回数。数え方が本物とエミュレーターで違うので、判断には使わない */
		'x-cloudtasks-taskexecutioncount': count,
		/** この試行が予定されていた時刻（UNIX 時間の秒。小数を含む） */
		'x-cloudtasks-tasketa': z.coerce.number().nonnegative(),
		/** 前回の試行の HTTP ステータスコード */
		'x-cloudtasks-taskpreviousresponse': count.optional(),
		/** 再試行の理由 */
		'x-cloudtasks-taskretryreason': z.string().optional(),
	})
	.transform((h) => ({
		queueName: h['x-cloudtasks-queuename'],
		taskName: h['x-cloudtasks-taskname'],
		retryCount: h['x-cloudtasks-taskretrycount'],
		executionCount: h['x-cloudtasks-taskexecutioncount'],
		eta: new Date(h['x-cloudtasks-tasketa'] * 1000),
		previousResponse: h['x-cloudtasks-taskpreviousresponse'],
		retryReason: h['x-cloudtasks-taskretryreason'],
	}));

export type TaskHeaders = z.output<typeof TaskHeadersSchema>;

export type ParseHeadersResult =
	| { ok: true; headers: TaskHeaders }
	| { ok: false; reason: string };

/**
 * リクエストヘッダーから Cloud Tasks のヘッダーを取り出す
 * @param headers ヘッダー名（大文字・小文字は問わない）と値の組
 */
export function parseTaskHeaders(
	headers: Record<string, string | undefined>,
): ParseHeadersResult {
	const lower = Object.fromEntries(
		Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
	);
	const parsed = TaskHeadersSchema.safeParse(lower);
	return parsed.success
		? { ok: true, headers: parsed.data }
		: { ok: false, reason: formatIssues(parsed.error) };
}
