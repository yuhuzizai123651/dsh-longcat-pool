# Changelog

## 1.3.0 — 2026-12-28

**适配 DSH 0.4.0。**

从 0.2.2-rc.5 升到 0.4.0-rc.1，跨过 0.2.3 / 0.3.0 / 0.4.0 三个 minor。逐条核对升级指南后，
改动三处：

### 1. WebServer 路由显式声明 `auth`

DSH 0.2.2-rc.2 起，`webServer.register()` 的 `auth` 字段默认 `required`
（此前路由是公开的）。

```js
// 之前
webServer.register({ kind: 'exact', path, handler })

// 现在
webServer.register({ kind: 'exact', path, handler, auth: 'required' })
```

为什么用 `required` 而不是 `anonymous`：这些路由读写用户的 key 池，必须由已登录的
DSH 页面调用；写操作另外还要 `x-longcat-pool-admin` 令牌，双重保护。

旧版没有 `auth` 字段，传了会被忽略，所以这个写法在 0.2.1 上同样安全。

### 2. `installSection` → `configure`

DSH 0.4.0 移除了 `settings.installSection`，改为 `settings.configure(presentation)`：

- 新 API 不再由插件声明 schema（schema 来自插件自己的 `Config`）
- 只声明「这个实例要不要出现在自动生成的配置页里」

现在两个 API 都试（先新后旧），都不存在就静默降级。

**注意**：设置卡片本身走的是 client slot（`settings.section` / `plugins.bundle.config`），
这两个 slot 在 0.4.0 里仍然存在，所以界面不受影响。

### 3. Node.js 版本要求

| 版本 | `engines.node` |
|---|---|
| 1.2.0 及之前 | `^22.19.0 \| >=24.0.0` |
| 1.3.0 | `^24.22.3 \| >=26.13.1` |

跟随 DSH 0.2.3-alpha.1 的要求（内置 undici 首次包含 2026 年 11 月安全修复的版本）。

### 已核对但未改动的 API

| API | 状态 |
|---|---|
| `PiAiAdapter` 构造签名 | 未变（`constructor(config)`） |
| `ctx.llm.registerAdapter` / `registerConfigurableProviders` | 未变 |
| `ctx.credentials.modifyRecord` | 未变 |
| `ctx.slots.inject` / `register` | 未变 |
| `settings.section` / `plugins.bundle.config` slot | 仍存在 |
| pi-ai `1.11.0` 模型目录 | 只影响内置提供商，不影响本插件（用自己的 provider） |
| React 19 客户端运行时 | 本插件只用 hooks + `createElement`，无 19 移除的 API |

### 验证

在 DSH `0.4.0-rc.1` 上实测：

| 项 | 结果 |
|---|---|
| 插件加载 | `enabled: true`, `installed: true` |
| shim 监听 | `127.0.0.1:8791` |
| 经 shim 请求 LongCat | HTTP 200 |
| 8 个模块语法 | 全部 OK |

## 1.2.0 — 2026-12-23

**新增：拖动 Key 调整优先级。**

### 拖动排序

设置页的 Key 列表从上到下就是优先级顺序：

- 排在第 1 位的 Key 先用，它不可用（冷却 / 失效 / 并发满）才用第 2 位
- 拖动某一行到目标位置，或点行尾的 ↑ / ↓ 按钮
- 顺序自动保存到凭据库，重启后保持

### 轮换策略

新增 `strategy` 配置（设置页有下拉框）：

| 策略 | 行为 |
|---|---|
| `priority`（默认） | 按顺序，优先用排在前面的 Key |
| `round-robin` | 轮询，把请求平均分给所有可用 Key |

### 实现

- `KeyPool` 新增 `reorderKeys()` / `moveKey()` / `setStrategy()` / `getStrategy()`
- `pick()` 按策略分支：priority 顺序取第一个可用，round-robin 走游标
- 路由新增 `action: 'reorder'` / `'move'` / `'strategy'`
- 前端用 HTML5 drag & drop，带落点高亮；↑/↓ 按钮作为键盘可达替代
- `strategy` 与 `keys` 一起持久化，重启后顺序和策略都还在

## 1.1.0 — 2026-12-23

**模型设置按 LongCat 官网文档修正。**

### 思考档位：七档 → 两档

官网 `/platform/docs/api/model-params` 明确：

> Use the `thinking` parameter to control thinking mode:
> `{"type":"enabled"}` turns it on, `{"type":"disabled"}` turns it off.

思考是**开关**，不是深度档位。之前给七档会让用户以为选 `Minimal` 和选 `Max`
有区别，实际全部等价于「开启思考」。

现在只保留两档：

| DSH 档位 | 上游 `thinking.type` | 含义 |
|---|---|---|
| `off` | `disabled` | 关闭思考 |
| `high` | `enabled` | 开启思考 |

其余五档设为 `null`，DSH 选择器里不再显示。

### 数值参数范围裁剪

官网列出的范围，超出会被 **400 拒绝**（实测确认）：

| 参数 | 默认 | 范围 | 越界实测 |
|---|---|---|---|
| `top_p` | 0.95 | (0, 1] | `2` → 400 |
| `top_k` | -1 | [-1, 100] | `101` → 400 |
| `repetition_penalty` | 1 | [1, 1.5] | `3` → 400 |
| `max_tokens` | — | ≤ 262144 | `300000` → 400 |

新增 `clampNumericParams()`，把越界值裁到边界内，而不是让整轮对话失败：

```
top_p: 2               → 1
top_k: 101             → 100
repetition_penalty: 3  → 1.5
max_tokens: 300000     → 262144
```

**为什么裁而不是摘**：摘掉会让上游用默认值（`top_p` 0.95），用户以为设了 0.5，
实际发出去的不是他要求的 —— 那是悄悄改意图。裁到边界至少方向一致。

### 其他

- `BUILTIN_MODELS` 注释补全官网参数表（上下文 1M / 输出 256K / 图片输入 / 思考开关）
- 打包排除 `market-entry.yml`（市场提交文件，不该进安装包）

## 1.0.0 — 2026-12-23

初始版本。fork 自 `dsh-sensenova-pool`，适配 LongCat。
