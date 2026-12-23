/**
 * LongCat 模型目录与上游错误分类。
 *
 * 本文件是 `dsh-sensenova-pool` 的 `catalog.ts` 的 LongCat 适配版：
 * 目录、端点、推理档位词表、错误分类四处按 LongCat 的实测行为重写，
 * 其余（`parseModelCatalog` 的宽容解析、`parseRetryAfter`、
 * `extractErrorMessage`）保持原样。
 *
 * 实测日期：2026-12-23，直连 `https://api.longcat.chat/openai/v1`。
 */

/**
 * LongCat 的一个模型（JSDoc 类型，运行时无约束）。
 *
 * @typedef {Object} LongCatModel
 * @property {string} id
 * @property {string} name
 * @property {number} contextWindow
 * @property {number} maxTokens
 * @property {boolean} supportsImages
 * @property {boolean} reasoning
 * @property {boolean} [contextWindowOverridesUpstream]
 * @property {boolean} [supportsImagesOverridesUpstream]
 */

/**
 * 内置基线目录（实测自 `GET https://api.longcat.chat/openai/v1/models`，2026-12-23）。
 *
 * 上游返回：
 *
 * ```json
 * {"id":"LongCat-2.5","context_window":1048576,"max_output_tokens":262144,
 *  "input_modalities":["text","image","video"],"output_modalities":["text"]}
 * {"id":"LongCat-2.6-Flash-Preview", ...同上...}
 * ```
 *
 * 两个模型都是 1M 上下文 / 256K 输出，都支持图片输入。
 */
export const BUILTIN_MODELS = [
    {
        id: 'LongCat-2.6-Flash-Preview',
        name: 'LongCat 2.6 Flash Preview',
        contextWindow: 1048576,
        maxTokens: 262144,
        supportsImages: true,
        reasoning: true,
    },
    {
        id: 'LongCat-2.5',
        name: 'LongCat 2.5',
        contextWindow: 1048576,
        maxTokens: 262144,
        supportsImages: true,
        reasoning: true,
    },
];

/**
 * 可选的上游端点。
 *
 * LongCat 只提供**一个**生产端点，但有 OpenAI 与 Anthropic 两种线格式。
 * 本插件走 OpenAI 兼容格式（`/openai/v1`），因为 DSH 的 pi-ai 适配器里
 * `openai-completions` 是最成熟的一条，且 LongCat 的 Anthropic 端点
 * 返回 `thinking` 块的 `signature: "erased"`，需要额外的签名处理。
 *
 * 保留 `ENDPOINTS` 数组是为了与上游插件的结构兼容（设置页的 Tab 逻辑、
 * `upstreamEndpoint()` 状态接口都按数组写），实际只有一个选项。
 */
export const ENDPOINTS = [
    { id: 'openai', label: 'LongCat（OpenAI 兼容）', baseUrl: 'https://api.longcat.chat/openai/v1' },
];

export const DEFAULT_ENDPOINT_ID = 'openai';

/** 端点 id 归一；认不出来时回落到默认端点。 */
export function isEndpointId(value) {
    return typeof value === 'string' && ENDPOINTS.some((endpoint) => endpoint.id === value);
}

/** 按 id 取端点定义；未知 id 回落到默认端点。 */
export function endpointFor(id) {
    const found = ENDPOINTS.find((endpoint) => endpoint.id === id);
    return found ?? ENDPOINTS.find((endpoint) => endpoint.id === DEFAULT_ENDPOINT_ID);
}

/** 默认上游根地址。 */
export const DEFAULT_BASE_URL = endpointFor(DEFAULT_ENDPOINT_ID).baseUrl;

/** 该端点的内置基线目录。LongCat 只有一个端点，因此恒为 {@link BUILTIN_MODELS}。 */
export function builtinModelsFor(_endpointId) {
    return BUILTIN_MODELS;
}

// --------------------------------------------------------- 推理档位

