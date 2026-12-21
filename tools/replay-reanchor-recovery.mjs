/**
 * replay-reanchor-recovery.mjs —— 用已落盘的审计日志 + 会话事件流回放 L2' 的
 * “按确认原因恢复”结局指标，产出可交给 analyze-pullback-outcomes.mjs 的 v2 行。
 *
 * 为什么需要它：旧 outcome 行（修复前版本写入）缺 L2' 新结局字段，而会话日志里
 * 已经保留了完整的 tool/call、tool/ptc-dispatch-*、user/message、assistant/message 事件。
 * 本脚本只读原始日志，不改旧 outcomes / 审计文件；产物带 retrospective=true 标记。
 *
 * 用法：
 *   node tools/replay-reanchor-recovery.mjs \
 *     --logs <audit dir> --sessions <sessions root> --out <out prefix> [--live sid,sid]
 */
import { readFileSync, readdirSync, existsSync, writeFileSync, createReadStream } from 'node:fs'
import { join, resolve } from 'node:path'
import { createZstdDecompress } from 'node:zlib'
import {
  verifyCommandKind, pathsFromCallStrict, isWriteTool, isReadTool,
  isIgnorablePath, changeInvalidatesVerification, claimsFromFinalMessage,
} from './task-anchor-core.mjs'
import { CORRECTION_CUES } from './drift-label-core.mjs'

const args = process.argv.slice(2)
const val = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt)
const logsDir = resolve(val('--logs', ''))
const sessionsDir = resolve(val('--sessions', ''))
const outPrefix = resolve(val('--out', './reanchor-retrospective'))
const liveSet = new Set(String(val('--live', '')).split(',').map((s) => s.trim()).filter(Boolean))
if (!existsSync(logsDir) || !existsSync(sessionsDir)) {
  console.error('用法：node tools/replay-reanchor-recovery.mjs --logs <audit dir> --sessions <sessions root> --out <prefix> [--live sid,sid]')
  process.exit(1)
}

