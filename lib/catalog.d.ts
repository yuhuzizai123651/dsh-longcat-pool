/**
 * LongCat 模型目录与上游错误分类。
 *
 * 目录来自 `GET https://api.longcat.chat/openai/v1/models` 的实测结果（2026-12-23）。
 * 这里固化一份「保守基线」，用途有二：
 *   1. 插件启动时即可注册模型（不需要网络），实现真正的开箱可用；
 *   2. 拿到有效 key 后，用 `/v1/models` 的结果覆盖它，因此新模型无需改代码。
 */
export interface LongCatModel {
    id: string;
    name: string;
    contextWindow: number;
    maxTokens: number;
    /** 是否支持图片输入。 */
    supportsImages: boolean;
    /** 是否为「只推理」模型（无法关闭思考）。 */
    reasoning: boolean;
    /**
     * 基线窗口是否**覆盖**上游 `/v1/models` 的 `context_length`（issue #4）。
     *
     * 只给「实测确认上游报小了」的模型打开；默认 false（以上游为准，保住「新模型
     * 无需改代码」）。打开时必须在 {@link BUILTIN_MODELS} 的注释里写清实测依据与
     * 日期 —— 上游一旦把真实上限调小，这类覆盖就会变成超窗错误（400/413）的来源。
     *
     * 用户在设置页里给某个模型自定义的窗口优先级更高，见 index.ts 的 modelLimits。
     */
    contextWindowOverridesUpstream?: boolean;
    /**
     * 基线 `supportsImages` 是否**覆盖**上游 `/v1/models` 的 `input_modalities`。
     *
     * 只给「实测确认真实支持识图，但上游目录可能漏报 `image`」的模型打开；
     * 默认 false（以上游为准）。打开时必须在 {@link BUILTIN_MODELS} 注明实测日期与依据。
     */
    supportsImagesOverridesUpstream?: boolean;
}
/**
 * 内置基线目录（实测自 `GET https://api.longcat.chat/openai/v1/models`，2026-12-23）。
 *
 * 上游返回两个模型，都是 1M 上下文 / 256K 输出 / 支持图片输入。
 * 拿到 key 后插件会用 `/v1/models` 的结果覆盖它，因此新模型无需改代码。
 */
export declare const BUILTIN_MODELS: readonly LongCatModel[];
/** 端点标识。LongCat 只有一个端点：'openai'。 */
export type EndpointId = 'openai';
export interface LongCatEndpoint {
    id: EndpointId;
    /** 显示名（中英文一致：网页端点本身没有语言）。 */
    label: string;
    /** OpenAI 兼容根地址（含 `/v1`）。 */
    baseUrl: string;
}
/**
 * 可选的上游端点。
 *
 * LongCat分两个独立的 API 站点，**key 不通用**（在哪个站注册的 key 只能打哪个站），
 * 所以端点必须是用户自己的选择，不能靠「挨个试」自动判定 —— 拿 A 站的 key 打
 * B 站只会得到 401，而池子会把这把本来好用的 key 标成失效。
 *
 * 默认 'openai'。
 */
export declare const ENDPOINTS: readonly LongCatEndpoint[];
export declare const DEFAULT_ENDPOINT_ID: EndpointId;
/** 端点 id 归一；认不出来时回落到默认端点。 */
export declare function isEndpointId(value: unknown): boolean;
/** 按 id 取端点定义；未知 id 回落到默认端点。 */
export declare function endpointFor(id: unknown): LongCatEndpoint;
/** 默认上游根地址。 */
export declare const DEFAULT_BASE_URL: string;
export declare function builtinModelsFor(endpointId: unknown): readonly LongCatModel[];
/**
 * LongCat `reasoning_effort` 的合法拼写，按推理强度从弱到强排列。
 *
 * 上游的 400 原文把七档列得很全（`field ReasoningEffort invalid, should be one
 * of: none, minimal, low, medium, high, xhigh, max`），但**每个模型实际接受的
 * 子集不同**：`glm-5.3` 只认 `low / high / max`，发 `xhigh` 直接 400；而
 * `glm-5.2`、`deepseek-v4-flash` 七档全收（issue #3 的逐模型实测矩阵）。
 *
 * 所以「哪几个值安全」不是全局属性 —— 一张全局映射表无论怎么调都会踩到某一头。
 * 这里改成按模型维护词表，见 {@link MODEL_REASONING_EFFORTS}。
 */
export declare const REASONING_EFFORTS: readonly ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
/**
 * DSH（pi-ai）侧的思考档位名，同样从弱到强。
 *
 * 与 {@link REASONING_EFFORTS} 一一对应，只差一个拼写：DSH 的 `off` LongCat
 * 写作 `none`。
 */
