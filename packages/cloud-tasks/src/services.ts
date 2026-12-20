import { HttpStatusError } from './retry/decide';
import type { TaskHeaders } from './task-headers';

/** 外部のメール送信 API */
export interface Mailer {
	/**
	 * idempotencyKey が同じ送信は1通にまとめてくれる前提（多くのメール送信 API が冪等キーを受け付ける）。
	 * 失敗したら HttpStatusError を投げる（ステータスコードで一時的か恒久的かを分ける）
	 */
	send(mail: {
		to: string;
		subject: string;
		body: string;
		idempotencyKey: string;
	}): Promise<void>;
}

export type Mail = Parameters<Mailer['send']>[0];

/**
 * メール送信 API のフェイク
 *
 * - idempotencyKey ごとに1通だけ送ったことにする
 * - failFirst: 冪等キーごとに、最初の N 回は 503 で失敗する（一時的な失敗と再試行を試すため）
 * - rejectDomains: このドメイン宛ては 400 で失敗する（恒久的な失敗を試すため）
 */
export class FakeMailer implements Mailer {
	readonly sent: Mail[] = [];
	private readonly attempts = new Map<string, number>();

	constructor(
		private readonly options: {
			failFirst?: number;
			rejectDomains?: string[];
		} = {},
	) {}

	async send(mail: Mail) {
		const domain = mail.to.split('@')[1];
		if (this.options.rejectDomains?.includes(domain))
			throw new HttpStatusError(400, `Invalid recipient: ${mail.to}`);

		const attempt = (this.attempts.get(mail.idempotencyKey) ?? 0) + 1;
		this.attempts.set(mail.idempotencyKey, attempt);
		if (attempt <= (this.options.failFirst ?? 0))
			throw new HttpStatusError(503, 'Mail API is temporarily unavailable');

		if (this.sent.some((m) => m.idempotencyKey === mail.idempotencyKey)) return;
		this.sent.push(mail);
	}
}

/** プロフィールの入力状況 */
export interface ProfileStore {
	complete(userId: string): Promise<void>;
	isCompleted(userId: string): Promise<boolean>;
}

export class InMemoryProfileStore implements ProfileStore {
	private readonly completed = new Set<string>();
	async complete(userId: string) {
		this.completed.add(userId);
	}
	async isCompleted(userId: string) {
		return this.completed.has(userId);
	}
}

/**
 * 再試行しても成功しなかったタスクの記録（Dead Letter の代わり）
 *
 * Cloud Tasks には Dead Letter がなく、再試行を使い切ったタスクは削除される。
 * 調べたり、後でやり直したりできるように、ハンドラーが自分で記録しておく。
 * 本番では DB やログ（Cloud Logging のログベースのアラート）に残す。
 */
export type FailedTask = {
	kind: 'dropped' | 'gave-up';
	queueName: string;
	taskName: string;
	retryCount: number;
	reason: string;
	/** やり直せるように本文をそのまま残す */
	body: string;
	recordedAt: string;
};

export interface FailedTaskStore {
	record(failure: FailedTask): Promise<void>;
	list(): Promise<FailedTask[]>;
}

export class InMemoryFailedTaskStore implements FailedTaskStore {
	private readonly failures: FailedTask[] = [];
	async record(failure: FailedTask) {
		this.failures.push(failure);
	}
	async list() {
		return [...this.failures];
	}
}

/** ハンドラーに渡す、試行の情報 */
export type TaskContext = Pick<
	TaskHeaders,
	'queueName' | 'taskName' | 'retryCount'
>;
