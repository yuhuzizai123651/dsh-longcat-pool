# dsh-longcat-pool

**LongCat 多 Key 轮换池 · DeepSeek Harness 插件**

把多把 LongCat API Key 填到一个地方，DSH 就能直接用 LongCat 的全部模型。哪把 Key 限流了、没钱了、失效了，插件自动换下一把，你感觉不到。

---

## 为什么需要它

DSH 一个模型供应商只能绑**一把** Key。LongCat 是按账号计费的，一个账号没钱了这个 Key 就废了。

多账号是常态，但 DSH 原生只能手动切。这个插件补上这一层：

```
DSH ──▶ 127.0.0.1:8791（本地中转）──▶ api.longcat.chat
              ↑
         这里做 Key 轮换
```

DSH 只看到一个稳定的接口，429 / 402 / 401 都在中转层被消化掉。

---

## 装

```bash
# 方式一：从 GitHub 装（推荐，不用 npm）
dsh plugin --profile desktop add github:yuhuzizai123651/dsh-longcat-pool

# 方式二：npm（需要先装 Node.js）
npm install dsh-longcat-pool
```

装完把 `dsh-longcat-pool` 加进 profile 的 `package.json`：

```json
{
  "dsh": {
    "profile": {
      "bundles": ["dsh-longcat-pool"]
    }
  }
}
```

**重启 DSH。**

---

## 用

### 1. 填 Key

**设置 → dsh-longcat-pool**，粘贴一把或多把 Key：

```
ak_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
ak_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy
```

点「添加 Key」。换行、逗号、空格分隔都行，重复的会自动去掉。

### 2. 选模型

新建会话，模型选择器里选「**LongCat（Key 轮换池）**」下的模型，正常对话。

### 3. 调优先级（拖动排序）

设置页的 Key 列表**从上到下就是优先级顺序**：

- **排在第 1 位的 Key 先用**，它不可用（冷却中 / 失效 / 并发已满）才用第 2 位
- **拖动某一行**到目标位置，或点行尾的 **↑ / ↓** 按钮
- 顺序自动保存，重启后保持

```
┌─────────────────────────────────────────────┐
│ ⠿  1  ak_2WM5E...4i15   健康  测试 ↑ ↓ 删除 │  ← 首选，先用这把
│ ⠿  2  ak_2Su5X...h50r   健康  测试 ↑ ↓ 删除 │
│ ⠿  3  ak_xxxxx...xxxx   冷却  测试 ↑ ↓ 删除 │  ← 冷却中，自动跳过
└─────────────────────────────────────────────┘
```

**什么时候用哪种策略？**

| 策略 | 行为 | 适合 |
|---|---|---|
| **按优先级**（默认） | 从第 1 位开始用，不可用才往下 | 有「主账号」和「备用账号」之分；想把某把 Key 的额度先用完 |
| **轮询** | 平均分给所有可用 Key | 几把 Key 额度差不多，想均衡消耗、延长整体寿命 |

在设置页的「轮换策略」下拉里切换。

### 4. 看状态

设置页会显示：

- 共几把 Key、几把健康、几把冷却中、几把失效
- 每把 Key 的成功/失败次数、平均延迟
- 哪把 Key 刚被换下来、为什么

---

## 它怎么处理失败

| 上游返回 | 什么意思 | 插件怎么做 |
|---|---|---|
| `429` | 限流了 | 立刻换下一把；等多久**听上游的**（`retry_after`） |
| `402` | 这个账号没钱了 | 标记失效，换下一把；10 分钟后自动复探 |
| `403` | 额度不足 | 同上 |
| `401` | Key 无效 | 同上 |
| `5xx` | 上游抽风 | 冷却 3 秒再试 |

**池子全挂时**返回 `503 + Retry-After`，不是 429/402 —— DSH 会自己退避重试，你不会看到刺眼的报错。

---

## 设置页还能干什么

| 功能 | 说明 |
|---|---|
| **测试** | 对单把 Key 发个最小请求，立刻知道好不好使、多快 |
| **删除 / 清空** | 移除某把或全部 Key |
| **刷新模型列表** | 从 LongCat 拉最新模型目录 |
| **模型勾选** | 取消勾选的模型不出现在选择器里 |
| **改窗口/输出上限** | 每个模型单独设，支持 `1M` / `128K` 写法 |
| **本地接口** | 显示 `http://127.0.0.1:8791/v1` 和一把对外 Key，别的程序也能用 |

---

## 给别的程序用

设置页「本地接口」区会显示地址和一把 `sk-dsh-...` 的 Key。任何 OpenAI 客户端都能用：

