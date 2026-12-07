/**
 * 一拍决策的题面：把「她现在看得到什么」写成一段模型能据以选择的文字。
 *
 * 这个模块只负责**措辞与预算**，不负责取数据、不负责解析回复。把三件事分开的理由是：
 * 措辞会反复改（每次改都要重测合法率），而取数据与判定不能跟着晃。
 *
 * 四条硬规则：
 *
 * 1. **不重复贴标签。** 世界快照是 `pool.render()` 的输出，逐行已经带 `【眼前】` / `【推断】` /
 *    `【群里】` 前缀。这里**原样透传**，不再套一层标题——两层前缀会让模型读成两组事实。
 * 2. **候选表必须在题面里，且不能为空。** 模型不该猜「她可以做什么」：能做什么是宿主的授权
 *    结论，不是模型的创作。缺 `idle` / `free_turn` 直接抛错——没有退路的题面不该发出去。
 * 3. **预算不够时先砍历史，最后才动眼前。** `【刚才】` 是语气参考，`【眼前】` 决定这一拍是否
 *    成立。**候选表永不参与裁剪。**
 * 4. **不注入人格。** persona 走 `system`（阶段 C 从 laputa 取摘要），这样题面可以被单测钉住，
 *    人格改动不会让题面测试跟着红。
 *
 * 这个模块不认识任何渠道名：世界快照是上游渲染好的文本，原样透传。
 *
 * @module dsh-heartflow/flow/prompt
 */

/** 题面总预算（字符）。1600 字约 900–1200 token，是 v0 估计值，等阶段 B 实测再调。 */
export const DECISION_TEXT_BUDGET = 1600

/** 输出契约。改这句等于改协议。 */
export const DECISION_REPLY_SHAPE = '{"choice":"<候选之一>"}'

/**
 * `system` 正文。它描述**身份与输出格式**，不描述人格。
 *
 * 「你正在过自己的一刻」这句是刻意的：默认语气会把一切变成回答问题的助手，
 * 而这一拍她不是在回答谁，是在决定自己怎么过。
 *
 * **不要在这里加任何提示倾向的话。** 实测（2026-12-07，`docs/heartflow/measurement.md`）：
 * 曾写过一句「安静地过完这一刻是完整的选择，不是欠账」，本意是让她别有压力，
 * 结果 `idle` 从 30% 被推到 **98%**（n=40）。一个安慰句就是一次替模型做决定——
 * 与 D1「回不回、做什么由模型决定」直接冲突。题面只说明可选与格式，不暗示偏好。
 */
export const DECISION_SYSTEM = `你正在过自己的一刻，不是在回答谁的问题。

看下面你此刻能感觉到的这些东西，从候选里选一个，决定这一刻做什么。

只输出一个 JSON 对象：${DECISION_REPLY_SHAPE}
choice 必须逐字使用候选表里的 id。不要输出解释、不要输出代码块、不要在 JSON 之外写任何字。`

/** 辅助段落的标题。世界快照不在此列——它自带前缀。 */
const SECTION_TITLES = Object.freeze({
  recent: '【刚才你们聊到】',
  did: '【你自己做过的】',
  choices: '【可选】',
})

const trim = value => (typeof value === 'string' ? value.trim() : '')

/**
 * 把候选表渲染成多行文本：`id — 描述`。
 *
 * 顺序按传入顺序，不排序——顺序本身是宿主的偏好表达（把 `idle` 放第一行），排序会抹掉它。
 *
 * @param {Record<string, string>} choices 候选表。
 * @returns {string}
 */
export function renderChoices(choices) {
  return Object.entries(choices ?? {}).map(([id, description]) => {
    const text = trim(description)
    return text === '' ? id : `${id} — ${text}`
  }).join('\n')
}

/**
 * 校验候选表：必须非空，且必须有 `idle` 与 `free_turn`。
 *
 * 这两个是**退路**：`idle` 保证「什么都不做」永远可选，`free_turn` 保证她永远能自己展开。
 * 缺任何一个，模型就被逼进有限的几个动作里——那已经不是「由模型决定」了。
 *
 * @param {Record<string, string>} choices 候选表。
 * @returns {string[]} 候选 id 列表。
 * @throws {Error}
 */