const FAILURE_MARKERS = [
  /\[exit code:\s*[1-9]\d*\]/,
  /\[sandbox: file access denied/,
  /Traceback \(most recent call last\)/,
  /AssertionError/,
  /\bFAILED\b/,
  /Command failed/,
  /\bfailed\s*[:=]\s*[1-9]\d*/,
  /\berrors?\s*[:=]\s*[1-9]\d*/,
  /^FAIL:/m,
]
const RELEVANT = new Set(['tool/call', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch', 'tool/result', 'user/message', 'assistant/message'])

function textOfBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const out = []
  for (const b of blocks) if (b && b.type === 'text' && typeof b.text === 'string') out.push(b.text)
  return out.join('\n')
}
function toolResultText(d) {
  const blocks = d && d.message && d.message.content
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const b of blocks) if (b && b.type === 'tool-result' && Array.isArray(b.content)) parts.push(textOfBlocks(b.content))
  return parts.join('\n')
}
function failedToolResult(d) {
  if (!d) return false
  if (d.error) return true
  const blocks = (d.message && Array.isArray(d.message.content)) ? d.message.content : (Array.isArray(d.content) ? d.content : [])
  for (const b of blocks) if (b && b.isError === true) return true
  return false
}
function failedPtc(d) { return Boolean(d && (d.isError === true || d.error)) }

// ① 从审计日志收集触发点与挂载边界（只读）
const triggersBySession = new Map()
const boundariesBySession = new Map() // sid -> 升序的 adopted/closed 时间（0 → 新挂载，windowEnd 边界）
for (const f of readdirSync(logsDir)) {
  if (!/^anchor-.*\.jsonl(\.\d+)?$/.test(f)) continue
  const m = f.match(/^anchor-(.+?)\.jsonl/)
  if (!m) continue
  const sid = m[1]
  let txt = ''
  try { txt = readFileSync(join(logsDir, f), 'utf8') } catch { continue }
  for (const line of txt.split('\n')) {
    if (!line.trim()) continue
    if (!line.includes('"kind":"reanchor') && !line.includes('"kind":"adopted"') && !line.includes('"kind":"closed"')) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (e && (e.kind === 'adopted' || e.kind === 'closed') && Number.isFinite(e.t)) {
      if (!boundariesBySession.has(sid)) boundariesBySession.set(sid, [])
      boundariesBySession.get(sid).push(Number(e.t))
      continue
    }
    if (!e || (e.kind !== 'reanchor' && e.kind !== 'reanchor-control')) continue
    const arm = e.kind === 'reanchor-control' ? 'control' : 'intervened'
    const rawReason = arm === 'control'
      ? String(e.reason || '').replace(/^confirm-/, '')
      : (typeof e.confirm === 'string' ? e.confirm : String(e.reason || '').replace(/^confirm-/, ''))
    const confirmType = rawReason || 'unspecified'
    const key = `${sid}|${arm}|${e.t}|${e.n}`
    if (!triggersBySession.has(sid)) triggersBySession.set(sid, new Map())
    const mp = triggersBySession.get(sid)
    if (!mp.has(key)) {
      mp.set(key, {
        sid, arm, t: Number(e.t) || 0, turn: e.turn ?? null, step: e.step ?? null,
        confirmType, recordedControlRate: Number.isFinite(e.rate) ? e.rate : null,
      })
    }
  }
}

// ② 定位每个会话的 v4（或旧版）事件日志
const workspaceDirs = readdirSync(sessionsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(sessionsDir, e.name))
function findSessionLog(sid) {
  for (const ws of workspaceDirs) {
    for (const n of ['session.v4.jsonl.zstd', 'session.jsonl.zstd']) {
      const p = join(ws, sid, n)
      if (existsSync(p)) return p
    }
  }
  return null
}

const rows = []
const missingLogs = []
const decodeErrors = []

for (const [sid, trigMap] of triggersBySession) {
  const triggers = [...trigMap.values()].sort((a, b) => a.t - b.t)
  const boundaries = (boundariesBySession.get(sid) || []).sort((a, b) => a - b)
  triggers.forEach((t, i) => {
    t.triggerIndex = i + 1
    t.triggersInSession = triggers.length
    // 一个挂载最多一次确认重锚定：窗口在下一个 adopted/closed 边界结束；没有边界 = 仍在当前挂载中。
    const nextBoundary = boundaries.find((b) => b > t.t)
    t.windowEnd = nextBoundary === undefined ? null : nextBoundary
    t.state = { verifiesAfter: 0, repeatCorrections: 0, repeatUnknown: 0, doneClaimed: false, verifyResults: 0, lastVerifyFailed: null, unverifiedCodeEditsAfter: 0, finalized: false }
  })
  const sp = findSessionLog(sid)
  if (!sp) { missingLogs.push(sid); continue }
  const callLocations = new Map()
  const pendingVerifies = new Map()
  let codeEdits = []
  let seenHuman = false
  let truncated = false
  const active = (evTime) => triggers.filter((t) => evTime > t.t && (t.windowEnd === null || evTime <= t.windowEnd))
  const finalizeBefore = (evTime) => {
    for (const t of triggers) {
      if (t.state.finalized || t.windowEnd === null || evTime <= t.windowEnd) continue
      t.state.unverifiedCodeEditsAfter = codeEdits.filter((e) => e.time > t.t).length
      t.state.finalized = true
    }
  }
  const remember = (id, info) => {
    if (typeof id !== 'string' || !id) return
    callLocations.set(id, info)
    if (callLocations.size > 500) callLocations.delete(callLocations.keys().next().value)
  }
  const resolveLoc = (d) => {
    for (const k of [d.subCallId, d.parentCallId, d.rootCallId]) {
      if (typeof k === 'string' && callLocations.has(k)) return callLocations.get(k)
    }
    return { turn: null, step: null }
  }
  const removeEdits = (callId) => { if (callId) codeEdits = codeEdits.filter((e) => e.callId !== callId) }
  const processSignal = (name, rawArgs, callId, evTime, turn, step) => {
    if (typeof name !== 'string' || name === 'run_code') return
    const argsStr = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? '')
    const cmdDecoded = (() => {
      if (rawArgs && typeof rawArgs === 'object' && typeof rawArgs.command === 'string') return rawArgs.command
      if (typeof rawArgs === 'string') {
        const s = rawArgs.trim()
        if (s.startsWith('{')) { try { const o = JSON.parse(s); if (o && typeof o.command === 'string') return o.command } catch { /* fallthrough */ } }
        else return rawArgs
      }
      const m = argsStr.match(/"command"\s*:\s*"([^"]*)"/)
      return m ? m[1] : ''
    })()
    const texts = [cmdDecoded, argsStr].filter((x) => typeof x === 'string' && x.length > 0)
    const canRun = !isWriteTool(name) && !isReadTool(name)
    let kind = null
    for (const c of texts) { const k = verifyCommandKind(c); if (k) { kind = k; break } }
    if (canRun && kind) {
      const key = (typeof callId === 'string' && callId) ? callId : `${turn}#${step}`
      pendingVerifies.set(key, { startTime: evTime, turn, step, cmd: String(cmdDecoded || argsStr).slice(0, 300), kind })
      codeEdits = []
      for (const t of active(evTime)) t.state.verifiesAfter += 1
      return
    }
    if (!isWriteTool(name)) return
    for (const p of pathsFromCallStrict(name, rawArgs)) {
      if (isIgnorablePath(p)) continue
      if (!changeInvalidatesVerification(p)) continue
      codeEdits.push({ callId: callId || null, time: evTime, path: p })
    }
  }
  const settleVerify = (key, fallbackKey, evTime, text, structuredFailed) => {
    let used = (key && pendingVerifies.has(key)) ? key : ((fallbackKey && pendingVerifies.has(fallbackKey)) ? fallbackKey : null)
    if (!used) return
    pendingVerifies.delete(used)
    const failed = structuredFailed === true || FAILURE_MARKERS.some((re) => re.test(text || ''))
    for (const t of active(evTime)) { t.state.verifyResults += 1; t.state.lastVerifyFailed = failed }
  }
  try {
    const dec = createZstdDecompress()
    createReadStream(sp).pipe(dec)
    let buf = Buffer.alloc(0)
    const handleLine = (lineBuf) => {
      if (lineBuf.length === 0) return
      const head = lineBuf.subarray(0, 256).toString('latin1')
      const tm = head.match(/"type":"([^"]+)"/)
      if (!tm || !RELEVANT.has(tm[1])) return
      let ev
      try { ev = JSON.parse(lineBuf.toString('utf8')) } catch { return }
      const evTime = typeof ev.time === 'number' ? ev.time : 0
      finalizeBefore(evTime)
      const d = ev.data || {}
      if (ev.type === 'tool/call') {
        remember(d.callId, { name: d.name, turn: d.turn ?? null, step: d.step ?? null })
        processSignal(d.name, d.arguments, d.callId, evTime, d.turn ?? null, d.step ?? null)
      } else if (ev.type === 'tool/ptc-dispatch-start') {
        const loc = resolveLoc(d)
        remember(d.subCallId, { name: d.name, turn: loc.turn ?? null, step: loc.step ?? null })
        processSignal(d.name, d.arguments, d.subCallId, evTime, loc.turn ?? null, loc.step ?? null)
      } else if (ev.type === 'tool/ptc-dispatch') {
        const loc = resolveLoc(d)
        const text = textOfBlocks(d.content)
        const failed = failedPtc(d)
        if (failed) removeEdits(d.subCallId)
        if (failed && /\bunknown tool\b|not a known tool/i.test(text)) for (const t of active(evTime)) t.state.repeatUnknown += 1
        settleVerify(d.subCallId, `${loc.turn}#${loc.step}`, evTime, text, failed)
        if (d.subCallId) callLocations.delete(d.subCallId)
      } else if (ev.type === 'tool/result') {
        const callId = (d.message && d.message.source && d.message.source.callId) || d.callId || null
        const text = toolResultText(d)
        const failed = failedToolResult(d)
        if (failed) removeEdits(callId)
        if (failed && /\bunknown tool\b|not a known tool/i.test(text)) for (const t of active(evTime)) t.state.repeatUnknown += 1
        settleVerify(callId, `${d.turn}#${d.step}`, evTime, text, failed)
      } else if (ev.type === 'user/message') {
        if (!d.source || d.source.kind !== 'user') return
        const text = textOfBlocks(d.content)
        if (!seenHuman) { seenHuman = true; return }
        if (text && CORRECTION_CUES.some((re) => re.test(text))) for (const t of active(evTime)) t.state.repeatCorrections += 1
      } else if (ev.type === 'assistant/message') {
        const text = textOfBlocks(d.message && d.message.content)
        if (!text) return
        const c = claimsFromFinalMessage(text)
        if (c && (c.claimedDone === true || c.claimedPass !== null)) for (const t of active(evTime)) t.state.doneClaimed = true
      }
    }
    try {
      for await (const chunk of dec) {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
        let start = 0
        for (let i = 0; i < buf.length; i++) {
          if (buf[i] === 10) { handleLine(buf.subarray(start, i)); start = i + 1 }
        }
        if (start > 0) buf = buf.subarray(start)
        if (buf.length > 32 * 1024 * 1024) buf = Buffer.alloc(0)
      }
    } catch (e) {
      truncated = true
      decodeErrors.push({ sid, error: String((e && e.message) || e) })
    }
    if (buf.length) handleLine(buf)
  } catch (e) {
    truncated = true
    decodeErrors.push({ sid, error: String((e && e.message) || e) })
  }
  for (const t of triggers) {
    const s = t.state
    if (!s.finalized) {
      s.unverifiedCodeEditsAfter = codeEdits.filter((e) => e.time > t.t).length
      s.finalized = true
    }
    const unverifiedCodeEditsAfter = s.unverifiedCodeEditsAfter
    rows.push({
      schemaVersion: 2,
      at: Date.now(),
      sessionId: sid,
      arm: t.arm,
      intervened: t.arm === 'intervened',
      triggerIndex: t.triggerIndex,
      triggersInSession: t.triggersInSession,
      triggerTurn: t.turn,
      triggerStep: t.step,
      action: 'reanchor',
      reason: `confirm-${t.confirmType}`,
      controlRate: 0.2,
      recordedControlRate: t.recordedControlRate,
      pullbacks: 0,
      controls: t.arm === 'control' ? 1 : 0,
      verifiesAfterPullback: s.verifiesAfter,
      scopeViolationsAfter: null,
      claimedUnverifiedAfter: unverifiedCodeEditsAfter > 0,
      repeatCorrectionsAfter: s.repeatCorrections,
      repeatUnknownToolsAfter: s.repeatUnknown,
      passedVerifyAfter: s.verifyResults > 0 && s.lastVerifyFailed === false,
      doneClaimedAfter: s.doneClaimed,
      unverifiedCodeEditsAfter,
      retrospective: true,
      source: 'audit+session-replay',
      triggerAt: t.t,
      windowEnd: t.windowEnd,
      // 没有挂载边界：当前仍在运行的会话算未关窗口；历史会话按日志末尾结算。
      windowOpen: t.windowEnd === null && liveSet.has(sid),
      boundaryMissing: t.windowEnd === null && !liveSet.has(sid),
      live: liveSet.has(sid),
      truncated,
    })
  }
}