/**
 * LongCat `reasoning_effort` 的合法拼写，按推理强度从弱到强排列。
 *
 * **官网语义：思考是开关，不是档位。**
 *
 * 官方文档（`/platform/docs/api/model-params`）写的是：
 *
 * > Use the `thinking` parameter to control thinking mode:
 * > `{"type":"enabled"}` turns it on, `{"type":"disabled"}` turns it off.
 *
 * 也就是说 `reasoning_effort` 的七个拼写虽然都被接受（实测全部 200），
 * 但**不改变思考深度** —— 思考开/关只由 `thinking.type` 决定，而
 * `thinking.type` 由 DSH 的 `reasoningEffort` 是否为 `off` 决定。
 *
 * 所以这里只保留两档（见 {@link MODEL_REASONING_EFFORTS}）：
 *   * `off`  → `thinking: {type: "disabled"}`（关闭思考）
 *   * `high` → `thinking: {type: "enabled"}`（开启思考）
 *
 * 其余五档设为 `null`，DSH 就不会把它们显示在选择器里 —— 免得用户以为
 * 选 `minimal` 和选 `max` 有区别，实际没有。
 */
export const REASONING_EFFORTS = ['none', 'high'];

/**
 * DSH（pi-ai）侧的思考档位名，同样从弱到强。
 *
 * 与 {@link REASONING_EFFORTS} 一一对应，只差一个拼写：DSH 的 `off`
 * 在 LongCat 上写作 `none`（实测 `off` 也被接受，但 `none` 是官方拼写）。
 */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * 每个模型的思考档位词表。
 *
 * **只有两档**（官网语义：思考是开关，不是深度档位）：
 *   * `none` —— 关闭思考（DSH 的 `off`）
 *   * `high` —— 开启思考
 *
 * 为什么不是七档：LongCat 的 `reasoning_effort` 字段虽然接受七个拼写，
 * 但**不影响思考深度**。思考开/关由 `thinking.type` 决定，而 DSH 的
 * `thinkingFormat: deepseek` 会把 `reasoningEffort` 是否为 `off` 映射成
 * `{type: "enabled"}` / `{type: "disabled"}`。
 *
 * 给七档会让用户在 UI 上看到 `Minimal` / `Low` / `Medium` / `High` /
 * `Xhigh` / `Max` 六个「不同」选项，实际全部等价于「开启思考」——
 * 那是用 UI 撒谎。
 */
export const MODEL_REASONING_EFFORTS = {
    'LongCat-2.6-Flash-Preview': REASONING_EFFORTS,
    'LongCat-2.5': REASONING_EFFORTS,
};

/**
 * 未实测模型的保守词表。
 *
 * 与已知模型一致：只有「关」与「开」两档。LongCat 没有「按模型判定」的证据，
 * 但「思考是开关」是官方文档明确写的，对所有模型都成立。
 */
export const DEFAULT_REASONING_EFFORTS = REASONING_EFFORTS;

/** 模型 id 归一：上游 id 大小写敏感，但请求体里的写法不由我们控制。 */
function normalizeModelId(modelId) {
    if (typeof modelId !== 'string') return undefined;
    const id = modelId.trim();
    return id.length > 0 ? id : undefined;
}

/** 该模型的上游词表；未实测的模型返回保守默认表。 */
export function reasoningEffortsFor(modelId) {
    const id = normalizeModelId(modelId);
    return id !== undefined && Object.prototype.hasOwnProperty.call(MODEL_REASONING_EFFORTS, id)
        ? MODEL_REASONING_EFFORTS[id]
        : DEFAULT_REASONING_EFFORTS;
}

/** 该模型是否有实测词表（决定清洗层敢不敢替调用方改档位）。 */
export function hasMeasuredReasoningEfforts(modelId) {
    const id = normalizeModelId(modelId);
    return id !== undefined && Object.prototype.hasOwnProperty.call(MODEL_REASONING_EFFORTS, id);
}

