import type { User } from '@ts-sample/user-domain';
import { z } from 'zod';

/**
 * タスクの本文（ペイロード）のスキーマ
 *
 * HTTP タスクの本文はただのバイト列なので、積む側と受ける側で同じスキーマを使って
 * 「積むときに作る」「受けたときに検証する」の両方をこのファイルに寄せる。
 */

const UserSchema = z.object({
	id: z.string(),
	email: z.string(),
	name: z.string(),
});

/** welcome-mail キュー: 登録直後にウェルカムメールを送る */
export const WelcomeMailPayloadSchema = z.object({
	user: UserSchema,
	/** タスクを積んだ時刻（ログに残す） */
	enqueuedAt: z.string().datetime(),
});
export type WelcomeMailPayload = z.infer<typeof WelcomeMailPayloadSchema>;

/** reminder キュー: 一定時間後に、プロフィールが未入力ならリマインドする */
export const ProfileReminderPayloadSchema = z.object({
	/** 宛先。実行時にユーザーを引き直さなくて済むように、積むときに入れておく */
	user: UserSchema,
	enqueuedAt: z.string().datetime(),
});
export type ProfileReminderPayload = z.infer<
	typeof ProfileReminderPayloadSchema
>;

export function createWelcomeMailPayload(
	user: User,
	now = new Date(),
): WelcomeMailPayload {
	return {
		user: { id: user.id, email: user.email, name: user.name },
		enqueuedAt: now.toISOString(),
	};
}

export function createProfileReminderPayload(
	user: User,
	now = new Date(),
): ProfileReminderPayload {
	return {
		user: { id: user.id, email: user.email, name: user.name },
		enqueuedAt: now.toISOString(),
	};
}

export type DecodeResult<T> =
	| { ok: true; payload: T }
	| { ok: false; reason: string };

/** 本文（JSON の文字列）をペイロードに変換する。形が不正なら理由を返す */
export function decodePayload<T>(
	schema: z.ZodType<T>,
	body: string,
): DecodeResult<T> {
	let json: unknown;
	try {
		json = JSON.parse(body);
	} catch {
		return { ok: false, reason: 'Body is not valid JSON' };
	}
	const parsed = schema.safeParse(json);
	return parsed.success
		? { ok: true, payload: parsed.data }
		: { ok: false, reason: formatIssues(parsed.error) };
}

export function formatIssues(error: z.ZodError): string {
	return error.issues
		.map((i) => `${i.path.join('.')}: ${i.message}`)
		.join(', ');
}
