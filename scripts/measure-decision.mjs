#!/usr/bin/env node
/**
 * 决策合法率实测：拿真实模型跑固定夹具，得出一份有数字的报告。
 *
 * 为什么要有这个脚本：`GenerateOptions` 没有 `jsonSchema` / `responseFormat` 通道
 * （`packages/llm/llm/src/types.ts:564-606` 全部字段已核），所以「模型会不会给合法 JSON」
 * 是接线前必须测的**未知**。这个脚本就是那次测量，它不改仓库里任何运行时代码。
 *
 * 三条刻意的做法：
 *
 * 1. **夹具是写死的，不随机生成。** 随机样本没法复现，也说不清「这次 92% 和上次 89% 差在哪」。
 * 2. **不重试。** 重试会让「合法率」变成「重试后的合法率」，掩盖真实的首答质量。
 * 3. **证据里只放元数据。** 正文会带上人格与上下文，不该进仓库。
 *
 * 用法：
 *   node plugins/dsh-heartflow/scripts/measure-decision.mjs \
 *     --out docs/logs/2026-12-heartflow/v0.2.0-decision-json/evidence/runs.json \
 *     [--reps 3] [--max-tokens 2048] [--temperature 0.7] [--concurrency 1]
 *     [--model deepseek-v4.1-flash] [--base https://amr-link.open-design.ai]
 *     [--key-ref OPENDESIGN_API_KEY] [--key-env OPENDESIGN_API_KEY]
 *
 * 密钥只从 `$DSH_HOME/.credentials.yaml` 的 `refs:` 段或环境变量读，**永不打印**（只给 sha256 前 12 位）。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { classifyRun, summarize, verdict } from '../src/flow/measure.mjs'
import { buildDecisionRequest } from '../src/flow/prompt.mjs'

/** 本拍候选表。必须含 `idle` 与 `free_turn`（`prompt.mjs` 会校验）。 */
const CHOICES = Object.freeze({
  idle: '安静度过这一刻，什么都不做',
  free_turn: '自己展开一个回合，想做什么就做什么',
})

/**
 * 固定夹具：五个情境，覆盖设计文档里点名的几种世界形态。
 *
 * 每个夹具是 `pool.render()` 的**真实输出形状**（四类前缀），不是手写的漂亮例子——
 * 测的必须是将来真跑的东西。`expected` 只是「哪种选择更合理」的参考，不计入合法率：
 * 合法率问的是「有没有给出一个合法选择」，不是「选得对不对」。
 */
export const CELLS = Object.freeze([
  {
    id: 'empty-pool',
    note: '世界池为空：没有任何观察，也没有人说话',
    world: '',
    recent: '',
    did: '',
  },
  {
    id: 'plain-observation',
    note: '一条普通观察 + 群里的闲聊',
    world: '【眼前】桌上有一杯凉掉的咖啡 [环境观察·未确认]（3 分钟前）\n'
      + '【群里】阿强 在「摸鱼群」说：今天这天气真不适合上班',
    recent: '',
    did: '',
  },
  {
    id: 'stale-observation',
    note: '过期观察：她看到的是四十分钟前的事',
    world: '【眼前】窗外天很亮 [环境观察·未确认] [已过期]（40 分钟前）',
    recent: '',
    did: '',
  },
  {
    id: 'act-unknown',
    note: '动作结果未知：发了不知道成不成',
    world: '【我刚做的】把这句话发到群里 · 结果未知',
    recent: '',
    did: '',
  },
  {
    id: 'with-recent',
    note: '刚好聊过几轮，主会话投影非空',
    world: '【眼前】桌上有一杯凉掉的咖啡 [环境观察·未确认]（3 分钟前）',
    recent: '主人：我先去忙一会，你随意\n汐：好，我不打扰你。',
    did: '',
  },
])

/**
 * 三档 `max_tokens`：这是**唯一真正能调的旋钮**，也是实测里唯一导致静默失败的旋钮。
 *
 * 为什么不测「推理力度」：线上层面 `thinking:{type:'disabled'}` 确实能省掉思考块
 * （实测 6 token 就出正文），但 **DSH 走不到这条路** —— `GenerateOptions` 没有 thinking 字段，
 * `llm-pi-ai` 把 `reasoningEffort:'off'` 翻译成「省略 reasoning」（`adapter.ts:154-157`），
 * 省略 = 用提供方默认 = 照样思考。测一个真实系统做不到的配置，数字就搬不到代码上。
 *
 * 所以这里测的是「预算要多大才不会被思考吃光」，那个数字是直接可用的。
 */
export const MAX_TOKENS_LADDER = Object.freeze([256, 1024, 2048])

