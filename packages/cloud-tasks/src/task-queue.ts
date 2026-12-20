import { createHash } from 'node:crypto';
import type { CloudTasksClient, protos } from '@google-cloud/tasks';
import type { ProfileReminderPayload, WelcomeMailPayload } from './payloads';
import {
	ALREADY_EXISTS,
	NOT_FOUND,
	type QueueKey,
	type QueueLocation,
	grpcCode,
	queueDefinitions,
	queuePath,
} from './queues';

/**
 * アプリから見た「タスクを積む・取り消す」操作
 *
 * HTTP の受け口（app.ts）はこのインターフェースだけに依存させ、
 * 単体テストでは InMemoryTaskQueue、実際には CloudTasksQueue を使う。
 */
export interface TaskQueue {
	enqueueWelcomeMail(payload: WelcomeMailPayload): Promise<void>;
	/** 同じユーザーのリマインダーが既に積まれていれば 'already-scheduled' */
	scheduleProfileReminder(
		payload: ProfileReminderPayload,
		delaySeconds: number,
	): Promise<'scheduled' | 'already-scheduled'>;
	/** 実行前なら取り消す。実行済み・取り消し済み・存在しなければ 'not-found' */
	cancelProfileReminder(userId: string): Promise<'cancelled' | 'not-found'>;
}

/**
 * リマインダーのタスク ID（ユーザーごとに1つ）
 *
 * 名前付きタスクにすると、同じ名前のタスクは ALREADY_EXISTS で弾かれるので二重に積まれない。
 * ユーザー ID をそのまま使わずハッシュにするのは、連番のように順に並ぶ ID が
 * Cloud Tasks のレイテンシーとエラー率を上げるため（ハッシュ化した ID が推奨されている）。
 */
export function profileReminderTaskId(userId: string): string {
	const hash = createHash('sha256').update(userId).digest('hex');
	return `reminder-${hash.slice(0, 32)}`;
}

export type CloudTasksQueueOptions = QueueLocation & {
	/** Cloud Tasks から見たハンドラーのベース URL（例: https://xxx.run.app） */
	targetBaseUrl: string;
	/** 指定すると、このサービスアカウントの OIDC トークンを Authorization ヘッダーに付けて配信させる */
	oidcServiceAccount?: string;
};

/** Cloud Tasks（またはエミュレーター）にタスクを積む */
export class CloudTasksQueue implements TaskQueue {
	constructor(
		private readonly client: CloudTasksClient,
		private readonly options: CloudTasksQueueOptions,
		private readonly now: () => number = Date.now,
	) {}

	async enqueueWelcomeMail(payload: WelcomeMailPayload) {
		await this.client.createTask({
			parent: this.queue('welcomeMail'),
			task: this.httpTask('welcomeMail', payload),
		});
	}

	async scheduleProfileReminder(
		payload: ProfileReminderPayload,
		delaySeconds: number,
	) {
		const runAt = this.now() + delaySeconds * 1000;
		try {
			await this.client.createTask({
				parent: this.queue('profileReminder'),
				task: {
					...this.httpTask('profileReminder', payload),
					name: this.reminderTaskName(payload.user.id),
					scheduleTime: {
						seconds: Math.floor(runAt / 1000),
						nanos: (runAt % 1000) * 1e6,
					},
				},
			});
			return 'scheduled' as const;
		} catch (error) {
			// 同じ名前のタスクがある（または最近まであった）
			if (grpcCode(error) === ALREADY_EXISTS) return 'already-scheduled';
			throw error;
		}
	}

	async cancelProfileReminder(userId: string) {
		try {
			await this.client.deleteTask({ name: this.reminderTaskName(userId) });
			return 'cancelled' as const;
		} catch (error) {
			if (grpcCode(error) === NOT_FOUND) return 'not-found';
			throw error;
		}
	}

	private queue(key: QueueKey) {
		return queuePath(this.client, this.options, key);
	}

	private reminderTaskName(userId: string) {
		return `${this.queue('profileReminder')}/tasks/${profileReminderTaskId(userId)}`;
	}

	private httpTask(
		key: QueueKey,
		payload: unknown,
	): protos.google.cloud.tasks.v2.ITask {
		const definition = (this.options.definitions ?? queueDefinitions)[key];
		const url = new URL(definition.path, this.options.targetBaseUrl).toString();
		return {
			httpRequest: {
				httpMethod: 'POST',
				url,
				headers: { 'Content-Type': 'application/json' },
				body: Buffer.from(JSON.stringify(payload)),
				oidcToken: this.options.oidcServiceAccount
					? { serviceAccountEmail: this.options.oidcServiceAccount }
					: undefined,
			},
			dispatchDeadline: { seconds: definition.dispatchDeadlineSeconds },
		};
	}
}

/** 単体テスト用: 積まれたタスクを記録するだけ */
export class InMemoryTaskQueue implements TaskQueue {
	readonly welcomeMails: WelcomeMailPayload[] = [];
	readonly reminders = new Map<
		string,
		{ payload: ProfileReminderPayload; delaySeconds: number }
	>();
	/** 実行済み・取り消し済みのタスク名（Cloud Tasks と同じく、しばらく再利用できない） */
	private readonly usedNames = new Set<string>();

	async enqueueWelcomeMail(payload: WelcomeMailPayload) {
		this.welcomeMails.push(payload);
	}

	async scheduleProfileReminder(
		payload: ProfileReminderPayload,
		delaySeconds: number,
	) {
		const id = profileReminderTaskId(payload.user.id);
		if (this.reminders.has(id) || this.usedNames.has(id))
			return 'already-scheduled' as const;
		this.reminders.set(id, { payload, delaySeconds });
		return 'scheduled' as const;
	}

	async cancelProfileReminder(userId: string) {
		const id = profileReminderTaskId(userId);
		if (!this.reminders.delete(id)) return 'not-found' as const;
		this.usedNames.add(id);
		return 'cancelled' as const;
	}
}
