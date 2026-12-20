import type { protos } from '@google-cloud/tasks';

/**
 * キューの再試行の設定（Cloud Tasks の RetryConfig を、秒の数値で表したもの）
 *
 * 各項目の意味は、@google-cloud/tasks に同梱されている proto のコメント（API リファレンスの元）による。
 */
export type RetryPolicy = {
	/** 最初の試行を含む最大の試行回数。-1 は無制限 */
	maxAttempts: number;
	/** 再試行までの待ち時間の下限（秒） */
	minBackoffSeconds: number;
	/** 再試行までの待ち時間の上限（秒） */
	maxBackoffSeconds: number;
	/** 待ち時間を倍にする回数。使い切った後は線形に伸びる */
	maxDoublings: number;
	/** 最初の試行から数えた、再試行を続ける期限（秒）。0 は無制限 */
	maxRetryDurationSeconds: number;
};

/**
 * n 回目の再試行の前に待つ時間（秒）
 *
 * minBackoff から始めて maxDoublings 回だけ倍にし、その後は「最後に倍にした値」ずつ線形に伸ばし、
 * maxBackoff で頭打ちにする。proto のコメントの例（min 10s / max 300s / maxDoublings 3）では
 * 10s, 20s, 40s, 80s, 160s, 240s, 300s, 300s… になる。
 *
 * エミュレーターは線形に伸ばす部分を実装していない（倍にし終えたら一定になる）ので、
 * 実際の待ち時間はこの関数の単体テストと、本物の GCP で確かめる。
 *
 * @param retryNumber 何回目の再試行か（1 から数える）
 */
export function backoffSeconds(
	policy: RetryPolicy,
	retryNumber: number,
): number {
	if (!Number.isInteger(retryNumber) || retryNumber < 1)
		throw new RangeError(`retryNumber must be >= 1: ${retryNumber}`);
	const { minBackoffSeconds: min, maxDoublings: d } = policy;
	const raw =
		retryNumber <= d + 1
			? min * 2 ** (retryNumber - 1)
			: min * 2 ** d * (retryNumber - d);
	return Math.min(raw, policy.maxBackoffSeconds);
}

/**
 * 1回目の試行が失敗した後の再試行の予定（最初の試行からの経過秒）
 *
 * maxAttempts だけを見て数える（期限による延長・打ち切りは含めない）。
 * maxAttempts が -1（無制限）のときは limit 回分だけ返す。
 */
export function retrySchedule(
	policy: RetryPolicy,
	limit = 20,
): { retryNumber: number; waitSeconds: number; elapsedSeconds: number }[] {
	const retries =
		policy.maxAttempts === -1 ? limit : Math.max(policy.maxAttempts - 1, 0);
	let elapsedSeconds = 0;
	return Array.from({ length: Math.min(retries, limit) }, (_, i) => {
		const waitSeconds = backoffSeconds(policy, i + 1);
		elapsedSeconds += waitSeconds;
		return { retryNumber: i + 1, waitSeconds, elapsedSeconds };
	});
}

export type Finality =
	/** この試行が失敗したら、もう再試行されない */
	| 'final'
	/** この試行が失敗しても、まだ再試行される */
	| 'will-retry'
	/** ハンドラーが知っている情報だけでは判断できない */
	| 'unknown';

/**
 * この試行が最後の試行かどうかを判断する
 *
 * Cloud Tasks は maxAttempts と maxRetryDuration の「両方」を満たしたときに再試行をやめる
 * （回数を使い切っても、期限までは続く）。無制限（-1 / 0）の上限は条件に含めない、と解釈している。
 * どちらも無制限なら、タスクの保持期間の上限まで再試行が続く。
 *
 * 期限の判断には最初の試行の時刻が要るが、Cloud Tasks はそれをヘッダーで渡さない
 * （TaskETA は「この」試行の予定時刻）。呼び出し側が知らなければ 'unknown' を返す。
 */
export function judgeFinality(
	policy: RetryPolicy,
	attempt: { retryCount: number; firstAttemptAt?: Date; now: Date },
): Finality {
	const hasAttemptLimit = policy.maxAttempts > 0;
	const hasDurationLimit = policy.maxRetryDurationSeconds > 0;
	if (!hasAttemptLimit && !hasDurationLimit) return 'will-retry';

	if (hasAttemptLimit && attempt.retryCount + 1 < policy.maxAttempts)
		return 'will-retry';
	if (!hasDurationLimit) return 'final';

	if (!attempt.firstAttemptAt) return 'unknown';
	const elapsedSeconds =
		(attempt.now.getTime() - attempt.firstAttemptAt.getTime()) / 1000;
	return elapsedSeconds >= policy.maxRetryDurationSeconds
		? 'final'
		: 'will-retry';
}

/** キューを作るときに渡す RetryConfig に変換する */
export function toRetryConfig(
	policy: RetryPolicy,
): protos.google.cloud.tasks.v2.IRetryConfig {
	return {
		maxAttempts: policy.maxAttempts,
		minBackoff: { seconds: policy.minBackoffSeconds },
		maxBackoff: { seconds: policy.maxBackoffSeconds },
		maxDoublings: policy.maxDoublings,
		maxRetryDuration: { seconds: policy.maxRetryDurationSeconds },
	};
}
