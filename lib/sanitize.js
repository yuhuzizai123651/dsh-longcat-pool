/**
 * 请求体清洗：把「Agent 合法、LongCat 网关不认」的写法规范成语义等价的安全写法。
 *
 * 为什么需要这一层
 * ----------------
 * shim 的职责是**透明转发**，但 LongCat 的 schema 校验比 OpenAI 官方严：
 * 一批「OpenAI 直连都接受」的写法会被它判成 400。而 pi-ai 发请求时完全按
 * OpenAI 规范构造，撞上这些点就会让用户看到 400。
 *
 * 实测（2026-12-23，`LongCat-2.6-Flash-Preview`，逐例直连 `api.longcat.chat`）：
 *
 *     {"role":"developer","content":"…"}      ← 200，LongCat 接受（与商汤不同，LongCat 更宽松）
 *     {"role":"assistant","content":null}     ← 200，接受
 *     {"role":"system","content":null}        ← 400 "data did not match any
 *                                               variant of untagged enum
 *                                               ChatCompletionRequestSystemMessageContent"
 *     {"role":"tool","content":null}          ← 400 同上
 *     "arguments": {"a":1}                    ← 200，接受（与商汤不同，LongCat 更宽松）
 *     "temperature": "0.7"                    ← 200，接受
 *     "logprobs": true                        ← 400 "logprobs were requested but
 *                                               the server was started without
 *                                               --enable-output-logprobs"
 *     "metadata": {"a":1}                     ← 200，接受
 *     "reasoning_effort": 任意值              ← 200，全部接受
 *
 * 因此本文件的清洗面**比商汤版窄得多**：只处理 LongCat 真正会 400 的三类
 * （system/tool 的 null content、logprobs、以及推理档位的 off→none 拼写归一）。
 * 刻意保留 `developer` 角色与 `arguments` 对象 —— LongCat 接受它们，
 * 改写反而会改变请求语义。
 *
 * 刻意**不代改**的三类（改了是把错误往后推，甚至篡改用户意图）：
 *   * `user.content` 为 null/""：确实是空用户轮；
 *   * 数值越界（temperature=3）：上游报错信息已足够明确；
 *   * 未知 role：猜错会掩盖真正的调用错误。
 */
import { coerceReasoningEffort } from './catalog.js';
/** 允许 `content` 缺失/null 的角色（带 tool_calls 的 assistant 例外，见下）。
 *
 * 实测：LongCat 只拒 `system` / `tool` 的 null content，`assistant` 的 null
 * content 返回 200。因此这里只列真正会 400 的两个。
 */
const NULLABLE_CONTENT_ROLES = new Set(['system', 'tool']);
/** LongCat 拒收的顶层字段。
 *
 * 实测：`logprobs: true` → 400 "logprobs were requested but the server was
 * started without --enable-output-logprobs"；`metadata` 返回 200，因此不摘。
 */
const UNSUPPORTED_FIELDS = ['logprobs', 'top_logprobs'];
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** 把 content 规范成 LongCat 能接受的形态；没改动返回 `undefined`。 */
function normalizeContent(message) {
    const role = message.role;
    const hasContent = 'content' in message;
    const content = message.content;
    if (!hasContent || content === null || content === undefined) {
        // assistant 带 tool_calls 时 LongCat 接受 content:null，保持原样（动它反而有风险）
        if (role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
            return undefined;
        }
        if (typeof role === 'string' && NULLABLE_CONTENT_ROLES.has(role)) {
            return { ...message, content: '' };
        }
        return undefined;
    }
    if (typeof content === 'string' || Array.isArray(content))
        return undefined;
    if (typeof content === 'number' || typeof content === 'boolean') {
        return { ...message, content: String(content) };
    }
    return undefined;
}
/**
 * `tool_calls[*].function.arguments` 必须是 JSON 字符串：
 * 传了对象/数字就序列化过去（OpenAI 规范本身也要求字符串）。
 */
function normalizeToolCalls(message) {
    const calls = message.tool_calls;
    if (!Array.isArray(calls) || calls.length === 0)
        return undefined;
    let changed = false;
    const next = calls.map((call) => {
        if (!isRecord(call))
            return call;
        const func = call.function;
        if (!isRecord(func))
            return call;
        const args = func.arguments;
        if (typeof args === 'string')
            return call;
        changed = true;
        return {
            ...call,
            function: { ...func, arguments: JSON.stringify(args ?? {}) },
        };
    });
    return changed ? { ...message, tool_calls: next } : undefined;
}
/** 清洗 messages 数组，返回改动说明。 */
function sanitizeMessages(messages, changes) {
    if (!Array.isArray(messages))
        return messages;
    return messages.map((message, index) => {
        if (!isRecord(message))
            return message;
        let current = message;
        const steps = [
            ['content', normalizeContent],
            ['arguments', normalizeToolCalls],
        ];
        for (const [label, step] of steps) {
            const result = step(current);
            if (result !== undefined) {
                current = result;
                changes.push(`messages[${index}].${label}`);
            }
        }
        return current;
    });
}
/**
 * 归一 `reasoning_effort`（issue #3：**每个模型的合法词表不同**）。
 *
 * 三层判断，全部交给 catalog.ts：
 *   1. `off` → `none`（LongCat 官方拼写）；
 *   2. 该模型实测词表里有这个拼写 → 原样放行（只做小写归一）；
 *   3. 词表里没有 → **已知**模型就近归位（`glm-5.3` 的 `xhigh` → `max`），
 *      **未知**模型不猜（没有实测依据，改了只会掩盖上游的真实报错）。
 *
 * 认不出来的取值（拼写错误、将来新增的档位）直接摘掉字段 —— 不发垃圾值撞 400。
 */
function sanitizeReasoningEffort(body, changes) {
    if (!('reasoning_effort' in body))
        return;
    const raw = body.reasoning_effort;
    const model = typeof body.model === 'string' ? body.model : undefined;
    const { value, changed } = coerceReasoningEffort(model, typeof raw === 'string' ? raw : '');
    if (value === undefined) {
        delete body.reasoning_effort;
        changes.push('reasoning_effort');
        return;
    }
    if (changed) {
        body.reasoning_effort = value;
        changes.push('reasoning_effort');
    }
}
/**
 * 清洗一份 OpenAI chat 请求体。
 *
 * 只做**语义等价**的改写，不改变请求意图；返回改动清单便于排查。
 * 非对象输入原样返回（交给上游如实报错）。
 */
export function sanitizeChatRequest(input) {
    const changes = [];
    if (!isRecord(input))
        return { body: input, changes };
    const body = { ...input };
    for (const field of UNSUPPORTED_FIELDS) {
        if (field in body) {
            delete body[field];
            changes.push(field);
        }
    }
    sanitizeReasoningEffort(body, changes);
    if ('messages' in body) {
        const next = sanitizeMessages(body.messages, changes);
        if (next !== body.messages)
            body.messages = next;
    }
    return { body: changes.length > 0 ? body : input, changes };
}
