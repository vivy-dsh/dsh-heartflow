/**
 * 决策合法率的分类与汇总：把「一堆调用记录」变成一个能据此做决定的数字。
 *
 * 为什么单独一层：**`parseDecisionReply` 分不出「模型选错了」和「我们没让它说完」**。
 * 实测（2026-12-07，见 `docs/heartflow/measurement.md`）发现一件事——
 *
 *   > 当 `max_tokens` 太小，提供方会**干脆不返回正文**：`content: []`、
 *   > `stop_reason: "end_turn"`、`usage.output_tokens` 恰好等于上限。
 *
 * 也就是说 `stop_reason` 在这个失败上**会说谎**。任何信它的统计都会把「配置错」
 * 算成「模型沉默」，然后得出「她很爱休息」这种完全错误的结论。
 *
 * 所以这一层把失败分成两类，处置完全不同：
 *
 * | 类别 | 谁的问题 | 阶段 C 怎么办 |
 * | --- | --- | --- |
 * | `no-text` / `truncated` | **我们的配置**（预算太小） | 提高 `maxTokens`，不进退避 |
 * | `invalid-json` / `bad-shape` / `unknown-choice` | 模型没按契约 | 记 failed，不重试、不计入连续 idle |
 * | `empty` | 模型真的什么都没说 | 同 failed |
 * | `http` / `net` | 传输层 | 记 failed，退避 |
 *
 * 只有前三类之外的「模型自己的选择」才计入合法率分子。
 *
 * @module dsh-heartflow/flow/measure
 */

import { parseDecisionReply } from './decide.mjs'

/**
 * 阈值。**先写死再测**，避免事后解释数字。
 *
 * 这三个数是约定值，不是从实验里来的：`proceed` 要求 100 次里最多 5 次需要重问，
 * 这已经比大多数真实交互宽松；`repair` 下限 80% 对应「五次里能有一次重问兜住」。
 *
 * @type {{proceed: number, repair: number}}
 */
export const QUALITY_GATE = Object.freeze({ proceed: 0.95, repair: 0.80 })

/** 失败分类。顺序即报告顺序。 */
export const FAILURE_CODES = Object.freeze([
  'no-text',       // 响应里没有 text 块（预算被思考吃完）
  'truncated',     // 有 text 但 JSON 不完整
  'empty',         // text 是空的
  'invalid-json',  // 找不到平衡 JSON
  'bad-shape',     // 形状不对（多余键 / choice 非字符串 / 顶层非对象）
  'unknown-choice',// choice 不在本拍候选表
  'http',          // 非 2xx
  'net',           // 传输层失败
])

/** 我们的配置问题 —— 不该算成她的决定。 */
export const CONFIG_CODES = Object.freeze(['no-text', 'truncated'])

/** 候选表可以是 `{id: 描述}`（题面用）或 `string[]`（解析器用）；这里统一成 id 数组。 */
function choiceIds(choices) {
  if (Array.isArray(choices)) return choices
  if (choices !== null && typeof choices === 'object') return Object.keys(choices)
  return []
}

/**
 * 把一次调用记录归类。
 *
 * 入参是**已经取回的两样东西**（响应正文里的文本块 + 状态），不在这里发请求：
 * 这样它是纯函数，测试不需要网络。
 *
 * @param {object} run
 * @param {string | null} run.text 响应里 text 块拼起来的正文；没有 text 块传 `null`。
 * @param {number} [run.status] HTTP 状态码。
 * @param {string} [run.error] 传输层错误码。
 * @param {Record<string, string> | string[]} run.choices 本拍候选表。
 * @returns {{ok: true, choice: string} | {ok: false, code: string}}
 */
export function classifyRun({ text, status = 200, error, choices } = {}) {
  if (typeof error === 'string' && error !== '') return { ok: false, code: 'net' }
  if (!Number.isFinite(status) || status < 200 || status >= 300) return { ok: false, code: 'http' }
  if (text === null || text === undefined) return { ok: false, code: 'no-text' }

  const body = String(text).trim()
  if (body === '') return { ok: false, code: 'empty' }

  const verdict = parseDecisionReply(body, { choices: choiceIds(choices) })
  if (verdict.ok) return verdict

  /* 解析器说「找不到平衡 JSON」，但正文里明明有 `{` —— 那是被 max_tokens 截断了。
     两种失败的处置不同（一个提预算、一个算她没按契约），必须分开记。 */
  if (verdict.code === 'invalid-json' && body.includes('{')) return { ok: false, code: 'truncated' }
  return { ok: false, code: verdict.code }
}

/** 线性插值百分位；样本为空时返回 `null`。 */
function percentile(values, ratio) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 1) return sorted[0]
  const position = (sorted.length - 1) * ratio
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)
}

/**
 * 汇总一批已分类的调用。
 *
 * `validRate` 的分母是**全部调用**，不是「有正文的那些」——把配置失败的调用从分母里
 * 去掉，会让一个配错的系统看起来完美。
 *
 * @param {object[]} runs 每条形如 `{ ok, code?, choice?, latencyMs?, inputTokens?, outputTokens? }`。
 * @returns {object}
 */
