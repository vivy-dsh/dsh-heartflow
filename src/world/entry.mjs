/**
 * 世界池的一条事实：只负责「这是什么形状、合不合法」，不负责存、不负责渲染。
 *
 * 字段口径见 `docs/heartflow/design.md` §3.2。这里有三条硬规则，都是为了让
 * 「看到的 / 推断的 / 我做的」在下游不会被混成一种东西：
 *
 * 1. `kind` 只有三个值。观察与推断分开表达，否则模型分不清「桌上真有咖啡」和
 *    「我觉得他想被陪着」。
 * 2. `result` 只属于 `act`。`observe` / `infer` 带 `result` 是格式错误，不是可选字段。
 * 3. `at` 是**观测时刻**，不是写入时刻。摄像头卡 40 秒时两者差 40 秒，而那 40 秒
 *    正是「她以为自己看到日落、其实是四十分钟前」那个失败。
 *
 * 这个模块不认识任何渠道名：`source` / `channel` / `who.platform` / `who.kind`
 * 全部是开放字符串。判例是 surfcore `kernel/conversation/index.js:11`
 * 「铁律：本文件不认识任何渠道名；channel 只是不透明字符串」。
 *
 * @module dsh-heartflow/world/entry
 */

/** 一条世界条目的三种性质：看到的、推断的、我做的。 */
export const WORLD_KINDS = Object.freeze(['observe', 'infer', 'act'])

/** 动作的三种结局。`unknown` 必须保留：「发了不知道成不成」和「没发」是两件事。 */
export const ACT_RESULTS = Object.freeze(['ok', 'failed', 'unknown'])

/** 正文上限。超过就截断，不拒绝——观测正文长短不该让整拍失败。 */
export const TEXT_MAX_CHARS = 2000

/** `who` 里允许出现的字段。`platform` / `kind` 是开放值，只归一成字符串，不做枚举校验。 */
const WHO_TEXT_FIELDS = Object.freeze(['platform', 'kind', 'room', 'roomName', 'senderName'])
const WHO_BOOL_FIELDS = Object.freeze(['isOwner', 'isSelf'])

/** 形状不合法时抛这个，调用方按 `code` 分支，不解析 message。 */
export class WorldEntryError extends Error {
  /**
   * @param {string} code 机器可读的原因。
   * @param {string} message 给人看的一句话。
   */
  constructor(code, message) {
    super(message)
    this.name = 'WorldEntryError'
    this.code = code
  }
}

const fail = (code, message) => { throw new WorldEntryError(code, message) }
const text = value => (typeof value === 'string' ? value : '')
const trimmed = value => text(value).trim()

/**
 * 归一 `who`：文字字段转字符串，布尔字段强制布尔，其余键丢弃。
 * 返回 `undefined` 表示「这条没有来源信息」，不是「来源未知」——两者在渲染上不同。
 *
 * 文字字段接受字符串与数字：QQ 群号在协议里常是数字，丢掉它等于丢掉「哪个群」。
 * @param {unknown} value 原始 `who`。
 * @returns {object | undefined}
 */
function normalizeWho(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) fail('bad-who', 'who 必须是对象')
  const who = {}
  for (const field of WHO_TEXT_FIELDS) {
    const raw = value[field]
    const text = typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : trimmed(raw)
    if (text !== '') who[field] = text
  }
  for (const field of WHO_BOOL_FIELDS) {
    if (value[field] !== undefined) who[field] = value[field] === true
  }
  return Object.keys(who).length === 0 ? undefined : who
}

/**
 * 把一条原始事实归一成世界条目，或按原因拒绝。
 *
 * 归一是有损的（截断正文、丢弃未知键），但**拒绝是无损的**：任何形状问题都直接抛错，
 * 不猜、不补默认值。默认值只在两处出现：`atMe` 缺省为 `false`（没 @ 就是没 @），
 * 以及 `kind === 'act'` 时 `at` 允许省略（动作的观测时刻就是执行时刻）。
 *
 * @param {object} input 原始条目。
 * @param {{now?: () => number}} [options] `now` 只在 `act` 缺 `at` 时用于补时刻。
 * @returns {object} 归一后的条目，可直接交给 `pool.append`。
 * @throws {WorldEntryError}
 */
export function worldEntry(input, { now = () => Date.now() } = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) fail('bad-entry', '世界条目必须是对象')

  const kind = trimmed(input.kind)
  if (!WORLD_KINDS.includes(kind)) fail('bad-kind', `kind 必须是 ${WORLD_KINDS.join(' / ')}，收到「${kind}」`)

  const id = trimmed(input.id)
  if (id === '') fail('bad-id', 'id 不能为空：去重与账本关联都靠它')

  const source = trimmed(input.source)
  if (source === '') fail('bad-source', 'source 不能为空：不知道是谁说的条目没有意义')

  const body = trimmed(input.text)
  if (body === '') fail('bad-text', 'text 不能为空：一条没有内容的观测不该进池子')

  const rawAt = input.at === undefined && kind === 'act' ? now() : input.at
  if (!Number.isFinite(rawAt)) fail('bad-at', 'at 必须是有限数值（观测时刻，不是写入时刻）')

  const entry = {
    id: id.slice(0, 200),
    source: source.slice(0, 100),
    at: rawAt,
    kind,
    text: body.slice(0, TEXT_MAX_CHARS),
  }

  const channel = trimmed(input.channel)
  if (channel !== '') entry.channel = channel.slice(0, 100)

  const result = trimmed(input.result)
  if (kind === 'act') {
    if (result === '') fail('result-required', 'act 必须带 result：没写结局的动作等于不知道做没做成')
    if (!ACT_RESULTS.includes(result)) fail('bad-result', `result 必须是 ${ACT_RESULTS.join(' / ')}，收到「${result}」`)
    entry.result = result
    const effectRef = trimmed(input.effectRef)
    if (effectRef !== '') entry.effectRef = effectRef.slice(0, 300)
    const supersedes = trimmed(input.supersedes)
    if (supersedes !== '') entry.supersedes = supersedes.slice(0, 200)
  } else {
    if (result !== '') fail('result-not-allowed', `${kind} 不能带 result：观察与推断没有「成没成」`)
    if (input.staleAfterMs !== undefined) {
      const staleAfterMs = input.staleAfterMs
      if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0) fail('bad-stale-after', 'staleAfterMs 必须是正的有限数值')
      entry.staleAfterMs = staleAfterMs
    }
  }

  const who = normalizeWho(input.who)
  if (who !== undefined) entry.who = who

  entry.atMe = input.atMe === true
  return entry
}

/**
 * 形状判定：只回答「这条能不能交给 `pool.append`」，不抛错。
 * 与 `worldEntry` 的区别是它**不归一**（不补 `at`、不截断），用于读取磁盘上已有的条目。
 * @param {unknown} value 待判定值。
 * @returns {boolean}
 */
export function isWorldEntry(value) {
  try {
    worldEntry(value, { now: () => value?.at })
    return true
  } catch {
    return false
  }
}
