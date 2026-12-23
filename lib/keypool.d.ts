/**
 * Key 轮换池：多把LongCat key 的调度、冷却与统计。
 *
 * 移植自 st-rotator 的 `keypool.py`，保留其核心设计要点：
 *
 * 1. 每把 key 独立维护状态：healthy / cooldown / invalid，外加最近 60s 的
 *    请求时间窗，用于本地 RPM 预限流（主动避开而不是被动挨打）。
 * 2. `acquire()` 返回一把被「占用」的 key，调用方必须在 finally 里 `release()`；
 *    等待挂在 Promise 上，key 一恢复可用立刻唤醒，不做无谓轮询。
 * 3. 429 走指数退避 + 抖动冷却；401/403 直接标记失效并排除，避免在坏 key 上
 *    反复空转；5xx / 网络超时只做短冷却（不是 key 的错，也不累计退避）。
 * 4. 单线程事件循环下无需锁，但跨 await 的状态变更都集中在本类内，保持可审计。
 *
 * 与 st-rotator 的一处关键差异：那里 429 会连带冷却整个账号下的所有 key
 * （account 级联动）。LongCat的 tpm/rpm 限流是**按 key** 计的，多把 key 往往属于
 * 同一账号；若整账号联动冷却，池子会瞬间全部静默，轮换就失去意义。因此这里
 * 默认只冷却**出错的那一把**，把额度均摊出去 —— 这正是轮换池的价值所在。
 */
export type KeyStatus = 'healthy' | 'cooldown' | 'invalid';
export interface KeyStats {
    requests: number;
    successes: number;
    failures: number;
    rateLimited: number;
    serverErrors: number;
    clientErrors: number;
    totalLatencyMs: number;
}
export interface KeySnapshot {
    id: string;
    key: string;
    status: KeyStatus;
    cooldownRemaining: number;
    inflight: number;
    consecutiveFailures: number;
    rpmWindow: string;
    lastError: string;
    stats: KeyStats & {
        successRate: number;
        avgLatencyMs: number;
    };
}
export interface CooldownConfig {
    /** 429 首次冷却基数（秒）。 */
    base: number;
    /** 每次连续 429 的冷却倍数。 */
    factor: number;
    /** 冷却上限（秒）。 */
    max: number;
    /** 抖动比例，避免多把 key 同时解冻造成尖峰。 */
    jitter: number;
    /** 401/403 失效后多久自动复探（秒）；0 表示永不自动复活。 */
    invalidTtl: number;
    /** 5xx / 网络错误的短冷却（秒）。 */
    serverError: number;
}
export declare const DEFAULT_COOLDOWN: CooldownConfig;
/** 脱敏展示：日志里永远不要出现完整 key，但要能区分是哪一把。 */
export declare function maskKey(key: string): string;
/**
 * 给一把 key 生成稳定短标识（sha256 前 12 位）。
 *
 * 为什么需要它：控制台只拿到脱敏后的 key，而脱敏值可能撞车（两把 key 恰好首尾
 * 相同）。要精确地「测试/删除某一把」，就需要一个既能唯一定位、又不泄漏原文的标识。
 */
export declare function keyIdOf(key: string): string;
interface KeyEntry {
    key: string;
    status: KeyStatus;
    cooldownUntil: number;
    consecutiveFailures: number;
    inflight: number;
    lastUsed: number;
    lastError: string;
    stats: KeyStats;
    /** 最近 60s 内的发起时间戳（epoch ms）。 */
    window: number[];
}
export declare class NoAvailableKeyError extends Error {
    readonly retryAfterMs: number;
    constructor(message: string, retryAfterMs?: number);
}
export declare class AllKeysInvalidError extends Error {
    constructor(message: string);
}
/**
 * 多 key 轮换池。
 *
 * 事件循环单线程，因此这里用一个「版本号 + 等待者队列」代替 Python 的
 * Condition：任何状态变更都会 bump 版本号并唤醒所有等待者重新评估。
 */
