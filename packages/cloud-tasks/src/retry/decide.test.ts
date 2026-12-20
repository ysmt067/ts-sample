import { describe, expect, it } from 'vitest';
import {
	HttpStatusError,
	PermanentError,
	classifyError,
	decide,
} from './decide';

describe('classifyError（一時的か恒久的か）', () => {
	it.each([
		[new PermanentError('user not found'), 'permanent'],
		[new HttpStatusError(400), 'permanent'],
		[new HttpStatusError(404), 'permanent'],
		[new HttpStatusError(408), 'transient'],
		[new HttpStatusError(429), 'transient'],
		[new HttpStatusError(500), 'transient'],
		[new HttpStatusError(503), 'transient'],
		[new Error('ECONNRESET'), 'transient'],
		['thrown string', 'transient'],
	])('%s → %s', (error, kind) => {
		expect(classifyError(error)).toBe(kind);
	});
});

describe('decide（Cloud Tasks に返す応答）', () => {
	it('成功したら 200 を返し、タスクを完了させる', () => {
		expect(decide({ ok: true }, 'will-retry')).toEqual({
			kind: 'succeeded',
			status: 200,
		});
	});

	it('本文が不正なら、最後の試行でなくても 200 を返して捨てる（何度届いても直らないため）', () => {
		expect(
			decide({ ok: false, invalid: 'user: Required' }, 'will-retry'),
		).toEqual({ kind: 'dropped', status: 200, reason: 'user: Required' });
	});

	it('恒久的な失敗は 200 を返して再試行させない', () => {
		const decision = decide(
			{ ok: false, error: new HttpStatusError(400) },
			'will-retry',
		);
		expect(decision).toMatchObject({ kind: 'dropped', status: 200 });
	});

	it('一時的な失敗は 503 を返して再試行させる', () => {
		const decision = decide(
			{ ok: false, error: new HttpStatusError(503) },
			'will-retry',
		);
		expect(decision).toMatchObject({ kind: 'retry', status: 503 });
	});

	it('最後の試行での一時的な失敗は gave-up（記録する）。応答は 503 のまま', () => {
		const decision = decide(
			{ ok: false, error: new Error('timeout') },
			'final',
		);
		expect(decision).toEqual({
			kind: 'gave-up',
			status: 503,
			reason: 'Error: timeout',
		});
	});

	it('最後かどうか判断できないときは、再試行が残っているものとして扱う', () => {
		const decision = decide(
			{ ok: false, error: new Error('timeout') },
			'unknown',
		);
		expect(decision).toMatchObject({ kind: 'retry', finality: 'unknown' });
	});
});
