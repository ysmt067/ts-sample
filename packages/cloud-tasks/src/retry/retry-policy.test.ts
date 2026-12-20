import { describe, expect, it } from 'vitest';
import {
	type RetryPolicy,
	backoffSeconds,
	judgeFinality,
	retrySchedule,
	toRetryConfig,
} from './retry-policy';

const policy = (overrides: Partial<RetryPolicy> = {}): RetryPolicy => ({
	maxAttempts: 5,
	minBackoffSeconds: 10,
	maxBackoffSeconds: 300,
	maxDoublings: 3,
	maxRetryDurationSeconds: 0,
	...overrides,
});

describe('backoffSeconds（再試行までの待ち時間）', () => {
	it('proto のコメントの例と同じ並びになる（倍にした後は線形に伸び、上限で頭打ち）', () => {
		const p = policy({ maxAttempts: -1 });
		const waits = Array.from({ length: 8 }, (_, i) => backoffSeconds(p, i + 1));
		expect(waits).toEqual([10, 20, 40, 80, 160, 240, 300, 300]);
	});

	it('maxDoublings が 0 なら、最初から線形に伸びる', () => {
		const p = policy({ minBackoffSeconds: 1, maxDoublings: 0 });
		const waits = Array.from({ length: 4 }, (_, i) => backoffSeconds(p, i + 1));
		expect(waits).toEqual([1, 2, 3, 4]);
	});

	it('エミュレーターとの違い: エミュレーターでは 1, 2, 4, 4 になる設定が、本物では 1, 2, 4, 8 になる', () => {
		const p = policy({
			minBackoffSeconds: 1,
			maxBackoffSeconds: 10,
			maxDoublings: 2,
		});
		const waits = Array.from({ length: 5 }, (_, i) => backoffSeconds(p, i + 1));
		expect(waits).toEqual([1, 2, 4, 8, 10]);
	});

	it('再試行の番号は 1 から数える', () => {
		expect(() => backoffSeconds(policy(), 0)).toThrow(RangeError);
	});
});

describe('retrySchedule（再試行の予定）', () => {
	it('maxAttempts は最初の試行を含むので、再試行は maxAttempts - 1 回', () => {
		expect(retrySchedule(policy())).toEqual([
			{ retryNumber: 1, waitSeconds: 10, elapsedSeconds: 10 },
			{ retryNumber: 2, waitSeconds: 20, elapsedSeconds: 30 },
			{ retryNumber: 3, waitSeconds: 40, elapsedSeconds: 70 },
			{ retryNumber: 4, waitSeconds: 80, elapsedSeconds: 150 },
		]);
	});

	it('maxAttempts が -1（無制限）なら、limit 回分だけ返す', () => {
		expect(retrySchedule(policy({ maxAttempts: -1 }), 3)).toHaveLength(3);
	});

	it('maxAttempts が 1 なら、再試行しない', () => {
		expect(retrySchedule(policy({ maxAttempts: 1 }))).toEqual([]);
	});
});

describe('judgeFinality（最後の試行かどうか）', () => {
	const now = new Date('2026-01-01T00:10:00Z');

	it('期限がなければ、回数だけで判断できる', () => {
		const p = policy({ maxAttempts: 3 });
		expect(judgeFinality(p, { retryCount: 0, now })).toBe('will-retry');
		expect(judgeFinality(p, { retryCount: 1, now })).toBe('will-retry');
		expect(judgeFinality(p, { retryCount: 2, now })).toBe('final');
	});

	it('期限があると、回数を使い切っても期限までは再試行が続く（両方を満たして初めて止まる）', () => {
		const p = policy({ maxAttempts: 3, maxRetryDurationSeconds: 3600 });
		const firstAttemptAt = new Date('2026-01-01T00:00:00Z'); // 10分前
		expect(judgeFinality(p, { retryCount: 2, firstAttemptAt, now })).toBe(
			'will-retry',
		);
		const later = new Date('2026-01-01T01:00:00Z'); // 1時間後
		expect(
			judgeFinality(p, { retryCount: 2, firstAttemptAt, now: later }),
		).toBe('final');
	});

	it('期限を過ぎていても、回数が残っていれば再試行が続く', () => {
		const p = policy({ maxAttempts: 3, maxRetryDurationSeconds: 60 });
		const firstAttemptAt = new Date('2026-01-01T00:00:00Z');
		expect(judgeFinality(p, { retryCount: 1, firstAttemptAt, now })).toBe(
			'will-retry',
		);
	});

	it('期限があるのに最初の試行の時刻が分からなければ、判断できない', () => {
		const p = policy({ maxAttempts: 3, maxRetryDurationSeconds: 3600 });
		expect(judgeFinality(p, { retryCount: 2, now })).toBe('unknown');
	});

	it('回数が無制限なら、期限だけで判断する', () => {
		const p = policy({ maxAttempts: -1, maxRetryDurationSeconds: 60 });
		const firstAttemptAt = new Date('2026-01-01T00:00:00Z');
		expect(judgeFinality(p, { retryCount: 100, firstAttemptAt, now })).toBe(
			'final',
		);
	});

	it('回数も期限も無制限なら、最後の試行にはならない（保持期間の上限まで続く）', () => {
		const p = policy({ maxAttempts: -1, maxRetryDurationSeconds: 0 });
		expect(judgeFinality(p, { retryCount: 1000, now })).toBe('will-retry');
	});
});

describe('toRetryConfig', () => {
	it('Cloud Tasks の RetryConfig（Duration は秒）に変換する', () => {
		expect(toRetryConfig(policy())).toEqual({
			maxAttempts: 5,
			minBackoff: { seconds: 10 },
			maxBackoff: { seconds: 300 },
			maxDoublings: 3,
			maxRetryDuration: { seconds: 0 },
		});
	});
});
