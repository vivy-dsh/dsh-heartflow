/**
 * dsh-heartflow — 心流：没有人给下一条指令时，她自己度过这一刻。
 *
 * 这一层只做装配：**时钟 + 闸门 + 决策 + 分发**。所有判断逻辑都在 `src/` 里，都是可单测的纯函数；
 * 这里负责的只有「什么时候调它们」和「调完把结果放哪」。
 *
 * 三条设计约束，写在这里因为它们是这个文件存在的理由：
 *
 * 1. **心流是完全独立的心跳**（D14）。它不借 `dsh-assistant` 的 30s 轮询，也不借 Superagent 的 2s 泵。
 *    心跳就是它活着这件事本身——没有心跳就没有「这个人」，只有一堆定时任务。
 * 2. **别人的时钟只能从世界池进来**（D15）。日程到期、外部事件一律写池子等下拍看到，
 *    不绕开心跳另开回合。这样全仓只有一个决定「该不该说话」的节拍源。
 * 3. **默认关闭**（D13）。装上了不等于会跳；要显式 `enabled: true`。
 *
 * 一件事刻意不做：**它不写 systemPrompt、不改常驻上下文**（D4）。世界快照有两个出口，
 * 决策题面与 `free_turn` 触发消息正文，都不进常驻块。
 *
 * @module dsh-heartflow
 */

import { join } from 'node:path'

import { backoffInterval, gateTick, nextTickAt } from './src/flow/gate.mjs'
import { createPool } from './src/world/pool.mjs'
import { recallIntoPool } from './src/world/channel.mjs'
import { buildDecisionRequest } from './src/flow/prompt.mjs'
import { classifyRun } from './src/flow/measure.mjs'
import { INITIAL_STATE, applyTick, readState, writeState } from './src/flow/state.mjs'

/** Cordis 插件名。 */
export const name = 'dsh-heartflow'

/** 需要宿主提供的服务：调用模型、看 agent 状态、读凭据。 */
export const inject = ['llm', 'agents']

/** 本拍可选项。必须含 `idle` 与 `free_turn`（`prompt.mjs` 会校验）。 */
export const CHOICES = Object.freeze({
  idle: '安静度过这一刻，什么都不做',
  free_turn: '自己展开一个回合，想做什么就做什么',
})

/** 默认配置。**全部是设计值**，第一轮实验就该被质疑（design §2.1）。 */
export const DEFAULTS = Object.freeze({
  enabled: false,
  quietStart: '23:30',
  quietEnd: '08:30',
  backoffAfter: 3,
  maxDecisionsPerDay: 96,
  maxTokens: 1024,
  /** 题面预算（字符）。 */
  textBudget: 1600,
  /** 单次决策超时。 */
  decisionTimeoutMs: 60_000,
  /** 世界池 TTL。 */
  worldTtlMs: 180_000,
  /** 单拍最多从频道日志取多少条事实。溢出时剩下的一拍再取，不丢。 */
  channelLimit: 200,
})

