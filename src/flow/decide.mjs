/**
 * 决策回复的解析：把模型返回的一段文字变成「本拍做什么」或一个明确的失败原因。
 *
 * 这个模块只有一个职责，但它承担了整个设计里最重的一条纪律（design §10、复审 §6.2）：
 *
 * > **失败不伪装成 `idle`。**
 *
 * 因为 `idle` 是一个真实的决定（「我选择安静地过这一刻」），而解析失败是**没有决定**。
 * 把后者记成前者，统计上会看到「她很爱休息」，实际上是她根本没被听到。
 * 所以这里返回 `ok: true | false`，永远不返回一个「看起来像选择」的兜底值。
 *
 * 为什么需要容错（而不是直接 `JSON.parse`）：`GenerateOptions` 没有
 * `jsonSchema` / `responseFormat` 通道（`packages/llm/llm/src/types.ts:564-606`），
 * 模型不受任何结构化约束。容错的边界是**只解已明确支持的格式**——不猜动作、
 * 不从自由文本里提取动词，否则「解析器」就变成了「第二个模型」。
 *
 * @module dsh-heartflow/flow/decide
 */

/** 解析失败的四种原因。调用方按 `code` 打点，不解析 detail 文本。 */
export const DECISION_ERRORS = Object.freeze([
  'empty',          // 模型什么都没返回
  'invalid-json',   // 找到了花括号但没有平衡的 JSON
  'bad-shape',      // 有 JSON，但这拍不认这个形状（多余键 / choice 非字符串）
  'unknown-choice', // 形状对了，但 choice 不在本拍候选表里
])

/**
 * 去掉 Markdown 代码围栏，返回围栏内部的内容。
 *
 * 只处理一种最常见的形态：整段被 ``` 包起来（可能带语言标记）。围栏外面还有散文时，
 * 后面 `extractFirstObject` 仍会去找花括号，所以这里不追求「剥干净」。
 *
 * @param {string} text 原始文本。
 * @returns {string}
 */
function stripFence(text) {
  const match = /```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)```/.exec(text)
  return match ? match[1] : text
}

/**
 * 取第一段括号平衡的 JSON 值（对象或数组都认）。
 *
 * 需要处理字符串里的花括号与转义引号，否则 `{"choice":"a}b"}` 会在错误的位置截断。
 * 找不到平衡结构就返回 `undefined`——这一步不做任何修复性猜测。
 *
 * **只认顶层对象。** 若模型给的是 `[{"choice":...}]`，这里会把数组原样取出来，
 * 让上层判成 `bad-shape`——而不是偷偷剥掉一层数组去迎合它。剥一次就有第二次，
 * 而且「协议里其实允许数组」这件事没有任何地方写着。
 *
 * @param {string} text 含 JSON 的文本。
 * @returns {string | undefined}
 */
function extractFirstValue(text) {
  const start = text.search(/[{[]/)
  if (start < 0) return undefined
  const open = text[start]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === open) depth += 1
    else if (char === close) {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return undefined
}

/**
 * 解析一次决策回复。
 *
 * @param {string} text 模型返回的文本。
 * @param {{choices: string[] | readonly string[]}} options `choices` 是本拍候选表里的键。
 * @returns {{ok: true, choice: string} | {ok: false, code: string, detail: string}}
 */
export function parseDecisionReply(text, { choices } = {}) {
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error('parseDecisionReply 需要本拍的候选表（choices）')
  }
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw === '') return { ok: false, code: 'empty', detail: '模型没有返回任何内容' }

  const candidate = extractFirstValue(stripFence(raw))
  if (candidate === undefined) {
    return { ok: false, code: 'invalid-json', detail: '回复里找不到一段完整的 JSON 对象' }
  }

  let parsed
  try {
    parsed = JSON.parse(candidate)
  } catch (error) {
    return { ok: false, code: 'invalid-json', detail: `JSON 解析失败：${error?.message ?? 'unknown'}` }
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'bad-shape', detail: '回复不是一个 JSON 对象' }
  }

  /* 多余键一律拒绝。模型若开始自己加字段（reason / confidence / action），说明它
     在绕过候选表构造动作，这正是 design D1 要堵的那条路。 */
  const keys = Object.keys(parsed)
  const extra = keys.filter(key => key !== 'choice')
  if (extra.length > 0) {
    return { ok: false, code: 'bad-shape', detail: `出现了未定义的键：${extra.join(', ')}` }
  }
  if (typeof parsed.choice !== 'string') {
    return { ok: false, code: 'bad-shape', detail: 'choice 必须是字符串' }
  }

  const choice = parsed.choice.trim()
  if (!choices.includes(choice)) {
    return { ok: false, code: 'unknown-choice', detail: `「${choice}」不在本拍候选表里（${choices.join(' / ')}）` }
  }
  return { ok: true, choice }
}