```bash
curl http://127.0.0.1:8791/v1/chat/completions \
  -H "Authorization: Bearer sk-dsh-..." \
  -H "Content-Type: application/json" \
  -d '{"model":"LongCat-2.6-Flash-Preview","messages":[{"role":"user","content":"hi"}]}'
```

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8791/v1", api_key="sk-dsh-...")
print(client.chat.completions.create(
    model="LongCat-2.6-Flash-Preview",
    messages=[{"role": "user", "content": "你好"}],
).choices[0].message.content)
```

**这把 `sk-dsh-...` 只在本机校验，不会发给 LongCat。** 你的真实 Key 始终只在插件内部。

---

## 可选配置

一般不用改。要改就在 profile 的 `cordis.patch.yml` 里加：

```yaml
- id: llm-longcat-pool
  name: dsh-longcat-pool
  config:
    port: 8791              # 本地中转端口；被占用会自动换随机端口
    maxAttempts: 6          # 一个请求最多试几把 Key
    maxConcurrency: 1       # 每把 Key 同时几个请求；1 = 串行
    acquireTimeoutMs: 180000
    requestTimeoutMs: 60000
    rpmLimit: 0             # 本地限流；0 = 不限（LongCat 实测不限流）
```

---

## 常见问题

**模型选择器里没有「LongCat（Key 轮换池）」？**

确认 `dsh.profile.bundles` 里有 `dsh-longcat-pool`，然后**重启 DSH**。

**报 `Connection error`？**

本地中转没起来。看设置页「本地接口」区有没有显示地址 —— 显示「未启动」就是中转挂了。

**一直失败？**

点某把 Key 的「测试」看真实原因。`402` 就是那个账号没钱了，换 Key 或充值。

**Key 会泄露吗？**

不会。界面只显示 `ak_xxxxx...xxxx` 这样的掩码，明文只在 DSH 的凭据库里。

---

## 环境要求

| 项 | 要求 |
|---|---|
| DeepSeek Harness | `0.2.1` 或更高（已验证 `0.4.0-rc.1`） |
| Node.js | `^24.22.3 \| >=26.13.1`（DSH 0.2.3-alpha.1 起的要求） |

> 早期版本（DSH ≤ 0.2.2）的 Node 要求是 `^22.19.0 || >=24.0.0`。如果你还在用旧版 DSH，
> 装 `1.3.0` 之前的插件版本即可。

---

## 致谢

本插件 fork 自 [Phoeky/dsh-sensenova-pool](https://github.com/Phoeky/dsh-sensenova-pool)（MITNC-1.0），把上游从商汤日日新换成 LongCat。

原版的轮换调度、冷却退避策略源自 [Phoeky/st-rotator](https://github.com/Phoeky/st-rotator)。

---

## 许可

[MITNC-1.0](./LICENSE-ORIGINAL)

---

## English

**A multi-key rotation pool for LongCat as a DeepSeek Harness plugin.**

Paste multiple LongCat API keys in one place. DSH uses every LongCat model directly. When a key is rate-limited (429), out of balance (402), or invalid (401), the plugin switches to the next one automatically.

### Why

DSH binds exactly one credential per provider route. LongCat bills per account, so one exhausted account kills that key. This plugin adds the missing layer:

```
DSH ──▶ 127.0.0.1:8791 (local shim) ──▶ api.longcat.chat
              ↑
         key rotation happens here
```

DSH sees one stable endpoint; 429 / 402 / 401 are absorbed inside the shim.

### Install

```bash
dsh plugin --profile desktop add github:yuhuzizai123651/dsh-longcat-pool
```

Add `"dsh-longcat-pool"` to `dsh.profile.bundles`, then restart DSH.

### Use

Open **Settings → dsh-longcat-pool**, paste your keys, click **Add keys**, then pick a model under "LongCat (Key Pool)".

**Priority order**: the list is ordered top-to-bottom by priority. Key #1 is used first; the next one is only touched when #1 is unavailable (cooling down, invalid, or at its concurrency limit). Drag a row, or use the ↑/↓ buttons — the order is saved automatically.

Switch to **round-robin** in the "Rotation strategy" dropdown if you'd rather spread requests evenly across all keys.

### Failover

| Status | Meaning | Action |
|---|---|---|
| `429` | rate limited | switch key; wait as long as the server says (`retry_after`) |
| `402` | out of balance | mark invalid, switch; re-probe after 10 min |
| `403` | quota exceeded | same |
| `401` | invalid key | same |
| `5xx` | upstream error | cool down 3s, retry |

When the whole pool is exhausted it returns `503 + Retry-After`, not 429/402.

### License

MITNC-1.0 (inherited from the original `dsh-sensenova-pool`).