const now = () => Date.now()
const log = (level, message) => console[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'](`dsh-heartflow: ${message}`)

/**
 * 组装一次决策请求并解析结果。**不发请求**——请求由 `ask` 注入，便于单测。
 *
 * @param {object} input
 * @param {string} input.world 世界快照（`pool.render()`）。
 * @param {string} [input.recent]
 * @param {string} [input.did]
 * @param {(request: {system: string, user: string}) => Promise<object>} input.ask 执行真实模型调用。
 * @param {object} input.choices 候选表。
 * @returns {Promise<{ok: true, choice: string} | {ok: false, code: string}>}
 */
export async function decide({ world, recent, did, ask, choices = CHOICES } = {}) {
  const request = buildDecisionRequest({ world, recent, did, choices })
  let answer
  try {
    answer = await ask(request)
  } catch (error) {
    return { ok: false, code: 'net' }
  }
  /* `answer.text === null` 表示响应里没有 text 块——这是配置问题（预算被思考吃光），
     不是她的决定。分类逻辑在 measure.mjs 里，那里有实测依据。 */
  return classifyRun({ text: answer?.text, status: answer?.status, error: answer?.error, choices })
}

/**
 * 一拍：闸门 → 决策 → 分发 → 落状态。
 *
 * 整个函数**没有副作用以外的魔法**：副作用只有三个可注入的出口（`ask` / `post` / `save`），
 * 所以测试可以完整断言「这一拍做了什么、没做什么」。
 *
 * @param {object} input
 * @param {object} input.state 当前状态。
 * @param {number} input.at 当前时刻。
 * @param {object} input.config 配置。
 * @param {string} [input.agentStatus] 宿主状态。
 * @param {string} input.world 世界快照。
 * @param {string} [input.recent]
 * @param {string} [input.did]
 * @param {(request: object) => Promise<object>} input.ask
 * @param {(choice: string) => Promise<void>} [input.post] `free_turn` 的投递出口。
 * @returns {Promise<{outcome: string, choice?: string|null, code?: string, skip?: string, state: object}>}
 */
export async function tick({
  state = INITIAL_STATE, at = now(), config = DEFAULTS, agentStatus,
  world = '', recent = '', did = '', ask, post, choices = CHOICES,
} = {}) {
  const verdict = gateTick({
    at, day: state.day, decisionsToday: state.decisionsToday, consecutiveIdle: state.consecutiveIdle,
    lastDecisionAt: state.lastDecisionAt, agentStatus, paused: config.enabled === false,
  }, config)

  if (verdict.skip !== undefined) {
    return { outcome: 'skip', skip: verdict.skip, state: applyTick(state, { outcome: 'skip', at, choice: verdict.skip }) }
  }

  const decision = await decide({ world, recent, did, ask, choices })
  if (!decision.ok) {
    /* 失败不伪装成 idle（D1）：它是「没有决定」，不是「选择安静」。 */
    return { outcome: 'failed', code: decision.code, state: applyTick(state, { outcome: 'failed', at }) }
  }

  if (decision.choice === 'free_turn') {
    /* 投递失败也算 failed：她说要做，但宿主没接住。 */
    try {
      await post?.(decision.choice)
    } catch {
      return { outcome: 'failed', code: 'deliver', state: applyTick(state, { outcome: 'failed', at }) }
    }
  }
  const outcome = decision.choice === 'idle' ? 'idle' : 'acted'
  return { outcome, choice: decision.choice, state: applyTick(state, { outcome, at, choice: decision.choice }) }
}

/**
 * 把一次真实模型调用包成 `ask`。仅这里碰宿主服务。
 *
 * @param {object} ctx Cordis 上下文。
 * @param {object} config 配置。
 * @returns {(request: object) => Promise<object>}
 */
export function modelAsk(ctx, config) {
  const selection = ctx?.get?.('agentDefaultModel')?.currentSelection?.()
  return async request => {
    const provider = selection?.provider
    const model = selection?.model
    if (typeof provider !== 'string' || typeof model !== 'string') return { text: null, status: 0 }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), config.decisionTimeoutMs)
    let text = null
    let status = 200
    try {
      for await (const chunk of ctx.llm.stream({
        provider, model, system: request.system, maxTokens: config.maxTokens,
        messages: [{ role: 'user', content: [{ type: 'text', text: request.user }] }],
        signal: controller.signal,
      })) {
        if (chunk?.type === 'text-delta') text = (text ?? '') + chunk.text
        else if (chunk?.type === 'block-end' && chunk.block?.type === 'text') text = chunk.block.text
        else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') status = 500
      }
    } catch {
      status = 500
    } finally {
      clearTimeout(timer)
    }
    return { text, status }
  }
}

