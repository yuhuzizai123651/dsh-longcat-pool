# Changelog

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