export function assertChoices(choices) {
  const ids = Object.keys(choices ?? {})
  if (ids.length === 0) throw new Error('候选表不能为空：这一拍没有可选项，题面不该发出去')
  for (const required of ['idle', 'free_turn']) {
    if (!ids.includes(required)) throw new Error(`候选表缺少 ${required}：她必须永远能选择安静，或自己展开`)
  }
  return ids
}

/**
 * 按预算裁剪一段文本，按行从**开头**丢（越旧越先丢；调用方应传倒序后的段落）。
 *
 * @param {string} body 段落正文。
 * @param {number} budget 可用于这段的字符数。
 * @returns {{text: string, dropped: number}} `dropped > 0` 时调用方要写出剩余条数。
 */
export function fitSection(body, budget) {
  const text = trim(body)
  if (text === '') return { text: '', dropped: 0 }
  if (text.length <= budget) return { text, dropped: 0 }
  const lines = text.split('\n')
  if (budget <= 0) return { text: '', dropped: lines.length }
  const kept = []
  let used = 0
  for (const line of lines) {
    if (used + line.length + 1 > budget) break
    kept.push(line)
    used += line.length + 1
  }
  /* 一行都放不下时宁可截半行也不返回空——空段会让模型以为「什么都没有」。 */
  if (kept.length === 0) return { text: text.slice(0, budget), dropped: lines.length - 1 }
  return { text: kept.join('\n'), dropped: lines.length - kept.length }
}

/**
 * 组装一拍的决策题面。
 *
 * 段落顺序：世界快照（原样）→ `【刚才你们聊到】` → `【你自己做过的】` → `【可选】`。
 *
 * 裁剪优先级：先 `recent`，再 `did`，最后才动 `world`；候选表不动。
 *
 * @param {object} input
 * @param {string} [input.world] `pool.render()` 的输出；原样透传，不再加标题。
 * @param {string} [input.recent] 主会话最近几轮。
 * @param {string} [input.did] 她自己最近几拍的动作结果（世界池已含 `act` 时的补充，可为空）。
 * @param {Record<string, string>} input.choices 候选表，必须有 `idle` 与 `free_turn`。
 * @param {number} [input.budget] 总预算。
 * @returns {string}
 * @throws {Error} 候选表不合法时。
 */
export function buildDecisionUserText({ world = '', recent = '', did = '', choices, budget = DECISION_TEXT_BUDGET } = {}) {
  assertChoices(choices)

  const choicesBlock = `${SECTION_TITLES.choices}\n${renderChoices(choices)}`
  const worldText = trim(world)

  /* 候选表先行扣账，再按 60/25/15 分配余量给世界、她自己做过的、刚才聊的。 */
  let remaining = Math.max(budget - choicesBlock.length - 8, 0)
  const worldBudget = Math.ceil(remaining * 0.6)
  remaining -= worldBudget
  const didBudget = Math.ceil(remaining * 0.45)
  const recentBudget = Math.max(remaining - didBudget, 0)

  const worldFit = fitSection(worldText, worldBudget)
  const recentFit = fitSection(recent, recentBudget)
  const didFit = fitSection(did, didBudget)

  const block = (title, body) => (body === '' ? '' : `${title}\n${body}`)

  const parts = [
    worldFit.text,
    block(SECTION_TITLES.recent, recentFit.text),
    block(SECTION_TITLES.did, didFit.text),
    choicesBlock,
  ].filter(part => part !== '')

  for (const [fit, label] of [[recentFit, '刚才聊的'], [didFit, '你做过的'], [worldFit, '眼前的']]) {
    if (fit.dropped > 0) parts.push(`（${label}还有 ${fit.dropped} 条没写出来）`)
  }
  return parts.join('\n\n')
}

/**
 * 一次完整请求的两半：`system` 与 `user`。
 *
 * 单开这个函数是因为测量脚本与将来的接线都该用同一份措辞——
 * 否则测出来的合法率与真正跑的不是同一件事，那个数字就白测了。
 *
 * @param {object} input 与 `buildDecisionUserText` 相同的入参。
 * @returns {{system: string, user: string}}
 */
export function buildDecisionRequest(input) {
  return { system: DECISION_SYSTEM, user: buildDecisionUserText(input) }
}