export function summarize(runs = []) {
  const total = runs.length
  const byCode = {}
  let valid = 0
  const latencies = []
  let inputTokens = 0
  let outputTokens = 0

  for (const run of runs) {
    if (run?.ok === true) valid += 1
    else {
      const code = typeof run?.code === 'string' && run.code !== '' ? run.code : 'invalid-json'
      byCode[code] = (byCode[code] ?? 0) + 1
    }
    if (Number.isFinite(run?.latencyMs)) latencies.push(run.latencyMs)
    if (Number.isFinite(run?.inputTokens)) inputTokens += run.inputTokens
    if (Number.isFinite(run?.outputTokens)) outputTokens += run.outputTokens
  }

  /* 选择分布。**没有这个，100% 合法会掩盖「全都选了 idle」的退化。**
     2026-12-07 实测踩过：45/45 合法、却 45/45 都选 idle（见 measurement.md）。
     没有 `choice` 字段的成功样本不计入——那是数据不全，不该被当成「选了 unknown」。 */
  const byChoice = {}
  for (const run of runs) {
    if (run?.ok !== true) continue
    if (typeof run.choice !== 'string' || run.choice === '') continue
    byChoice[run.choice] = (byChoice[run.choice] ?? 0) + 1
  }

  /* 按某个维度分组统计。存在的理由：把 45 次混在一起算，会看不出「失败全发生在低预算档」——
     而那个信息正是决定「预算该设多大」的唯一依据。 */
  const byGroup = (field) => {
    const groups = {}
    for (const run of runs) {
      const key = run?.[field]
      if (key === undefined || key === null) continue
      const label = String(key)
      const bucket = groups[label] ?? { total: 0, valid: 0, byCode: {}, byChoice: {} }
      bucket.total += 1
      if (run?.ok === true) {
        bucket.valid += 1
        if (typeof run.choice === 'string' && run.choice !== '') bucket.byChoice[run.choice] = (bucket.byChoice[run.choice] ?? 0) + 1
      } else {
        const code = typeof run?.code === 'string' && run.code !== '' ? run.code : 'invalid-json'
        bucket.byCode[code] = (bucket.byCode[code] ?? 0) + 1
      }
      groups[label] = bucket
    }
    for (const bucket of Object.values(groups)) bucket.validRate = bucket.total === 0 ? null : bucket.valid / bucket.total
    return groups
  }

  const configBlocked = CONFIG_CODES.reduce((sum, code) => sum + (byCode[code] ?? 0), 0)
  return {
    total,
    valid,
    /* 分母是全部；0 条样本时返回 null 而不是 0，避免「没测」被读成「全错」。 */
    validRate: total === 0 ? null : valid / total,
    byCode,
    byChoice,
    byCell: byGroup('cell'),
    byMaxTokens: byGroup('maxTokens'),
    configBlocked,
    latency: {
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      max: latencies.length === 0 ? null : Math.max(...latencies),
    },
    tokens: { input: inputTokens, output: outputTokens },
  }
}

/**
 * 单一选择占比超过这个阈值就算退化。
 *
 * 0.95 是刻意偏宽的：一个健康的题面不该让 95% 的拍都落在同一个选择上。
 * 注意这**不是**在说「idle 太多不好」——如果世界真的没什么事，一直安静是对的；
 * 但它必须来自世界，不该来自题面的暗示。区分方法就是看题面改一句后分布变不变。
 */
export const DEGENERATE_SHARE = 0.95

/**
 * 判断选择分布是否退化：单一选择占了绝大多数。
 *
 * @param {ReturnType<typeof summarize>} summary
 * @returns {boolean}
 */
export function isDegenerate(summary) {
  if (!summary || !Number.isFinite(summary.valid) || summary.valid === 0) return false
  const shares = Object.values(summary.byChoice ?? {})
  if (shares.length === 0) return false
  return Math.max(...shares) / summary.valid >= DEGENERATE_SHARE
}

/** 退化时给人看的一句话：哪个选择、占多少。 */
function describeDegenerate(summary) {
  const entries = Object.entries(summary.byChoice ?? {}).sort((a, b) => b[1] - a[1])
  const [choice, count] = entries[0] ?? ['?', 0]
  return `${count}/${summary.valid} 次都选了 ${choice}（${((count / summary.valid) * 100).toFixed(0)}%）`
}

/**
 * 按阈值给结论。
 *
 * 三条判断，按顺序，先命中先返回——
 * 顺序本身是价值判断：**配置问题优先于合法率**，因为一个被预算掐死的系统，
 * 合法率再高也不该开工。
 *
 * @param {ReturnType<typeof summarize>} summary
 * @returns {{verdict: 'proceed' | 'needs-repair' | 'blocked' | 'no-data', reason: string}}
 */
export function verdict(summary) {
  if (!summary || !Number.isFinite(summary.total) || summary.total === 0) {
    return { verdict: 'no-data', reason: '没有任何样本' }
  }
  if (summary.configBlocked > 0) {
    return {
      verdict: 'blocked',
      reason: `${summary.configBlocked}/${summary.total} 次调用根本没有正文（预算被吃光或被截断）——先修配置，合法率没有意义`,
    }
  }
  if (isDegenerate(summary)) {
    return {
      verdict: 'needs-repair',
      reason: `选择分布退化：${describeDegenerate(summary)} —— 合法率高但她在任何情境下都做同一个选择，说明题面在暗示偏好`,
    }
  }
  const rate = summary.validRate
  if (rate >= QUALITY_GATE.proceed) {
    return { verdict: 'proceed', reason: `合法率 ${(rate * 100).toFixed(1)}% ≥ ${(QUALITY_GATE.proceed * 100).toFixed(0)}%` }
  }
  if (rate >= QUALITY_GATE.repair) {
    return {
      verdict: 'needs-repair',
      reason: `合法率 ${(rate * 100).toFixed(1)}% 落在 ${(QUALITY_GATE.repair * 100).toFixed(0)}–${(QUALITY_GATE.proceed * 100).toFixed(0)}%——阶段 C 需要一次按形状重问`,
    }
  }
  return {
    verdict: 'blocked',
    reason: `合法率 ${(rate * 100).toFixed(1)}% < ${(QUALITY_GATE.repair * 100).toFixed(0)}%——解析容错兜不住，需要 jsonSchema 通道或换模型`,
  }
}