/** 上游拼写的强度序号（`none` = 0 … `max` = 6）。 */
function effortRank(effort) {
    return REASONING_EFFORTS.indexOf(effort);
}

/** 词表里最强的一档。 */
function strongestEffort(vocab) {
    return vocab.reduce((best, effort) => (effortRank(effort) > effortRank(best) ? effort : best), vocab[0]);
}

/** 词表里最弱的一档。 */
function weakestEffort(vocab) {
    return vocab.reduce((worst, effort) => (effortRank(effort) < effortRank(worst) ? effort : worst), vocab[0]);
}

/**
 * 词表内「不超过 target 的最强档」；词表里没有更弱的档时退回最弱档。
 *
 * 「不超过」是有意的：中间档在缺档模型上向下取，宁可省 token，
 * 也不要悄悄把用户没要求的成本抬高。
 */
function nearestAtOrBelow(vocab, target) {
    let best;
    for (const effort of vocab) {
        if (effortRank(effort) > target) continue;
        if (best === undefined || effortRank(effort) > effortRank(best)) best = effort;
    }
    return best ?? weakestEffort(vocab);
}

/**
 * 把一个 DSH 档位翻译成该模型接受的**上游拼写**（就近归位）。
 *
 * 只给 shim 清洗层用。规则：
 *   1. 词表里有同名档 → 直接用；
 *   2. `xhigh` / `max` 属于「饱和区」：缺档时由最强档承接，不降级；
 *   3. 其余档（含 `off`）取词表内不超过它的最强档。
 */
export function thinkingEffortFor(modelId, level) {
    const vocab = reasoningEffortsFor(modelId);
    const same = level === 'off' ? undefined : level;
    if (same !== undefined && vocab.includes(same)) return same;
    if (level === 'xhigh' || level === 'max') return strongestEffort(vocab);
    const target = level === 'off' ? effortRank('none') : effortRank(level);
    return nearestAtOrBelow(vocab, target);
}

/**
 * 该模型注册进 pi-ai 时用的 `thinkingLevelMap`。
 *
 * 只有实测支持的档位给出拼写，其余一律 `null`。LongCat 七档全收，
 * 因此这里七档都给出拼写（`off` → `none`）。
 */
export function thinkingLevelMapFor(modelId) {
    const vocab = reasoningEffortsFor(modelId);
    const map = {};
    for (const level of THINKING_LEVELS) {
        const spelling = level === 'off' ? 'none' : level;
        map[level] = vocab.includes(spelling) ? spelling : null;
    }
    return map;
}

/** 清洗层的归一结果。
 *
 * @typedef {Object} ReasoningEffortCoercion
 * @property {string} [value] 应发给上游的合法拼写；`undefined` 表示认不出来。
 * @property {boolean} changed 是否改写了调用方传进来的值。
 */

/**
 * 把请求体里的 `reasoning_effort` 规整到该模型接受的词表内（shim 清洗层用）。
 *
 * LongCat 全局接受，因此这里实际上只做 `off` → `none` 的拼写归一。
 * 认不出来的取值返回 `value: undefined`，由调用方摘掉字段。
 */
export function coerceReasoningEffort(modelId, requested) {
    const lowered = requested.trim().toLowerCase();
    const level =
        lowered === 'off' || lowered === 'none'
            ? 'off'
            : THINKING_LEVELS.includes(lowered)
              ? lowered
              : undefined;
    if (level === undefined) return { changed: false };
    const spelling = level === 'off' ? 'none' : level;
    const vocab = reasoningEffortsFor(modelId);
    if (vocab.includes(spelling) || !hasMeasuredReasoningEfforts(modelId)) {
        return { value: spelling, changed: spelling !== requested };
    }
    const mapped = thinkingEffortFor(modelId, level);
    return { value: mapped, changed: mapped !== requested };
}

