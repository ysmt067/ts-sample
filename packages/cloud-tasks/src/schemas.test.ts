import { describe, expect, it } from 'vitest';
import {
	ProfileReminderPayloadSchema,
	WelcomeMailPayloadSchema,
	createProfileReminderPayload,
	createWelcomeMailPayload,
	decodePayload,
} from './payloads';
import { parseTaskHeaders } from './task-headers';

const user = { id: 'user-1', email: 'alice@example.com', name: 'Alice' };

describe('ペイロード', () => {
	it('作ったペイロードを JSON にして戻すと、同じペイロードになる', () => {
		const welcome = createWelcomeMailPayload(user);
		expect(
			decodePayload(WelcomeMailPayloadSchema, JSON.stringify(welcome)),
		).toEqual({ ok: true, payload: welcome });

		const reminder = createProfileReminderPayload(user.id);
		expect(
			decodePayload(ProfileReminderPayloadSchema, JSON.stringify(reminder)),
		).toEqual({ ok: true, payload: reminder });
	});

	it('JSON でない・スキーマに合わない本文は理由付きで弾く', () => {
		expect(decodePayload(WelcomeMailPayloadSchema, 'not json')).toEqual({
			ok: false,
			reason: 'Body is not valid JSON',
		});
		const result = decodePayload(
			WelcomeMailPayloadSchema,
			JSON.stringify({ user }),
		);
		expect(result).toEqual({ ok: false, reason: 'enqueuedAt: Required' });
	});
});

describe('parseTaskHeaders', () => {
	const required = {
		'X-CloudTasks-QueueName': 'welcome-mail',
		'X-CloudTasks-TaskName': '1234',
		'X-CloudTasks-TaskRetryCount': '2',
		'X-CloudTasks-TaskExecutionCount': '1',
		'X-CloudTasks-TaskETA': '1767225600.5',
	};

	it('必ず付くヘッダーを、数値や日時に変換して取り出す（名前の大文字・小文字は問わない）', () => {
		expect(parseTaskHeaders(required)).toEqual({
			ok: true,
			headers: {
				queueName: 'welcome-mail',
				taskName: '1234',
				retryCount: 2,
				executionCount: 1,
				eta: new Date('2026-01-01T00:00:00.500Z'),
				previousResponse: undefined,
				retryReason: undefined,
			},
		});
	});

	it('2回目以降にだけ付くヘッダーも取り出す', () => {
		const result = parseTaskHeaders({
			...required,
			'x-cloudtasks-taskpreviousresponse': '503',
			'x-cloudtasks-taskretryreason': 'Service Unavailable',
		});
		expect(result).toMatchObject({
			ok: true,
			headers: { previousResponse: 503, retryReason: 'Service Unavailable' },
		});
	});

	it('Cloud Tasks のヘッダーがない・値が不正なら弾く', () => {
		expect(parseTaskHeaders({}).ok).toBe(false);
		expect(
			parseTaskHeaders({ ...required, 'X-CloudTasks-TaskRetryCount': '-1' }).ok,
		).toBe(false);
	});
});
