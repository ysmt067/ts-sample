/**
 * 結合テスト（Cloud Tasks エミュレーターが必要）
 *
 *   docker compose up -d cloud-tasks-emulator
 *   CLOUD_TASKS_EMULATOR_HOST=localhost:8123 CLOUD_TASKS_TARGET_HOST=host.docker.internal pnpm test
 *
 * テストごとに HTTP アプリを localhost で起動し、エミュレーターからタスクを配信させる。
 * - CLOUD_TASKS_TARGET_HOST: エミュレーターから見た、テストを実行しているホスト（既定は localhost）。
 *   エミュレーターを docker compose で動かしている場合は host.docker.internal にする
 *
 * エミュレーターで確かめられるのは、再試行の「回数」と、ヘッダー（RetryCount）、遅延、名前、削除まで。
 * 待ち時間の並び（倍にした後の線形の伸び）と maxRetryDuration は再現されないので、単体テストで確かめる
 * （README の「エミュレーターでわかったこと」参照）。
 */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { type ServerType, serve } from '@hono/node-server';
import { createUserService } from '@ts-sample/user-domain';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from './app';
import { createCloudTasksClient } from './client';
import { config } from './config';
import type { Logger } from './process-task';
import {
	type QueueDefinitions,
	ensureQueues,
	queueDefinitions,
} from './queues';
import {
	FakeMailer,
	InMemoryFailedTaskStore,
	InMemoryProfileStore,
} from './services';
import { CloudTasksQueue } from './task-queue';

const emulatorHost = process.env.CLOUD_TASKS_EMULATOR_HOST;
const targetHost = process.env.CLOUD_TASKS_TARGET_HOST ?? 'localhost';

/** テスト用のキュー設定: 待ち時間を 1 秒にして、すぐ再試行させる */
const fastRetry = {
	minBackoffSeconds: 1,
	maxBackoffSeconds: 1,
	maxDoublings: 0,
	maxRetryDurationSeconds: 0,
};
const definitions: QueueDefinitions = {
	welcomeMail: {
		...queueDefinitions.welcomeMail,
		retry: { ...fastRetry, maxAttempts: 3 },
		dispatchDeadlineSeconds: 15,
	},
	profileReminder: {
		...queueDefinitions.profileReminder,
		retry: { ...fastRetry, maxAttempts: 2 },
		dispatchDeadlineSeconds: 15,
	},
};

/** ハンドラーが処理した試行（ログから集める） */
type Attempt = {
	message: string;
	queueName: string;
	taskName: string;
	retryCount: number;
};

const servers: ServerType[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.close();
});

async function startApp(options: {
	mailer?: FakeMailer;
	reminderDelaySeconds?: number;
}) {
	const attempts: Attempt[] = [];
	const record = (message: string, meta?: Record<string, unknown>) => {
		if (meta?.taskName) attempts.push({ message, ...meta } as Attempt);
	};
	const logger: Logger = { info: record, warn: record, error: record };
	/** あるキューに届いた試行 */
	const attemptsOf = (queueId: string) =>
		attempts.filter((a) => a.queueName.endsWith(queueId));

	const client = createCloudTasksClient(emulatorHost);
	const where = {
		projectId: config.projectId,
		location: config.location,
		// 名前（タスク名を含む）はエミュレーターを再起動するまで再利用できないので、テストごとに分ける
		prefix: `t${randomUUID().slice(0, 8)}-`,
		definitions,
	};
	await ensureQueues(client, where);

	const mailer = options.mailer ?? new FakeMailer();
	const deps = {
		users: createUserService(),
		mailer,
		profiles: new InMemoryProfileStore(),
		failures: new InMemoryFailedTaskStore(),
		queues: definitions,
		reminderDelaySeconds: options.reminderDelaySeconds ?? 60,
		logger,
	};

	// 先にサーバーを起動してポートを決め、それを宛先にしたキューとアプリを作る
	const holder: { app?: ReturnType<typeof createApp> } = {};
	const server = serve({
		fetch: (request) => {
			if (!holder.app) throw new Error('App is not ready');
			return holder.app.fetch(request);
		},
		port: 0,
	});
	servers.push(server);
	await new Promise((resolve) => server.once('listening', resolve));
	const { port } = server.address() as AddressInfo;
	const tasks = new CloudTasksQueue(client, {
		...where,
		targetBaseUrl: `http://${targetHost}:${port}`,
	});
	const app = createApp({ ...deps, tasks });
	holder.app = app;

	const register = async (email: string, name = 'Alice') => {
		const res = await app.request('/users', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ email, name }),
		});
		return (await res.json()) as { user: { id: string }; reminder: string };
	};

	return { app, tasks, deps, mailer, attemptsOf, register };
}

