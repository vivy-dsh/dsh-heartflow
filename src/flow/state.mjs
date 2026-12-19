/**
 * 一拍的状态：今天问了几次、连续休息几次、上一次选了什么时候。
 *
 * 为什麼要有 `state.json` 而不是把 `idle` 写进会话：`idle` 不是对话（D8）。若把
 * 「我休息了」也记进会话，压缩时会被当成内容，日志也会被它灌满——而它恰恰是**没有发生任何事**。
 * 所以真实的选择进会话，跳过与休息进这里。
 *
 * 这个模块只做算术和形状，不碰定时器、不碰模型。
 *
 * @module dsh-heartflow/flow/state
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 初始状态。所有字段都在这里出现一次，读旧版本时缺的字段会被它补齐。 */
export const INITIAL_STATE = Object.freeze({
  version: 1,
  /** 本地日键；跨天时计数归零。 */
  day: '',
  /** 今日已决策次数（只计真的问了模型）。 */
  decisionsToday: 0,
  /** 今日 `idle` 次数（只用于观察，不参与退避）。 */
  idleToday: 0,
  /** 连续 `idle` 次数——退避只看这个。 */
  consecutiveIdle: 0,
  /** 上一次决策的时刻；0 = 还没决定过。 */
  lastDecisionAt: 0,
  /** 最近一次选择，便于面板显示。 */
  lastChoice: null,
  /** 最近一次「主人私聊回调」的时刻；0 = 还没回调过。心跳用它做面板显示与去重诊断。 */
  lastWakeAt: 0,
  /** 今日主人私聊回调次数（不是模型决策，不占 decisionsToday）。 */
  wakesToday: 0,
  /** 最近一次回调投递到的主会话 id；空串 = 还没投递过。 */
  lastWakeSession: '',
  /**
   * 已经读到频道日志的哪个时刻（`surfchannel` 的 `recvAt`）。0 = 还没读过。
   *
   * **游标属于心流，不属于频道。** 频道只回答「`since` 之后到了什么」，
   * 它自己不记「读到哪」——一旦它记了，就重新变成有状态的组件。
   *
   * **不要把它塞进 `applyTick`。** 那个函数回答的是「这一拍的决定是什么」，
   * 而游标回答的是「我已经读到哪」。两者生命周期不同：跳过的一拍不花 token，
   * 却可能带来了消息；失败的一拍什么都没决定，但消息确实已经读进来了。
   * 由 `index.js` 的 `run()` 在取到事实之后显式推进。
   */
  lastSeenAt: 0,
  /** 跳过原因计数（`busy` / `quiet-hours` / `daily-cap` / `interval` / `paused`）。 */
  skips: {},
  /** `failed` 次数（解析失败/超时）。**不计入 consecutiveIdle**：那不是她的决定。 */
  failures: 0,
})

/**
 * 这一拍结束后新状态。纯函数，便于单测。
 *
 * 三种结局的语义差别是这个函数的全部意义：
 * - `idle`：她的决定 → `consecutiveIdle + 1`，退避可能进档；
 * - `acted` / `free_turn`：她的决定 → 重置退避；
 * - `failed`：**不是决定** → 不动 `consecutiveIdle`（否则一次网络故障就让她降频）。
 * - `wake`：**主人私聊回调**，不是模型决定 → 不占 `decisionsToday`，但算「做了事」。
 *
 * @param {object} state 旧状态。
 * @param {{outcome: string, at: number, choice?: string|null, day?: string}} tick 本拍结果。
 * @returns {object} 新状态（不修改入参）。
 */
export function applyTick(state = INITIAL_STATE, { outcome, at, choice = null, day } = {}) {
  const base = { ...INITIAL_STATE, ...state }
  const today = typeof day === 'string' && day !== '' ? day : base.day
  const rolled = today !== '' && today !== base.day
  const next = {
    ...base,
    day: today,
    decisionsToday: rolled ? 0 : base.decisionsToday,
    idleToday: rolled ? 0 : base.idleToday,
    consecutiveIdle: rolled ? 0 : base.consecutiveIdle,
    wakesToday: rolled ? 0 : base.wakesToday,
    skips: rolled ? {} : { ...base.skips },
  }
  if (outcome === 'skip') {
    /* 跳过不花 token，也不进计数；只记原因便于观察。 */
    const reason = typeof choice === 'string' && choice !== '' ? choice : 'unknown'
    next.skips = { ...next.skips, [reason]: (next.skips[reason] ?? 0) + 1 }
    return next
  }
  if (outcome === 'failed') {
    /* 失败不计入连续 idle，也不重置退避——它两边都不算。 */
    next.failures = base.failures + 1
    next.lastDecisionAt = at
    return next
  }
  if (outcome === 'wake') {
    /* 主人私聊回调：不是模型决定，所以不占 decisionsToday 与日上限；
       但它是「真的做了事」，退避要回到最快档，面板也要看得到。 */
    next.wakesToday = next.wakesToday + 1
    next.lastWakeAt = at
    next.lastChoice = 'owner_private'
    next.consecutiveIdle = 0
    return next
  }
  next.decisionsToday = next.decisionsToday + 1
  next.lastDecisionAt = at
  next.lastChoice = choice
  if (outcome === 'idle') {
    next.idleToday = next.idleToday + 1
    next.consecutiveIdle = next.consecutiveIdle + 1
  } else {
    /* 任何真实动作都让心跳回到最快档。 */
    next.consecutiveIdle = 0
  }
  return next
}

/** 状态文件路径。 */
export function statePath(dir) {
  return join(dir, 'state.json')
}

/**
 * 读状态。文件不存在、坏掉、形状不对都返回初始状态——**读路径必须比写路径宽容**，
 * 否则一个手改坏的 JSON 会让心跳永远起不来。
 *
 * @param {string} dir `$DSH_HOME/heartflow/`。
 * @param {object} [fs] 可注入。
 * @returns {object}
 */
export function readState(dir, fs = { existsSync, readFileSync }) {
  const file = statePath(dir)
  try {
    if (!fs.existsSync(file)) return { ...INITIAL_STATE }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...INITIAL_STATE }
    return { ...INITIAL_STATE, ...parsed }
  } catch {
    return { ...INITIAL_STATE }
  }
}

/**
 * 写状态：先写临时文件再 rename，避免崩溃留下半截 JSON。
 *
 * @param {string} dir `$DSH_HOME/heartflow/`。
 * @param {object} state 新状态。
 * @param {object} [fs] 可注入。
 * @returns {void}
 */
export function writeState(dir, state, fs = { mkdirSync, writeFileSync, renameSync }) {
  const file = statePath(dir)
  const temp = `${file}.tmp`
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`)
  fs.renameSync(temp, file)
}