export declare const THINKING_LEVELS: readonly ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
/**
 * 每个模型**实测**接受的上游 `reasoning_effort` 词表
 * （issue #3，2026-11-14 对 `api.longcat.chat` 逐个模型逐个档位实测，
 * 撞 429 的格子已重试排除）。
 *
 * 「未确认」的档位**不写进来**：写漏顶多把这一档就近归位到合法档，写多了会让
 * 整条链路每次都 400 —— 用户会直接无法使用该模型。
 *
 * 本表**按模型 id 查**，不依赖 {@link BUILTIN_MODELS}：`/v1/models` 动态目录里
 * 新出现的模型（例如目前还不在基线目录里的 `glm-5.3`）只要这里补一行就生效。
 *
 * 没列在这里的模型（新上架、或本文写作时还未实测的）走
 * {@link DEFAULT_REASONING_EFFORTS}；补词表是唯一需要做的维护动作。
 */
export declare const MODEL_REASONING_EFFORTS: Readonly<Record<string, readonly ReasoningEffort[]>>;
/**
 * 未实测模型的保守词表：只用**所有**实测模型都接受的拼写。
 *
 * 七档里只有 `low` / `high` 是全员交集（`glm-5.3` 缺
 * `none`/`minimal`/`medium`/`xhigh`，`kimi-k3` 缺 `max`，
 * `deepseek-flash` 缺 `xhigh`），因此用它永远不会撞 400。
 *
 * 代价是新模型的上限被压到 `high`。这是有意的取舍：新模型上线时先把词表补进
 * {@link MODEL_REASONING_EFFORTS}，而不是先让用户吃一轮 400。
 */
export declare const DEFAULT_REASONING_EFFORTS: readonly ReasoningEffort[];
/** 该模型的上游词表；未实测的模型返回保守默认表。 */
export declare function reasoningEffortsFor(modelId: string | undefined): readonly ReasoningEffort[];
/** 该模型是否有实测词表（决定清洗层敢不敢替调用方改档位）。 */
export declare function hasMeasuredReasoningEfforts(modelId: string | undefined): boolean;
/**
 * 把一个 DSH 档位翻译成该模型接受的**上游拼写**（就近归位）。
 *
 * 只给 shim 清洗层用：那是「已经收到一个不该出现的档位、必须改成合法值」的场合。
 * 注册给 pi-ai 的 `thinkingLevelMap` **不用**它 —— 声明能力时要如实写 `null`，
 * 而不是替用户挑一个替代档（见 {@link thinkingLevelMapFor}）。
 *
 * 规则（issue #3）：
 *   1. 词表里有同名档 → 直接用；
 *   2. `xhigh` / `max` 属于「饱和区」：用户明确要了「极高 / 最高」，缺档时由
 *      该模型最强的档承接，**不降级**（`glm-5.3` 的 `xhigh → max`）。`kimi-k3`
 *      的 `max → xhigh` 是它本来就没有更高档，不是我们改主意；
 *   3. 其余档（含 `off`）取词表内不超过它的最强档，没有更弱档就取最弱档 ——
 *      于是无法关闭思考的模型（`glm-5.3`）把 `off` 落成 `low`。
 */
export declare function thinkingEffortFor(modelId: string | undefined, level: ThinkingLevel): ReasoningEffort;
/**
 * 该模型注册进 pi-ai 时用的 `thinkingLevelMap`。
 *
 * **只有实测支持的档位给出拼写，其余一律 `null`**。`null` 在 pi-ai / DSH 里的
 * 含义就是「这个模型没有这一档」：`getSupportedThinkingLevels()` 会把它们从模型
 * 选择器里摘掉，于是 `glm-5.3` 的思考档下拉只剩 **Low / High / Max**（+`Default`）。
 *
 * 为什么不像早先那样「把缺档就近归位」（`xhigh → max`）：
 * 那样 UI 上仍然有 7 档，用户选 `Xhigh` 实际发的是 `max`、选 `Off` 实际发的是
 * `low` —— 看着能用，发出去的不是他选的东西，等于用 UI 撒谎。声明的能力应当
 * 与实际能力一致；**兜住非法值**的活交给 shim 清洗层（{@link coerceReasoningEffort}），
 * 那里是真的收到了一个不该出现的值才动手。
 *
 * 键一定要写全（包括 `null`）：pi-ai 对**缺失**键的处理是不对称的 —— 前五档视为
 * 「支持、用 provider 默认」，`xhigh`/`max` 视为「不支持」；显式给 `null` 才确定。
 */
