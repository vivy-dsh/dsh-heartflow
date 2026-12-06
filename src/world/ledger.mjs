/**
 * 动作账本的尾部读写：`acts.jsonl` 是长期事实账本，append-only、不清理。
 *
 * 为什么单独一层：`docs/heartflow/design.md` §3.3 要求「写之前查尾部最近 N 行，
 * 不扫全文件」。这个要求看着像优化，其实是正确性——一个跑满一天的账本是几万行，
 * 每拍全量解析会让心跳从「免费」变成「有成本」。但**只查尾部**也意味着
 * 一个古老 ID 的重复写不会被拦住，所以去重只在「同一拍重复投递」这个真实窗口里有效，
 * 不假装它是全局唯一性约束。
 *
 * 三条失败语义：
 * 1. 文件不存在 → 空账本，不创建目录之外的任何东西。
 * 2. 尾部最后一行是不完整 JSON（进程被 kill 的半行）→ **跳过，不抛**。崩溃后重启
 *    读到半行是常态，把它当致命错误会让账本永远打不开。
 * 3. 中间某行坏掉 → 也跳过。账本是 append-only 的，坏一行不影响后面的行。
 *
 * @module dsh-heartflow/world/ledger
 */

import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs'
import { dirname } from 'node:path'

/** 默认只读文件最后 64KB，约合 300–600 行记录。 */
export const DEFAULT_TAIL_BYTES = 64 * 1024

/** 默认在尾部行里查最近 200 条，够覆盖「同一拍重复投递」的窗口。 */
export const DEFAULT_TAIL_LINES = 200

const DEFAULT_FS = { existsSync, openSync, fstatSync, readSync, closeSync, mkdirSync, appendFileSync }

/**
 * 读一个文件的尾部若干字节，按行切开。
 *
 * 不用 `readFileSync` 是因为它要把整个文件读进内存；一个跑了一年的账本不值得为
 * 「查最后 200 行」付出全量代价。读不满一个字节时返回空数组。
 *
 * @param {string} file 文件路径。
 * @param {{bytes?: number, fs?: object}} [options] `bytes` 上限；`fs` 可注入，便于测试。
 * @returns {string[]} 行数组，不含换行符；首行可能是被截断的残行。
 */
export function readTailLines(file, { bytes = DEFAULT_TAIL_BYTES, fs = DEFAULT_FS } = {}) {
  if (!fs.existsSync(file)) return []
  let fd
  try {
    fd = fs.openSync(file, 'r')
  } catch {
    return []
  }
  try {
    const size = fs.fstatSync(fd).size
    if (size <= 0) return []
    const length = Math.min(size, bytes)
    const buffer = Buffer.allocUnsafe(length)
    fs.readSync(fd, buffer, 0, length, size - length)
    return buffer.toString('utf8').split('\n')
  } finally {
    try { fs.closeSync(fd) } catch { /* 关闭失败不影响已读到的内容 */ }
  }
}

/**
 * 把尾部行解析成记录数组，坏行与空行静默跳过。
 * @param {string[]} lines `readTailLines` 的返回值。
 * @param {{maxLines?: number}} [options] 只取最后 `maxLines` 行。
 * @returns {object[]} 解析成功的记录，按写入顺序。
 */
export function parseTailLines(lines, { maxLines = DEFAULT_TAIL_LINES } = {}) {
  const usable = lines.length > maxLines ? lines.slice(-maxLines) : lines
  const records = []
  for (const line of usable) {
    const body = line.trim()
    if (body === '') continue
    try {
      const record = JSON.parse(body)
      if (record !== null && typeof record === 'object' && !Array.isArray(record)) records.push(record)
    } catch {
      /* 半行或坏行：跳过。崩溃重启读到它是常态，不是错误。 */
    }
  }
  return records
}

/**
 * 动作账本：只做「有没有」「追加一条」「读最近几条」。
 *
 * 方法在闭包上，不挂在 `this` 上——这样解构 `const { append } = ledger` 之后调用仍然成立。
 *
 * @param {object} options
 * @param {string} options.file 账本文件绝对路径。
 * @param {object} [options.fs] 可注入的文件系统（需 `existsSync` / `mkdirSync` / `appendFileSync` 与读侧四个函数）。
 * @param {{bytes?: number, lines?: number}} [options.tail] 尾部读取窗口。
 * @returns {{has: (id: string) => boolean, append: (record: object) => {appended: boolean}, readTail: (n?: number) => object[], path: string}}
 */
export function createLedger({ file, fs = DEFAULT_FS, tail = {} } = {}) {
  if (typeof file !== 'string' || file === '') throw new Error('createLedger 需要一个 file 路径')
  const tailBytes = Number.isFinite(tail.bytes) ? tail.bytes : DEFAULT_TAIL_BYTES
  const tailLines = Number.isFinite(tail.lines) ? tail.lines : DEFAULT_TAIL_LINES
  const dir = dirname(file)

  const read = (maxLines = tailLines) => parseTailLines(readTailLines(file, { bytes: tailBytes, fs }), { maxLines })

  const has = id => {
    const key = typeof id === 'string' ? id.trim() : ''
    if (key === '') return false
    return read().some(record => record.id === key)
  }

  /**
   * 追加一条记录。同 id 已在尾部窗口内则**不写**，返回 `appended:false`。
   *
   * 注意这是「不重复写」而非「不重复执行」：真正的执行去重在调用方，账本只保证
   * 不会为同一次动作留下两行互相矛盾的事实。
   *
   * @param {object} record 记录；必须有非空 `id`。
   * @returns {{appended: boolean}}
   */
  const append = record => {
    const id = typeof record?.id === 'string' ? record.id.trim() : ''
    if (id === '') throw new Error('账本记录必须有非空 id')
    if (has(id)) return { appended: false }
    fs.mkdirSync(dir, { recursive: true })
    /* 单次 write 加结尾换行：并发追加时两个进程各写一整行，不会互相插入。 */
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`)
    return { appended: true }
  }

  /**
   * 读最近 n 条成功解析的记录。
   * @param {number} [n] 条数，默认为尾部窗口。
   * @returns {object[]}
   */
  const readTail = n => {
    const records = read(Number.isFinite(n) ? Math.max(n, tailLines) : tailLines)
    return Number.isFinite(n) ? records.slice(-n) : records
  }

  return { has, append, readTail, path: file }
}