// --------------------------------------------------------- 模型的固定参数

/**
 * 某些模型的采样参数只有**唯一合法值**。
 *
 * LongCat 实测（2026-12-23）：`temperature` 传字符串 `"0.7"` 也返回 200，
 * 说明它不做严格类型校验。官方文档另说「思考开时固定 1.0，关时固定 0.7，
 * 传别的值会被改掉」—— 那是**服务端覆盖**，不是 400。
 *
 * 因此这里**不设**固定参数：LongCat 不会因为 `temperature` 报错，
 * 强行改写反而会掩盖服务端的行为。
 *
 * 保留这个导出是为了与 `dsh-sensenova-pool` 的接口兼容（它的
 * `kimi-k3` 需要 `temperature: 1`）。将来 LongCat 若上线这类模型，
 * 往这里加一行即可，清洗层会自动生效。
 */
export const MODEL_FIXED_PARAMS = {};

/** 该模型必须使用的固定采样参数；没有则返回 `undefined`。 */
export function fixedParamsFor(modelId) {
    const id = normalizeModelId(modelId);
    return id === undefined ? undefined : MODEL_FIXED_PARAMS[id];
}

// --------------------------------------------------------- 目录解析

/**
 * 决定一个模型的上下文窗口。
 *
 * LongCat 的 `/v1/models` 报 `context_window: 1048576`，与官方文档一致，
 * 因此默认以上游为准。`contextWindowOverridesUpstream` 保留给将来
 * 上游报错时的修正。
 */
function resolveContextWindow(raw, baseline) {
    const upstream =
        typeof raw?.context_window === 'number' && raw.context_window > 0 ? raw.context_window : undefined;
    if (baseline?.contextWindowOverridesUpstream === true) return baseline.contextWindow;
    return upstream ?? baseline?.contextWindow ?? 1048576;
}

function resolveSupportsImages(raw, baseline) {
    if (baseline?.supportsImagesOverridesUpstream === true) return baseline.supportsImages;
    if (Array.isArray(raw?.input_modalities)) return raw.input_modalities.includes('image');
    return baseline?.supportsImages ?? false;
}

/**
 * 把 `/v1/models` 的原始响应解析成目录。
 *
 * 宽容解析：字段缺失就回落到基线/默认值，任何一条坏数据都不应该让整个目录失败。
 *
 * LongCat 的字段名与商汤不同：`context_window`（不是 `context_length`）、
 * `max_output_tokens`（不是 `max_output_length`）、`display_name`（不是 `name`）。
 * 这里同时认两种拼写，便于将来上游改字段名时平滑过渡。
 */
export function parseModelCatalog(payload, baselines = BUILTIN_MODELS) {
    const data = payload?.data;
    if (!Array.isArray(data)) return [];
    const out = [];
    for (const raw of data) {
        const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
        if (!id) continue;
        const baseline = baselines.find((model) => model.id === id);
        const displayName =
            (typeof raw?.display_name === 'string' && raw.display_name.trim()) ||
            (typeof raw?.name === 'string' && raw.name.trim()) ||
            id;
        const maxOutput =
            (typeof raw?.max_output_tokens === 'number' && raw.max_output_tokens > 0 && raw.max_output_tokens) ||
            (typeof raw?.max_output_length === 'number' && raw.max_output_length > 0 && raw.max_output_length) ||
            baseline?.maxTokens ||
            262144;
        out.push({
            id,
            name: displayName,
            contextWindow: resolveContextWindow(raw, baseline),
            maxTokens: maxOutput,
            supportsImages: resolveSupportsImages(raw, baseline),
            reasoning: baseline?.reasoning ?? true,
        });
    }
    return out;
}

/**
 * 解析 Retry-After（秒数或 HTTP-date）。
 *
 * LongCat 的 429 响应体里带 `retry_after: 60`（秒），但**响应头**里没有
 * `Retry-After`。因此这里只解析头；响应体里的值由 `classifyError` 单独取。
 */