export declare class KeyPool {
    private entries;
    private cursor;
    private version;
    private waiters;
    private cooldown;
    /** 每把 key 的本地 RPM 上限；null 表示不限流。 */
    private rpmLimit;
    /** 每把 key 的并发上限；防止并发风暴把配额瞬间打爆。 */
    private maxConcurrency;
    constructor(keys?: readonly string[], options?: {
        cooldown?: Partial<CooldownConfig>;
        rpmLimit?: number | null;
        maxConcurrency?: number;
    });
    get size(): number;
    keys(): string[];
    has(key: string): boolean;
    /** 按明文或 keyId 查找。 */
    find(identifier: string): KeyEntry | undefined;
    /** 加一把 key；已存在则返回 false。 */
    addKey(key: string): boolean;
    /** 移除一把 key（可用明文或 keyId）。在途请求持有自己的 entry，照常 release。 */
    removeKey(identifier: string): boolean;
    clear(): void;
    /**
     * 取一把可用 key。
     *
     * @param exclude 本轮不要使用的 key 明文集合（例如刚被判 429 的）。
     * @param timeoutMs 最长等待毫秒；到点仍无可用 key 抛 NoAvailableKeyError。
     */
    acquire(options?: {
        exclude?: ReadonlySet<string>;
        timeoutMs?: number;
    }): Promise<KeyEntry>;
    /**
     * 归还 key（只减 inflight，不改变健康状态）。
     *
     * 注意：被 removeKey 移除的 entry 不在池内，但仍需正常递减 —— 这里直接操作
     * 传入的 entry 对象，因此移除后归还同样安全。
     */
    release(entry: KeyEntry): void;
    private reserve;
    /** round_robin：按池内顺序轮转，配额均摊最均匀。 */
    private pick;
    reportSuccess(entry: KeyEntry, latencyMs?: number): void;
    /** 记录一次 429，返回实际冷却毫秒数。 */
    reportRateLimit(entry: KeyEntry, retryAfterMs?: number): number;
    /** 记录一次 5xx / 网络超时：短冷却，不累计退避次数。 */
    reportServerError(entry: KeyEntry, detail?: string): number;
    /** 记录一次凭据失效（401/403）。 */
    reportInvalid(entry: KeyEntry, detail?: string): void;
    /** 记录一次业务错误（400/404 等）—— 不是 key 的问题，只计数。 */
    reportClientError(entry: KeyEntry, detail?: string): void;
    /** 复活被判失效的 key（清冷却、清连续失败）。返回复活数量。 */
    reviveInvalid(): number;
    private isUsable;
    private availableAt;
    /** 本地 RPM 窗口何时才腾出额度（0 表示当前就有额度）。 */
    private rpmBlockedUntil;
    private prune;
    /** 把冷却到期的 key 复活。 */
    private refresh;
    /** 还需要等多久才可能有 key 可用（0 表示只是并发打满，等 release 通知）。 */
    private nextWait;
    private describe;
    private notify;
    /**
     * 睡到「被唤醒」或超时。
     *
     * 用版本号快照而不是轮询：任何 report / release / addKey 都会 bump 版本并唤醒，
     * 因此 key 一恢复可用就立刻继续，不会白等到超时。
     */
    private sleepUntilChanged;
    snapshot(): KeySnapshot[];
    summary(): {
        total: number;
        healthy: number;
        cooldown: number;
        invalid: number;
        inflight: number;
    };
    /**
     * 调整本地 RPM 预限流上限（运行期可改）。
     *
     * 为什么要它：两个端点（中国站 / 国际站）的限流额度并不相同，而插件允许在
     * 设置卡片里切换端点。若不随之调整，换站只会换地址，额度仍压在旧值上。
     * 传 null 表示不限制。
     */
    setRpmLimit(limit: number | null): void;
    get rpmLimitValue(): number | null;
    /** 调整每把 key 的并发上限（运行期可改）。 */
    setMaxConcurrency(value: number): void;
    get maxConcurrencyValue(): number;
    /**
     * 清空冷却与失效标记，重新给每把 key 一次机会。
     *
     * 切换端点时使用：冷却/失效是针对旧端点记下的上游行为，新端点的额度与套餐
     * 都不同，带着旧标记进新站会让刚切过去的几分钟内一把 key 都用不了。
     * key 本身与累计统计（请求数 / 成功率）保留 —— 那些是事实，不该被抹掉。
     */
    resetHealth(): number;
    /** 当前是否有任何 key 立即可用（不等待）。 */
    anyUsable(): boolean;
}
export {};
