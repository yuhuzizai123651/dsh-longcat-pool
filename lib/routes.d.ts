/**
 * 设置页与 Web 路由：让用户**在 DSH 设置里直接填 LongCat key**。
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
import type { KeyPool, KeySnapshot } from './keypool.js';
import { keyIdOf, maskKey } from './keypool.js';
/** 写操作令牌的请求头名（与浏览器半保持一致）。 */
export declare const ADMIN_HEADER = "x-longcat-pool-admin";
export interface StatusProvider {
    pool(): KeySnapshot[];
    summary(): {
        total: number;
        healthy: number;
        cooldown: number;
        invalid: number;
        inflight: number;
    };
    catalog(): {
        source: string;
        count: number;
        fetchedAt: number;
        error: string;
    };
    rotations(): Array<{
        keyId: string;
        kind: string;
        status: number;
        message: string;
        at: number;
    }>;
    /** 本地 shim 的对外接入信息（回环地址、端口、对外 API Key）。 */
    endpoint(): {
        baseUrl: string;
        port: number;
        apiKey: string;
    };
    /** 上游端点的选择状态（中国站 / 国际站）。 */
    upstreamEndpoint(): EndpointStatus;
    /** 目录里的全部模型 + 是否在下拉中展示 + 生效的窗口/输出上限。 */
    models(): Array<{
        id: string;
        name: string;
        /** 生效值（含用户在设置页里的覆盖）。 */
        contextWindow: number;
        maxTokens: number;
        /** 目录给出的默认值（可能已被基线覆盖上游），供「恢复默认」与占位提示。 */
        defaults: {
            contextWindow: number;
            maxTokens: number;
            supportsImages?: boolean;
        };
        /** 生效值：是否支持图片输入（识图，含用户在设置页里的覆盖）。 */
        supportsImages?: boolean;
        /** 是否被用户自定义覆盖。 */
        overridden: boolean;
        enabled: boolean;
    }>;
    providerId: string;
    providerName: string;
    /** 当前生效的上游根地址（会随端点切换而变；单把 key 探活打到这里）。 */
    baseUrl: string;
}
export interface EndpointOption {
    id: string;
    /** 展示名（中国站 / 国际站）。 */
    label: string;
    /** 该端点的官方根地址。 */
    baseUrl: string;
    active: boolean;
}
export interface EndpointStatus {
    /** 当前选中的端点 id。 */
    current: string;
    /** 当前真实的上游地址（config 固定了 baseUrl 时与所选端点的官方地址不同）。 */
    upstream: string;
    /** config 里写死了 baseUrl —— 切端点只换目录与额度，不改地址。 */
    pinned: boolean;
    /** 当前端点下每把 key 的本地 RPM 上限（0 = 不限流）。 */
    rpmLimit: number;
    options: EndpointOption[];
}
interface Logger {
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
}
export interface RouteDeps {
    status: StatusProvider;
    pool: KeyPool;
    logger: Logger;
    /** 首次装载完成前不修改池子，避免把磁盘旧 Key 覆盖掉。 */
    prepareWrite?(): Promise<void>;
    /** key 列表发生变更后回调（持久化 + 刷新目录）。 */
    onKeysChanged(): Promise<void>;
    /** 模型可见性发生变更后回调（收到完整的「被隐藏」列表）。 */
    onModelsChanged(disabled: string[]): Promise<void>;
    /** 某个模型的窗口/输出上限/识图能力覆盖发生变更；全部字段缺省表示恢复默认。 */
    onModelLimitsChanged(id: string, limits: {
        contextWindow?: number;
        maxTokens?: number;
        supportsImages?: boolean;
    }): Promise<void>;
    /**
     * 上游端点发生变更（'cn' | 'intl'）。
     *
     * 实现方负责落盘、切换上游地址、换模型目录与重置 RPM 额度；未知 id 应抛错
     * （路由层据此回 400）。
     */
    onEndpointChanged(id: string): Promise<void>;
    /** 重新从凭据库装载。 */
    reload(): Promise<void>;
    /** 主动拉取上游模型目录。 */
    fetchCatalog(): Promise<void>;
}
/** 本插件的 Web 路由前缀。 */
export declare const ROUTE_BASE = "/plugins/dsh-longcat-pool";
/**
 * 归一化用户粘贴的 key。
 *
 * 用户很可能把多把 key 用换行/逗号/空格粘进一个输入框，也可能粘进带
 * `Bearer ` 前缀或引号的内容 —— 这里统一清洗，避免「看起来填了却不生效」。
 */
export declare function parseKeyInput(input: unknown): string[];
/** 在可选的 webServer 服务上挂载 key 管理路由。 */
export declare function registerKeyRoutes(ctx: any, deps: RouteDeps, routeBase?: string): void;
export interface SettingsSectionDeps {
    namespace: string;
    config: unknown;
    pool: KeyPool;
    onKeysChanged(): Promise<void>;
}
/**
 * 注册 settings 分区（特性探测）。
 *
 * DSH 的 settings 服务在各版本间形状不同：新版提供 `installSection`，旧版没有。
 * 这里只在能力存在时注册；不存在就静默降级 —— 关键路径（Web 路由）不依赖它。
 */
export declare function registerSettingsSection(ctx: any, deps: SettingsSectionDeps): void;
export { keyIdOf, maskKey };