const byArm = rows.reduce((a, r) => { a[r.arm] = (a[r.arm] || 0) + 1; return a }, {})
const byConfirm = rows.reduce((a, r) => { a[r.reason] = (a[r.reason] || 0) + 1; return a }, {})
const completeRows = rows.filter((r) => !r.windowOpen)
const openRows = rows.filter((r) => r.windowOpen)
const summary = {
  generatedAtUtc: new Date().toISOString(),
  kind: 'reanchor-retrospective-replay',
  logsDir, sessionsDir,
  triggers: rows.length,
  sessions: new Set(rows.map((r) => r.sessionId)).size,
  byArm,
  byConfirmType: byConfirm,
  completeWindows: completeRows.length,
  openWindows: openRows.length,
  liveRows: rows.filter((r) => r.live).length,
  missingSessionLogs: missingLogs,
  decodeErrors,
  note: '由审计日志中的 reanchor/reanchor-control 触发点 + 会话事件流回放 L2\' 结局；窗口终点取同一会话下一次 adopted/closed（挂载边界），无边界 = 当前挂载尚未关闭。scopeViolationsAfter 未回放（L2\' 口径不使用）。controlRate 记录为旧实验实际随机率 0.2（旧 outcome 行曾误记为 0.5）。',
}
writeFileSync(`${outPrefix}.json`, JSON.stringify(summary, null, 2), 'utf8')
writeFileSync(`${outPrefix}.rows.jsonl`, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
writeFileSync(`${outPrefix}.complete-rows.jsonl`, completeRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
writeFileSync(`${outPrefix}.open-rows.jsonl`, openRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
console.log(`触发点 ${rows.length} / 会话 ${summary.sessions}；按臂 ${JSON.stringify(byArm)}；完整窗口 ${completeRows.length}，未关窗口 ${openRows.length}`)
console.log(`缺失会话日志 ${missingLogs.length}；解码错误 ${decodeErrors.length}`)
console.log(`产物：${outPrefix}.json / .rows.jsonl / .complete-rows.jsonl / .open-rows.jsonl`)
