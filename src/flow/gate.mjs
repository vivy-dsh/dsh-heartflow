/**
 * 免费闸门：这一拍该不该花钱问模型。
 *
 * 「免费」是字面的——这里**一次模型调用都不发**，全靠本地时间与计数决定。上游
 * `attention/index.js` 开头那句「先用免费的规则筛，再花 token」说的就是这一步。
 *
 * 为什么单独成模块：闸门的逻辑最容易悄悄长出「判断」。一旦这里开始想「她现在大概
 * 想不想说话」，D1 就被规则替掉了。所以这里的每条判断都必须是**可观测的禁止条件**，
 * 不是猜测：时间、计数、间隔、宿主忙不忙。**它不读世界、不读人格、不猜意图。**
 *
 * 判据是禁止条件（白名单式逐个排除）：**任一成立即跳过**，不是「全部满足才放行」。
 *
 * @module dsh-heartflow/flow/gate
 */

/** 退避四档（毫秒）。60s → 2m → 5m → 15m，封顶不再延长。 */
export const BACKOFF_STEPS = Object.freeze([60_000, 120_000, 300_000, 900_000])

/** 闸门与退避的 v0 取值。全部是设计值，第一轮实验就该被质疑（design §2.1）。 */
export const GATE_DEFAULTS = Object.freeze({
  quietStart: '23:30',
  quietEnd: '08:30',
  /** 连续 N 拍 `idle` 进下一档。 */
  backoffAfter: 3,
  /** 一天最多问几次（计决策次数，不含跳过）。 */
  maxDecisionsPerDay: 96,
})

/** `HH:MM` → 当日分钟数；不合法返回 `undefined`。 */
export function minutesOfClock(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim())
  if (!match) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours > 23 || minutes > 59) return undefined
  return hours * 60 + minutes
}

/**
 * 某个时刻是否落在安静时段内。
 *
 * 支持跨午夜（23:30–08:30 是默认值，必须支持）。`start === end` 视为**不安静**——
 * 那是长度为 0 的窗口，不是全天静默；把 0 长窗口读成「永远安静」会让心流再也不跳。
 *
 * 时区取宿主本地时区（`Date` 的本地方法），跨时区行为未验（design §2.1）。
 *
 * @param {Date | number} at 判定时刻。
 * @param {{start?: string, end?: string}} [quiet] 安静时段。
 * @returns {boolean}
 */
export function inQuietHours(at, { start = GATE_DEFAULTS.quietStart, end = GATE_DEFAULTS.quietEnd } = {}) {
  const from = minutesOfClock(start)
  const to = minutesOfClock(end)
  if (from === undefined || to === undefined) return false
  if (from === to) return false
  const date = at instanceof Date ? at : new Date(at)
  if (Number.isNaN(date.getTime())) return false
  const minutes = date.getHours() * 60 + date.getMinutes()
  return from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to
}

/** 本地日键 `YYYY-MM-DD`，用于日计数归零。 */
export function localDayKey(at) {
  const date = at instanceof Date ? at : new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 由「连续 idle 次数」算当前间隔。
 *
 * 每 `backoffAfter` 次 idle 进一档：0–2 次仍是 60s，3–5 次是 2m，6–8 次是 5m，9 次起 15m。
 * 封顶后不再延长——再久也不会「一小时才跳一次」，因为心跳停了就不是活着。
 *
 * @param {number} consecutiveIdle 连续 idle 次数。
 * @param {{backoffAfter?: number, steps?: number[]}} [options]
 * @returns {number} 间隔毫秒。
 */
export function backoffInterval(consecutiveIdle, { backoffAfter = GATE_DEFAULTS.backoffAfter, steps = BACKOFF_STEPS } = {}) {
  const count = Number.isFinite(consecutiveIdle) && consecutiveIdle > 0 ? Math.floor(consecutiveIdle) : 0
  const perStep = Number.isFinite(backoffAfter) && backoffAfter > 0 ? Math.floor(backoffAfter) : GATE_DEFAULTS.backoffAfter
  const index = Math.min(Math.floor(count / perStep), steps.length - 1)
  return steps[index]
}

/**
 * 判定这一拍怎么处理。
 *
 * 返回 `{ skip: reason }` 或 `{ run: true, intervalMs }`。**不返回任何「倾向」**——
 * 它只说「现在能不能问」，不说「该问什么」。
 *
 * @param {object} input
 * @param {number} input.at 当前时刻（毫秒）。
 * @param {string} [input.day] 当前本地日键；用于判断日计数是否需要归零。
 * @param {number} [input.decisionsToday] 今日已决策次数。
 * @param {number} [input.consecutiveIdle] 连续 idle 次数。
 * @param {number} [input.lastDecisionAt] 上一次决策的时刻；0 表示还没决定过。
 * @param {string} [input.agentStatus] 宿主状态 `'idle' | 'running'`。
 * @param {boolean} [input.paused] 手动暂停。
 * @param {object} [options] 覆盖默认值。
 * @returns {{skip: string} | {run: true, intervalMs: number}}
 */
export function gateTick(input = {}, options = {}) {
  const config = { ...GATE_DEFAULTS, ...options }
  const at = Number(input.at)
  if (!Number.isFinite(at)) return { skip: 'bad-clock' }
  if (input.paused === true) return { skip: 'paused' }
  /* ① 忙闲：用户在说话就不跳这一拍，且**免费**。 */
  if (input.agentStatus !== undefined && input.agentStatus !== 'idle') return { skip: 'busy' }
  /* ② 限额：任一成立即跳过。 */
  if (inQuietHours(at, config)) return { skip: 'quiet-hours' }
  if (input.day !== undefined && localDayKey(at) !== input.day) return { run: true, intervalMs: backoffInterval(0, config) }
  const decisions = Number.isFinite(input.decisionsToday) ? input.decisionsToday : 0
  if (decisions >= config.maxDecisionsPerDay) return { skip: 'daily-cap' }
  const intervalMs = backoffInterval(input.consecutiveIdle, config)
  const last = Number(input.lastDecisionAt)
  if (Number.isFinite(last) && last > 0 && at - last < intervalMs) return { skip: 'interval' }
  return { run: true, intervalMs }
}

/**
 * 下一拍该在什么时候。
 *
 * `timer.unref()` 由调用方负责：这里只算时间，不碰定时器。
 * 落在安静时段内就推到安静结束（跨午夜也成立）。
 *
 * @param {object} input
 * @param {number} input.at 当前时刻。
 * @param {number} input.intervalMs 本次间隔。
 * @param {{start?: string, end?: string}} [quiet] 安静时段。
 * @returns {number} 下一拍的时刻（毫秒）。
 */
export function nextTickAt({ at, intervalMs, quiet } = {}) {
  const base = Number(at) + (Number.isFinite(intervalMs) ? intervalMs : BACKOFF_STEPS[0])
  const config = { start: GATE_DEFAULTS.quietStart, end: GATE_DEFAULTS.quietEnd, ...quiet }
  if (!inQuietHours(base, config)) return base
  /* 推到下一次安静结束：逐分钟找，最多找 24h。简单、够用，且不会算错跨午夜。 */
  const from = minutesOfClock(config.end)
  if (from === undefined) return base
  const date = new Date(base)
  for (let step = 1; step <= 24 * 60; step += 1) {
    const candidate = new Date(base + step * 60_000)
    if (!inQuietHours(candidate, config)) return candidate.getTime()
  }
  return base
}