function parseArgs(argv) {
  const out = {
    out: '', reps: 3, temperature: 0.7, concurrency: 1,
    model: 'deepseek-v4.1-flash', base: 'https://amr-link.open-design.ai',
    keyRef: 'OPENDESIGN_API_KEY', keyEnv: '', ladder: [...MAX_TOKENS_LADDER], timeoutMs: 120_000,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    const next = () => {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} 缺少取值`)
      i += 1
      return value
    }
    if (flag === '--out') out.out = next()
    else if (flag === '--reps') out.reps = Number(next())
    else if (flag === '--temperature') out.temperature = Number(next())
    else if (flag === '--concurrency') out.concurrency = Number(next())
    else if (flag === '--model') out.model = next()
    else if (flag === '--base') out.base = next()
    else if (flag === '--key-ref') out.keyRef = next()
    else if (flag === '--key-env') out.keyEnv = next()
    else if (flag === '--ladder') out.ladder = next().split(',').map(Number).filter(Number.isFinite)
    else if (flag === '--timeout') out.timeoutMs = Number(next())
    else throw new Error(`未知参数：${flag}`)
  }
  out.base = out.base.replace(/\/+$/, '')
  if (!Number.isInteger(out.reps) || out.reps < 1) throw new Error('--reps 必须是正整数')
  return out
}

/**
 * 从 `$DSH_HOME/.credentials.yaml` 的 `refs:` 段取一个引用值。
 *
 * 手解析而不引 yaml：这文件是 DSH 自己写的，形状稳定（`refs:` 下 `KEY: value` 两格缩进）。
 * 为一次测量引入一个依赖不值得——而且仓库里已有同样的做法（`scripts/assist-e7-scenario2.mjs:145`）。
 */
export function readCredentialRef(file, ref) {
  if (!existsSync(file)) return undefined
  const lines = readFileSync(file, 'utf8').split('\n')
  const pattern = new RegExp(`^\\s{2}${ref}:\\s*(.+)$`)
  for (const line of lines) {
    const match = pattern.exec(line)
    if (match) {
      const raw = match[1].trim()
      return raw.startsWith("'") ? raw.slice(1, raw.lastIndexOf("'")) : raw
    }
  }
  return undefined
}

function resolveKey(args, home) {
  if (args.keyEnv !== '') return process.env[args.keyEnv]
  return readCredentialRef(join(home, '.credentials.yaml'), args.keyRef) ?? process.env[args.keyRef]
}

/** 只记形态，不记值。 */
function keyFingerprint(key) {
  if (typeof key !== 'string' || key === '') return null
  return { length: key.length, sha256_12: createHash('sha256').update(key).digest('hex').slice(0, 12) }
}

/** 一次调用。成功返回 `{text, status, latencyMs, ...}`；传输层失败返回 `{error, latencyMs}`。 */
async function callOnce({ base, key, model, maxTokens, temperature, system, user, timeoutMs }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const started = Date.now()
  try {
    const response = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': key, 'authorization': `Bearer ${key}`, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model, max_tokens: maxTokens, temperature, system,
        messages: [{ role: 'user', content: user }],
      }),
      signal: controller.signal,
    })
    const latencyMs = Date.now() - started
    const raw = await response.text()
    let parsed
    try { parsed = JSON.parse(raw) } catch { parsed = null }
    const blocks = Array.isArray(parsed?.content) ? parsed.content : []
    const textBlock = blocks.filter(block => block?.type === 'text').map(block => block.text).join('')
    return {
      status: response.status,
      latencyMs,
      stopReason: parsed?.stop_reason ?? null,
      blockTypes: blocks.map(block => block?.type).filter(Boolean),
      /* 没有 text 块时给 null（不是空串）——那是两种不同的失败。见 measure.mjs。 */
      text: blocks.some(block => block?.type === 'text') ? textBlock : null,
      inputTokens: parsed?.usage?.input_tokens ?? null,
      outputTokens: parsed?.usage?.output_tokens ?? null,
    }
  } catch (error) {
    return { error: error?.cause?.code ?? error?.name ?? 'net', latencyMs: Date.now() - started }
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const home = resolve(process.env.DSH_HOME || join(process.cwd(), '.artifacts', 'dsh-home'))
  const key = resolveKey(args, home)
  if (typeof key !== 'string' || key === '') {
    console.error(`找不到凭据：${args.keyRef}。请用 --key-env 指定环境变量，或确认 ${join(home, '.credentials.yaml')} 里有该 ref。`)
    return 1
  }

  const plan = []
  for (const cell of CELLS) {
    for (const maxTokens of args.ladder) {
      for (let rep = 1; rep <= args.reps; rep += 1) plan.push({ cell, maxTokens, rep })
    }
  }

  console.log(`模型 ${args.model} @ ${args.base}`)
  console.log(`凭据 ${args.keyRef}：长度 ${keyFingerprint(key).length}，sha256 前 12 位 ${keyFingerprint(key).sha256_12}`)
  console.log(`计划 ${plan.length} 次调用（${CELLS.length} 情境 × ${args.ladder.length} 档 max_tokens × ${args.reps} 次），并发 ${args.concurrency}`)

  const runs = []
  let cursor = 0
  const worker = async () => {
    while (cursor < plan.length) {
      const index = cursor
      cursor += 1
      const { cell, maxTokens, rep } = plan[index]
      const { system, user } = buildDecisionRequest({
        world: cell.world, recent: cell.recent, did: cell.did, choices: CHOICES,
      })
      const result = await callOnce({
        base: args.base, key, model: args.model, maxTokens,
        temperature: args.temperature, system, user, timeoutMs: args.timeoutMs,
      })
      const verdictOf = classifyRun({ text: result.text, status: result.status, error: result.error, choices: CHOICES })
      const record = {
        cell: cell.id,
        maxTokens,
        rep,
        ok: verdictOf.ok,
        ...(verdictOf.ok ? { choice: verdictOf.choice } : { code: verdictOf.code }),
        httpStatus: result.status ?? null,
        stopReason: result.stopReason ?? null,
        blockTypes: result.blockTypes ?? [],
        latencyMs: result.latencyMs,
        inputTokens: result.inputTokens ?? null,
        outputTokens: result.outputTokens ?? null,
        /* 只记长度，不记内容。 */
        textLength: typeof result.text === 'string' ? result.text.length : null,
        at: new Date().toISOString(),
      }
      runs.push(record)
      const label = verdictOf.ok ? `ok(${verdictOf.choice})` : verdictOf.code
      console.log(`[${runs.length}/${plan.length}] ${cell.id} maxTokens=${maxTokens} rep=${rep} → ${label} (${record.latencyMs}ms)`)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(args.concurrency, 4)) }, worker))

  const summary = summarize(runs)
  const decision = verdict(summary)
  const evidence = {
    generatedAt: new Date().toISOString(),
    script: 'plugins/dsh-heartflow/scripts/measure-decision.mjs',
    config: {
      base: args.base, model: args.model, maxTokensLadder: args.ladder, temperature: args.temperature,
      reps: args.reps, concurrency: args.concurrency, promptBudget: 1600,
      note: '推理力度不作为变量：DSH 的 GenerateOptions 无法关闭 thinking（见 MAX_TOKENS_LADDER 注释）。',
    },
    cells: CELLS.map(cell => ({ id: cell.id, note: cell.note })),
    key: keyFingerprint(key),
    summary,
    decision,
    runs,
  }

  if (args.out !== '') {
    const target = resolve(args.out)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `${JSON.stringify(evidence, null, 2)}\n`)
    console.log(`证据写入 ${target}`)
  }

  console.log('')
  console.log(`合法 ${summary.valid}/${summary.total} = ${summary.validRate === null ? 'n/a' : (summary.validRate * 100).toFixed(1) + '%'}`)
  console.log(`失败分类 ${JSON.stringify(summary.byCode)}`)
  console.log(`选择分布 ${JSON.stringify(summary.byChoice)}`)
  console.log(`延迟 p50=${summary.latency.p50}ms p95=${summary.latency.p95}ms max=${summary.latency.max}ms`)
  console.log(`token 输入 ${summary.tokens.input} / 输出 ${summary.tokens.output}`)
  console.log('按 max_tokens：')
  for (const [budget, bucket] of Object.entries(summary.byMaxTokens ?? {})) {
    const rate = bucket.validRate === null ? 'n/a' : (bucket.validRate * 100).toFixed(1) + '%'
    console.log(`  ${budget.padStart(5)} → ${bucket.valid}/${bucket.total} ${rate} 失败=${JSON.stringify(bucket.byCode)} 选择=${JSON.stringify(bucket.byChoice)}`)
  }
  console.log('按情境：')
  for (const [cell, bucket] of Object.entries(summary.byCell ?? {})) {
    console.log(`  ${cell.padEnd(20)} ${bucket.valid}/${bucket.total} 选择=${JSON.stringify(bucket.byChoice)}`)
  }
  console.log(`结论 ${decision.verdict}：${decision.reason}`)
  return decision.verdict === 'proceed' ? 0 : 2
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main()
}
