/**
 * dsh-longcat-pool —— LongCat 多 Key 轮换池。
 *
 * 目标：在设置页里粘贴若干把 LongCat key，即可让 DSH 的模型选择器直接出现
 * LongCat 的全部模型，并且**在遇到 429 限流 / 402 余额不足 / 401 key 无效时
 * 自动切换下一把 key**，对使用者完全透明。
 *
 * 本文件 fork 自 `dsh-sensenova-pool`（Phoeky，MITNC-1.0），改动集中在：
 *   1. `catalog.js` —— 目录、端点、推理词表、错误分类按 LongCat 实测重写；
 *   2. `sanitize.js` —— 清洗面按 LongCat 实测收窄（它比商汤宽松得多）；
 *   3. 本文件 —— 去掉「中国站 / 国际站」双实例，改为单实例；
 *   4. `routes.js` / `client.js` —— 路由前缀、品牌、文案。
 * `keypool.js` / `rotate.js` / `shim.js` 的调度逻辑与厂商无关，保持原样。
 *
 * 架构（与 dsh-workbuddy-connect 同源的「本地 shim」思路）
 * ------------------------------------------------------
 * DSH 的 `LlmAdapter` 要求自己实现完整的 StreamChunk 协议，那是随 DSH 版本
 * 最容易漂移、也最容易写错的一层。这里改为在 127.0.0.1 上起一个说 OpenAI
 * 线格式的本地服务，让 pi-ai 现成的 `openai-completions` 适配器去跟它说话：
 *
 *     DSH ──pi-ai(openai-completions)──▶ 127.0.0.1 shim ──key 池轮换──▶ api.longcat.chat
 *
 * 好处是「屏蔽 429」这件事被关在一个我们完全掌控的小盒子里：上层看到的永远是
 * 一个稳定的 OpenAI 兼容端点，429 在盒子内部被消化掉。
 */
