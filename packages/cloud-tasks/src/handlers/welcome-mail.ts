import type { WelcomeMailPayload } from '../payloads';
import type { Mailer, TaskContext } from '../services';

/**
 * ウェルカムメールを送るハンドラー
 *
 * Cloud Tasks は同じタスクを2回以上実行することがある（少なくとも1回の実行）。
 * 再試行でも同じことが起きる: 送信には成功したが、応答を返す前に落ちたり dispatchDeadline を過ぎたりすると、
 * Cloud Tasks からは失敗に見えて再試行される。
 * そこで、キューとタスクの名前を冪等キーとしてメール送信 API に渡し、何度実行されても1通にする。
 *
 * 送信 API の失敗（HttpStatusError）はそのまま投げる。一時的か恒久的かは retry/decide.ts で分ける。
 */
export function createWelcomeMailHandler(deps: { mailer: Mailer }) {
	return async (payload: WelcomeMailPayload, context: TaskContext) => {
		const { user } = payload;
		await deps.mailer.send({
			to: user.email,
			subject: 'ようこそ',
			body: `${user.name} さん、登録ありがとうございます。`,
			idempotencyKey: `${context.queueName}/${context.taskName}`,
		});
		return 'sent' as const;
	};
}