/**
 * Cordis 入口。
 *
 * 默认什么都不做：`enabled` 为假时连定时器都不建。这是 D13（默认关）在代码里的样子。
 *
 * @param {object} ctx Cordis 上下文。
 * @param {object} [config] 插件配置。
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config }
  if (settings.enabled !== true) {
    log('log', '未启用（enabled: false），心跳未启动')
    return
  }
  const home = process.env.DSH_HOME
  if (typeof home !== 'string' || home === '') {
    log('warn', 'DSH_HOME 未设置，心跳未启动')
    return
  }
  const dir = join(home, 'heartflow')
  const pool = createPool({ dir: join(dir, 'world'), ttlMs: settings.worldTtlMs })

  let state = readState(dir)
  let timer
  let running = false

  const schedule = (delayMs) => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(run, Math.max(delayMs, 0))
    /* 不拖进程退出（design §2 硬规则 6）。 */
    timer.unref?.()
  }

  const run = async () => {
    if (running) return
    running = true
    const at = now()
    try {
      /* ── 先把这一拍之内到了什么搬进池子（D5 的消费端） ──────────────────────
         频道只回答「`lastSeenAt` 之后到了什么」，游标由我们自己推。
         顺序必须是 **先召回、再渲染**：反过来的话这一拍看不到刚到的消息，
         要等到下一拍——而下一拍可能在 15 分钟后。 */
      const recall = recallIntoPool({
        log: ctx?.get?.('surfchannelLog'), pool, since: state.lastSeenAt, at,
        limit: settings.channelLimit,
      })
      /* 只有真的取到东西才改游标；没取到就保持原值，绝不推成「现在」。 */
      if (recall.cursor !== state.lastSeenAt) state = { ...state, lastSeenAt: recall.cursor }
      if (recall.added > 0 || recall.skipped > 0 || recall.more) {
        log('log', `频道 ${recall.added} 条入池${recall.skipped > 0 ? `（跳过 ${recall.skipped} 条形状不对的）` : ''}${recall.more ? '，还有没取完的' : ''}`)
      }

      const result = await tick({
        state, at, config: settings, agentStatus: hostStatus(ctx),
        world: pool.render({ at }), ask: modelAsk(ctx, settings),
        post: async choice => { await deliver(ctx, choice, pool.render({ at })) },
      })
      /* `tick` 返回的是 `applyTick` 的结果，它不认识游标——这里补回去，别把它丢了。 */
      state = { ...result.state, lastSeenAt: state.lastSeenAt }
      writeState(dir, state)
      pool.prune({ at })
      log('log', `一拍 ${result.outcome}${result.choice ? `：${result.choice}` : ''}${result.code ? `（${result.code}）` : ''}${result.skip ? `（跳过：${result.skip}）` : ''}`)
    } catch (error) {
      log('warn', `一拍异常：${String(error?.message ?? error)}`)
    } finally {
      running = false
      /* 与闸门用同一套退避：这里只算「多久以后」，不算「该不该跳」。 */
      const intervalMs = backoffInterval(state.consecutiveIdle, settings)
      schedule(nextTickAt({ at, intervalMs, quiet: settings }) - now())
    }
  }

  schedule(0)
  ctx.on?.('dispose', () => { if (timer !== undefined) clearTimeout(timer) })
  log('log', `心跳已启动（${join(dir, 'world')}）`)
}

/**
 * 宿主现在忙不忙。
 *
 * **任何一个 agent 在跑就当作忙。** 这比「只看主会话」保守，而保守是对的：心流在别人干活时
 * 插一脚，最坏情况是和用户回合抢模型配额。少跳几拍没有代价，抢一次就有。
 *
 * 注意不要试图从 `agentDefaultModel.currentSelection()` 里取会话——它只返回
 * `{ provider, model, reasoningEffort? }`（`packages/core/agent-default-model/src/index.ts:67-73`），
 * 没有 `sessionId`，照着写会得到一个恒为 `undefined` 的状态、让忙闲闸门永远失效。
 *
 * @param {object} ctx Cordis 上下文。
 * @returns {'idle' | 'running' | undefined} 取不到时返回 `undefined`（闸门会当作「不忙」）。
 */
export function hostStatus(ctx) {
  const agents = ctx?.get?.('agents')
  if (typeof agents?.list !== 'function') return undefined
  let list
  try { list = agents.list() ?? [] } catch { return undefined }
  if (!Array.isArray(list) || list.length === 0) return undefined
  return list.some(agent => agent?.status === 'running') ? 'running' : 'idle'
}

/**
 * `free_turn` 的投递：把世界快照写进触发消息正文（**不进 systemPrompt**，D4）。
 *
 * 第二行是必须的——否则模型会把自主唤醒当成主人说的话。
 *
 * @param {object} ctx Cordis 上下文。
 * @param {string} choice 选择。
 * @param {string} world 世界快照。
 * @returns {Promise<void>}
 */
async function deliver(ctx, choice, world) {
  const agents = ctx?.get?.('agents')
  const list = agents?.list?.() ?? []
  const main = list.find(agent => agent?.session?.id?.startsWith('orchestrator-') && !agent?.session?.header?.parentSession)
  if (main === undefined) throw new Error('找不到主会话')
  const body = [`【自主醒来 · ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}】`, world, '', '（这是你自己醒来的，不是主人在说。）']
    .filter(part => part !== '')
    .join('\n')
  await main.send?.(body, 'next-turn', true)
}
