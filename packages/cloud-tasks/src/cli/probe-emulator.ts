/**
 * Cloud Tasks エミュレーターが、どこまで本物と同じように動くかを確かめるスクリプト
 *
 *   docker compose up -d cloud-tasks-emulator
 *   CLOUD_TASKS_EMULATOR_HOST=localhost:8123 PROBE_TARGET_HOST=host.docker.internal pnpm probe:emulator
 *
 * 手元に HTTP サーバーを立て、そこを宛先にしたタスクを積んで、届いたリクエストを記録する。
 * 結果は README の「エミュレーターでわかったこと」にまとめている。
 *
 * - PROBE_TARGET_HOST: エミュレーターから見た、このスクリプトのホスト名（既定は localhost）。
 *   エミュレーターを docker compose で動かしている場合は host.docker.internal にする
 */
import { once } from 'node:events';
import { type IncomingHttpHeaders, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { protos } from '@google-cloud/tasks';
import { createCloudTasksClient } from '../client';
import { config } from '../config';

type Received = { at: number; headers: IncomingHttpHeaders };

const client = createCloudTasksClient();
const parent = client.locationPath(config.projectId, config.location);
const runId = Date.now().toString(36);
const targetHost = process.env.PROBE_TARGET_HOST ?? 'localhost';

/** パスごとに、届いたリクエストと返すステータスコードを決めるテスト用サーバー */
const received = new Map<string, Received[]>();
const responders = new Map<string, (attempt: number) => number>();
const server = createServer((req, res) => {
	const path = req.url ?? '/';
	const list = received.get(path) ?? [];
	list.push({ at: Date.now(), headers: req.headers });
	received.set(path, list);
	const respond = responders.get(path) ?? (() => 200);
	const status = respond(list.length);
	if (status === 0) return; // 応答しない（タイムアウトを起こす）
	res.writeHead(status).end();
});

async function createQueue(
	id: string,
	queue: Omit<protos.google.cloud.tasks.v2.IQueue, 'name'> = {},
) {
	const name = client.queuePath(
		config.projectId,
		config.location,
		`probe-${runId}-${id}`,
	);
	await client.createQueue({ parent, queue: { ...queue, name } });
	return name;
}

function httpTask(
	path: string,
	extra: Omit<protos.google.cloud.tasks.v2.ITask, 'httpRequest'> = {},
): protos.google.cloud.tasks.v2.ITask {
	const { port } = server.address() as AddressInfo;
	return {
		...extra,
		httpRequest: {
			httpMethod: 'POST',
			url: `http://${targetHost}:${port}${path}`,
			headers: { 'Content-Type': 'application/json' },
			body: Buffer.from(JSON.stringify({ path })),
		},
	};
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const intervals = (list: Received[] = []) =>
	list.slice(1).map((r, i) => `${((r.at - list[i].at) / 1000).toFixed(1)}s`);
const header = (list: Received[] | undefined, name: string) =>
	(list ?? []).map((r) => r.headers[name.toLowerCase()] ?? '-');

async function errorCode(promise: Promise<unknown>) {
	try {
		await promise;
		return 'OK';
	} catch (error) {
		return (error as { code?: number; details?: string }).details ?? 'error';
	}
}

/** 1. 失敗し続けるタスク: 試行回数・バックオフ・ヘッダー・上限に達した後のタスク */
async function probeRetry() {
	const queue = await createQueue('retry', {
		retryConfig: {
			maxAttempts: 5,
			minBackoff: { seconds: 1 },
			maxBackoff: { seconds: 10 },
			maxDoublings: 2,
		},
	});
	responders.set('/retry', () => 503);
	const [task] = await client.createTask({
		parent: queue,
		task: httpTask('/retry'),
	});
	await sleep(14_000);
	const list = received.get('/retry');
	return {
		'試行回数（maxAttempts: 5）': list?.length,
		'試行の間隔（min 1s / max 10s / maxDoublings 2）': intervals(list),
		'X-CloudTasks-TaskRetryCount': header(list, 'X-CloudTasks-TaskRetryCount'),
		'X-CloudTasks-TaskExecutionCount': header(
			list,
			'X-CloudTasks-TaskExecutionCount',
		),
		'X-CloudTasks-TaskPreviousResponse': header(
			list,
			'X-CloudTasks-TaskPreviousResponse',
		),
		'X-CloudTasks-TaskRetryReason': header(
			list,
			'X-CloudTasks-TaskRetryReason',
		),
		'上限に達した後の getTask': await errorCode(
			client.getTask({ name: task.name }),
		),
	};
}

/**
 * 2. maxRetryDuration: 本物は maxAttempts と maxRetryDuration の「両方」を満たすまで再試行する。
 * 回数（2回）を使い切った後も、期限（4秒）までは再試行が続くか
 */
async function probeMaxRetryDuration() {
	const queue = await createQueue('duration', {
		retryConfig: {
			maxAttempts: 2,
			maxRetryDuration: { seconds: 4 },
			minBackoff: { seconds: 1 },
			maxBackoff: { seconds: 1 },
		},
	});
	responders.set('/duration', () => 503);
	await client.createTask({ parent: queue, task: httpTask('/duration') });
	await sleep(8_000);
	return {
		'8秒間の試行回数（maxAttempts: 2, maxRetryDuration: 4s, 間隔 1s）':
			received.get('/duration')?.length,
	};
}

/** 3. 応答しないハンドラー: dispatchDeadline でタイムアウトして再試行されるか */
async function probeDispatchDeadline() {
	const queue = await createQueue('deadline', {
		retryConfig: {
			maxAttempts: 2,
			minBackoff: { seconds: 1 },
			maxBackoff: { seconds: 1 },
		},
	});
	responders.set('/deadline', (attempt) => (attempt === 1 ? 0 : 200));
	const [created] = await client
		.createTask({
			parent: queue,
			// 本物の最小値は 15 秒。エミュレーターは短い値も受け付けるか確かめる
			task: httpTask('/deadline', { dispatchDeadline: { seconds: 1 } }),
		})
		.catch((error) => [{ error: String(error) }] as const);
	await sleep(5_000);
	return {
		'dispatchDeadline: 1s の作成': 'error' in created ? created.error : 'OK',
		'試行回数（1回目は応答しない）': received.get('/deadline')?.length,
	};
}

/**
 * 4. レート制限: maxDispatchesPerSecond
 * エミュレーターはバースト（maxBurstSize）を 100 に固定しているので、100 件を超えた分の間隔を見る
 */
async function probeRateLimit() {
	const queue = await createQueue('rate', {
		rateLimits: { maxDispatchesPerSecond: 2, maxConcurrentDispatches: 10 },
	});
	await Promise.all(
		Array.from({ length: 106 }, () =>
			client.createTask({ parent: queue, task: httpTask('/rate') }),
		),
	);
	await sleep(5_000);
	const list = received.get('/rate') ?? [];
	return {
		'5秒間に届いた件数（106件、2件/秒）': list.length,
		最初の100件にかかった時間: `${((list[99].at - list[0].at) / 1000).toFixed(1)}s`,
		'101件目以降の間隔': intervals(list.slice(99)),
	};
}

/** 5. 名前付きタスクと scheduleTime と削除 */
async function probeNamedTask() {
	const queue = await createQueue('named');
	const name = (id: string) => `${queue}/tasks/${id}`;
	const inSeconds = (s: number) => {
		const ms = Date.now() + s * 1000;
		return { seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1e6 };
	};

	// 遅延実行
	const scheduledAt = Date.now();
	await client.createTask({
		parent: queue,
		task: httpTask('/scheduled', { scheduleTime: inSeconds(3) }),
	});

	// 同じ名前で2回作る
	const first = httpTask('/named', {
		name: name('reminder-1'),
		scheduleTime: inSeconds(60),
	});
	await client.createTask({ parent: queue, task: first });
	const duplicate = await errorCode(
		client.createTask({ parent: queue, task: first }),
	);

	// 削除して取り消す → 削除後に同じ名前で作り直す
	await client.deleteTask({ name: name('reminder-1') });
	const recreateAfterDelete = await errorCode(
		client.createTask({ parent: queue, task: first }),
	);

	// 実行が終わった名前で作り直す
	await client.createTask({
		parent: queue,
		task: httpTask('/done', { name: name('done-1') }),
	});
	await sleep(5_000);
	const recreateAfterDone = await errorCode(
		client.createTask({
			parent: queue,
			task: httpTask('/done', { name: name('done-1') }),
		}),
	);
	const scheduled = received.get('/scheduled')?.[0];

	return {
		'scheduleTime: 3s 後のタスクが届くまで': scheduled
			? `${((scheduled.at - scheduledAt) / 1000).toFixed(1)}s`
			: '届かない',
		同じ名前で2回作る: duplicate,
		削除した名前で作り直す: recreateAfterDelete,
		実行済みの名前で作り直す: recreateAfterDone,
		削除したタスクの配信: received.get('/named')?.length ?? 0,
	};
}

async function main() {
	server.listen(0);
	await once(server, 'listening');
	console.log(
		`emulator: ${config.emulatorHost ?? '(none: real Cloud Tasks)'}, target: ${targetHost}:${(server.address() as AddressInfo).port}`,
	);

	const results = await Promise.all([
		probeRetry(),
		probeMaxRetryDuration(),
		probeDispatchDeadline(),
		probeRateLimit(),
		probeNamedTask(),
	]);
	for (const [title, result] of [
		'1. 失敗し続けるタスク',
		'2. maxRetryDuration',
		'3. dispatchDeadline',
		'4. レート制限',
		'5. 名前付きタスク・遅延実行・削除',
	].map((t, i) => [t, results[i]] as const)) {
		console.log(`\n## ${title}`);
		console.log(result);
	}

	server.close();
	await client.close();
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
