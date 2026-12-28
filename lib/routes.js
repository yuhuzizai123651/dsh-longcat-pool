/**
 * 设置页与 Web 路由：让用户**在 DSH 设置里直接填LongCat key**。
 *
 * 两条互补的通道
 * --------------
 * 1. **Web 路由**（`/plugins/dsh-longcat-pool/keys`）—— 设置卡片用它读/写 key。
 *    这是主要的交互路径。
 * 2. **settings 命名空间** —— 在宿主支持时注册一个设置分区，让 key 也能以
 *    纯配置的方式落盘。宿主版本差异较大，因此做**特性探测**而不是假设存在：
 *    拿不到就降级为「只用 Web 路由」，而不是让整个插件加载失败。
 *
 * 安全
 * ----
 * - 只接受回环 Host/Origin 的请求（挡 DNS rebinding）。
 * - 读接口**永远不返回明文 key**，只返回脱敏值与 id；写接口只接收。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { keyIdOf, maskKey } from './keypool.js';
/** 写操作令牌的请求头名（与浏览器半保持一致）。 */
export const ADMIN_HEADER = 'x-longcat-pool-admin';
/** 本插件的 Web 路由前缀。 */
export const ROUTE_BASE = '/plugins/dsh-longcat-pool';
// ------------------------------------------------------------------ 工具
function loopbackRequest(req) {
    const host = req?.headers?.host;
    if (typeof host !== 'string')
        return false;
    const name = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
    const hostOk = name === '127.0.0.1' || name === 'localhost' || name === '::1';
    if (!hostOk)
        return false;
    const origin = req?.headers?.origin;
    if (origin === undefined)
        return true; // 同源 fetch 可能不带 Origin
    try {
        const { hostname } = new URL(origin);
        return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
    }
    catch {
        return false;
    }
}
/** 简写单位：K = 1024、M = 1024²（与宿主模型配置页的 `1M` / `128K` 一致）。 */
const SIZE_UNITS = { k: 1024, m: 1048576 };
/**
 * 解析界面传来的窗口/输出上限。
 *
 * 接受纯数字，也接受 `1M` / `128K` 这种简写：大小写与空格随意（`1M`、`1m`、
 * ` 128 K `），支持小数（`1.5M` = 1,572,864）。空值表示「恢复默认」。
 * 其余一律非法 —— 宁可让界面收到 400，也不要把一个奇怪的值写进记录。
 */
function parseLimit(raw) {
    if (raw === undefined || raw === null)
        return undefined;
    if (typeof raw === 'number') {
        return Number.isFinite(raw) && Number.isInteger(raw) && raw > 0 ? raw : 'invalid';
    }
    if (typeof raw !== 'string')
        return 'invalid';
    const text = raw.trim();
    if (text === '')
        return undefined;
    const match = /^(\d+(?:\.\d+)?)\s*([kKmM]?)$/.exec(text);
    if (match === null)
        return 'invalid';
    const base = Number(match[1]);
    const unit = (match[2] ?? '').toLowerCase();
    const multiplier = unit === '' ? 1 : SIZE_UNITS[unit];
    if (!Number.isFinite(base) || base <= 0 || multiplier === undefined)
        return 'invalid';
    const value = Math.round(base * multiplier);
    return Number.isInteger(value) && value > 0 ? value : 'invalid';
}
function sendJson(res, status, payload) {
    const text = JSON.stringify(payload);
    try {
        res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
        });
    }
    catch {
        // 已经发过响应头：尽力结束。
    }
    res.end(text);
}
async function readJsonBody(req, limitBytes = 64 * 1024) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.from(chunk);
        total += buf.length;
        if (total > limitBytes)
            throw new Error('请求体过大');
        chunks.push(buf);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text)
        return {};
    return JSON.parse(text);
}
/**
 * 归一化用户粘贴的 key。
 *
 * 用户很可能把多把 key 用换行/逗号/空格粘进一个输入框，也可能粘进带
 * `Bearer ` 前缀或引号的内容 —— 这里统一清洗，避免「看起来填了却不生效」。
 */
