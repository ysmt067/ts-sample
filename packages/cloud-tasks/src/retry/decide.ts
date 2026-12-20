import type { Finality } from './retry-policy';

/**
 * 恒久的な失敗を表すエラー
 *
 * 何度再試行しても結果が変わらない失敗（宛先のユーザーが存在しない、など）は、これを投げて知らせる。
 * それ以外のエラーは、一時的な失敗として扱う（分からないものは再試行したほうが安全なため）。
 */
export class PermanentError extends Error {
	override name = 'PermanentError';
}

/**
 * 外部 API の HTTP エラー。ステータスコードで一時的か恒久的かを分ける
 */
export class HttpStatusError extends Error {
	override name = 'HttpStatusError';
	constructor(
		readonly status: number,
		message = `HTTP ${status}`,
	) {
		super(message);
	}
}

export type FailureKind = 'transient' | 'permanent';

/**
 * エラーを一時的な失敗と恒久的な失敗に分ける
 *
 * - PermanentError → 恒久的
 * - HttpStatusError: 408（タイムアウト）・429（流量超過）・5xx → 一時的、それ以外の 4xx → 恒久的
 * - それ以外 → 一時的
 */
export function classifyError(error: unknown): FailureKind {
	if (error instanceof PermanentError) return 'permanent';
	if (error instanceof HttpStatusError) {
		const { status } = error;
		if (status === 408 || status === 429 || status >= 500) return 'transient';
		if (status >= 400) return 'permanent';
	}
	return 'transient';
}

/**
 * ハンドラーの結果から、Cloud Tasks に返す応答を決める
 *
 * Cloud Tasks は 2xx 以外（または dispatchDeadline 内に応答しない）を失敗とみなし、キューの設定に従って再試行する。
 */
export type Decision =
	/** 成功 → 2xx。タスクは完了する */
	| { kind: 'succeeded'; status: 200 }
	/** 恒久的な失敗 → 2xx を返して再試行させず、記録だけ残す */
	| { kind: 'dropped'; status: 200; reason: string }
	/** 一時的な失敗 → 5xx を返して再試行させる */
	| { kind: 'retry'; status: 503; reason: string; finality: Finality }
	/**
	 * 最後の試行での一時的な失敗 → 記録してから 5xx を返す（Dead Letter の代わり）
	 *
	 * 2xx ではなく 5xx を返すのは、
	 * - Cloud Tasks 側でも「失敗したタスク」として見えるようにするため
	 * - 判断が外れていて再試行が残っていた場合に、その再試行を潰さないため
	 */
	| { kind: 'gave-up'; status: 503; reason: string };

export type Outcome =
	| { ok: true }
	| { ok: false; error: unknown }
	/** 本文やヘッダーが不正（何度届いても直らない） */
	| { ok: false; invalid: string };

export function decide(outcome: Outcome, finality: Finality): Decision {
	if (outcome.ok) return { kind: 'succeeded', status: 200 };
	if ('invalid' in outcome)
		return { kind: 'dropped', status: 200, reason: outcome.invalid };

	const reason = String(outcome.error);
	if (classifyError(outcome.error) === 'permanent')
		return { kind: 'dropped', status: 200, reason };
	return finality === 'final'
		? { kind: 'gave-up', status: 503, reason }
		: { kind: 'retry', status: 503, reason, finality };
}
