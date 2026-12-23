# Changelog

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