export function parseKeyInput(input) {
    const raw = [];
    const push = (value) => {
        if (typeof value === 'string')
            raw.push(value);
        else if (Array.isArray(value))
            value.forEach(push);
    };
    push(input);
    const out = [];
    for (const chunk of raw) {
        for (let piece of chunk.split(/[\s,;、，；]+/)) {
            piece = piece.trim().replace(/^["'`]|["'`]$/g, '');
            piece = piece.replace(/^Bearer\s+/i, '').trim();
            if (!piece)
                continue;
            // LongCat key 形如 ak_xxxx；过短的显然是误输入。
            if (piece.length < 8)
                continue;
            if (!out.includes(piece))
                out.push(piece);
        }
    }
    return out;
}
// ------------------------------------------------------------------ 路由
/** 在可选的 webServer 服务上挂载 key 管理路由。 */
export function registerKeyRoutes(ctx, deps, routeBase = ROUTE_BASE) {
    /**
     * 每进程随机的写入令牌。
     *
     * 为什么回环校验还不够：**回环本身不是身份认证** —— 任何本地进程都能伪造
     * `Host: 127.0.0.1` 来访问这些路由。写操作会改动用户的 key 池，因此额外要求
     * 调用方出示这个只有本进程页面才知道的令牌（由 /status 下发、经请求头回传）。
     */
    const adminKey = randomBytes(24).toString('hex');
    /** 常量时间比较，避免通过响应时间推断令牌。 */
    function adminKeyMatches(presented) {
        if (typeof presented !== 'string')
            return false;
        const a = Buffer.from(presented);
        const b = Buffer.from(adminKey);
        if (a.length !== b.length)
            return false;
        return timingSafeEqual(a, b);
    }
    const mount = (webCtx) => {
        const register = (path, handler, label) => {
            const wrapped = (req, res) => {
                if (!loopbackRequest(req)) {
                    sendJson(res, 403, { error: 'request-not-trusted' });
                    return;
                }
                void Promise.resolve(handler(req, res)).catch((error) => {
                    const message = error instanceof Error ? error.message : String(error);
                    deps.logger.warn(`${label}: ${message}`);
                    sendJson(res, 500, { error: message });
                });
            };
            // `auth` 显式声明（DSH 0.2.2-rc.2 起 WebServer 路由默认 `required`）。
            //
            // 为什么用 'required' 而不是 'anonymous'：
            //   这些路由读写用户的 key 池，必须由已登录的 DSH 页面调用。
            //   写操作另外还要 `x-longcat-pool-admin` 令牌（见 requireAdmin），
            //   双重保护。
            //
            // 为什么不用 'anonymous'：声明匿名会让任何本地进程都能读池状态
            //   （虽然 key 是脱敏的），没必要开这个口子。
            //
            // 兼容旧版：0.2.2-rc.2 之前没有 `auth` 字段，传了会被忽略（多一个
            //   未知字段不报错），所以这个写法在 0.2.1 上同样安全。
            const dispose = webCtx.webServer.register({
                kind: 'exact',
                path,
                handler: wrapped,
                auth: 'required',
            });
            ctx.effect?.(() => () => dispose(), `dsh-longcat-pool: ${label}`);
        };
        /** 写操作统一先验令牌；不通过则 403。返回 false 表示已响应。 */
        const requireAdmin = (req, res) => {
            if (adminKeyMatches(req?.headers?.[ADMIN_HEADER]))
                return true;
            sendJson(res, 403, { error: '缺少或错误的写入令牌（请从插件设置卡片操作）' });
            return false;
        };
        // ---- 状态：池健康度、目录来源、最近轮换 ----------------------------
        register(`${routeBase}/status`, async (req, res) => {
            if (req.method !== 'GET') {
                sendJson(res, 405, { error: 'method not allowed' });
                return;
            }
            sendJson(res, 200, {
                provider: deps.status.providerId,
                displayName: deps.status.providerName,
                baseUrl: deps.status.baseUrl,
                // 对外接入信息：地址 / 端口 / API Key，供卡片展示并可复制到别的服务。
                endpoint: deps.status.endpoint(),
                // 上游端点选择：卡片据此渲染「LongCat / LongCat」切换。
                upstreamEndpoint: deps.status.upstreamEndpoint(),
                summary: deps.status.summary(),
                // 轮换策略：卡片据此渲染下拉框。
                strategy: deps.status.strategy?.(),
                catalog: deps.status.catalog(),
                models: deps.status.models(),
                rotations: deps.status.rotations(),
                // 卡片靠这一份数据渲染列表，并从响应里取写令牌（同源页面才拿得到）。
                keys: deps.status.pool(),
                adminKey,
            });
        }, 'status route');
        // ---- 列出 key（永远脱敏） ------------------------------------------
        register(`${routeBase}/keys`, async (req, res) => {
            if (req.method === 'GET') {
                sendJson(res, 200, { keys: deps.status.pool() });
                return;
            }
            if (req.method === 'POST') {
                if (!requireAdmin(req, res))
                    return;
                const body = await readJsonBody(req);
                await deps.prepareWrite?.();
                const action = typeof body?.action === 'string' ? body.action : 'add';
                if (action === 'add') {
                    const parsed = parseKeyInput(body?.keys ?? body?.key);
                    if (parsed.length === 0) {
                        sendJson(res, 400, { error: '没有解析出有效的 key（LongCat key 形如 ak_…）' });
                        return;
                    }
                    let added = 0;
                    let duplicate = 0;
                    for (const key of parsed) {
                        if (deps.pool.addKey(key))
                            added += 1;
                        else
                            duplicate += 1;
                    }
                    if (added > 0)
                        await deps.onKeysChanged();
                    sendJson(res, 200, {
                        added,
                        duplicate,
                        total: deps.pool.size,
                        keys: deps.status.pool(),
                    });
                    return;
                }
                if (action === 'remove') {
                    const identifier = body?.id ?? body?.key;
                    if (typeof identifier !== 'string' || !identifier) {
                        sendJson(res, 400, { error: '缺少要删除的 key 标识' });
                        return;
                    }
                    const removed = deps.pool.removeKey(identifier);
                    if (removed)
                        await deps.onKeysChanged();
                    sendJson(res, 200, { removed, total: deps.pool.size, keys: deps.status.pool() });
                    return;
                }
                if (action === 'clear') {
                    deps.pool.clear();
                    await deps.onKeysChanged();
                    sendJson(res, 200, { cleared: true, total: 0, keys: [] });
                    return;
                }
                // ---- 拖动排序：把用户拖后的顺序写回池子 ----------------------------
                //
                // 顺序即优先级（`strategy: 'priority'` 时）：排在前面的 key 先用，
                // 只有它不可用（冷却 / 失效 / 并发满）才落到下一把。
                //
                // 两种调用方式：
                //   { action: 'reorder', order: [keyId, ...] }  整体重排（拖拽）
                //   { action: 'move', id: keyId, to: 0 }        单步移动（上移/下移）
                if (action === 'reorder') {
                    const order = Array.isArray(body?.order) ? body.order.filter((id) => typeof id === 'string') : [];
                    if (order.length === 0) {
                        sendJson(res, 400, { error: '缺少顺序（order 应为 keyId 数组）' });
                        return;
                    }
                    const actual = deps.pool.reorderKeys(order);
                    await deps.onKeysChanged();
                    sendJson(res, 200, { reordered: true, order: actual, keys: deps.status.pool() });
                    return;
                }
                if (action === 'move') {
                    const identifier = body?.id ?? body?.key;
                    const to = Number(body?.to);
                    if (typeof identifier !== 'string' || !identifier || !Number.isFinite(to)) {
                        sendJson(res, 400, { error: '缺少 id 或目标位置（to）' });
                        return;
                    }
                    const moved = deps.pool.moveKey(identifier, to);
                    if (moved)
                        await deps.onKeysChanged();
                    sendJson(res, 200, {
                        moved,
                        order: deps.pool.entries.map((entry) => keyIdOf(entry.key)),
                        keys: deps.status.pool(),
                    });
                    return;
                }
                // ---- 轮换策略：priority（按顺序） / round-robin（轮询） --------------
                if (action === 'strategy') {
                    const value = body?.strategy;
                    if (value !== 'priority' && value !== 'round-robin') {
                        sendJson(res, 400, { error: 'strategy 只能是 priority 或 round-robin' });
                        return;
                    }
                    const changed = deps.pool.setStrategy(value);
                    if (changed)
                        await deps.onKeysChanged();
                    sendJson(res, 200, { strategy: deps.pool.getStrategy(), changed });
                    return;
                }
                // ---- 模型可见性：切换单个模型是否出现在模型选择器里 ----------------
                //
                // 一次只改一个：界面是勾选框，逐项切换最贴合操作，也避免「整表覆盖」
                // 在并发点击时互相抹掉。
                if (action === 'set-model') {
                    const id = typeof body?.id === 'string' ? body.id : '';
                    if (!id) {
                        sendJson(res, 400, { error: '缺少模型 id' });
                        return;
                    }
                    const all = deps.status.models();
                    if (!all.some((model) => model.id === id)) {
                        sendJson(res, 404, { error: `未知模型：${id}` });
                        return;
                    }
                    const enabled = body?.enabled !== false;
                    const nextDisabled = all
                        .filter((model) => (model.id === id ? !enabled : !model.enabled))
                        .map((model) => model.id);
                    await deps.onModelsChanged(nextDisabled);
                    sendJson(res, 200, { id, enabled, models: deps.status.models() });
                    return;
                }
                // ---- 模型的窗口 / 输出上限：让用户能覆盖上游的元数据 -------------
                //
                // 上游 /v1/models 的 context_window 不一定可信（商汤版实测到把
                // sensenova-6.8-flash 报小 4 倍）。LongCat 目前报 1048576 与官方一致，
                // 但保留这个覆盖入口：基线只能覆盖我们实测过的模型，剩下的交给用户。
                //
                // 归一规则：字段留空、或与目录默认值相同 → 视为恢复默认（不存覆盖）。
                if (action === 'set-model-limits') {
                    const id = typeof body?.id === 'string' ? body.id : '';
                    if (!id) {
                        sendJson(res, 400, { error: '缺少模型 id' });
                        return;
                    }
                    const target = deps.status.models().find((model) => model.id === id);
                    if (target === undefined) {
                        sendJson(res, 404, { error: `未知模型：${id}` });
                        return;
                    }
                    const contextWindow = parseLimit(body?.contextWindow);
                    const maxTokens = parseLimit(body?.maxTokens);
                    if (contextWindow === 'invalid' || maxTokens === 'invalid') {
                        sendJson(res, 400, { error: '上下文窗口与最大输出必须是正整数，可写 1M / 128K（留空表示恢复默认）' });
                        return;
                    }
                    if (contextWindow !== undefined && contextWindow < 1024) {
                        sendJson(res, 400, { error: '上下文窗口至少 1024' });
                        return;
                    }
                    const effectiveWindow = contextWindow ?? target.defaults.contextWindow;
                    if (maxTokens !== undefined && maxTokens >= effectiveWindow) {
                        sendJson(res, 400, { error: '最大输出必须小于上下文窗口' });
                        return;
                    }
                    let supportsImages;
                    if (body?.supportsImages !== undefined && body?.supportsImages !== null && body?.supportsImages !== '') {
                        if (typeof body.supportsImages !== 'boolean') {
                            sendJson(res, 400, { error: '支持识图必须是布尔值（留空或 null 表示恢复默认）' });
                            return;
                        }
                        supportsImages = body.supportsImages;
                    }
                    const defaultSupportsImages = target.defaults.supportsImages;
                    await deps.onModelLimitsChanged(id, {
                        contextWindow: contextWindow === target.defaults.contextWindow ? undefined : contextWindow,
                        maxTokens: maxTokens === target.defaults.maxTokens ? undefined : maxTokens,
                        supportsImages: supportsImages !== undefined && defaultSupportsImages !== undefined && supportsImages === defaultSupportsImages
                            ? undefined
                            : supportsImages,
                    });
                    sendJson(res, 200, { id, models: deps.status.models() });
                    return;
                }
                if (action === 'revive') {
                    // 手动复活被误判失效的 key。
                    const revived = deps.pool.reviveInvalid();
                    sendJson(res, 200, { revived, keys: deps.status.pool() });
                    return;
                }
                // ---- 上游端点：LongCat ⇄ LongCat -----------------------------------
                //
                // 两个站的 key 互不通用，选错端点只会得到 401；因此这里是**用户显式选择**，
                // 不做「自动探测」。切换的连带效果（上游地址、模型目录、RPM 额度、key 冷却
                // 状态）全部由 onEndpointChanged 负责，路由只做参数校验。
                if (action === 'set-endpoint') {
                    const id = typeof body?.id === 'string' ? body.id : '';
                    const known = deps.status.upstreamEndpoint().options.map((option) => option.id);
                    if (!known.includes(id)) {
                        sendJson(res, 400, { error: `未知端点：${id || '(空)'}，可选：${known.join(' / ')}` });
                        return;
                    }
                    try {
                        await deps.onEndpointChanged(id);
                    }
                    catch (error) {
                        sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
                        return;
                    }
                    sendJson(res, 200, {
                        upstreamEndpoint: deps.status.upstreamEndpoint(),
                        // 换站后模型目录整批换掉，一并回传给卡片。
                        models: deps.status.models(),
                        catalog: deps.status.catalog(),
                    });
                    return;
                }
                if (action === 'refresh-catalog') {
                    await deps.fetchCatalog();
                    sendJson(res, 200, { catalog: deps.status.catalog() });
                    return;
                }
                if (action === 'reload') {
                    await deps.reload();
                    sendJson(res, 200, { total: deps.pool.size, keys: deps.status.pool() });
                    return;
                }
                sendJson(res, 400, { error: `未知操作：${action}` });
                return;
            }
            sendJson(res, 405, { error: 'method not allowed' });
        }, 'keys route');
        // ---- 单把 key 探活：真实打一次极小请求，立刻告诉用户好不好使 --------
        register(`${routeBase}/test`, async (req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { error: 'method not allowed' });
                return;
            }
            // 探活会真实消耗额度，因此同样要求写入令牌。
            if (!requireAdmin(req, res))
                return;
            const body = await readJsonBody(req);
            const identifier = typeof body?.id === 'string' ? body.id : undefined;
            const candidate = identifier ? deps.pool.find(identifier) : undefined;
            if (candidate === undefined) {
                sendJson(res, 404, { error: '找不到这把 key（可能已被删除）' });
                return;
            }
            // 现取上游地址：用户可能刚切换过端点。
            const base = deps.status.baseUrl.replace(/\/+$/, '');
            const started = Date.now();
            try {
                const response = await fetch(`${base}/chat/completions`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', authorization: `Bearer ${candidate.key}` },
                    body: JSON.stringify({
                        // 默认探活模型取自**当前端点**的目录：LongCat没有 `deepseek-v4-flash`，
                        // 写死它会让每一次LongCat探活都变成 404「模型不存在」，明明是 key 好用的。
                        model: typeof body?.model === 'string' && body.model
                            ? body.model
                            : deps.status.models().find((model) => model.enabled)?.id ?? 'deepseek-v4-flash',
                        messages: [{ role: 'user', content: 'ping' }],
                        max_tokens: 1,
                    }),
                    signal: AbortSignal.timeout(30_000),
                });
                const text = await response.text();
                let message = '';
                try {
                    message = String(JSON.parse(text)?.error?.message ?? '');
                }
                catch {
                    message = text.slice(0, 200);
                }
                sendJson(res, 200, {
                    ok: response.ok,
                    status: response.status,
                    latencyMs: Date.now() - started,
                    message: response.ok ? '这把 key 可用' : message || `HTTP ${response.status}`,
                });
            }
            catch (error) {
                sendJson(res, 200, {
                    ok: false,
                    status: 0,
                    latencyMs: Date.now() - started,
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        }, 'test route');
    };
    // webServer 是可选服务：有就挂，没有就只在日志里说明。
    if (typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], mount);
    }
    else if (ctx.webServer !== undefined) {
        mount(ctx);
    }
    else {
        deps.logger.warn('webServer 服务不可用，key 管理界面不可用（模型仍可在配置文件中配置后使用）');
    }
}
/**
 * 注册 settings 分区（特性探测）。
 *
 * DSH 的 settings 服务在各版本间形状不同：新版提供 `installSection`，旧版没有。
 * 这里只在能力存在时注册；不存在就静默降级 —— 关键路径（Web 路由）不依赖它。
 */