export function parseRetryAfter(header) {
    if (!header) return undefined;
    const trimmed = header.trim();
    if (!trimmed) return undefined;
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const date = Date.parse(trimmed);
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
    return undefined;
}

/** 从响应体里尽力提取人类可读的错误消息。 */
export function extractErrorMessage(body) {
    if (!body) return '';
    try {
        const parsed = JSON.parse(body);
        const message = parsed?.error?.message ?? parsed?.message;
        if (typeof message === 'string') return message;
    } catch {
        // 非 JSON：退化为截断的原文。
    }
    return body.slice(0, 400);
}

/** 从响应体里取 LongCat 的 `retry_after`（秒）。 */
function retryAfterFromBody(body) {
    try {
        const parsed = JSON.parse(body);
        const value = parsed?.error?.retry_after ?? parsed?.retry_after;
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value * 1000);
    } catch {
        // 非 JSON：忽略。
    }
    return undefined;
}

/** 上游错误分类。
 *
 * @typedef {'rate_limit'|'invalid_credential'|'not_found'|'server'|'client'} UpstreamErrorKind
 */

/**
 * @typedef {Object} ClassifiedError
 * @property {UpstreamErrorKind} kind
 * @property {number} status
 * @property {string} message
 * @property {number} [retryAfterMs] 服务端建议的重试等待毫秒数。
 */

/**
 * 把上游 HTTP 状态分类成轮换决策所需的语义。
 *
 * 实测（2026-12-23，直连 `api.longcat.chat`）：
 *
 * - 429 `rate_limit_exceeded` → 限流，**换 key 重试**。响应体带
 *   `retry_after: 60`（秒），比指数退避更准，优先采用。
 * - 401 `invalid_api_key` → 该 key 无效（实测错误体：
 *   `{"error":{"code":"invalid_api_key","message":"无效的AppId: ak_..."}}`）。
 *   与商汤不同，LongCat 的 401 **就是** key 无效，不存在「key 属于另一个站」
 *   的情况（只有一个端点）。
 * - 402 `Payment Required` → 余额/token 额度不足。这是**账号级**的，
 *   换 key 只有在「另一个账号还有余额」时才有用 —— 这正是号池的价值。
 * - 403 `insufficient_quota` → 同上，按余额不足处理。
 * - 404 → 模型不存在，换 key 也没用。
 * - 5xx → 上游抖动，短冷却后重试。
 */
export function classifyError(status, body, retryAfterHeader) {
    const message = extractErrorMessage(body);
    const retryAfterMs = parseRetryAfter(retryAfterHeader ?? null) ?? retryAfterFromBody(body);
    if (status === 429) return { kind: 'rate_limit', status, message, retryAfterMs };
    if (status === 401) return { kind: 'invalid_credential', status, message };
    if (status === 402 || status === 403) {
        // 402 是明确的「余额不足」；403 在 LongCat 上是 `insufficient_quota`。
        // 两者都归为 invalid_credential，让池子换下一把 key —— 号池的意义
        // 就在于「这个账号没钱了，换一个」。
        return { kind: 'invalid_credential', status, message };
    }
    if (status === 404) return { kind: 'not_found', status, message };
    if (status >= 500) return { kind: 'server', status, message };
    return { kind: 'client', status, message };
}

/**
 * 该错误是否值得「换一把 key 再试」。
 *
 * - `rate_limit`：必须换。
 * - `server`：上游抖动，换一把往往就好了。
 * - `invalid_credential`：401（key 无效）/ 402（余额不足）/ 403（额度不足）
 *   都换 —— 池里其他 key 可能属于另一个账号，还有余额。
 * - `not_found` / `client`：换 key 解决不了，立即上报。
 */
export function isRetryableAcrossKeys(kind) {
    return kind === 'rate_limit' || kind === 'server' || kind === 'invalid_credential';
}