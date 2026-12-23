/**
 * 请求体清洗：把「Agent 合法、LongCat网关不认」的写法规范成语义等价的安全写法。
 *
 * 为什么需要这一层
 * ----------------
 * shim 的职责是**透明转发**，但LongCat的 schema 校验比 OpenAI 官方严得多，
 * 一批「OpenAI/DeepSeek 直连都接受」的写法会被它判成 400。而 pi-ai 发请求时
 * 完全按 OpenAI 规范构造，撞上这些点就会让用户看到：
 *
 *     400 {"message":"inference request is invalid",
 *          "type":"invalid_request_error","code":"invalid_parameter_error"}
 *     400 {"message":"invalid arguments", … ,"code":"3"}
 *
 * 实测（2026-10-30，deepseek-v4-flash，逐例对真实上游验证）下列写法全部 400：
 *
 *     {"role":"developer","content":"…"}      ← OpenAI 新规范，LongCat只认 system
 *     {"role":"assistant","content":null}     ← 无 tool_calls 时
 *     {"role":"assistant"}                    ← 连字段都没有
 *     {"role":"system","content":null}
 *     {"role":"tool","content":null}          ← 工具结果为空
 *     {"role":"tool"}
 *     "arguments": {"a":1}                    ← 必须是 JSON **字符串**
 *     "content": 123                          ← 必须是字符串或数组
 *     "temperature": "0.7"                    ← 必须是数字
 *     "logprobs" / "top_logprobs" / "metadata"
 *     "reasoning_effort": "off"               ← LongCat拼作 none
 *
 * 规范成等价安全写法后实测全部 200。
 *
 * 注意 `max` / `minimal` **本来就是合法值**，不能映射掉（issue #2 的结论）；
 * 它们之所以仍可能 400，是因为**每个模型接受的词表不同**（issue #3）：
 * `glm-5.3` 只认 `low / high / max`，收到 `xhigh` 一样 400。词表与就近归位
 * 规则集中在 catalog.ts，本文件只负责在转发前按词表把值改合法。
 *
 * 刻意**不代改**的三类（改了是把错误往后推，甚至篡改用户意图）：
 *   * `user.content` 为 null/""：确实是空用户轮，上游报 `user content required`；
 *   * 数值越界（temperature=3、frequency_penalty=5）：上游报错信息已足够明确；
 *   * 未知 role（除 developer 外）：猜错会掩盖真正的调用错误。
 */
export interface SanitizeResult<T> {
    body: T;
    /** 实际做过的改动，供日志/UI 展示（空数组表示原样放行）。 */
    changes: string[];
}
/**
 * 清洗一份 OpenAI chat 请求体。
 *
 * 只做**语义等价**的改写，不改变请求意图；返回改动清单便于排查。
 * 非对象输入原样返回（交给上游如实报错）。
 */
export declare function sanitizeChatRequest<T>(input: T): SanitizeResult<T>;
