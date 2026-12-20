import type { z } from 'zod';
import { decodePayload } from './payloads';
import { type Decision, type Outcome, decide } from './retry/decide';
import { type RetryPolicy, judgeFinality } from './retry/retry-policy';
import type { FailedTaskStore, TaskContext } from './services';
import { parseTaskHeaders } from './task-headers';

export interface Logger {
	info(message: string, meta?: Record<string, unknown>): void;
	warn(message: string, meta?: Record<string, unknown>): void;
	error(message: string, meta?: Record<string, unknown>): void;
}

export const consoleLogger: Logger = {
	info: (message, meta) => console.log(message, meta ?? ''),
	warn: (message, meta) => console.warn(message, meta ?? ''),
	error: (message, meta) => console.error(message, meta ?? ''),
};

export type TaskRoute<T> = {
	schema: z.ZodType<T>;
	/** このタスクのキューの再試行の設定（最後の試行の判断に使う） */
	retry: RetryPolicy;
	handle(payload: T, context: TaskContext): Promise<unknown>;
};

export type ProcessResult =
	| { status: 400; kind: 'rejected'; reason: string }
	| (Decision & { result?: unknown });

/**
 * Cloud Tasks から届いたリクエストを処理し、返すステータスコードを決める
 *
 * 1. ヘッダーを検証する（Cloud Tasks のヘッダーがなければ 400。Cloud Tasks からのリクエストではない）
 * 2. 本文を検証する（不正なら 200 を返して捨て、記録する）
 * 3. ハンドラーを呼ぶ
 * 4. 結果と「最後の試行かどうか」から応答を決め（retry/decide.ts）、捨てた・諦めたタスクは記録する
 */
export async function processTask<T>(
	request: { headers: Record<string, string | undefined>; body: string },
	route: TaskRoute<T>,
	deps: { failures: FailedTaskStore; logger?: Logger; now?: () => Date },
): Promise<ProcessResult> {
	const logger = deps.logger ?? consoleLogger;
	const now = deps.now?.() ?? new Date();

	const headers = parseTaskHeaders(request.headers);
	if (!headers.ok) {
		logger.warn('Rejected request without Cloud Tasks headers', {
			reason: headers.reason,
		});
		return { status: 400, kind: 'rejected', reason: headers.reason };
	}
	const { queueName, taskName, retryCount, executionCount, previousResponse } =
		headers.headers;
	const context: TaskContext = { queueName, taskName, retryCount };
	const meta = {
		queueName,
		taskName,
		retryCount,
		executionCount,
		previousResponse,
	};

	let outcome: Outcome;
	let result: unknown;
	const decoded = decodePayload(route.schema, request.body);
	if (!decoded.ok) {
		outcome = { ok: false, invalid: decoded.reason };
	} else {
		try {
			result = await route.handle(decoded.payload, context);
			outcome = { ok: true };
		} catch (error) {
			outcome = { ok: false, error };
		}
	}

	// 最初の試行の時刻はヘッダーで渡されないので渡さない（期限を設定したキューでは 'unknown' になる）
	const finality = judgeFinality(route.retry, { retryCount, now });
	const decision = decide(outcome, finality);

	switch (decision.kind) {
		case 'succeeded':
			logger.info('Task succeeded', { ...meta, result });
			return { ...decision, result };
		case 'retry':
			logger.warn('Task failed; Cloud Tasks will retry', {
				...meta,
				reason: decision.reason,
				finality: decision.finality,
			});
			return decision;
		case 'dropped':
		case 'gave-up':
			logger.error(
				decision.kind === 'dropped'
					? 'Task failed permanently; dropped'
					: 'Task failed on the final attempt; gave up',
				{ ...meta, reason: decision.reason },
			);
			await deps.failures.record({
				kind: decision.kind,
				queueName,
				taskName,
				retryCount,
				reason: decision.reason,
				body: request.body,
				recordedAt: now.toISOString(),
			});
			return decision;
	}
}
