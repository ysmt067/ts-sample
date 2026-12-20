import type { ProfileReminderPayload } from '../payloads';
import type { Mailer, ProfileStore, TaskContext } from '../services';

/**
 * プロフィールの入力を促すリマインダーのハンドラー
 *
 * プロフィールを入力したらタスクを削除して取り消すが、取り消しが間に合わないことがある
 * （削除の直前に配信が始まった、削除に失敗した、など）。
 * そのため、実行時にもう一度プロフィールの状態を確かめ、入力済みなら何もしない。
 */
export function createProfileReminderHandler(deps: {
	mailer: Mailer;
	profiles: ProfileStore;
}) {
	return async (payload: ProfileReminderPayload, context: TaskContext) => {
		const { user } = payload;
		if (await deps.profiles.isCompleted(user.id)) return 'skipped' as const;
		await deps.mailer.send({
			to: user.email,
			subject: 'プロフィールを入力しましょう',
			body: `${user.name} さん、プロフィールがまだ入力されていません。`,
			idempotencyKey: `${context.queueName}/${context.taskName}`,
		});
		return 'sent' as const;
	};
}
