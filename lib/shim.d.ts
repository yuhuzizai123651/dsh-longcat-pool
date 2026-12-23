/**
 * LongCat key 池的 Host 侧实现：目录缓存 + 循环 HTTP 服务 + 供应商注册。
 *
 * 为什么用「本地 shim」而不是自定义协议适配器
 * ------------------------------------------
 * DSH 的 `LlmAdapter` 需要自己实现完整的 StreamChunk 协议（文本/推理/工具调用
 * 增量、usage、finish），这是最容易出错、也最容易随 DSH 升级而漂移的一层。
 * dsh-workbuddy-connect 用一个已知可靠的技巧绕开它：在 127.0.0.1 上起一个
 * **说 OpenAI 线格式的本地 HTTP 服务**，让 pi-ai 现成的 `openai-completions`
 * 适配器去跟它说话，所有协议翻译都落在我们能完全掌控的这一层。
 *
 * 本插件沿用该架构，并在 shim 内部实现 key 轮换 + 429 降级：
 *
 *   DSH ──pi-ai(openai-completions)──▶ 127.0.0.1 shim ──轮换池──▶ api.longcat.chat
 *
 * 于是「屏蔽 429」对上层完全透明：pi-ai 只会看到一个偶尔慢一点、但从不返回
 * 429 的 OpenAI 兼容端点。
 */
import { DEFAULT_BASE_URL, type LongCatModel } from './catalog.js';
import { KeyPool } from './keypool.js';
import { type AttemptLog, type RotationOptions } from './rotate.js';
/**
 * 模型目录缓存。
 *
 * 启动时用内置基线，拿到有效 key 后异步刷新；刷新失败保留基线，
 * 因此「没有网络」和「key 还没填」都不会让插件不可用。
 */
export declare class ModelCatalog {
    private models;
    private lastFetchedAt;
    private lastError;
    current(): readonly LongCatModel[];
    status(): {
        source: 'builtin' | 'live';
        count: number;
        fetchedAt: number;
        error: string;
    };
    /**
     * 用一次成功的 `/v1/models` 响应替换目录；空结果视为失败（不覆盖基线）。
     *
     * `baselines` 必须与**发起这次请求的端点**一致（见 {@link builtinModelsFor}）。
     */
    apply(payload: unknown, baselines?: readonly LongCatModel[]): number;
    fail(message: string): void;
    /**
     * 丢开已拉取的目录，退回某个端点的内置基线。
     *
     * 切换端点时必须调用：上一个站拉回来的模型列表对新站毫无意义（国际站没有
     * `glm-5.2`、`deepseek-v4-flash` 这些模型），继续展示只会让用户选到必然 404
     * 的模型。退回基线后，新站的有效 key 会立刻触发一次刷新。
     */
    reset(endpointId: string): void;
}
export interface ShimOptions {
    pool: KeyPool;
    catalog: ModelCatalog;
    /** 上游 OpenAI 兼容根地址（含 `/v1`）。 */
    baseUrl: string;
    rotation?: Partial<RotationOptions>;
    logger?: {
        info(msg: string): void;
        warn(msg: string): void;
        error(msg: string): void;
    };
    /** 每次因 429/网络原因切换 key 时回调，供 UI 展示。 */
    onAttemptFailed?: (log: AttemptLog) => void;
    /**
     * 上游返回 400 时，把**实际发出去的请求体**记进日志。
     *
     * LongCat的 400 只回一句 `inference request is invalid`，不告诉你是哪个字段、
     * 也不回显请求体；历史上排查这类问题只能靠猜字段，效率极低。记录原始请求体后
     * 一眼就能定位。默认关闭（体积大且可能含用户内容），由 e2e / 排障时显式打开。
     */
    debugRequestOn400?: boolean;
    /**
     * 图像接口（`/v1/images/*`）单次上游请求超时（毫秒）。
     *
     * 生图/图生图（如 `longcat-u1.5-lite`）是非流式长耗时请求，默认至少 180 秒，
     * 避免高分辨率出图在对话默认的 60 秒被误判超时并重复重试。
     */
    imageRequestTimeoutMs?: number;
}
export interface Shim {
    ready: Promise<void>;
    baseUrl(): string;
    port(): number;
    /** 当前对外暴露的 API Key（DSH 自己也用它访问本服务）。 */
    token(): string;
    /**
     * 换一把对外密钥。
     *
     * 旧密钥**继续接受**：pi-ai 可能缓存了 `resolveApiKey` 的结果，切换瞬间在途的
     * 请求不该因此 401。持久化的密钥在启动装载完成后才拿到，正是走这条路径。
     */
    setToken(next: string): void;
    /** 当前上游根地址（切换端点后即为新值）。 */
    upstream(): string;
    /**
     * 切换上游端点（中国站 ⇄ 国际站）。
     *
     * 只换「请求发往哪里」：回环端口、对外密钥、key 池都不动。切换后是否重置目录
     * 由调用方决定（它才知道新端点该退回哪套基线）。
     */
    setUpstream(next: string): void;
    close(): Promise<void>;
}
/** 起一个只监听 127.0.0.1 的 OpenAI 兼容服务。 */
export declare function createShim(options: ShimOptions): Shim;
export { DEFAULT_BASE_URL };
