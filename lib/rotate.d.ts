/**
 * 轮换上游客户端：把「一次对话请求」变成「在 key 池上的一次带重试调度」。
 *
 * 关键不变量
 * ----------
 * - **只在响应开始吐字节之前换 key**。一旦 SSE 已经把内容写给下游，重试就会
 *   造成重复输出，因此流中途断开只能如实报错（`StreamInterrupted`）。
 * - 每一次尝试都从池里 acquire 一把，并在 finally 里 release，无论成败。
 * - 429 / 5xx 换 key 重试；401/403 按 key 处置；404/400 直接上报（换 key 无用）。
 */
import { type ClassifiedError } from './catalog.js';
import type { KeyPool } from './keypool.js';
/** 单次尝试的结果。 */
export type AttemptResult = {
    ok: true;
    response: Response;
    keyId: string;
    attempts: number;
} | {
    ok: false;
    error: ClassifiedError;
    keyId: string;
    attempts: number;
    poolExhausted: boolean;
};
export interface RotationOptions {
    /** 最多尝试几把 key（含第一次）。 */
    maxAttempts: number;
    /** 等待可用 key 的总预算（毫秒）。 */
    acquireTimeoutMs: number;
    /** 单次上游请求的建连+首字节超时（毫秒）。 */
    requestTimeoutMs: number;
    /** 是否把 5xx 也算作可跨 key 重试。 */
    retryServerErrors: boolean;
}
export declare const DEFAULT_ROTATION: RotationOptions;
/** 流已经开始吐字节后中断 —— 不能安全重试（会造成重复输出）。 */
export declare class StreamInterruptedError extends Error {
    constructor(message: string);
}
/** 一个可用的 key 快照，供 UI / 日志展示。 */
export interface AttemptLog {
    keyId: string;
    status: number;
    kind: string;
    message: string;
    at: number;
}
/**
 * 在 key 池上执行一次请求，遇 429 自动换 key。
 *
 * 返回值可能是一个成功的 `Response`（此时调用方负责消费 body），或一个最终错误。
 */
export declare function requestWithRotation(pool: KeyPool, options: RotationOptions, send: (apiKey: string, signal: AbortSignal) => Promise<Response>, hooks?: {
    /** 每次失败切换时回调，便于把「换了哪把 key」写入日志/UI。 */
    onAttemptFailed?: (log: AttemptLog) => void;
    /** 外部取消信号。 */
    signal?: AbortSignal;
}): Promise<AttemptResult>;
