import type { CloudTasksClient, protos } from '@google-cloud/tasks';
import { type RetryPolicy, toRetryConfig } from './retry/retry-policy';

/**
 * キューの定義
 *
 * - welcome-mail: 外部のメール送信 API に合わせて流量を絞り、失敗したら間隔を空けて再試行する
 * - reminder: 24時間後に1回だけ実行する。失敗したら数回だけ再試行する
 *
 * どちらも maxRetryDuration は 0（無制限）にして、回数だけで止まるようにしている。
 * 期限も設定すると「回数と期限の両方」を満たすまで再試行が続き、ハンドラーで最後の試行を判断できなくなるため
 * （retry/retry-policy.ts の judgeFinality を参照）。
 */
export type QueueDefinition = {
	id: string;
	/** タスクの宛先（ハンドラーのパス） */
	path: string;
	retry: RetryPolicy;
	rateLimits: protos.google.cloud.tasks.v2.IRateLimits;
	/** ハンドラーの応答を待つ時間（HTTP タスクでは 15秒〜30分） */
	dispatchDeadlineSeconds: number;
};

export type QueueKey = 'welcomeMail' | 'profileReminder';
export type QueueDefinitions = Record<QueueKey, QueueDefinition>;

export const queueDefinitions: QueueDefinitions = {
	welcomeMail: {
		id: 'welcome-mail',
		path: '/tasks/welcome-mail',
		retry: {
			maxAttempts: 5,
			minBackoffSeconds: 10,
			maxBackoffSeconds: 300,
			maxDoublings: 3,
			maxRetryDurationSeconds: 0,
		},
		rateLimits: { maxDispatchesPerSecond: 5, maxConcurrentDispatches: 10 },
		dispatchDeadlineSeconds: 30,
	},
	profileReminder: {
		id: 'reminder',
		path: '/tasks/profile-reminder',
		retry: {
			maxAttempts: 3,
			minBackoffSeconds: 60,
			maxBackoffSeconds: 600,
			maxDoublings: 2,
			maxRetryDurationSeconds: 0,
		},
		rateLimits: { maxDispatchesPerSecond: 10, maxConcurrentDispatches: 10 },
		dispatchDeadlineSeconds: 30,
	},
};

export type QueueLocation = {
	projectId: string;
	location: string;
	/** キュー名の接頭辞。テストごとに独立したキューを作るのに使う */
	prefix?: string;
	/** キューの定義（既定は queueDefinitions。結合テストでは待ち時間を短くしたものを渡す） */
	definitions?: QueueDefinitions;
};

/** キューのリソース名（projects/.../locations/.../queues/...） */
export function queuePath(
	client: CloudTasksClient,
	where: QueueLocation,
	key: QueueKey,
): string {
	return client.queuePath(
		where.projectId,
		where.location,
		`${where.prefix ?? ''}${(where.definitions ?? queueDefinitions)[key].id}`,
	);
}

/**
 * キューを作る（既にあれば何もしない）
 *
 * 既にあるキューの設定は変えない。設定を変えたいときは、本物では updateQueue か gcloud で更新する
 * （エミュレーターは updateQueue に対応していない）。
 */
export async function ensureQueues(
	client: CloudTasksClient,
	where: QueueLocation,
): Promise<Record<QueueKey, string>> {
	const parent = client.locationPath(where.projectId, where.location);
	const names = {} as Record<QueueKey, string>;
	const definitions = where.definitions ?? queueDefinitions;
	for (const key of Object.keys(definitions) as QueueKey[]) {
		const definition = definitions[key];
		const name = queuePath(client, where, key);
		try {
			await client.createQueue({
				parent,
				queue: {
					name,
					retryConfig: toRetryConfig(definition.retry),
					rateLimits: definition.rateLimits,
				},
			});
		} catch (error) {
			if (grpcCode(error) !== ALREADY_EXISTS) throw error;
		}
		names[key] = name;
	}
	return names;
}

export const ALREADY_EXISTS = 6;
export const NOT_FOUND = 5;

export function grpcCode(error: unknown): number | undefined {
	const code = (error as { code?: unknown } | undefined)?.code;
	return typeof code === 'number' ? code : undefined;
}
