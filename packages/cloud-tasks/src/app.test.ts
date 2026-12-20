/**
 * 単体テスト（エミュレーター不要）
 * HTTP アプリの応答、ハンドラーの冪等性、Cloud Tasks に積むリクエストの組み立てを確かめる。
 */
import { CloudTasksClient } from '@google-cloud/tasks';
import { createUserService } from '@ts-sample/user-domain';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from './app';
import { createWelcomeMailPayload } from './payloads';
import type { Logger } from './process-task';
import { queueDefinitions } from './queues';
import {
	FakeMailer,
	InMemoryFailedTaskStore,
	InMemoryProfileStore,
} from './services';
import {
	CloudTasksQueue,
	InMemoryTaskQueue,
	profileReminderTaskId,
} from './task-queue';

const silentLogger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function setup(mailerOptions?: ConstructorParameters<typeof FakeMailer>[0]) {
	const deps = {
		users: createUserService(),
		tasks: new InMemoryTaskQueue(),
		mailer: new FakeMailer(mailerOptions),
		profiles: new InMemoryProfileStore(),
		failures: new InMemoryFailedTaskStore(),
		logger: silentLogger,
	};
	return { ...deps, app: createApp(deps) };
}

const json = (body: unknown, headers: Record<string, string> = {}) => ({
	method: 'POST',
	headers: { 'content-type': 'application/json', ...headers },
	body: typeof body === 'string' ? body : JSON.stringify(body),
});

/** Cloud Tasks が付けるヘッダー */
const taskHeaders = (retryCount: number, taskName = 'task-1') => ({
	'X-CloudTasks-QueueName': 'welcome-mail',
	'X-CloudTasks-TaskName': taskName,
	'X-CloudTasks-TaskRetryCount': String(retryCount),
	'X-CloudTasks-TaskExecutionCount': String(retryCount),
	'X-CloudTasks-TaskETA': '1767225600',
});

const user = { id: 'user-1', email: 'alice@example.com', name: 'Alice' };
const { welcomeMail } = queueDefinitions;

describe('ユーザー向けの API', () => {
	it('登録すると、ウェルカムメールとリマインダー（24時間後）のタスクを積む', async () => {
		const { app, tasks } = setup();
		const res = await app.request(
			'/users',
			json({ email: user.email, name: 'Alice' }),
		);

		expect(res.status).toBe(201);
		expect(await res.json()).toMatchObject({ reminder: 'scheduled' });
		expect(tasks.welcomeMails).toMatchObject([{ user }]);
		expect([...tasks.reminders.values()]).toMatchObject([
			{ payload: { user }, delaySeconds: 24 * 60 * 60 },
		]);
	});

	it('登録に失敗したら、タスクは積まない', async () => {
		const { app, tasks } = setup();
		const res = await app.request(
			'/users',
			json({ email: 'invalid', name: 'A' }),
		);
		expect(res.status).toBe(400);
		expect(tasks.welcomeMails).toHaveLength(0);
	});

	it('プロフィールを入力すると、リマインダーを取り消す（2回目は取り消すものがない）', async () => {
		const { app, tasks, profiles } = setup();
		await app.request('/users', json({ email: user.email, name: 'Alice' }));

		const first = await app.request('/users/user-1/profile', {
			method: 'POST',
		});
		expect(await first.json()).toEqual({
			userId: 'user-1',
			reminder: 'cancelled',
		});
		expect(tasks.reminders.size).toBe(0);
		expect(await profiles.isCompleted('user-1')).toBe(true);

		const second = await app.request('/users/user-1/profile', {
			method: 'POST',
		});
		expect(await second.json()).toEqual({
			userId: 'user-1',
			reminder: 'not-found',
		});
	});
});

