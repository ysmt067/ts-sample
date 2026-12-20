/**
 * HTTP サーバーを起動する（ユーザー向けの API と、Cloud Tasks から呼ばれるハンドラー）
 *
 *   CLOUD_TASKS_EMULATOR_HOST=localhost:8123 \
 *   TASK_TARGET_BASE_URL=http://host.docker.internal:8080 \
 *   REMINDER_DELAY_SECONDS=30 MAIL_FAIL_FIRST=2 pnpm start
 *
 * Cloud Run では PORT が渡される。状態（ユーザー・送ったメール・失敗の記録）はメモリーに持つだけなので、
 * 再起動すると消える。
 */
import { serve } from '@hono/node-server';
import { createUserService } from '@ts-sample/user-domain';
import { createApp } from '../app';
import { createCloudTasksClient } from '../client';
import { config } from '../config';
import {
	FakeMailer,
	InMemoryFailedTaskStore,
	InMemoryProfileStore,
} from '../services';
import { CloudTasksQueue } from '../task-queue';

const mailer = new FakeMailer({
	failFirst: config.mailFailFirst,
	rejectDomains: ['invalid.example'],
});
const app = createApp({
	users: createUserService(),
	tasks: new CloudTasksQueue(createCloudTasksClient(), {
		projectId: config.projectId,
		location: config.location,
		prefix: config.queuePrefix,
		targetBaseUrl: config.targetBaseUrl,
		oidcServiceAccount: config.oidcServiceAccount,
	}),
	mailer,
	profiles: new InMemoryProfileStore(),
	failures: new InMemoryFailedTaskStore(),
	reminderDelaySeconds: config.reminderDelaySeconds,
});
// 手元で確かめやすいように、送ったメールも見られるようにする
app.get('/sent-mails', (c) => c.json(mailer.sent));

serve({ fetch: app.fetch, port: config.port }, () => {
	console.log(`Listening on http://localhost:${config.port}`);
	console.log(`Cloud Tasks will call ${config.targetBaseUrl}/tasks/*`);
});
