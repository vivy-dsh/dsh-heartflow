/**
 * 世界池：一个目录、一堆 JSON 切片、一个渲染函数。
 *
 * 为什么是文件而不是内存服务（D3）：三个源（摄像头、MC、心流自己的动作回执）往同一个
 * 目录写，进程重启后池子还在，人可以直接 `ls` 看她会看到什么。代价是每次读都要走磁盘——
 * 一拍一次，可以接受；换来的是「她以为看到的东西」可以被外部审计。
 *
 * 渲染的三条约束（design §3.4）：
 * 1. 有预算，超了按时间倒序截断，并写「更早还有 M 条」——不静默丢。
 * 2. 摄像头识别结果是**不可信输入**，统一前置 `[环境观察·未确认]`。
 * 3. 过期的观测要标 `stale` 并**写进题面**，不能只放在元数据里——模型看不到元数据。
 *
 * @module dsh-heartflow/world/pool
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WorldEntryError, worldEntry } from './entry.mjs'

/** 渲染预算与 TTL 的 v0 取值。全部是设计值，第一轮实验就该被质疑。 */
export const POOL_DEFAULTS = Object.freeze({
  /** 一次渲染的字符预算。400 字约等于 4–6 条观察。 */
  maxRenderChars: 400,
  /** 一条观察默认多久算过期。180s = 三拍，与 60s 起始间隔对齐。 */
  ttlMs: 180_000,
  /** 目录里最多保留多少个切片，超过就按时间删最旧的。 */
  maxEntries: 512,
})

/** 文件名里不允许出现的字符：路径分隔符、空白与点（点会被路径穿越利用）。 */
const unsafeName = /[^A-Za-z0-9_-]+/g

/**
 * 由条目算文件名：`<at>-<source>-<seq>.json`。
 *
 * `source` 会被清洗成文件名安全的形式，所以「`source` 是开放字符串」与「文件名可预测」
 * 两件事可以同时成立。`seq` 取 `id` 的哈希尾段，保证同一毫秒同一来源的两条不撞名。
 *
 * @param {{at: number, source: string, id: string}} entry 已归一的条目。
 * @returns {string}
 */
export function filenameFor(entry) {
  const at = Math.trunc(entry.at)
  const source = String(entry.source ?? 'unknown').replace(unsafeName, '_').slice(0, 24) || 'unknown'
  const seq = hashSeq(String(entry.id ?? ''))
  return `${at}-${source}-${seq}.json`
}

