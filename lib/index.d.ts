/**
 * dsh-longcat-pool —— LongCat 多 Key 轮换池。
 *
 * 目标：在设置页里粘贴若干把 LongCat key，即可让 DSH 的模型选择器直接出现
 * LongCat 的全部模型，并且**在遇到 429 限流 / 402 余额不足 / 401 key 无效时
 * 自动切换下一把 key**，对使用者完全透明。
 *
 * fork 自 `dsh-sensenova-pool`（Phoeky，MITNC-1.0）。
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
import { type EndpointId } from './catalog.js';
import { keyIdOf, maskKey } from './keypool.js';
/** 本插件注册的 provider 路由名（模型选择器里显示为此分组）。 */
declare const PROVIDER_ID = "longcat-pool";
declare const PROVIDER_NAME = "\u5546\u6C64\u65E5\u65E5\u65B0\uFF08Key \u8F6E\u6362\u6C60\uFF09";
/**
 * 设置命名空间。
 *
 * 用户明确要求「只在 DSH 设置页里填 key」，因此 key 通过本插件自己的命名空间
 * 持久化；命名空间由 DSH 的 settings 服务托管，落在 profile 的配置层里。
 */
declare const SETTINGS_NS = "longcat-pool";
export declare const name = "llm-longcat-pool";
export declare const inject: string[];
/**
 * 插件配置。
 *
 * 刻意保持极小：key 走设置页（不落进配置文件），这里只放「怎么连、怎么轮换」
 * 这类非机密参数。
 */
export declare const Config: import("@deepseek-ai/schemastery").Schema;
type PluginConfig = {
    endpoint: EndpointId;
    baseUrl: string;
    maxAttempts: number;
    acquireTimeoutMs: number;
    requestTimeoutMs: number;
    rpmLimit: number;
    maxConcurrency: number;
};
/** 注册插件（LongCat 只有一个端点，因此只创建一个实例）。 */
export declare function apply(ctx: any, config: PluginConfig): void;
export { PROVIDER_ID, PROVIDER_NAME, SETTINGS_NS, maskKey, keyIdOf };