async function waitFor(
	condition: () => boolean | Promise<boolean>,
	timeoutMs = 15_000,
) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await condition()) return;
		await new Promise((r) => setTimeout(r, 200));
	}
	throw new Error(`Timed out after ${timeoutMs}ms`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!emulatorHost)('Cloud Tasks エミュレーター', () => {
	describe('失敗時のリトライ（welcome-mail）', () => {
		it('一時的な失敗（503）は再試行され、再試行で成功する', async () => {
			const { mailer, attemptsOf, deps, register } = await startApp({
				mailer: new FakeMailer({ failFirst: 2 }),
			});
			await register('alice@example.com');

			await waitFor(() => mailer.sent.some((m) => m.subject === 'ようこそ'));
			const welcome = attemptsOf('welcome-mail');
			expect(welcome.map((a) => [a.retryCount, a.message])).toEqual([
				[0, 'Task failed; Cloud Tasks will retry'],
				[1, 'Task failed; Cloud Tasks will retry'],
				[2, 'Task succeeded'],
			]);
			expect(await deps.failures.list()).toEqual([]);
		}, 30_000);

		it('最後の試行でも失敗したら記録し、それ以上は再試行されない', async () => {
			const { attemptsOf, deps, register } = await startApp({
				mailer: new FakeMailer({ failFirst: 100 }),
			});
			await register('alice@example.com');

			await waitFor(async () => (await deps.failures.list()).length > 0);
			const [failure] = await deps.failures.list();
			expect(failure).toMatchObject({
				kind: 'gave-up',
				retryCount: definitions.welcomeMail.retry.maxAttempts - 1,
			});

			// 待ち時間（1秒）より長く待っても、試行は増えない
			await sleep(2_500);
			const welcome = attemptsOf('welcome-mail');
			expect(welcome.map((a) => a.retryCount)).toEqual([0, 1, 2]);
		}, 30_000);

		it('恒久的な失敗（400）は再試行されず、最初の試行で記録される', async () => {
			const { attemptsOf, deps, register } = await startApp({
				mailer: new FakeMailer({ rejectDomains: ['invalid.example'] }),
			});
			await register('carol@invalid.example');

			await waitFor(async () =>
				(await deps.failures.list()).some((f) =>
					f.queueName.endsWith('welcome-mail'),
				),
			);
			const failures = await deps.failures.list();
			expect(
				failures.find((f) => f.queueName.endsWith('welcome-mail')),
			).toMatchObject({
				kind: 'dropped',
				retryCount: 0,
			});

			await sleep(2_500);
			expect(attemptsOf('welcome-mail')).toHaveLength(1);
		}, 30_000);
	});

	describe('遅延実行・名前付きタスク・取り消し（reminder）', () => {
		it('指定した時間が経ってから実行される', async () => {
			const { mailer, register } = await startApp({ reminderDelaySeconds: 2 });
			const registeredAt = Date.now();
			await register('alice@example.com');

			await waitFor(() =>
				mailer.sent.some((m) => m.subject === 'プロフィールを入力しましょう'),
			);
			expect(Date.now() - registeredAt).toBeGreaterThanOrEqual(1_900);
		}, 30_000);

		it('同じユーザーのリマインダーは二重に積まれない（ALREADY_EXISTS）', async () => {
			const { tasks, register } = await startApp({});
			const { user, reminder } = await register('alice@example.com');
			expect(reminder).toBe('scheduled');

			const payload = {
				user: { id: user.id, email: 'alice@example.com', name: 'Alice' },
				enqueuedAt: new Date().toISOString(),
			};
			expect(await tasks.scheduleProfileReminder(payload, 60)).toBe(
				'already-scheduled',
			);
		}, 30_000);

		it('プロフィールを入力すると取り消され、実行されない', async () => {
			const { app, mailer, register } = await startApp({
				reminderDelaySeconds: 2,
			});
			const { user } = await register('alice@example.com');

			const res = await app.request(`/users/${user.id}/profile`, {
				method: 'POST',
			});
			expect(await res.json()).toMatchObject({ reminder: 'cancelled' });

			await sleep(3_500);
			expect(mailer.sent.map((m) => m.subject)).toEqual(['ようこそ']);
		}, 30_000);
	});
});