/** id 的稳定短哈希（FNV-1a 32 位，十六进制四字节）。只用于文件名，不做安全用途。 */
function hashSeq(id) {
  let hash = 0x811c9dc5
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 一条观察是否该被池子淘汰。
 *
 * **只听池的 `ttlMs`，不看 `staleAfterMs`。** 两者是不同的东西：
 * - `ttlMs` 决定「还留不留在池子里」（存储成本，硬边界）；
 * - `staleAfterMs` 决定「渲染时要不要标它已经过期」（诚实性，见 `isStale`）。
 *
 * 混成一件事会把「三分钟前的画面」直接删掉——那不是诚实，是失忆：她应该看到
 * 「三分钟前有杯咖啡，现在可能凉了」，而不是什么都没看到。
 *
 * `act` 永不淘汰：它是既成事实，不会因为时间过去而不再为真。
 *
 * @param {object} entry 条目。
 * @param {{at: number, ttlMs?: number}} options `at` 是判定的当前时刻。
 * @returns {boolean}
 */
export function isExpired(entry, { at, ttlMs = POOL_DEFAULTS.ttlMs }) {
  if (entry?.kind === 'act') return false
  if (!Number.isFinite(entry?.at)) return true
  return at - entry.at > ttlMs
}

/**
 * 一条观察是否已经「观察到太久、不再可信」。
 *
 * 只有声明了 `staleAfterMs` 的条目才会变 stale——没声明的就是「这个源不区分新旧」。
 * 这个区分由源自己负责（摄像头帧有时效，群消息没有）。
 *
 * @param {object} entry 条目。
 * @param {{at: number}} options `at` 是判定的当前时刻。
 * @returns {boolean}
 */
export function isStale(entry, { at }) {
  if (entry?.kind === 'act') return false
  if (!Number.isFinite(entry?.at)) return true
  if (!Number.isFinite(entry?.staleAfterMs)) return false
  return at - entry.at > entry.staleAfterMs
}

/** 四类前缀。`act` 额外区分成功/失败/未知。 */
const PREFIX = Object.freeze({
  observe: '【眼前】',
  infer: '【推断】',
  act: '【我刚做的】',
  group: '【群里】',
})

/** 动作结局的中文说法。`unknown` 的存在是这个模块最不该被简化掉的地方。 */
const RESULT_TEXT = Object.freeze({ ok: '成功', failed: '失败', unknown: '结果未知' })

/**
 * 一条条目的呈现形态：来源短语 + 正文 + 可能的时间/过期标记。
 *
 * 拆出来是为了让 `render` 只管排序与预算，不管措辞；也为了让测试能单独断言
 * 「过期的观察长什么样」，不必为它拼一整段文字。
 *
 * @param {object} entry 条目。
 * @param {{at: number, now?: number, ttlMs?: number, locale?: string}} options
 * @returns {{label: string, body: string, at: number, priority: number}}
 */
export function describeEntry(entry, { at } = {}) {
  const stale = isStale(entry, { at })
  const ago = humanAgo(entry.at, at)
  const body = String(entry.text ?? '')

  if (entry.kind === 'act') {
    const result = RESULT_TEXT[entry.result] ?? '结果未知'
    return { label: PREFIX.act, body: `${body} · ${result}`, at: entry.at, priority: 0 }
  }

  /* 群聊条目要写出「谁说的」——D6 要求上下文必须标注来源，否则模型会把别人的话当成自己的。 */
  const who = entry.who ?? {}
  if (who.room !== undefined || who.senderName !== undefined) {
    const speaker = who.senderName ?? '某人'
    const room = who.roomName ?? who.room
    const where = room === undefined ? '' : `在「${room}」`
    const atMe = entry.atMe === true ? '（@ 了你）' : ''
    const mark = stale ? '（已过期）' : ''
    const label = who.kind === 'private' ? '【私聊】' : PREFIX.group
    return { label, body: `${speaker} ${where}说：${body}${atMe}${mark}`, at: entry.at, priority: 1 }
  }

  const unreliable = entry.source === 'camera' || entry.source === 'vision' || entry.channel === 'vision'
  const head = entry.kind === 'infer' ? PREFIX.infer : PREFIX.observe
  const tags = [unreliable ? '[环境观察·未确认]' : '', stale ? '[已过期]' : '', ago === '' ? '' : `（${ago}）`]
    .filter(Boolean)
    .join('')
  return { label: head, body: `${body}${tags}`, at: entry.at, priority: 2 }
}

/** 「3 分钟前」/「刚刚」。只做粗粒度，不假装精确到秒——秒级精度对决策没有帮助。 */
function humanAgo(then, now) {
  const delta = now - then
  if (!Number.isFinite(delta) || delta < 0) return ''
  const seconds = Math.round(delta / 1000)
  if (seconds < 45) return '刚刚'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.round(hours / 24)} 天前`
}

/**
 * 世界池：读 / 追加 / TTL / 渲染。
 *
 * `fs` 可整体注入，所以单测不需要真的目录；但默认实现就是真 fs，没有「测试模式」开关。
 *
 * @param {object} options
 * @param {string} options.dir 池目录（`$DSH_HOME/heartflow/world`）。
 * @param {object} [options.fs] 可注入文件系统。
 * @param {() => number} [options.now] 时钟。
 * @param {number} [options.maxRenderChars] 渲染预算。
 * @param {number} [options.ttlMs] 默认过期窗口。
 * @param {number} [options.maxEntries] 目录切片上限。
 * @returns {object} 见下方各方法。
 */
export function createPool({
  dir,
  fs = { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync },
  now = () => Date.now(),
  maxRenderChars = POOL_DEFAULTS.maxRenderChars,
  ttlMs = POOL_DEFAULTS.ttlMs,
  maxEntries = POOL_DEFAULTS.maxEntries,
} = {}) {
  if (typeof dir !== 'string' || dir === '') throw new Error('createPool 需要一个 dir')

  /**
   * 写一条切片。
   *
   * 用 `wx` 打开：同名已存在就失败，不覆盖。这条是刻意选的——覆盖会让「她看到过什么」
   * 变成可改写的，而世界池的整个价值就在于它不可改写。
   *
   * 先过 `worldEntry` 再写：形状不对的条目宁可当场抛错，也不要落盘成为下一拍的垃圾。
   *
   * @param {object} input 原始条目。
   * @returns {{id: string, path: string}}
   * @throws {WorldEntryError}
   */
  function append(input) {
    const entry = worldEntry(input, { now })
    fs.mkdirSync(dir, { recursive: true })
    const path = join(dir, filenameFor(entry))
    try {
      fs.writeFileSync(path, `${JSON.stringify(entry)}\n`, { flag: 'wx' })
    } catch (error) {
      /* EEXIST 说明同 id 已写过（重复投递）；这不是错误，调用方按幂等处理。 */
      if (error?.code === 'EEXIST') return { id: entry.id, path }
      throw error
    }
    return { id: entry.id, path }
  }

  /**
   * 列出未过期的条目，按 `at` 升序。
   *
   * 坏文件与形状不对的条目进 `skipped`，不抛。理由是读路径必须比写路径宽容：
   * 一个被别人手动改坏的文件不该让整轮心跳停摆。
   *
   * @param {{at?: number, ttlMs?: number}} [options]
   * @returns {{entries: object[], skipped: {file: string, reason: string}[]}}
   */
  function list({ at = now(), ttlMs: window = ttlMs } = {}) {
    let names
    try {
      names = fs.readdirSync(dir)
    } catch {
      return { entries: [], skipped: [] }
    }
    const entries = []
    const skipped = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const path = join(dir, name)
      let raw
      try {
        raw = fs.readFileSync(path, 'utf8')
      } catch (error) {
        skipped.push({ file: name, reason: `unreadable: ${error?.code ?? 'unknown'}` })
        continue
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        skipped.push({ file: name, reason: 'invalid-json' })
        continue
      }
      if (isExpired(parsed, { at, ttlMs: window })) continue
      try {
        entries.push(worldEntry(parsed, { now: () => parsed.at }))
      } catch (error) {
        skipped.push({ file: name, reason: error instanceof WorldEntryError ? error.code : 'invalid-entry' })
      }
    }
    entries.sort((a, b) => (a.at === b.at ? (a.id < b.id ? -1 : 1) : a.at - b.at))
    return { entries, skipped }
  }

  /**
   * 渲染成一段有预算的文字。空池返回空串（不是「什么都没有」这句话——
   * 空池是合法状态，加一句话反而在暗示异常）。
   *
   * @param {{at?: number, ttlMs?: number, maxChars?: number}} [options]
   * @returns {string}
   */
  function render({ at = now(), ttlMs: window = ttlMs, maxChars = maxRenderChars } = {}) {
    const { entries } = list({ at, ttlMs: window })
    if (entries.length === 0) return ''
    /* 倒序：预算不够时先保住最新的，这与「她首先应该知道刚发生了什么」一致。 */
    const lines = entries
      .slice()
      .reverse()
      .map(entry => describeEntry(entry, { at }))
    const kept = []
    let used = 0
    for (const line of lines) {
      const text = `${line.label}${line.body}`
      if (used + text.length > maxChars && kept.length > 0) break
      kept.push(text)
      used += text.length + 1
    }
    kept.reverse()
    const dropped = entries.length - kept.length
    if (dropped > 0) kept.push(`（更早还有 ${dropped} 条）`)
    return kept.join('\n')
  }

  /**
   * 删过期的切片。`act` 不删（它不进过期判定），所以目录不会被清空。
   *
   * `maxEntries` 是第二道防线：TTL 挡住了时间，但一个疯掉的观测源能在 TTL 内刷爆目录。
   *
   * @param {{at?: number, ttlMs?: number, maxEntries?: number}} [options]
   * @returns {{removed: number}}
   */
  function prune({ at = now(), ttlMs: window = ttlMs, maxEntries: cap = maxEntries } = {}) {
    let names
    try {
      names = fs.readdirSync(dir).filter(name => name.endsWith('.json'))
    } catch {
      return { removed: 0 }
    }
    const files = names.map(name => {
      const path = join(dir, name)
      let mtimeMs = 0
      try { mtimeMs = fs.statSync(path).mtimeMs } catch { /* 取不到时间就当最旧 */ }
      return { name, path, mtimeMs }
    })
    let removed = 0
    for (const file of files) {
      let expired = true
      try {
        const parsed = JSON.parse(fs.readFileSync(file.path, 'utf8'))
        expired = isExpired(parsed, { at, ttlMs: window })
      } catch {
        /* 坏文件：删掉。它永远不可能被读成一条合法条目。 */
        expired = true
      }
      if (!expired) continue
      try { fs.unlinkSync(file.path); removed += 1 } catch { /* 已被别人删掉 */ }
    }
    /* 第二道防线：TTL 挡住了时间，但一个疯掉的观测源能在 TTL 内刷爆目录。 */
    const survivors = files
      .filter(file => {
        try { return fs.existsSync(file.path) } catch { return false }
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
    const excess = survivors.length - cap
    for (const file of survivors.slice(0, Math.max(excess, 0))) {
      try { fs.unlinkSync(file.path); removed += 1 } catch { /* 忽略 */ }
    }
    return { removed }
  }

  return { dir, append, list, render, prune }
}