describe('POST /tasks/welcome-mail（失敗時のリトライ）', () => {
	const body = createWelcomeMailPayload(user);
	const lastRetryCount = welcomeMail.retry.maxAttempts - 1;

	it('成功したら 200 を返し、メールを送る', async () => {
		const { app, mailer } = setup();
		const res = await app.request(welcomeMail.path, json(body, taskHeaders(0)));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ result: 'succeeded' });
		expect(mailer.sent).toMatchObject([
			{ to: user.email, idempotencyKey: 'welcome-mail/task-1' },
		]);
	});

	it('一時的な失敗（メール API の 503）なら 503 を返して再試行させ、再試行で成功する', async () => {
		const { app, mailer, failures } = setup({ failFirst: 2 });
		const statuses: number[] = [];
		for (const retryCount of [0, 1, 2]) {
			const res = await app.request(
				welcomeMail.path,
				json(body, taskHeaders(retryCount)),
			);
			statuses.push(res.status);
		}
		expect(statuses).toEqual([503, 503, 200]);
		expect(mailer.sent).toHaveLength(1);
		expect(await failures.list()).toEqual([]);
	});

	it('最後の試行でも失敗したら、記録してから 503 を返す（Dead Letter の代わり）', async () => {
		const { app, failures } = setup({ failFirst: 100 });
		const res = await app.request(
			welcomeMail.path,
			json(body, taskHeaders(lastRetryCount)),
		);
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ result: 'gave-up' });
		expect(await failures.list()).toMatchObject([
			{
				kind: 'gave-up',
				queueName: 'welcome-mail',
				taskName: 'task-1',
				retryCount: lastRetryCount,
				body: JSON.stringify(body),
			},
		]);
	});

	it('最後の試行より前の失敗は記録しない', async () => {
		const { app, failures } = setup({ failFirst: 100 });
		await app.request(
			welcomeMail.path,
			json(body, taskHeaders(lastRetryCount - 1)),
		);
		expect(await failures.list()).toEqual([]);
	});

	it('恒久的な失敗（メール API の 400）なら、最初の試行でも 200 を返して捨て、記録する', async () => {
		const { app, failures } = setup({ rejectDomains: ['invalid.example'] });
		const res = await app.request(
			welcomeMail.path,
			json(
				createWelcomeMailPayload({ ...user, email: 'bob@invalid.example' }),
				taskHeaders(0),
			),
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ result: 'dropped' });
		expect(await failures.list()).toMatchObject([
			{ kind: 'dropped', retryCount: 0 },
		]);
	});

	it('本文が不正なら、200 を返して捨て、記録する', async () => {
		const { app, failures } = setup();
		const res = await app.request(
			welcomeMail.path,
			json('not json', taskHeaders(0)),
		);
		expect(res.status).toBe(200);
		expect(await failures.list()).toMatchObject([
			{ kind: 'dropped', reason: 'Body is not valid JSON' },
		]);
	});

	it('Cloud Tasks のヘッダーがなければ 400 を返す', async () => {
		const { app } = setup();
		const res = await app.request(welcomeMail.path, json(body));
		expect(res.status).toBe(400);
	});

	it('同じタスクが2回実行されても（送信後に応答できず再試行された場合など）、メールは1通', async () => {
		const { app, mailer } = setup();
		await app.request(welcomeMail.path, json(body, taskHeaders(0)));
		await app.request(welcomeMail.path, json(body, taskHeaders(1)));
		expect(mailer.sent).toHaveLength(1);
	});
});

describe('POST /tasks/profile-reminder', () => {
	const path = queueDefinitions.profileReminder.path;
	const body = { user, enqueuedAt: new Date().toISOString() };

	it('プロフィールが未入力なら、リマインドのメールを送る', async () => {
		const { app, mailer } = setup();
		const res = await app.request(path, json(body, taskHeaders(0)));
		expect(res.status).toBe(200);
		expect(mailer.sent).toMatchObject([
			{ subject: 'プロフィールを入力しましょう' },
		]);
	});

	it('取り消しが間に合わず実行されても、入力済みなら何もしない', async () => {
		const { app, mailer, profiles } = setup();
		await profiles.complete(user.id);
		const res = await app.request(path, json(body, taskHeaders(0)));
		expect(res.status).toBe(200);
		expect(mailer.sent).toHaveLength(0);
	});
});

