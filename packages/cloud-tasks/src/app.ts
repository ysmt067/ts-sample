import type { UserService } from '@ts-sample/user-domain';
import { Hono } from 'hono';
import { z } from 'zod';
import { createProfileReminderHandler } from './handlers/profile-reminder';
import { createWelcomeMailHandler } from './handlers/welcome-mail';
import {
	ProfileReminderPayloadSchema,
	WelcomeMailPayloadSchema,
	createProfileReminderPayload,
	createWelcomeMailPayload,
} from './payloads';
import { type Logger, type TaskRoute, processTask } from './process-task';
import { type QueueDefinitions, queueDefinitions } from './queues';
import type { FailedTaskStore, Mailer, ProfileStore } from './services';
import type { TaskQueue } from './task-queue';

export type AppDeps = {
	users: UserService;
	tasks: TaskQueue;
	mailer: Mailer;
	profiles: ProfileStore;
	failures: FailedTaskStore;
	/** キューの定義（ハンドラーのパスと、最後の試行の判断に使う再試行の設定）。積む側と同じものを渡す */
	queues?: QueueDefinitions;
	/** リマインダーを実行するまでの秒数（既定は24時間） */
	reminderDelaySeconds?: number;
	logger?: Logger;
	now?: () => Date;
};

export const DEFAULT_REMINDER_DELAY_SECONDS = 24 * 60 * 60;

const RegisterUserBodySchema = z.object({
	email: z.string(),
	name: z.string(),
});

/**
 * HTTP アプリ（Cloud Run などにそのままデプロイできる形）
 *
 * ユーザー向けの API と、Cloud Tasks から呼ばれるハンドラーを1つにまとめている。
 * - POST /users                    ユーザーを登録し、ウェルカムメールとリマインダーのタスクを積む
 * - POST /users/:id/profile        プロフィールを入力済みにし、リマインダーを取り消す
 * - POST /tasks/welcome-mail       Cloud Tasks から呼ばれる（welcome-mail キュー）
 * - POST /tasks/profile-reminder   Cloud Tasks から呼ばれる（reminder キュー）
 * - GET  /failed-tasks             捨てた・諦めたタスクの記録（Dead Letter の代わり）
 *
 * 本物の GCP では、/tasks/* を Cloud Tasks 以外から呼ばれないように、
 * タスクに OIDC トークンを付けさせ、受け口を認証必須の別サービスに分けるなどする（README 参照）。
 */
export function createApp(deps: AppDeps) {
	const app = new Hono();
	const now = () => deps.now?.() ?? new Date();
	const queues = deps.queues ?? queueDefinitions;

	app.get('/healthz', (c) => c.text('ok'));

	app.post('/users', async (c) => {
		const body = RegisterUserBodySchema.safeParse(
			await c.req.json().catch(() => undefined),
		);
		if (!body.success) return c.json({ error: 'Invalid request body' }, 400);

		const result = deps.users.registerUser(body.data);
		if (!result.ok) return c.json({ error: result.error }, 400);

		// 注意: 登録（DB への保存）とタスクの投入は1つのトランザクションにならない（README の設計メモ参照）
		const user = result.value;
		await deps.tasks.enqueueWelcomeMail(createWelcomeMailPayload(user, now()));
		const reminder = await deps.tasks.scheduleProfileReminder(
			createProfileReminderPayload(user, now()),
			deps.reminderDelaySeconds ?? DEFAULT_REMINDER_DELAY_SECONDS,
		);
		return c.json({ user, reminder }, 201);
	});

	app.post('/users/:id/profile', async (c) => {
		const userId = c.req.param('id');
		const user = deps.users.getUser(userId);
		if (!user.ok) return c.json({ error: user.error }, 404);

		// 先に状態を保存してから取り消す。取り消しが間に合わなくても、ハンドラーが状態を見て何もしない
		await deps.profiles.complete(userId);
		const reminder = await deps.tasks.cancelProfileReminder(userId);
		return c.json({ userId, reminder });
	});

	app.get('/failed-tasks', async (c) => c.json(await deps.failures.list()));

	const addTaskRoute = <T>(path: string, route: TaskRoute<T>) =>
		app.post(path, async (c) => {
			const result = await processTask(
				{ headers: c.req.header(), body: await c.req.text() },
				route,
				{ failures: deps.failures, logger: deps.logger, now },
			);
			return c.json({ result: result.kind }, result.status);
		});

	addTaskRoute(queues.welcomeMail.path, {
		schema: WelcomeMailPayloadSchema,
		retry: queues.welcomeMail.retry,
		handle: createWelcomeMailHandler(deps),
	});
	addTaskRoute(queues.profileReminder.path, {
		schema: ProfileReminderPayloadSchema,
		retry: queues.profileReminder.retry,
		handle: createProfileReminderHandler(deps),
	});

	return app;
}