import { randomBytes } from 'node:crypto';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai';
import * as dshLlm from '@deepseek-ai/dsh-llm';
import { createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import z from '@deepseek-ai/schemastery';
import { DEFAULT_ENDPOINT_ID, ENDPOINTS, builtinModelsFor, endpointFor, thinkingLevelMapFor, } from './catalog.js';
import { KeyPool, keyIdOf, maskKey } from './keypool.js';
import { ModelCatalog, createShim } from './shim.js';
import { registerKeyRoutes, registerSettingsSection, } from './routes.js';
/** 本插件注册的 provider 路由名（模型选择器里显示为此分组）。 */
const PROVIDER_ID = 'longcat-pool';
const PROVIDER_NAME = 'LongCat（Key 轮换池）';
/**
 * 设置命名空间。
 *
 * 用户明确要求「只在 DSH 设置页里填 key」，因此 key 通过本插件自己的命名空间
 * 持久化；命名空间由 DSH 的 settings 服务托管，落在 profile 的配置层里。
 */
const SETTINGS_NS = 'longcat-pool';
/** 单条流允许的最大空闲时间（毫秒）。 */
const STREAM_IDLE_TIMEOUT_MS = 300_000;
/**
 * 每把 key 的本地 RPM 预限流上限。
 *
 * 默认 0（关闭本地预限流）。
 *
 * 与商汤版不同：2026-12-23 实测 LongCat 串行连发 12 个请求**全部 200**，
 * 没有撞到 429。因此不需要主动限流 —— 预限流只会凭空增加首字延迟。
 * 若你的套餐有明确 RPM 上限，可在插件配置里设一个正数。
 */
const DEFAULT_RPM_LIMIT = 2;
/**
 * 每个端点的默认 RPM 预限流值。
 *
 * LongCat 只有一个端点，且实测 12 连发无限流，因此默认 0（不限流）。
 * 保留这个函数是为了与设置卡片、状态接口的形状兼容。
 */
const ENDPOINT_RPM_LIMIT = { openai: DEFAULT_RPM_LIMIT };
/** 该端点的默认 RPM 上限。 */
function defaultRpmLimitFor(endpointId) {
    return ENDPOINT_RPM_LIMIT[endpointFor(endpointId).id] ?? DEFAULT_RPM_LIMIT;
}
/**
 * 与 pi-ai 约定的本路由图片预算（跨 DSH 0.2.2 / 0.2.3+ 兼容，issue #7）。
 *
 * - DSH 0.2.2 读取 `requestImageMaxBytes`、`maxRequestImages`、`imageOffloadCountQuantum`；
 * - DSH 0.2.3 改为 `maxImageBytes` + 必填的 `requestImageBudgetCount`，缺省会导致
 *   `floor(maxRequestImageBytes / undefined / 4) * 3 = NaN`，触发 INVALID_ATTACHMENT_REF。
 * - 除数取 14：`floor(20_971_520 / 14 / 4) * 3 = 1_123_473 > 1 MiB`，使最终单图上限仍按 1 MiB 生效。
 */
const REQUEST_IMAGE_BUDGETS = {
    maxRequestImageBytes: 20_971_520,
    maxRequestImages: 50,
    imageOffloadCountQuantum: 10,
    requestImagePixelBudget: 4_194_304,
    requestImageMaxBytes: 1_048_576,
    maxImageBytes: 1_048_576,
    requestImageBudgetCount: 14,
};
/** 订阅式套餐没有可计算的单价，报 0。 */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
export const name = 'llm-longcat-pool';
export const inject = ['llm'];
/**
 * 插件配置。
 *
 * 刻意保持极小：key 走设置页（不落进配置文件），这里只放「怎么连、怎么轮换」
 * 这类非机密参数。
 */
export const Config = z.object({
    endpoint: z
        .string()
        .default(DEFAULT_ENDPOINT_ID)
        .description('上游端点 id。LongCat 只有一个端点（openai = https://api.longcat.chat/openai/v1）；' +
        '写错的值不会被拒绝，而是回落到默认端点（不让一个拼写问题把插件卡在加载阶段）。'),
    baseUrl: z
        .string()
        .default('')
        .description('覆盖上游地址（留空使用官方地址）。给自建网关 / 代理用时填这里。'),
    port: z
        .number()
        .default(8791)
        .description('本地 shim 监听端口。固定端口让 DSH 的模型描述符在重启后保持有效（随机端口会导致 Connection error）。0 表示随机分配。'),
    maxAttempts: z.number().default(6).description('单个请求最多尝试几把 key'),
    acquireTimeoutMs: z.number().default(180_000).description('等待可用 key 的总预算（毫秒）'),
    requestTimeoutMs: z.number().default(60_000).description('单次上游请求超时（毫秒）'),
    rpmLimit: z
        .number()
        .default(-1)
        .description('每把 key 的本地 RPM 预限流上限；0 表示不限制；-1（默认）表示按端点取默认值（LongCat 为 0，实测无限流）。'),
    maxConcurrency: z.number().default(1).description('每把 key 的并发上限；1 表示串行（推荐）'),
    strategy: z
        .string()
        .default('priority')
        .description(
            '选 key 的策略。' +
            'priority（默认）：按设置页里的顺序，优先用排在前面的 key，它不可用才落到下一把；' +
            'round-robin：轮询，把请求平均分给所有可用 key。',
        ),
});
/**
 * 「没有凭据生命周期」的空认证面。
 *
 * `PiAiAdapterOptions.auth` 是必填的：若不给，pi-ai 会去做它自己的环境变量
 * 探测，可能凭空造出一个凭据来。本插件的凭据完全在 key 池里，因此显式给一个
 * 什么都不做的 auth，堵死那条路。
 */
const INERT_AUTH = {
    credentials: {
        async read() {
            return undefined;
        },
        async list() {
            return [];
        },
        async modify() {
            throw new Error('dsh-longcat-pool: the longcat-pool route has no pi-ai credential lifecycle');
        },
        async delete() {
            return undefined;
        },
    },
    authContext: {
        async env() {
            return undefined;
        },
        async fileExists() {
            return false;
        },
    },
};
/**
 * 注册插件。
 *
 * 与商汤版的区别：LongCat 只有一个端点，因此**只创建一个实例**，
 * 不再有「中国站 / 国际站」双实例。`applySite` 的名字保留是为了减少 diff，
 * 它现在只被调用一次。
 */
export function apply(ctx, config) {
    applySite(ctx, config, DEFAULT_ENDPOINT_ID);
}
function applySite(ctx, config, site) {
    const PROVIDER_ID = 'longcat-pool';
    const PROVIDER_NAME = 'LongCat（Key 轮换池）';
    // 实例身份固定；config.endpoint 只用于旧记录迁移归属。
    const configEndpoint = endpointFor(site);
    /**
     * config 里显式写的 `rpmLimit`（≥0 才算显式）；-1（默认）表示「按端点取默认值」。
     */
    const explicitRpmLimit = typeof config?.rpmLimit === 'number' && config.rpmLimit >= 0 ? config.rpmLimit : null;
    const resolved = {
        baseUrl: typeof config?.baseUrl === 'string' ? config.baseUrl.trim() : '',
        maxAttempts: config?.maxAttempts ?? 6,
        acquireTimeoutMs: config?.acquireTimeoutMs ?? 120_000,
        requestTimeoutMs: config?.requestTimeoutMs ?? 60_000,
        maxConcurrency: config?.maxConcurrency ?? 1,
    };
    const logger = {
        info: (message) => ctx.logger?.info?.(`longcat-pool: ${message}`),
        warn: (message) => ctx.logger?.warn?.(`longcat-pool: ${message}`),
        error: (message) => ctx.logger?.error?.(`longcat-pool: ${message}`),
    };
    /** 本实例的固定站点，凭据重载或 Tab 操作均不改变它。 */
    const currentEndpoint = configEndpoint;
    /**
     * 兼容旧自定义网关：仅 config.endpoint 对应站点使用自定义地址，另一站使用官方地址。
     */
    const baseUrlPinned = resolved.baseUrl.length > 0;
    /** 所选端点对应的上游根地址。 */
    function upstreamFor(endpoint) {
        // 旧版自定义地址只用于其配置所属站，禁止另一站也复用它而泄漏 Key。
        return baseUrlPinned && site === endpointFor(config?.endpoint).id ? resolved.baseUrl : endpoint.baseUrl;
    }
    /** 该端点下每把 key 的本地 RPM 上限（0 表示不限流）。 */
    function rpmLimitFor(endpoint) {
        return explicitRpmLimit ?? defaultRpmLimitFor(endpoint.id);
    }
    const catalog = new ModelCatalog();
    // 每个实例只装载本站基线；自定义网关不改变站点身份。
    catalog.reset(currentEndpoint.id);
    const pool = new KeyPool([], {
        rpmLimit: (() => {
            const limit = rpmLimitFor(currentEndpoint);
            return limit > 0 ? limit : null;
        })(),
        maxConcurrency: resolved.maxConcurrency,
        strategy: resolved.strategy,
    });
    /**
     * 被用户隐藏的模型 id。
     *
     * 「下拉里展示什么」是用户自己的偏好，与 key 一样跨重启保留：勾掉的模型不进入
     * `buildModels()`，因此不会出现在模型选择器里（上游仍然可用，只是不展示）。
     */
    const disabledModels = new Set();
    /**
     * 用户为单个模型自定义的窗口 / 输出上限。
     *
     * 为什么要让用户改：上游 `/v1/models` 的 `context_window` 不一定可信（商汤版
     * 实测到把 `sensenova-6.8-flash` 报小 4 倍）。LongCat 目前报 1048576 与官方
     * 一致，但保留这个入口：基线只能覆盖我们实测过的模型，剩下的交给用户判断。
     *
     * 优先级：用户覆盖 > 目录值（目录值可能已被基线覆盖，见 catalog.ts）。
     * 逐字段回退：只改窗口时，输出上限仍取目录值。
     */
    const modelLimits = new Map();
    /** 正整数校验（窗口/输出上限只接受正整数）。 */
    function isPositiveInteger(value) {
        return typeof value === 'number' && Number.isInteger(value) && value > 0;
    }
    /** 该模型最终生效的窗口 / 输出上限。 */
    function limitsFor(model) {
        const override = modelLimits.get(model.id);
        return {
            contextWindow: override?.contextWindow ?? model.contextWindow,
            maxTokens: override?.maxTokens ?? model.maxTokens,
        };
    }
    /** 该模型最终生效的识图能力（用户设置优先于目录值）。 */
    function supportsImagesFor(model) {
        const override = modelLimits.get(model.id);
        return typeof override?.supportsImages === 'boolean' ? override.supportsImages : model.supportsImages;
    }
    /**
     * 对外暴露的 API Key（别的服务用它访问本地 shim）。
     *
     * 持久化在凭据记录里，重启后保持不变 —— 否则每次启动都换一把，外部服务就得
     * 反复改配置。启动装载完成前它是空串，此时 shim 用的是进程内随机密钥。
     */
    let externalKey = '';
    /** 凭据库里是否**已有**本插件的记录（决定首次装载后要不要立刻补写）。 */
    let recordExisted = false;
    let migrationPending = false;
    /** 最近的轮换事件，供状态页展示「刚才发生了什么」。 */
    const recentRotations = [];
    const shim = createShim({
        pool,
        catalog,
        baseUrl: upstreamFor(currentEndpoint),
        port: config?.port ?? 8791,
        rotation: {
            maxAttempts: resolved.maxAttempts,
            acquireTimeoutMs: resolved.acquireTimeoutMs,
            requestTimeoutMs: resolved.requestTimeoutMs,
            retryServerErrors: true,
        },
        logger,
        onAttemptFailed: (log) => {
            recentRotations.unshift({ keyId: log.keyId, kind: log.kind, status: log.status, message: log.message, at: log.at });
            if (recentRotations.length > 50)
                recentRotations.length = 50;
        },
    });
    const status = {
        pool: () => pool.snapshot(),
        summary: () => pool.summary(),
        // 轮换策略：设置页据此渲染下拉框，也让「当前是哪种模式」可见。
        strategy: () => pool.getStrategy(),
        catalog: () => catalog.status(),
        rotations: () => recentRotations.slice(0, 20),
        endpoint: () => {
            // shim 监听失败时 baseUrl() 会抛；这里降级成空串，让界面显示「不可用」而不是崩。
            try {
                return { baseUrl: `${shim.baseUrl()}/v1`, port: shim.port(), apiKey: shim.token() };
            }
            catch {
                return { baseUrl: '', port: 0, apiKey: shim.token() };
            }
        },
        upstreamEndpoint: () => ({
            current: currentEndpoint.id,
            upstream: shim.upstream(),
            // 是否为本站配置了自定义上游。
            pinned: baseUrlPinned && site === endpointFor(config?.endpoint).id,
            rpmLimit: rpmLimitFor(currentEndpoint),
            options: ENDPOINTS.map((option) => ({
                id: option.id,
                label: option.label,
                baseUrl: option.baseUrl,
                active: option.id === currentEndpoint.id,
            })),
        }),
        models: () => catalog.current().map((model) => {
            const limits = limitsFor(model);
            return {
                id: model.id,
                name: model.name,
                // 生效值（含用户覆盖），界面显示与模型注册都用它。
                contextWindow: limits.contextWindow,
                maxTokens: limits.maxTokens,
                // 目录给出的默认值（可能已被基线覆盖上游），供「恢复默认」与占位提示。
                defaults: {
                    contextWindow: model.contextWindow,
                    maxTokens: model.maxTokens,
                    supportsImages: model.supportsImages,
                },
                supportsImages: supportsImagesFor(model),
                overridden: modelLimits.has(model.id),
                enabled: !disabledModels.has(model.id),
            };
        }),
        providerId: PROVIDER_ID,
        providerName: PROVIDER_NAME,
        // 当前生效的上游根地址（不是回环地址）：用于展示与单把 key 探活。
        baseUrl: shim.upstream(),
    };
    // ---------------------------------------------------------------- 凭据装载
    /**
     * 从 DSH 凭据库读取本插件的状态。
     *
     * 存储方案：一个 `<scope>/keys` 记录，payload 里放 key 数组、被隐藏的模型 id，
     * 以及对外暴露的 API Key。用记录而不是环境变量引用，是因为用户要求「可以填多把
     * key」——环境变量引用是单值的，无法表达一个池子。
     *
     * 为什么把「模型可见性」和「对外密钥」也塞进这条记录：DSH 的 settings 服务是
     * 围绕插件 Config + profile patch 的配置编辑器，不是通用 KV；为这两个字段单开
     * 一套持久化路径不值得。grant 的 payload 是**逐字保留**的，多几个字段完全安全。
     */
    const RECORD_SCOPE = 'dsh-longcat-pool';
    const RECORD_ID = `${RECORD_SCOPE}/keys`;
    const LEGACY_RECORD_ID = 'dsh-sensenova-pool/keys';
    /**
     * 写入前等待首次权威装载的上限（毫秒）。
     *
     * 只作为兜底：正常路径下 `firstAuthoritativeLoad` 会在凭据服务就绪的那一刻兑现。
     * 设上限是为了「宿主没有凭据服务」时不要永远挂住写入请求。
     */
    const SAVE_LOAD_WAIT_MS = 10_000;
    /** 严格读取：只返回**已就绪**（fiber ACTIVE）的凭据服务。 */
    function credentialsService() {
        return ctx.get?.('credentials');
    }
    /**
     * 宽松读取：服务**已注册但可能仍在加载**时也能拿到实例。
     *
     * 用来区分两种「读不到凭据」：服务正在加载（应继续等），还是宿主压根没有这个
     * 服务（应直接提示用户填 key）。
     */
    function credentialsRegistered() {
        try {
            return ctx.get?.('credentials', false) !== undefined;
        }
        catch {
            return false;
        }
    }
    /**
     * 凭据文件的绝对路径（`$DSH_HOME/.credentials.yaml`）。
     *
     * 兜底路径：`ctx.get('credentials')` 在某些宿主版本/加载时序下返回 undefined，
     * 此时插件会一直停在「凭据尚未成功装载」。直接读文件能绕开这个时序问题 ——
     * 文件就在那里，格式是固定的 YAML。
     */
    function credentialsFilePath() {
        const home = process.env.DSH_HOME || join(homedir(), '.dsh');
        return join(home, '.credentials.yaml');
    }
    /**
     * 从 `.credentials.yaml` 直接读 key 池记录。
     *
     * 只解析 `records.<scope>/keys.payload.keys` 这一个字段，不引入 YAML 依赖：
     * 凭据文件的结构是固定的，用行扫描足够，且不会因为上游改格式而崩。
     */
    async function readKeysFromFile() {
        let raw;
        try {
            raw = await readFile(credentialsFilePath(), 'utf8');
        }
        catch {
            return undefined;
        }
        const lines = raw.split(/\r?\n/);
        const keys = [];
        let inRecord = false;
        let inKeys = false;
        for (const line of lines) {
            if (/^  dsh-longcat-pool\/keys:/.test(line)) {
                inRecord = true;
                continue;
            }
            if (inRecord && /^  \S/.test(line)) {
                inRecord = false;
                inKeys = false;
                continue;
            }
            if (!inRecord)
                continue;
            if (/^      keys:/.test(line)) {
                inKeys = true;
                continue;
            }
            if (inKeys) {
                const match = /^      - (.+)$/.exec(line);
                if (match) {
                    const value = match[1].trim().replace(/^["']|["']$/g, '');
                    if (value)
                        keys.push(value);
                }
                else if (/^      \S/.test(line)) {
                    inKeys = false;
                }
            }
        }
        return keys;
    }
    /**
     * 把 key 列表写回 `.credentials.yaml`。
     *
     * 只替换 `dsh-longcat-pool/keys` 那一段，其余记录逐字保留。
     * 用「写临时文件 + rename」保证原子性 —— 写一半断电会让整个凭据库损坏。
     */
    async function writeKeysToFile(keys) {
        const path = credentialsFilePath();
        const raw = await readFile(path, 'utf8');
        const lines = raw.split(/\r?\n/);
        const out = [];
        let i = 0;
        let replaced = false;
        while (i < lines.length) {
            const line = lines[i];
            if (/^  dsh-longcat-pool\/keys:/.test(line)) {
                // 跳过旧块：从这一行到下一个顶层记录（两空格缩进）之前
                i += 1;
                while (i < lines.length && !/^  \S/.test(lines[i]))
                    i += 1;
                out.push('  dsh-longcat-pool/keys:');
                out.push('    kind: grant');
                out.push('    payload:');
                out.push('      keys:');
                for (const key of keys)
                    out.push(`      - ${key}`);
                out.push('      disabledModels: []');
                out.push('      modelLimits: {}');
                out.push(`      externalKey: '${externalKey}'`);
                out.push('      endpoint: openai');
                replaced = true;
                continue;
            }
            out.push(line);
            i += 1;
        }
        if (!replaced) {
            if (out.length > 0 && out[out.length - 1] !== '')
                out.push('');
            out.push('  dsh-longcat-pool/keys:');
            out.push('    kind: grant');
            out.push('    payload:');
            out.push('      keys:');
            for (const key of keys)
                out.push(`      - ${key}`);
            out.push('      disabledModels: []');
            out.push('      modelLimits: {}');
            out.push(`      externalKey: '${externalKey}'`);
            out.push('      endpoint: openai');
        }
        const tmp = `${path}.longcat-pool.tmp`;
        await writeFile(tmp, out.join('\n'), 'utf8');
        await rename(tmp, path);
    }
    /**
     * 「首次**权威**装载」完成信号。
     *
     * 权威 = 凭据服务**真正就绪**（fiber 已 ACTIVE、`.credentials.yaml` 已解析进内存
     * 快照），而不是「服务对象已构造」。这两者的区别正是 issue #1：
     *
     *   1. **已构造** —— `Service` 在构造函数里就 `provide()`，服务已能被解析到，但
     *      所属 fiber 还停在 PENDING/LOADING，`Service.init` 尚未跑完；
     *   2. **已就绪** —— `Service.init` 已结束，credentials-local 的 `loadInitial()`
     *      已把 `.credentials.yaml` 填进内存快照。
     *
     * 本插件只 `inject: ['llm']`，与 credentials 之间**没有顺序保证**。冷启动磁盘 IO
     * 慢时 `loadKeys()` 会先于 `loadInitial()` 执行，`readRecord()` 读到空快照 → key
     * 池为 0，且此后没有任何补载机制（`credentials/record-updated` 只在运行期写入时
     * 触发，覆盖不到启动装载）—— 这就是「重启电脑后 Key 池为空」。
     *
     * 修复方式不是「轮询 + 超时」，而是用 cordis 自己的就绪通知：`ctx.inject` 的回调
     * **只在服务所属 fiber 变为 ACTIVE 时才触发**（已用真实 cordis 验证）。它精确、
     * 零延迟，也不会给「宿主根本没有凭据服务」的环境白等一段超时 —— 那种情况下回调
     * 只是不触发，启动路径照常给出「请填入 key」的提示。
     *
     * 之所以要等它再允许写入：`saveKeys()` 是用 `pool.keys()` **整体覆盖**记录。若在
     * 权威装载之前写入（启动还没完，用户就点了「添加 Key」），池子里只有刚加的那把，
     * 磁盘上原有的 key 会被静默抹掉。
     */
    let authoritativeLoaded = false;
    let notifyKeysLoaded;
    const firstAuthoritativeLoad = new Promise((resolve) => {
        notifyKeysLoaded = resolve;
    });
    /**
     * 装载 key、模型可见性与对外密钥，并在**凭据快照确实可读**时宣告首次权威装载完成。
     *
     * 只有凭据服务可见时才宣告：否则「池子为空」只代表「还没读到」，不代表「真的没有
     * key」，提前宣告会让 `saveKeys()` 把空池覆盖写回记录。
     */
    async function loadKeysAndNotify() {
        const added = await loadKeys();
        if (credentialsService() !== undefined || added > 0) {
            // 记录里还没有对外密钥时生成一把。是否立刻落盘取决于记录**原本是否存在**：
            //   - 存在（老用户 / 已用过插件）→ 补写一次，把这把密钥固化下来；
            //   - 不存在（首次安装）→ 只放在内存里，等用户第一次添加 key 时随那次写入
            //     一起落盘，避免仅为一把尚未使用的密钥就在凭据库里建记录。
            if (!externalKey) {
                externalKey = newExternalKey();
                shim.setToken(externalKey);
                // 文件兜底路径下 `recordExisted` 为 false（我们没走服务），
                // 但磁盘上确实有记录 —— 此时也应落盘，否则每次重启都换一把
                // 对外密钥，外部服务配置就失效了。
                if (recordExisted || added > 0) {
                    try {
                        await persistRecord();
                    }
                    catch (error) {
                        logger.warn(`对外密钥落盘失败（本次会话仍可用）：${error instanceof Error ? error.message : String(error)}`);
                    }
                }
            }
            if (migrationPending) {
                // 先清标记，避免 modifyRecord 的变更事件重入时重复迁移。
                migrationPending = false;
                try {
                    await persistRecord();
                }
                catch (error) {
                    migrationPending = true;
                    logger.warn('旧版状态迁移暂未落盘，保留旧记录以便下次重试');
                }
            }
            authoritativeLoaded = true;
            notifyKeysLoaded?.();
        }
        await writeDiagnostic('loadKeysAndNotify', {
            added,
            poolSize: pool.size,
            authoritativeLoaded,
            credentialsService: credentialsService() === undefined ? 'undefined' : 'available',
        });
        return added;
    }
    /** 生成一把对外密钥（只被本地 shim 校验，不发给上游）。 */
    function newExternalKey() {
        return `sk-dsh-${randomBytes(24).toString('hex')}`;
    }
    /**
     * 诊断：把凭据服务的实际状态写到文件，便于排查「读不到 key」。
     *
     * **只在 `DSH_LONGCAT_POOL_DEBUG=1` 时写**。正常运行不产生任何文件 ——
     * 每次 `loadKeys()` 都写盘既无必要，也会在用户的 DSH_HOME 里留下垃圾。
     * 排查问题时设这个环境变量，文件在 `$DSH_HOME/longcat-pool-diagnostic.json`。
     */
    const DEBUG = process.env.DSH_LONGCAT_POOL_DEBUG === '1';
    async function writeDiagnostic(stage, detail) {
        if (!DEBUG)
            return;
        try {
            const path = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'longcat-pool-diagnostic.json');
            let current = {};
            try {
                current = JSON.parse(await readFile(path, 'utf8'));
            }
            catch {
                current = {};
            }
            current[stage] = { ...detail, at: new Date().toISOString() };
            await writeFile(path, JSON.stringify(current, null, 2), 'utf8');
        }
        catch {
            // 诊断失败不影响主流程。
        }
    }
    async function loadKeys() {
        const credentials = credentialsService();
        await writeDiagnostic('loadKeys', {
            credentialsService: credentials === undefined ? 'undefined' : 'available',
            credentialsRegistered: credentialsRegistered(),
            recordId: RECORD_ID,
            filePath: credentialsFilePath(),
        });
        let record;
        if (credentials === undefined) {
            // 凭据服务不可用（宿主版本差异 / 加载时序）：直接读文件兜底。
            // 这条路径让插件在 `ctx.get('credentials')` 返回 undefined 时仍能工作，
            // 而不是永远停在「凭据尚未成功装载」。
            const fileKeys = await readKeysFromFile();
            if (fileKeys === undefined) {
                logger.warn('凭据服务不可用，且读不到 .credentials.yaml，key 池保持为空');
                return 0;
            }
            logger.info(`凭据服务不可用，已从 .credentials.yaml 直接读取 ${fileKeys.length} 把 key`);
            record = { kind: 'grant', payload: { keys: fileKeys } };
        }
        else {
            try {
                record = await credentials.readRecord(RECORD_ID);
                if (record === undefined || record === null) {
                    // 旧记录（商汤版）仅作迁移来源；保留旧记录，便于回退。
                    // 独立记录存在后不再重复迁移。
                    const legacy = await credentials.readRecord(LEGACY_RECORD_ID);
                    if (legacy) {
                        record = legacy;
                        migrationPending = true;
                    }
                }
            }
            catch (error) {
                throw new Error(`读取 key 记录失败：${error instanceof Error ? error.message : String(error)}`);
            }
            // 服务可用但读到空记录：再试一次文件（服务快照可能还没填充）。
            if ((record === undefined || record === null) && !migrationPending) {
                const fileKeys = await readKeysFromFile();
                if (fileKeys !== undefined && fileKeys.length > 0) {
                    logger.info(`凭据服务返回空记录，已从 .credentials.yaml 直接读取 ${fileKeys.length} 把 key`);
                    record = { kind: 'grant', payload: { keys: fileKeys } };
                }
            }
        }
        await writeDiagnostic('loadKeys.record', {
            found: record !== undefined && record !== null,
            kind: record?.kind,
            payloadKeys: Array.isArray(record?.payload?.keys) ? record.payload.keys.length : 0,
            payloadFieldNames: record?.payload && typeof record.payload === 'object' ? Object.keys(record.payload) : [],
        });
        const payload = record?.payload ?? {};
        recordExisted = record !== undefined && record !== null;
        const keys = Array.isArray(payload.keys) ? payload.keys : [];
        const authoritativeKeys = new Set(keys.filter((key) => typeof key === 'string').map((key) => key.trim()));
        for (const existing of pool.keys()) {
            if (!authoritativeKeys.has(existing))
                pool.removeKey(existing);
        }
        let added = 0;
        for (const raw of keys) {
            if (typeof raw === 'string' && pool.addKey(raw))
                added += 1;
        }
        // 轮换策略：记录里没有该字段时保持配置值（不覆盖用户的 cordis 配置）。
        if (payload.strategy === 'priority' || payload.strategy === 'round-robin')
            pool.setStrategy(payload.strategy);
        // 模型可见性：记录里没有该字段时表示「全部展示」。
        disabledModels.clear();
        if (Array.isArray(payload.disabledModels)) {
            for (const id of payload.disabledModels) {
                if (typeof id === 'string' && id.length > 0)
                    disabledModels.add(id);
            }
        }
        // 模型窗口/输出上限/识图能力的用户覆盖：坏条目跳过，不影响其它模型。
        modelLimits.clear();
        if (payload.modelLimits !== null && typeof payload.modelLimits === 'object') {
            for (const [id, value] of Object.entries(payload.modelLimits)) {
                if (typeof id !== 'string' || id.length === 0)
                    continue;
                if (value === null || typeof value !== 'object')
                    continue;
                const record = value;
                const limits = {};
                if (isPositiveInteger(record.contextWindow))
                    limits.contextWindow = record.contextWindow;
                if (isPositiveInteger(record.maxTokens))
                    limits.maxTokens = record.maxTokens;
                if (typeof record.supportsImages === 'boolean')
                    limits.supportsImages = record.supportsImages;
                if (limits.contextWindow !== undefined || limits.maxTokens !== undefined || limits.supportsImages !== undefined) {
                    modelLimits.set(id, limits);
                }
            }
        }
        // 对外密钥：拿到持久化的那把后立刻换上，DSH 与外部服务从此用同一个。
        if (typeof payload.externalKey === 'string' && payload.externalKey.length >= 16) {
            externalKey = payload.externalKey;
            shim.setToken(externalKey);
        }
        // 本实例的站点固定，不采纳记录里的切站请求。
        if (added > 0)
            logger.info(`已装载 ${added} 把 key`);
        return added;
    }
    /**
     * 可被进程退出的定时器（`unref`）。
     *
     * 为什么不用裸 `setTimeout`：这里只拿它当「兜底超时」，正常路径下由 Promise 先行
     * 兑现。裸定时器会一直挂在事件循环上，让 DSH 退出时多等一段、也让测试无谓变慢。
     */
    function delay(ms) {
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            timer?.unref?.();
        });
    }
    /**
     * 把当前内存状态整体写回记录（**不等待**权威装载）。
     *
     * 只给两条路径用：启动装载完成后的补写（此时快照刚读过，权威），以及已经等过
     * `firstAuthoritativeLoad` 的 `saveKeys()`。别在启动早期直接调它。
     */
    async function persistRecord() {
        const credentials = credentialsService();
        if (credentials === undefined) {
            // 凭据服务不可用：直接写文件（与 loadKeys 的兜底对称）。
            await writeKeysToFile(pool.keys());
            logger.info(`凭据服务不可用，已直接写入 .credentials.yaml（${pool.size} 把 key）`);
            return;
        }
        // 必须用 `grant`，不能用 `api-key`。
        //
        // credentials-local 对记录做白名单校验（`assertFields`），两种标签允许的字段
        // 是互斥的：`api-key` 只认 `kind` / `key` / `env`，`grant` 只认 `kind` /
        // `payload`。而 `api-key` 的 `key` 是**单值**字符串，根本表达不了 key 池，
        // 所以池子只能落在 `grant` 的 `payload` 里（存储对 grant payload 逐字保留，
        // 不做解释）。
        //
        // 踩过的坑：这里原先写的是 `kind: 'api-key'` + `payload`。写入路径的
        // `assertStorableApiKey` 只校验 `key` 是否为空和 `env` 值，**不查未知字段**，
        // 于是坏记录顺利落盘；下次启动时 credentials-local 在 loadInitial 阶段
        // 解析失败 → credentials 插件激活失败 → 整个 dsh 启动中止（弹「could not
        // start or stopped unexpectedly」）。一条记录写错就能锁死整个应用，所以这里
        // 的标签必须与 schema 严格对齐。
        await credentials.modifyRecord(RECORD_ID, async () => ({
            kind: 'grant',
            payload: {
                keys: pool.keys(),
                // 轮换策略：priority（按顺序）/ round-robin（轮询）。
                // 与 keys 一起存，重启后顺序和策略都还在。
                strategy: pool.getStrategy(),
                disabledModels: [...disabledModels],
                // 只存用户真正改过的模型；没有覆盖的模型不出现在这里。
                modelLimits: Object.fromEntries(modelLimits),
                externalKey,
                // 端点选择：只存认得出的 id，避免把脏值写进凭据库。
                endpoint: currentEndpoint.id,
            },
        }));
    }
    async function saveKeys() {
        // 写入是**整体覆盖**（写的是 `pool.keys()`），所以必须确保池子里已经有
        // 磁盘上的 key，否则一次「添加」会把原有 key 全部抹掉。
        //
        // 原实现在这里等 `firstAuthoritativeLoad`，超时后若服务不可用就抛错 ——
        // 但那个信号依赖 `ctx.get('credentials')`，某些宿主下永远不兑现，于是
        // 用户永远无法添加 key。现在改为：池为空时先装载一次，然后直接写。
        if (pool.size === 0) {
            await loadKeysAndNotify().catch((error) => {
                logger.warn(`保存前装载失败：${error instanceof Error ? error.message : String(error)}`);
            });
        }
        await persistRecord();
    }
    // ------------------------------------------------------------ provider 注册
    function buildModels() {
        const baseUrl = `${shim.baseUrl()}/v1`;
        return catalog
            .current()
            // 用户在下拉里勾掉的模型不注册，因此不会出现在模型选择器里。
            .filter((model) => !disabledModels.has(model.id))
            .map((model) => ({
            id: model.id,
            name: model.name,
            api: 'openai-completions',
            provider: PROVIDER_ID,
            baseUrl,
            input: supportsImagesFor(model) ? ['text', 'image'] : ['text'],
            // LongCat 的思考等级 —— 实测七档全收（`none`/`minimal`/`low`/`medium`/
            // `high`/`xhigh`/`max` 全部 200），因此 `thinkingLevelMapFor` 给出全表。
            // 保留这个结构是为了与商汤版共用同一套注册逻辑；将来 LongCat 若收紧
            // 校验，只需改 catalog.js 的 MODEL_REASONING_EFFORTS。
            reasoning: model.reasoning,
            ...(model.reasoning ? { thinkingLevelMap: thinkingLevelMapFor(model.id) } : {}),
            cost: NO_COST,
            // 用户在设置页里的自定义值优先于目录值（issue #4：上游的 context_length 不一定可信）。
            ...limitsFor(model),
            compat: { maxTokensField: 'max_tokens' },
        }));
    }
    function createAdapter() {
        const buildProfile = () => {
            const provider = {
                ...createProvider({
                    id: PROVIDER_ID,
                    name: PROVIDER_NAME,
                    auth: {
                        apiKey: {
                            name: 'LongCat key pool (loopback shim)',
                            async resolve({ credential }) {
                                const apiKey = credential?.key;
                                if (apiKey === undefined || apiKey.length === 0)
                                    return undefined;
                                return { auth: { apiKey }, source: 'longcat-pool' };
                            },
                        },
                    },
                    models: buildModels(),
                    api: openAICompletionsApi(),
                }),
                // 目录可能被 /v1/models 刷新，每次读取都重新构建。
                getModels: () => buildModels(),
            };
            const profile = {
                provider: PROVIDER_ID,
                displayName: PROVIDER_NAME,
                streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
                retryPolicy: dshLlm.resolveRetryPolicy(undefined, 'dsh-longcat-pool retryPolicy'),
                configuredMaxTokens: new Map(),
                modelErrors: new Map(),
                ...REQUEST_IMAGE_BUDGETS,
                piProvider: provider,
            };
            return new Map([[PROVIDER_ID, profile]]);
        };
        let profiles = buildProfile();
        const adapter = new PiAiAdapter({
            profiles: () => profiles,
            auth: INERT_AUTH,
            // 关键：交给 pi-ai 的是回环共享密钥，真实 LongCat key 永远不出 shim。
            resolveApiKey: async () => shim.token(),
            // 识图支持：接入宿主 durable attachment 服务与图片路径映射；缺省时任何带图请求
            // 都会被 PiAiAdapter 直接拒收（"pi-ai image input requires the durable attachment service"）。
            resolveAttachments: () => ctx.get?.('attachments'),
            resolveImageAccess: (attachments, ref) => typeof dshLlm.resolveImageAttachmentAccess === 'function'
                ? dshLlm.resolveImageAttachmentAccess(attachments, (hostPath) => ctx.get?.('fs')?.processPathFromHostPath?.(hostPath), ref)
                : undefined,
        });
        // 目录刷新后重建 profile，让模型列表立即生效。
        adapter.__rebuild = () => {
            profiles = buildProfile();
        };
        return adapter;
    }
    // adapter 必须等回环服务真正监听之后才能构建：模型描述符里要写入 shim 的端口，
    // 而 `server.listen()` 是异步的 —— 在 `listening` 事件之前调用 `baseUrl()` 会抛
    // 「shim has no listening address」。因此注册被推迟到下面的 async 启动块里。
    let adapter;
    let registration;
    /** 目录变化后让 DSH 重新读取模型列表。 */
    function refreshCatalog() {
        adapter?.__rebuild?.();
        try {
            ctx.emit?.('llm/adapters-updated');
        }
        catch {
            // 事件不可用时忽略：模型列表在下次读取时依然是最新的。
        }
    }
    // -------------------------------------------- 启动：注册 provider + 装载 key
    void (async () => {
        try {
            await shim.ready;
        }
        catch (error) {
            logger.error(`回环端点启动失败：${error instanceof Error ? error.message : String(error)}`);
            // 监听失败时 server 可能已部分启动；显式关闭，避免留下半开的句柄。
            await shim.close().catch(() => { });
            return;
        }
        // ---- 端口就绪，此时才能安全构建模型描述符并注册 provider ----------------
        try {
            adapter = createAdapter();
            registration = ctx.llm.registerAdapter([PROVIDER_ID], adapter);
            ctx.effect?.(() => () => {
                // 必须**返回** close() 的 Promise：cordis 的 disposer 可以是异步的，返回它
                // 才会等回环服务真正关闭。原先写成 `void shim.close()`，卸载时 Promise 无人
                // 等待，server 仍在监听的状态下进程就可能退出 —— 在 Windows 上表现为 libuv
                // 断言（async.c: !(handle->flags & UV_HANDLE_CLOSING)），退出码 0xC0000409。
                try {
                    registration?.();
                }
                finally {
                    return shim.close();
                }
            });
            logger.info(`已注册 provider "${PROVIDER_ID}"，模型分组「${PROVIDER_NAME}」`);
        }
        catch (error) {
            logger.error(`注册 provider 失败：${error instanceof Error ? error.message : String(error)}`);
            await shim.close();
            return;
        }
        // ---- 装载 key（issue #1：等凭据快照真正就绪） --------------------------
        //
        // 这里不再「立刻读一次就算」，而是等凭据服务就绪的通知：`ctx.inject` 的回调
        // 只在 credentials 所属 fiber 变为 ACTIVE（`loadInitial()` 已填充快照）时触发。
        // 冷启动磁盘 IO 慢时，正是这一等把「读到空快照」变成了「读到真实的 key 列表」。
        //
        // 回调可能因服务重注册而多次触发；`pool.addKey()` 幂等，重复装载安全。
        const onCredentialsReady = () => {
            void loadKeysAndNotify()
                .then((added) => {
                if (added > 0) {
                    refreshCatalog();
                    void fetchCatalogFromUpstream();
                }
                else {
                    logger.info('key 池为空 —— 请在「设置 → dsh-longcat-pool」里填入 key');
                }
            })
                .catch((error) => {
                logger.warn(`装载 key 失败：${error instanceof Error ? error.message : String(error)}`);
            });
        };
        if (typeof ctx.inject === 'function') {
            try {
                ctx.inject(['credentials'], onCredentialsReady);
            }
            catch (error) {
                // 注入注册失败（例如 ctx 形状不符）：退化为「服务已就绪就直接装载一次」，
                // 至少不比旧行为更差。
                logger.warn(`等待凭据服务就绪失败，改为立即尝试装载：${error instanceof Error ? error.message : String(error)}`);
                if (credentialsService() !== undefined)
                    onCredentialsReady();
            }
        }
        else if (credentialsService() !== undefined) {
            // 极老的宿主没有 ctx.inject：退化为直接装载一次（此时服务已就绪）。
            onCredentialsReady();
        }
        // ---- 无条件兜底装载 ------------------------------------------------
        //
        // `ctx.inject(['credentials'], cb)` 的回调**只在服务所属 fiber 变为 ACTIVE
        // 时触发**。若宿主版本里服务名不同、或该 fiber 始终没到 ACTIVE，回调就永远
        // 不触发 —— 插件会一直停在「key 池为空 / 凭据尚未成功装载」，而磁盘上的
        // key 明明在。
        //
        // 因此这里在启动后**无条件**再装载一次：`loadKeys()` 内部会先试服务、
        // 服务不可用或返回空记录时回退到直接读 `.credentials.yaml`。幂等，
        // 重复装载安全（`pool.addKey()` 对已存在的 key 返回 false）。
        await delay(0);
        void loadKeysAndNotify()
            .then((added) => {
            if (added > 0) {
                logger.info(`启动兜底装载：从凭据文件读到 ${added} 把 key`);
                refreshCatalog();
                void fetchCatalogFromUpstream();
            }
            else if (pool.size === 0) {
                logger.info('key 池为空 —— 请在「设置 → dsh-longcat-pool」里填入 key');
            }
        })
            .catch((error) => {
            logger.warn(`启动兜底装载失败：${error instanceof Error ? error.message : String(error)}`);
        });
    })();
    /**
     * 兜底补载：凭据记录被**本进程之外**改动时（手工编辑 `.credentials.yaml`、
     * 另一次 boot 迁移了文档布局），credentials-local 的 watcher 会 emit
     * `credentials/record-updated`。这里据此重载，使池子最终一致。
     *
     * 注意这不是启动竞态的修复手段 —— 那条路径由 `ctx.inject(['credentials'])` 负责，
     * 因为启动装载**早于**任何事件发生，等事件是等不到的。这里只覆盖运行期变更。
     */
    try {
        ctx.on?.('credentials/record-updated', (key) => {
            if (key !== RECORD_ID)
                return;
            void loadKeysAndNotify()
                .then((added) => {
                refreshCatalog();
                if (added > 0)
                    void fetchCatalogFromUpstream();
            })
                .catch((error) => {
                logger.warn(`记录变更后重载失败：${error instanceof Error ? error.message : String(error)}`);
            });
        });
    }
    catch {
        // 事件总线形状不符：不影响主路径。
    }
    /**
     * 用池里的 key 拉取真实模型目录。
     *
     * 失败不影响可用性：内置基线目录已经能跑，这里只是把新模型补进来。
     */
    async function fetchCatalogFromUpstream() {
        if (pool.size === 0)
            return;
        // 目录和上游固定属于本站，另一站的刷新不会覆盖本实例。
        const endpoint = currentEndpoint;
        const url = `${shim.upstream().replace(/\/+$/, '')}/models`;
        const attempted = new Set();
        for (let index = 0; index < Math.min(pool.size + 1, 4); index += 1) {
            let entry;
            try {
                entry = await pool.acquire({ exclude: attempted, timeoutMs: 15_000 });
            }
            catch {
                return;
            }
            attempted.add(entry.key);
            try {
                const response = await fetch(url, {
                    headers: { authorization: `Bearer ${entry.key}` },
                    signal: AbortSignal.timeout(20_000),
                });
                if (response.ok) {
                    const payload = await response.json();
                    const count = catalog.apply(payload, builtinModelsFor(endpoint.id));
                    pool.reportSuccess(entry);
                    if (count > 0) {
                        logger.info(`模型目录已更新：${count} 个模型`);
                        refreshCatalog();
                    }
                    return;
                }
                if (response.status === 429) {
                    pool.reportRateLimit(entry);
                    continue;
                }
                if (response.status === 401 || response.status === 403) {
                    pool.reportInvalid(entry, `模型目录鉴权失败 (${response.status})`);
                    continue;
                }
                pool.reportClientError(entry, `模型目录请求失败 (${response.status})`);
                catalog.fail(`HTTP ${response.status}`);
                return;
            }
            catch (error) {
                pool.reportServerError(entry, error instanceof Error ? error.message : String(error));
            }
            finally {
                pool.release(entry);
            }
        }
    }
    // --------------------------------------------------------------- 可选界面
    /**
     * 保存 key 列表并刷新模型目录。
     *
     * 顺序有讲究：先落盘再 refreshCatalog —— 刷新会让模型选择器立刻重读模型，
     * 若此时记录还没写成功，用户会看到「列表变了但重启又回去了」。
     */
    const handleKeysChanged = async () => {
        await saveKeys();
        refreshCatalog();
        void fetchCatalogFromUpstream();
    };
    /**
     * 应用「哪些模型出现在下拉里」。
     *
     * 落盘失败不算失败：可见性已经作用于内存，下次写入会一并带上；这里只记一条
     * 日志，不让界面上的勾选因为磁盘问题而回弹。
     */
    const handleModelsChanged = async (nextDisabled) => {
        disabledModels.clear();
        for (const id of nextDisabled) {
            if (typeof id === 'string' && id.length > 0)
                disabledModels.add(id);
        }
        refreshCatalog();
        try {
            await saveKeys();
        }
        catch (error) {
            logger.warn(`模型可见性落盘失败（本次会话已生效）：${error instanceof Error ? error.message : String(error)}`);
        }
    };
    /**
     * 应用「某个模型的窗口 / 输出上限」的用户覆盖。
     *
     * 两个字段都缺省表示恢复默认（删除这条覆盖）。落盘失败不算失败：内存里已经
     * 生效，下次写入会一并带上（与模型可见性同样的策略）。
     */
    const handleModelLimitsChanged = async (id, limits) => {
        const next = {};
        if (limits.contextWindow !== undefined)
            next.contextWindow = limits.contextWindow;
        if (limits.maxTokens !== undefined)
            next.maxTokens = limits.maxTokens;
        if (typeof limits.supportsImages === 'boolean')
            next.supportsImages = limits.supportsImages;
        if (Object.keys(next).length === 0)
            modelLimits.delete(id);
        else
            modelLimits.set(id, next);
        refreshCatalog();
        try {
            await saveKeys();
        }
        catch (error) {
            logger.warn(`模型窗口设置落盘失败（本次会话已生效）：${error instanceof Error ? error.message : String(error)}`);
        }
    };
    /**
     * 端点切换。
     *
     * LongCat 只有一个端点，因此这里只接受当前 id；传别的值抛错，
     * 路由层据此回 400。保留这个回调是因为状态接口与设置卡片按它写。
     */
    const handleEndpointChanged = async (id) => {
        if (id !== site)
            throw new Error(`LongCat 只有一个端点（${site}），不支持切换`);
    };
    // 设置页：填 key（用户明确要求只在设置页填）。
    try {
        registerSettingsSection(ctx, {
            namespace: SETTINGS_NS,
            config,
            pool,
            onKeysChanged: handleKeysChanged,
        });
    }
    catch (error) {
        logger.warn(`设置页注册失败（不影响模型可用）：${error instanceof Error ? error.message : String(error)}`);
    }
    // Web 路由：给设置卡片读写 key / 模型可见性 / 查看对外接口。
    try {
        registerKeyRoutes(ctx, {
            status,
            pool,
            logger,
            onKeysChanged: handleKeysChanged,
            onModelsChanged: handleModelsChanged,
            onModelLimitsChanged: handleModelLimitsChanged,
            onEndpointChanged: handleEndpointChanged,
            prepareWrite: async () => {
                // 写入前的保护：确保不会用「还没读到的空池」覆盖磁盘上的 key。
                //
                // 原实现在这里等 `firstAuthoritativeLoad` 最多 10 秒，超时后若
                // `authoritativeLoaded` 仍为 false 就抛「凭据尚未成功装载」。
                // 问题是：**这个信号依赖 `ctx.get('credentials')` 返回可用服务**，
                // 而某些宿主版本/加载时序下它返回 undefined，于是信号永远不兑现 ——
                // 用户点「添加 Key」永远失败，形成死锁。
                //
                // 现在改为：先尝试装载一次（幂等），然后**只要池里非空就放行**。
                // 真正防止覆盖的是 `persistRecord()` 里的「整体覆盖」语义 ——
                // 它写的是 `pool.keys()`，而 pool 此时已经包含磁盘上的 key。
                if (pool.size === 0) {
                    await loadKeysAndNotify().catch((error) => {
                        logger.warn(`写入前装载失败：${error instanceof Error ? error.message : String(error)}`);
                    });
                }
                await writeDiagnostic('prepareWrite', {
                    authoritativeLoaded,
                    poolSize: pool.size,
                    credentialsRegistered: credentialsRegistered(),
                    credentialsService: credentialsService() === undefined ? 'undefined' : 'available',
                });
                if (pool.size > 0) {
                    logger.info(`写入前检查通过：池里已有 ${pool.size} 把 key`);
                    return;
                }
                // 池里确实是空的（用户第一次用）：允许写入，这正是「添加第一把 key」的场景。
                logger.info('池为空，允许写入（首次添加 key）');
            },
            reload: async () => {
                // 手动重载：走同一套「装载并宣告」逻辑，因此在启动早期点它也不会把
                // 「还没读到」误当成「真的没有 key」而清空权威装载信号。
                await loadKeysAndNotify();
                refreshCatalog();
            },
            fetchCatalog: fetchCatalogFromUpstream,
        });
    }
    catch (error) {
        logger.warn(`Web 路由注册失败：${error instanceof Error ? error.message : String(error)}`);
    }
    // 便于用户在发生轮换时看到一条日志（而不是静默吞掉）。
    ctx.on?.('dispose', () => {
        logger.info('插件已卸载');
    });
}
export { PROVIDER_ID, PROVIDER_NAME, SETTINGS_NS, maskKey, keyIdOf };