export declare function thinkingLevelMapFor(modelId: string | undefined): Record<ThinkingLevel, ReasoningEffort | null>;
/** 清洗层的归一结果。 */
export interface ReasoningEffortCoercion {
    /** 应发给上游的合法拼写；`undefined` 表示认不出来（调用方应摘掉该字段）。 */
    value?: ReasoningEffort;
    /** 是否改写了调用方传进来的值。 */
    changed: boolean;
}
/**
 * 把请求体里的 `reasoning_effort` 规整到该模型接受的词表内（shim 清洗层用）。
 *
 * 和注册层不同，这里**只动已知模型的已知问题**：
 *   * 未实测的模型原样放行 —— 我们没有它的词表，猜一个只会把「上游如实报错」
 *     变成「上游收到了被我们悄悄改过的请求」，那正是 issue #2 批评过的做法；
 *   * 已知模型则按 {@link thinkingEffortFor} 就近归位，保证不发非法拼写。
 *
 * 认不出来的取值（拼写错误、将来新增的档位）返回 `value: undefined`，由调用方
 * 摘掉字段 —— 不发垃圾值去撞 400。
 */
export declare function coerceReasoningEffort(modelId: string | undefined, requested: string): ReasoningEffortCoercion;
/**
 * 某些模型的采样参数只有**唯一合法值**（2026-11-17 实测）。
 *
 * `kimi-k3` 收到 `temperature: 0`（或任何非 1 的值）直接 400：
 * `field Temperature invalid, only 1 is allowed for this model` —— 它根本
 * 不提供「调低随机性」这个能力。既然唯一能发的值就是 1，清洗层直接兜住，
 * 比让整轮对话失败要好；这不是篡改意图（没有别的值可选）。
 */
export declare const MODEL_FIXED_PARAMS: Readonly<Record<string, {
    temperature?: number;
}>>;
/** 该模型必须使用的固定采样参数；没有则返回 `undefined`。 */
export declare function fixedParamsFor(modelId: string | undefined): {
    temperature?: number;
} | undefined;
/**
 * 把 `/v1/models` 的原始响应解析成目录。
 *
 * 宽容解析：字段缺失就回落到基线/默认值，任何一条坏数据都不应该让整个目录失败。
 *
 * `baselines` 由调用方给出，默认是 {@link BUILTIN_MODELS}。
 */
export declare function parseModelCatalog(payload: unknown, baselines?: readonly LongCatModel[]): LongCatModel[];
export type UpstreamErrorKind = 'rate_limit' | 'invalid_credential' | 'not_found' | 'server' | 'client';
export interface ClassifiedError {
    kind: UpstreamErrorKind;
    status: number;
    message: string;
    /** 服务端建议的重试等待毫秒数（来自 Retry-After）。 */
    retryAfterMs?: number;
}
/**
 * 解析 Retry-After（秒数或 HTTP-date）。
 *
 * LongCat实测**不返回** Retry-After，所以这只是尽力而为；真正决定冷却时长的是
 * keypool 的指数退避。
 */
export declare function parseRetryAfter(header: string | null): number | undefined;
/** 从响应体里尽力提取人类可读的错误消息。 */
export declare function extractErrorMessage(body: string): string;
/**
 * 把上游 HTTP 状态分类成轮换决策所需的语义。
 *
 * 关键判定（实测LongCat行为）：
 * - 429 `ModelAccountTpmRateLimitExceeded` → 限流，**换 key 重试**。
 * - 401 `invalid_api_key` → 该 key 无效。实测错误体：
 *   `{"error":{"code":"invalid_api_key","message":"无效的AppId: ak_..."}}`。
 * - 401/403 `permission_denied_error` (code 7) → 该 key 对该模型无权限。
 *   注意：这**不代表 key 失效**，只代表这个模型不在当前套餐里；因此归类为
 *   `client`（不冷却、不换 key 空转），而不是 `invalid_credential`。
 *   实测 `deepseek-v4.1-flash` 对现有 key 返回 403，而 `glm-5.2` 返回 200。
 * - 403 若消息含鉴权字样（invalid api key 等）才算凭据失效。
 * - 404 → 模型不存在，换 key 也没用。
 * - 5xx → 上游抖动，短冷却后重试。
 */
export declare function classifyError(status: number, body: string, retryAfterHeader?: string | null): ClassifiedError;
/**
 * 该错误是否值得「换一把 key 再试」。
 *
 * - `rate_limit`：本插件存在的理由 —— 必须换。
 * - `server`：上游抖动，换一把往往就好了。
 * - `invalid_credential`：这一把废了，但**池里其他 key 仍然可用**，所以必须继续
 *   换下一把。若在这里放弃，只要池里混进一把坏 key，整个池子就会连带不可用 ——
 *   那正是「池」要避免的事。
 * - `not_found` / `client`（含 403 套餐不含该模型）：换 key 解决不了，立即上报。
 */
export declare function isRetryableAcrossKeys(kind: UpstreamErrorKind): boolean;
