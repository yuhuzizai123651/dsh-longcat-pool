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
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { BUILTIN_MODELS, DEFAULT_BASE_URL, builtinModelsFor, parseModelCatalog, } from './catalog.js';
import { DEFAULT_ROTATION, requestWithRotation } from './rotate.js';
import { sanitizeChatRequest } from './sanitize.js';
// --------------------------------------------------------------------- 目录
/**
 * 模型目录缓存。
 *
 * 启动时用内置基线，拿到有效 key 后异步刷新；刷新失败保留基线，
 * 因此「没有网络」和「key 还没填」都不会让插件不可用。
 */
export class ModelCatalog {
    models = [...BUILTIN_MODELS];
    lastFetchedAt = 0;
    lastError = '';
    current() {
        return this.models;
    }
    status() {
        return {
            source: this.lastFetchedAt > 0 ? 'live' : 'builtin',
            count: this.models.length,
            fetchedAt: this.lastFetchedAt,
            error: this.lastError,
        };
    }
    /**
     * 用一次成功的 `/v1/models` 响应替换目录；空结果视为失败（不覆盖基线）。
     *
     * `baselines` 必须与**发起这次请求的端点**一致（见 {@link builtinModelsFor}）。
     */
    apply(payload, baselines = BUILTIN_MODELS) {
        const parsed = parseModelCatalog(payload, baselines);
        if (parsed.length === 0)
            return 0;
        this.models = parsed;
        this.lastFetchedAt = Date.now();
        this.lastError = '';
        return parsed.length;
    }
    fail(message) {
        this.lastError = message;
    }
    /**
     * 丢开已拉取的目录，退回某个端点的内置基线。
     *
     * 切换端点时必须调用：上一个站拉回来的模型列表对新站毫无意义（国际站没有
     * `glm-5.2`、`deepseek-v4-flash` 这些模型），继续展示只会让用户选到必然 404
     * 的模型。退回基线后，新站的有效 key 会立刻触发一次刷新。
     */
    reset(endpointId) {
        this.models = [...builtinModelsFor(endpointId)];
        this.lastFetchedAt = 0;
        this.lastError = '';
    }
}
/** 起一个只监听 127.0.0.1 的 OpenAI 兼容服务。 */
export function createShim(options) {
    const { pool, catalog } = options;
    const rotation = { ...DEFAULT_ROTATION, ...options.rotation };
    /**
     * 监听端口。
     *
     * 默认 0（系统随机分配）。**但随机端口有个真实问题**：DSH 的模型描述符里
     * 写死了 `http://127.0.0.1:<port>/v1`，而 DSH 可能缓存这个描述符 —— 插件
     * 重载后端口变了，缓存里的旧地址就指向一个没人监听的端口，表现为
     * `Connection error`。
     *
     * 因此支持显式指定端口（`config.port`），让地址在重启后保持稳定。
     * 端口被占用时自动回落到随机端口（不让一个端口冲突把插件卡死）。
     */
    const preferredPort = Number.isInteger(options.port) && options.port > 0 ? options.port : 0;
    // 上游地址可变：用户在设置卡片里切换端点后立刻生效，无需重启 DSH。
    let upstreamBaseUrl = options.baseUrl;
    // 每进程随机共享密钥：DSH 用 Bearer 带上它，别的本地进程猜不到。
    // 启动装载完成后会被凭据库里那把持久化密钥替换（见 setToken），以便外部服务
    // 配置一次就能长期使用。
    let primaryToken = randomBytes(24).toString('base64url');
    /** 仍被接受的密钥集合：切换后旧值保留，避免在途请求被 401。 */
    const acceptedTokens = new Set([primaryToken]);
    const server = createServer((req, res) => {
        void handle(req, res);
    });
    /**
     * 启动监听，带端口冲突回落。
     *
     * 原实现有两个 bug：
     *   1. 第一次 `error` 里 `settled = true` 后又 `listen(0)`，但 `onFirstError`
     *      已被 `removeListener` 摘掉，第二次失败会变成 unhandled error；
     *   2. `settled` 在回落路径上被置 true，导致 `listening` 事件里的 resolve
     *      被跳过 —— `ready` 永远不兑现，插件卡在启动阶段。
     *
     * 现在改成显式的两阶段：先试指定端口，失败就换随机端口，两次都失败才 reject。
     */
    const ready = new Promise((resolve, reject) => {
        let attempt = 0;
        const tryListen = (port) => {
            attempt += 1;
            const onError = (error) => {
                server.removeListener('listening', onListening);
                server.removeListener('error', onError);
                // 指定端口被占用：回落到随机端口，不让端口冲突把插件卡死。
                if (port !== 0) {
                    options.logger?.warn(`longcat-pool: 端口 ${port} 被占用，改用随机端口`);
                    tryListen(0);
                    return;
                }
                reject(error);
            };
            const onListening = () => {
                server.removeListener('listening', onListening);
                server.removeListener('error', onError);
                resolve();
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(port, '127.0.0.1');
        };
        tryListen(preferredPort);
        // 防止极端情况下两次都挂住：30 秒后强制失败。
        const guard = setTimeout(() => reject(new Error(`longcat-pool shim failed to listen after ${attempt} attempt(s)`)), 30_000);
        guard.unref?.();
        server.once('listening', () => clearTimeout(guard));
    });
    const listeningAddress = () => {
        const address = server.address();
        if (address === null || typeof address === 'string') {
            throw new Error('longcat-pool shim has no listening address');
        }
        return address;
    };
    const baseUrl = () => `http://127.0.0.1:${listeningAddress().port}`;
    async function handle(req, res) {
        try {
            // 防 DNS rebinding：只接受回环 Host / Origin。
            if (!hostIsLoopback(req.headers.host)) {
                writeError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface');
                return;
            }
            if (!originIsLoopback(req.headers.origin)) {
                writeError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin');
                return;
            }
            if (!bearerOk(req)) {
                writeError(res, 401, 'unauthorized', 'missing or invalid Authorization bearer');
                return;
            }
            const rawUrl = req.url ?? '/';
            const queryIndex = rawUrl.indexOf('?');
            const pathname = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
            const search = queryIndex >= 0 ? rawUrl.slice(queryIndex) : '';
            if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/healthz/')) {
                writeJson(res, 200, { ok: true, ...pool.summary() });
                return;
            }
            if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/v1/models/')) {
                writeJson(res, 200, {
                    object: 'list',
                    data: catalog.current().map((model) => ({
                        id: model.id,
                        object: 'model',
                        created: 0,
                        owned_by: 'longcat-pool',
                    })),
                });
                return;
            }
            if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/v1/chat/completions/')) {
                await chatCompletions(req, res);
                return;
            }
            // 其他 /v1/* 端点（LongCat 的 /v1/responses、/v1/models/{id} 等）：
            // 保持原始请求体与 Content-Type 原样透传并走 key 轮换池。
            if (pathname.startsWith('/v1/') && isAllowedPassthroughMethod(req.method)) {
                const target = resolveUpstreamPassthroughUrl(upstreamBaseUrl, pathname, search);
                if (target !== null) {
                    await passthrough(req, res, target.url, target.subpath);
                    return;
                }
            }
            writeError(res, 404, 'not_found', `no such route: ${req.method} ${pathname}`);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            options.logger?.error(`longcat-pool shim: ${message}`);
            if (!res.headersSent)
                writeError(res, 500, 'internal', message);
            else
                res.end();
        }
    }
    async function chatCompletions(req, res) {
        const raw = (await readBody(req)).toString('utf8');
        let body;
        try {
            body = JSON.parse(raw);
        }
        catch {
            writeError(res, 400, 'invalid_request_error', 'request body must be JSON');
            return;
        }
        // 关键：转发前把「Agent 合法、LongCat 不认」的写法规范成等价安全写法。
        // pi-ai 完全按 OpenAI 规范构造请求，其中一批写法（developer 角色、
        // content:null、arguments 传对象、reasoning_effort 的 off/max…）会在 LongCat
        // 网关撞 400，而换 key 是解不开的 —— 必须在这里就地修好再发。
        const { body: sanitized, changes } = sanitizeChatRequest(body);
        const forwardBody = changes.length > 0 ? JSON.stringify(sanitized) : raw;
        if (changes.length > 0) {
            options.logger?.info(`longcat-pool: 已规范化请求体字段 ${changes.join(', ')}`);
        }
        const wantsStream = body.stream === true;
        // 每次请求现算：端点可能在两次请求之间被切换。
        const upstreamUrl = `${upstreamBaseUrl.replace(/\/+$/, '')}/chat/completions`;
        // 关键：轮换发生在「拿到首个响应」之前，因此对上层完全透明。
        const controller = new AbortController();
        req.on('close', () => controller.abort());
        const result = await requestWithRotation(pool, rotation, (apiKey, signal) => fetch(upstreamUrl, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${apiKey}`,
                accept: wantsStream ? 'text/event-stream' : 'application/json',
            },
            body: forwardBody,
            signal,
        }), {
            onAttemptFailed: (log) => {
                options.logger?.warn(`longcat-pool: key ${log.keyId} ${log.kind} (${log.status}) — ${log.message}`);
                options.onAttemptFailed?.(log);
            },
            signal: controller.signal,
        });
        if (!result.ok) {
            if (controller.signal.aborted) {
                // 客户端主动断开：不当作错误上报。
                if (!res.headersSent)
                    res.statusCode = 499;
                res.end();
                return;
            }
            // 400 是「请求体」问题，换 key 无解，也最难排查：LongCat 不回显请求体、
            // 只回一句 inference request is invalid。排障时打开 debugRequestOn400，
            // 直接把实际发出去的 body 落日志，省掉一轮轮猜字段。
            if (options.debugRequestOn400 && result.error.status === 400) {
                options.logger?.warn(`longcat-pool: 上游 400（${result.error.message}），实际发出的请求体：${forwardBody}`);
            }
            writeError(res, outwardStatus(result.error), result.error.kind, summarizeFailure(result.error.message, result.attempts), result.error.kind === 'rate_limit' ? retryAfterSeconds(pool) : undefined, result.keyId, result.attempts);
            return;
        }
        const upstream = result.response;
        if (!wantsStream) {
            // 非流式：直接透传 JSON。
            const text = await upstream.text();
            res.writeHead(200, {
                'content-type': upstream.headers.get('content-type') ?? 'application/json',
                'x-longcat-pool-key': result.keyId,
                'x-longcat-pool-attempts': String(result.attempts),
            });
            res.end(text);
            return;
        }
        // 流式：SSE 透传（工具调用增量原样通过，不在 Host 侧解析）。
        if (!upstream.body) {
            writeError(res, 502, 'upstream_empty', 'upstream returned an empty stream');
            return;
        }
        res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
            'x-longcat-pool-key': result.keyId,
            'x-longcat-pool-attempts': String(result.attempts),
        });
        let sawDone = false;
        const stream = Readable.fromWeb(upstream.body);
        stream.on('data', (chunk) => {
            if (chunk.includes('[DONE]'))
                sawDone = true;
        });
        stream.on('error', (error) => {
            // 上游流中途断了：补一个 [DONE]，否则客户端会一直等下去。
            options.logger?.warn(`longcat-pool: upstream stream failed mid-flight: ${error.message}`);
            if (!sawDone && res.writable)
                res.end('data: [DONE]\n\n');
        });
        stream.on('end', () => {
            if (!sawDone && res.writable)
                res.end('data: [DONE]\n\n');
        });
        stream.pipe(res);
    }
    /**
     * 透传非 chat 的 `/v1/*` 请求（生图 / 图生图等）到上游，并复用 key 轮换池。
     *
     * 不解析、不改写原始请求体（同时兼容 JSON 与 multipart/form-data），
     * 读入 Buffer 后可在 429 / 5xx 切换下一把 key 时安全重发。
     */
    async function passthrough(req, res, upstreamUrl, subpath) {
        const method = (req.method ?? 'GET').toUpperCase();
        const hasBody = method !== 'GET' && method !== 'HEAD';
        const rawBody = hasBody ? await readBody(req) : undefined;
        const isImageRoute = subpath === '/images' || subpath.startsWith('/images/');
        const effectiveRotation = isImageRoute
            ? {
                ...rotation,
                requestTimeoutMs: options.imageRequestTimeoutMs ??
                    Math.max(rotation.requestTimeoutMs, DEFAULT_IMAGE_REQUEST_TIMEOUT_MS),
            }
            : rotation;
        const controller = new AbortController();
        res.on('close', () => {
            if (!res.writableEnded)
                controller.abort();
        });
        const result = await requestWithRotation(pool, effectiveRotation, (apiKey, signal) => fetch(upstreamUrl, {
            method,
            headers: buildPassthroughHeaders(req, apiKey),
            body: rawBody !== undefined && rawBody.length > 0 ? new Uint8Array(rawBody) : undefined,
            signal,
        }), {
            onAttemptFailed: (log) => {
                options.logger?.warn(`longcat-pool: key ${log.keyId} ${log.kind} (${log.status}) — ${log.message}`);
                options.onAttemptFailed?.(log);
            },
            signal: controller.signal,
        });
        if (!result.ok) {
            if (controller.signal.aborted) {
                if (!res.headersSent)
                    res.statusCode = 499;
                res.end();
                return;
            }
            if (options.debugRequestOn400 && result.error.status === 400) {
                const preview = formatDebugBodyPreview(req.headers['content-type'], rawBody);
                options.logger?.warn(`longcat-pool: 上游 400（${result.error.message}），透传 ${method} ${subpath} 请求体：${preview}`);
            }
            writeError(res, outwardStatus(result.error), result.error.kind, summarizeFailure(result.error.message, result.attempts), result.error.kind === 'rate_limit' ? retryAfterSeconds(pool) : undefined, result.keyId, result.attempts);
            return;
        }
        const upstream = result.response;
        const contentType = upstream.headers.get('content-type');
        if (contentType?.toLowerCase().includes('text/event-stream') && upstream.body) {
            res.writeHead(upstream.status, {
                'content-type': contentType,
                'cache-control': 'no-cache',
                connection: 'keep-alive',
                'x-accel-buffering': 'no',
                'x-longcat-pool-key': result.keyId,
                'x-longcat-pool-attempts': String(result.attempts),
            });
            const stream = Readable.fromWeb(upstream.body);
            stream.on('error', (error) => {
                options.logger?.warn(`longcat-pool: upstream stream failed mid-flight: ${error.message}`);
                if (res.writable)
                    res.end();
            });
            stream.pipe(res);
            return;
        }
        const outHeaders = {
            'x-longcat-pool-key': result.keyId,
            'x-longcat-pool-attempts': String(result.attempts),
        };
        if (contentType)
            outHeaders['content-type'] = contentType;
        if (method === 'HEAD' || upstream.status === 204) {
            res.writeHead(upstream.status, outHeaders);
            res.end();
            return;
        }
        const payload = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, outHeaders);
        res.end(payload);
    }
    return {
        ready,
        baseUrl,
        port: () => listeningAddress().port,
        token: () => primaryToken,
        upstream: () => upstreamBaseUrl,
        setUpstream: (next) => {
            if (typeof next !== 'string' || next.length === 0 || next === upstreamBaseUrl)
                return;
            upstreamBaseUrl = next;
            options.logger?.info(`longcat-pool: 上游端点已切换为 ${next}`);
        },
        setToken: (next) => {
            if (typeof next !== 'string' || next.length < 8 || next === primaryToken)
                return;
            primaryToken = next;
            acceptedTokens.add(next);
            // 只留最近两把：换密钥不常发生，但别让集合无限增长。
            if (acceptedTokens.size > 2) {
                for (const token of acceptedTokens) {
                    if (token === primaryToken)
                        continue;
                    acceptedTokens.delete(token);
                    break;
                }
            }
        },
        close: async () => {
            await new Promise((resolve) => {
                server.close(() => resolve());
                server.closeAllConnections();
            });
        },
    };
    // ------------------------------------------------------------- 请求工具
    function bearerOk(req) {
        const header = req.headers.authorization;
        if (typeof header !== 'string')
            return false;
        const match = /^Bearer\s+(.+)$/i.exec(header.trim());
        if (!match)
            return false;
        const presented = Buffer.from(match[1]);
        let ok = false;
        // 逐个常量时间比较：命中哪一把都不提前返回，避免从耗时推断密钥。
        for (const token of acceptedTokens) {
            const expected = Buffer.from(token);
            if (expected.length !== presented.length)
                continue;
            if (timingSafeEqual(presented, expected))
                ok = true;
        }
        return ok;
    }
}
function summarizeFailure(message, attempts) {
    if (attempts <= 1)
        return message;
    return `${message}（已轮换 ${attempts} 把 key 仍失败）`;
}
/**
 * 把内部错误映射成**对上层**的状态码。
 *
 * 这是本插件最核心的一条策略：**429 绝不允许穿透到 DSH**。
 *
 * 轮换池已经用尽所有 key 之后，再把 429 原样抛给上层毫无意义 —— 上层能做的只有
 * 等待，而 DSH 看到 429 会立刻把它当成「限流失败」呈现给用户，正是用户要求屏蔽
 * 的那种体验。这里改报 **503 Service Unavailable + Retry-After**：语义上是
 * 「上游暂时不可用，稍后重试」，DSH 的 retry 策略会据此退避重试，用户看不到刺眼的
 * 限流报错。真正的 429 只存在于插件内部日志与池状态里。
 *
 * 其他错误码保持原样（400/403/404 是请求本身的问题，如实上报才有诊断价值）。
 */
function outwardStatus(error) {
    if (error.kind === 'rate_limit')
        return 503;
    // 402 / 403 是「这个账号没钱了」。池子已经试过所有 key 仍然失败，
    // 说明**整个池子**都没余额 —— 对上层来说这是「服务暂时不可用」，
    // 不是「你的请求有问题」。原样透传 402 会让 DSH 把它当成请求错误，
    // 用户看到的是一个无法自行解决的报错。
    if (error.kind === 'invalid_credential')
        return 503;
    if (error.status >= 400 && error.status < 600)
        return error.status;
    return 503;
}
/** 池里最快多久会有一把 key 解冻（秒），用于 Retry-After。 */
function retryAfterSeconds(pool) {
    const snap = pool.snapshot();
    const soonest = snap
        .filter((entry) => entry.status !== 'invalid')
        .reduce((min, entry) => Math.min(min, entry.cooldownRemaining), Number.POSITIVE_INFINITY);
    if (!Number.isFinite(soonest))
        return 5;
    return Math.max(1, Math.ceil(soonest));
}
function hostIsLoopback(host) {
    if (typeof host !== 'string')
        return false;
    const name = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
    return name === '127.0.0.1' || name === 'localhost' || name === '::1' || name === '[::1]';
}
function originIsLoopback(origin) {
    if (origin === undefined)
        return true; // 同进程 fetch 不带 Origin
    try {
        const { hostname } = new URL(origin);
        return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
    }
    catch {
        return false;
    }
}
async function readBody(req) {
    const chunks = [];
    for await (const chunk of req)
        chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
}
function writeJson(res, status, payload) {
    const text = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(text);
}
/** 输出 OpenAI 形状的错误，pi-ai 才能把它翻译成合适的 failure code。 */
function writeError(res, status, code, message, retryAfterSec, keyId, attempts) {
    if (res.headersSent) {
        res.end();
        return;
    }
    const headers = { 'content-type': 'application/json; charset=utf-8' };
    if (retryAfterSec !== undefined)
        headers['retry-after'] = String(retryAfterSec);
    // 失败响应也带上轮换信息：排查「为什么 503」时，知道试过几把 key 很关键。
    if (typeof keyId === 'string' && keyId.length > 0)
        headers['x-longcat-pool-key'] = keyId;
    if (typeof attempts === 'number' && attempts > 0)
        headers['x-longcat-pool-attempts'] = String(attempts);
    const payload = JSON.stringify({
        error: {
            message,
            type: code === 'rate_limit' ? 'rate_limit_error' : 'invalid_request_error',
            code,
        },
    });
    res.writeHead(status, headers);
    res.end(payload);
}
const DEFAULT_IMAGE_REQUEST_TIMEOUT_MS = 180_000;
const ALLOWED_PASSTHROUGH_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const PASSTHROUGH_REQUEST_HEADERS = [
    'content-type',
    'accept',
    'openai-beta',
    'anthropic-version',
    'anthropic-beta',
    'x-request-id',
];
function isAllowedPassthroughMethod(method) {
    return typeof method === 'string' && ALLOWED_PASSTHROUGH_METHODS.has(method.toUpperCase());
}
/**
 * 将本地 `/v1/...` 路径安全拼接到当前上游根地址，防御路径遍历与跨主机逃逸。
 */
function resolveUpstreamPassthroughUrl(upstreamBaseUrl, pathname, search) {
    if (!pathname.startsWith('/v1/'))
        return null;
    const rawSubpath = pathname.slice(3); // 保留开头的 "/"
    const subpath = rawSubpath.replace(/\/+$/, '');
    if (subpath.length <= 1)
        return null;
    if (/[\u0000-\u001f\u007f\\]/.test(subpath))
        return null;
    if (subpath.includes('//'))
        return null;
    for (const segment of subpath.slice(1).split('/')) {
        if (!segment || segment === '.' || segment === '..')
            return null;
        let decoded;
        try {
            decoded = decodeURIComponent(segment);
        }
        catch {
            return null;
        }
        if (decoded === '.' ||
            decoded === '..' ||
            decoded.includes('/') ||
            decoded.includes('\\') ||
            decoded.includes('\u0000')) {
            return null;
        }
    }
    const baseTrimmed = upstreamBaseUrl.replace(/\/+$/, '');
    const candidate = `${baseTrimmed}${subpath}${search}`;
    try {
        const baseParsed = new URL(baseTrimmed);
        const targetParsed = new URL(candidate);
        if (targetParsed.origin !== baseParsed.origin)
            return null;
        const basePath = baseParsed.pathname.replace(/\/+$/, '');
        if (basePath.length > 0 && targetParsed.pathname !== basePath && !targetParsed.pathname.startsWith(`${basePath}/`)) {
            return null;
        }
    }
    catch {
        return null;
    }
    return { url: candidate, subpath };
}
function buildPassthroughHeaders(req, apiKey) {
    const headers = {
        authorization: `Bearer ${apiKey}`,
    };
    for (const name of PASSTHROUGH_REQUEST_HEADERS) {
        const value = req.headers[name];
        if (typeof value === 'string' && value.length > 0) {
            headers[name] = value;
        }
        else if (Array.isArray(value) && value.length > 0) {
            headers[name] = value.join(', ');
        }
    }
    return headers;
}
function formatDebugBodyPreview(contentType, rawBody) {
    if (!rawBody || rawBody.length === 0)
        return '(empty)';
    const ct = Array.isArray(contentType) ? contentType.join(', ') : (contentType ?? '');
    if (/\bjson\b/i.test(ct) || /^text\//i.test(ct)) {
        const text = rawBody.toString('utf8');
        return text.length > 2000 ? `${text.slice(0, 2000)}…（共 ${rawBody.length} 字节）` : text;
    }
    return `<${ct || 'binary'}, ${rawBody.length} bytes>`;
}
export { DEFAULT_BASE_URL };