export function registerSettingsSection(ctx, deps) {
    const install = (settingsCtx) => {
        const settings = settingsCtx?.settings;
        if (settings === undefined || settings === null)
            return;

        // DSH 0.4.0 起 `installSection` 被 `configure(presentation)` 取代：
        // 新 API 不再由插件声明 schema，而是声明「这个实例要不要出现在自动
        // 生成的配置页里」。schema 由插件自己的 Config 提供。
        //
        // 两个 API 都试一遍：先新后旧，谁存在用谁。都不存在就静默降级 ——
        // 关键路径（Web 路由 + client slot）不依赖这里。
        if (typeof settings.configure === 'function') {
            try {
                settings.configure({ auto: true });
                return;
            }
            catch {
                // 已注册过 / 形状不符：继续尝试旧 API。
            }
        }
        if (typeof settings.installSection !== 'function') {
            // 宿主两个 API 都没有：不是错误，Web 路由已覆盖同样能力。
            return;
        }
        const schema = {
            keys: {
                type: 'array',
                default: [],
                description: 'LongCat API Key（可多把，遇 429/402 自动轮换）',
            },
            // 端点也放进来：卡片里切换后会写回凭据记录，但配置文件里显式写的那一份
            // （config.endpoint）应当能在设置里一眼看到，避免两处说法不一致。
            endpoint: {
                type: 'string',
                default: 'openai',
                description: '上游端点 id。LongCat 只有一个端点：openai = https://api.longcat.chat/openai/v1',
            },
        };
        try {
            settings.installSection(ctx, deps.namespace, schema, { keys: [], endpoint: 'openai' }, {
                // 注意：这里**不能**触发 onKeysChanged。
                //
                // settings section 的 schema 里 keys 默认是 []，宿主在首次渲染时
                // 可能用这个空默认值触发一次 onChange。若此时调用 onKeysChanged，
                // 它会把「空池」整体写回凭据记录 —— 把磁盘上已有的 key 全部抹掉。
                // 这正是「凭据尚未成功装载」之后 key 池变空的根因之一。
                //
                // key 的读写只走 Web 路由（/plugins/dsh-longcat-pool/keys），
                // 那条路径有 prepareWrite 保护。
                onChange: () => {
                    // 故意留空：settings section 只作展示，不驱动写入。
                },
            });
        }
        catch {
            // 形状不符：忽略，不影响主路径。
        }
    };
    if (typeof ctx.inject === 'function') {
        ctx.inject(['settings'], install);
    }
    else if (ctx.settings !== undefined) {
        install(ctx);
    }
}
export { keyIdOf, maskKey };