describe('CloudTasksQueue（Cloud Tasks に積むリクエスト）', () => {
	function setupQueue() {
		const client = new CloudTasksClient(); // 呼び出すまで接続しない
		const createTask = vi
			.spyOn(client, 'createTask')
			.mockResolvedValue([{}] as never);
		const deleteTask = vi
			.spyOn(client, 'deleteTask')
			.mockResolvedValue([{}] as never);
		const queue = new CloudTasksQueue(
			client,
			{
				projectId: 'p',
				location: 'l',
				prefix: 'test-',
				targetBaseUrl: 'https://worker.example.com',
				oidcServiceAccount: 'tasks@p.iam.gserviceaccount.com',
			},
			() => Date.parse('2026-01-01T00:00:00.250Z'),
		);
		return { queue, createTask, deleteTask };
	}

	it('ウェルカムメール: キューの宛先・本文・OIDC トークン・応答の期限を付けた HTTP タスク', async () => {
		const { queue, createTask } = setupQueue();
		const payload = createWelcomeMailPayload(user);
		await queue.enqueueWelcomeMail(payload);

		const [request] = createTask.mock.calls[0] as unknown as [
			{ parent: string; task: Record<string, unknown> },
		];
		expect(request.parent).toBe(
			'projects/p/locations/l/queues/test-welcome-mail',
		);
		expect(request.task).toEqual({
			httpRequest: {
				httpMethod: 'POST',
				url: 'https://worker.example.com/tasks/welcome-mail',
				headers: { 'Content-Type': 'application/json' },
				body: Buffer.from(JSON.stringify(payload)),
				oidcToken: { serviceAccountEmail: 'tasks@p.iam.gserviceaccount.com' },
			},
			dispatchDeadline: { seconds: 30 },
		});
	});

	it('リマインダー: ユーザーごとの名前（ハッシュ）と、実行する時刻を付ける', async () => {
		const { queue, createTask } = setupQueue();
		await queue.scheduleProfileReminder({ user, enqueuedAt: '' }, 60);

		const [request] = createTask.mock.calls[0] as unknown as [
			{ task: { name: string; scheduleTime: unknown } },
		];
		expect(request.task.name).toBe(
			`projects/p/locations/l/queues/test-reminder/tasks/${profileReminderTaskId('user-1')}`,
		);
		expect(request.task.scheduleTime).toEqual({
			seconds: Date.parse('2026-01-01T00:01:00Z') / 1000,
			nanos: 250_000_000,
		});
	});

	it('リマインダー: 同じ名前のタスクがあれば（ALREADY_EXISTS）、already-scheduled', async () => {
		const { queue, createTask } = setupQueue();
		createTask.mockRejectedValueOnce(
			Object.assign(new Error('exists'), { code: 6 }),
		);
		expect(
			await queue.scheduleProfileReminder({ user, enqueuedAt: '' }, 60),
		).toBe('already-scheduled');
	});

	it('取り消し: 実行済み・取り消し済みなら（NOT_FOUND）、not-found', async () => {
		const { queue, deleteTask } = setupQueue();
		expect(await queue.cancelProfileReminder('user-1')).toBe('cancelled');
		deleteTask.mockRejectedValueOnce(
			Object.assign(new Error('gone'), { code: 5 }),
		);
		expect(await queue.cancelProfileReminder('user-1')).toBe('not-found');
	});

	it('リマインダーのタスク ID は、ユーザーごとに決まったハッシュ（使える文字だけ）', () => {
		const id = profileReminderTaskId('user-1');
		expect(id).toBe(profileReminderTaskId('user-1'));
		expect(id).not.toBe(profileReminderTaskId('user-2'));
		expect(id).toMatch(/^reminder-[0-9a-f]{32}$/);
	});
});
