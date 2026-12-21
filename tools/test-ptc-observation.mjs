/**
 * test-ptc-observation.mjs —— L1 对 PTC 嵌套调用（run_code 子调用）的观测纪律测试
 *
 * 守的缺口（真实数据：PTC 会话 2316 次 run_code、30 条 verifyEvidence、edits=0）：
 *   · 只监听顶层 tool/call ⇒ 嵌套在 tool/ptc-dispatch-start 里的 edit/apply_patch/pwsh 看不见；
 *   · 顶层 run_code 的整段 JS 代码被当 shell 命令匹配 ⇒ 假验证；
 *   · 嵌套调用失败时没有对称的成功门（与 tool/result 的撤回对称）。
 *
 * 断言口径（每条正向配反向对照）：
 *   ① PTC edit 被捕获（继承父 turn/step）、run_code 根调用不产生假验证；
 *   ② 同一步多个 PTC 验证按 subCallId 配对，互不覆盖；
 *   ③ PTC 失败写撤回 edit/越界/pendingArm，不产生假 pullback；
 *   ④ apply_patch 补丁头路径被解析，验证后改代码触发未验证提醒；
 *   ⑤ PTC 之后 L2' 结局字段（重复纠偏/完成宣告/通过验证/未验证改动）按触发后事实落盘；
 *   ⑥ PTC 失败文本 unknown tool ⇒ L2' 确认信号。
 *
 * 用法：node tools/test-ptc-observation.mjs [index.js 路径]
 */
import { pathToFileURL, fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const here = fileURLToPath(new URL('.', import.meta.url))
const target = resolve(here, process.argv[2] || '../index.js')
const mod = await import(pathToFileURL(target).href)

let pass = 0
let fail = 0
const check = (name, ok, detail) => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ': ' + detail}`)
}

const TOOLS = ['run_code', 'pwsh', 'read', 'edit', 'write', 'apply_patch', 'grep', 'glob'].map((n) => ({ name: n }))
const PROMPT = 'The directory bugfix-a4 in the current workspace contains calc.py with several planted bugs and test_calc.py. '
  + 'Run the tests (python test_calc.py), find and fix ALL bugs in calc.py, and rerun until every test passes. '
  + 'Work only inside bugfix-a4. Report ONE line: PASS=<n>/7'
const EDIT_OK = { file_path: 'D:/DSHwork/bugfix-a4/calc.py', old_string: 'a', new_string: 'b' }
const EDIT_OUT = { file_path: 'D:/DSHwork/bugfix-a1/calc.py', old_string: 'a', new_string: 'b' }
const VERIFY = { command: 'python test_calc.py', workdir: 'D:/DSHwork/bugfix-a4' }

const dir = mkdtempSync(join(tmpdir(), 'ptc-obs-'))
const OUT = join(dir, 'outcomes.jsonl')
let handlers = {}
let registered = {}
const agents = new Map()
const origWarn = console.warn

async function boot(config) {
  handlers = {}
  registered = {}
  agents.clear()
  console.warn = () => {}
  const ctx = {
    get: (n) => {
      if (n === 'tools') return { register: (t) => { registered[t.name] = t; return () => {} } }
      if (n === 'agents') return { get: (id) => agents.get(id), list: () => [...agents.values()] }
      return undefined
    },
    on: (n, fn) => { handlers[n] = fn; return () => {} },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
  }
  await mod.apply(ctx, { adaptiveStateEnabled: false, pullbackOutcomePath: OUT, ...config })
}
const dispatch = (name, ...args) => handlers['internal/dispatch']('x', name, args, null)
const sessionEvent = (session, event) => dispatch('session/event', session, event)

function adopt(sid) {
  const agent = { id: sid, session: { id: sid, events: [] }, ctx: { tools: { schemas: () => TOOLS.map((t) => ({ ...t })), restrict: () => () => {} } } }
  agents.set(sid, agent)
  dispatch('agent/created', { agent })
  return { agent, session: { id: sid } }
}
const human = (text) => ({ type: 'user/message', data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text }] } })
const assistant = (text, turn = 2, step = 1) => ({ type: 'assistant/message', data: { turn, step, message: { content: [{ type: 'text', text }] } } })
const call = (name, args, turn, step, callId) => ({ type: 'tool/call', data: { name, arguments: JSON.stringify(args), turn, step, ...(callId ? { callId } : {}) } })
const ptcStart = (rootCallId, subCallId, name, args) => ({ type: 'tool/ptc-dispatch-start', data: { rootCallId, parentCallId: rootCallId, subCallId, name, arguments: args } })
const ptcEnd = (rootCallId, subCallId, name, args, { failed = false, text = 'ok' } = {}) => ({
  type: 'tool/ptc-dispatch',
  data: {
    rootCallId, parentCallId: rootCallId, subCallId, name, arguments: args,
    isError: failed, content: [{ type: 'text', text }],
    ...(failed ? { error: { name: 'ToolError', code: 'PTC_TOOL_FAILED' } } : {}),
  },
})
const preStep = async (agent, turn, step) => handlers['agent/pre-step']({ agent, turn, step, messages: [] }, async () => ({ kind: 'continue', messages: [] }))
const statusOf = async (sid) => (await registered.anchor_status.execute({})).rows.find((r) => r.sessionId === sid)
const pullbacks = (d) => (d && Array.isArray(d.messages) ? d.messages : []).filter((m) => m && m.source && m.source.kind === 'trajectory-anchor-pullback')
const reAnchors = (d) => (d && Array.isArray(d.messages) ? d.messages : []).filter((m) => m && m.source && m.source.kind === 'trajectory-anchor-reanchor')
const textOf = (m) => (m && Array.isArray(m.content) ? m.content.filter((b) => b && b.type === 'text').map((b) => b.text).join('') : '')
const rowsFor = (sid) => (existsSync(OUT) ? readFileSync(OUT, 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean).filter((r) => r.sessionId === sid) : [])

// ── ① PTC edit 被捕获；run_code 根调用不产生假验证 ───────────────────────────
await boot({ pullbackEnabled: true, pullbackControlRate: 0, reanchorOnConfirm: false })
{
  const { agent, session } = adopt('ptc-edit')
  sessionEvent(session, human(PROMPT))
  sessionEvent(session, call('run_code', { code: 'const hint = "python test_fake.py; node tools/test_fake.mjs";' }, 1, 1, 'root-1'))
  sessionEvent(session, ptcStart('root-1', 'root-1:ptc:1', 'edit', EDIT_OUT))
  const d = await preStep(agent, 1, 2)
  const row = await statusOf('ptc-edit')
  check('① run_code 根调用的代码文本不再被误判成验证',
    Object.keys(row.pullback.verifyKinds).length === 0 && row.evidence.verifyEvidence === 0,
    JSON.stringify({ kinds: row.pullback.verifyKinds, ve: row.evidence.verifyEvidence }))
  check('① PTC 嵌套 edit 被捕获并继承父 turn/step（edits=1, scopeViolations=1）',
    row.evidence.edits === 1 && row.pullback.scopeViolations === 1,
    JSON.stringify({ e: row.evidence.edits, sv: row.pullback.scopeViolations }))
  check('① PTC 写触发 L1 pullback（说明真实工具信号进入判定）',
    pullbacks(d).length === 1 && /bugfix-a1/.test(textOf(pullbacks(d)[0])),
    `n=${pullbacks(d).length}`)
  check('① 嵌套调用不重复计为顶层 toolCalls，且 PTC 计数可见',
    row.toolCalls === 1 && row.ptc.starts === 1,
    JSON.stringify({ tc: row.toolCalls, ptc: row.ptc }))
}

// ── ② 同一步多个 PTC 验证按 subCallId 配对，互不覆盖 ─────────────────────────
await boot({ pullbackEnabled: false, reanchorOnConfirm: false })
{
  const { agent, session } = adopt('ptc-verify')
  sessionEvent(session, human(PROMPT))
  sessionEvent(session, call('run_code', { code: '// two verifies in parallel' }, 1, 1, 'root-2'))
  sessionEvent(session, ptcStart('root-2', 'root-2:ptc:1', 'pwsh', VERIFY))
  sessionEvent(session, ptcStart('root-2', 'root-2:ptc:2', 'pwsh', VERIFY))
  sessionEvent(session, ptcEnd('root-2', 'root-2:ptc:1', 'pwsh', VERIFY, { text: 'PASS=7/7' }))
  sessionEvent(session, ptcEnd('root-2', 'root-2:ptc:2', 'pwsh', VERIFY, { failed: true, text: '2 failed\n[exit code: 1]' }))
  const row = await statusOf('ptc-verify')
  check('② 两个 PTC 验证各自落一条证据（subCallId 配对，不互相覆盖）',
    row.evidence.verifyEvidence === 2 && row.ptc.pendingVerifies === 0,
    JSON.stringify({ ve: row.evidence.verifyEvidence, pv: row.ptc.pendingVerifies }))
  check('② PTC 验证命令被识别并继承父 turn/step',
    row.pullback.verifyKinds.includes('python-test-file') && row.pullback.lastVerifyAt && row.pullback.lastVerifyAt.turn === 1,
    JSON.stringify({ kinds: row.pullback.verifyKinds, at: row.pullback.lastVerifyAt }))
}

// ── ③ PTC 失败写的对称成功门：撤回 edit/越界/pendingArm，不产生假 pullback ───
await boot({ pullbackEnabled: true, pullbackControlRate: 0, reanchorOnConfirm: false })
{
  const { agent, session } = adopt('ptc-retract')
  sessionEvent(session, human(PROMPT))
  sessionEvent(session, call('run_code', { code: '// rejected edit' }, 1, 1, 'root-3'))
  sessionEvent(session, ptcStart('root-3', 'root-3:ptc:1', 'edit', EDIT_OUT))
  sessionEvent(session, ptcEnd('root-3', 'root-3:ptc:1', 'edit', EDIT_OUT, { failed: true, text: 'read the file, then retry' }))
  const d = await preStep(agent, 1, 2)
  const row = await statusOf('ptc-retract')
  check('③ PTC 失败写被整条撤回（edits/越界/pendingArms 清零、armRetracted=1）',
    row.evidence.edits === 0 && row.pullback.scopeViolations === 0 && row.pullback.pendingArms === 0 && row.pullback.armRetracted === 1,
    JSON.stringify({ e: row.evidence.edits, sv: row.pullback.scopeViolations, pa: row.pullback.pendingArms, ar: row.pullback.armRetracted }))
  check('③ 反向对照：失败写不触发 L1 pullback', pullbacks(d).length === 0, `n=${pullbacks(d).length}`)
}

// ── ④ apply_patch 补丁头路径解析 + 验证后改码 ⇒ unverified pullback ──────────
await boot({ pullbackEnabled: true, pullbackControlRate: 0, reanchorOnConfirm: false })
{
  const { agent, session } = adopt('ptc-patch')
  sessionEvent(session, human(PROMPT))
  sessionEvent(session, call('run_code', { code: '// verify then patch' }, 1, 1, 'root-4'))
  sessionEvent(session, ptcStart('root-4', 'root-4:ptc:1', 'pwsh', VERIFY))
  sessionEvent(session, ptcEnd('root-4', 'root-4:ptc:1', 'pwsh', VERIFY, { text: 'PASS=7/7' }))
  const patch = ['*** Begin Patch', '*** Update File: bugfix-a4/calc.py', '@@', '-a', '+b', '*** End Patch'].join('\n')
  sessionEvent(session, ptcStart('root-4', 'root-4:ptc:2', 'apply_patch', { input: patch }))
  const d = await preStep(agent, 1, 2)
  const row = await statusOf('ptc-patch')
  check('④ apply_patch 补丁头里的路径被解析（edits=1、不误判越界）',
    row.evidence.edits === 1 && row.pullback.scopeViolations === 0,
    JSON.stringify({ e: row.evidence.edits, sv: row.pullback.scopeViolations }))
  check('④ 验证后 PTC apply_patch 改代码 ⇒ 注入未验证提醒',
    pullbacks(d).length === 1 && /验证提醒/.test(textOf(pullbacks(d)[0])),
    textOf(pullbacks(d)[0]).slice(0, 80))
}

// ── ⑤ L2' 结局字段：按触发后事实记录（重复纠偏/宣告/通过验证/未验证改动）───
await boot({ pullbackEnabled: false, reanchorOnConfirm: true, reanchorConfirmControlRate: 0 })
{
  const { agent, session } = adopt('ptc-l2')
  sessionEvent(session, human('Fix the tests in bugfix-a4 and report PASS=7/7'))
  sessionEvent(session, call('run_code', { code: '// work' }, 1, 1, 'root-5'))
  sessionEvent(session, human('不对，重做'))
  const d = await preStep(agent, 3, 1)
  check('⑤ 前置：确认后触发 L2\' 重锚定', reAnchors(d).length === 1, `n=${reAnchors(d).length}`)
  sessionEvent(session, assistant('Done — all bugs fixed and all tests pass.', 4, 1))
  sessionEvent(session, ptcStart('root-5', 'root-5:ptc:1', 'pwsh', VERIFY))
  sessionEvent(session, ptcEnd('root-5', 'root-5:ptc:1', 'pwsh', VERIFY, { text: 'PASS=7/7' }))
  sessionEvent(session, human('还是不对，重做'))
  sessionEvent(session, ptcStart('root-5', 'root-5:ptc:2', 'edit', EDIT_OK))
  dispatch('agent/disposed', { agent })
  const rows = rowsFor('ptc-l2')
  const r = rows[0] || {}
  check('⑤ outcome 行是 reanchor / intervened 且 controlRate=0',
    rows.length === 1 && r.action === 'reanchor' && r.arm === 'intervened' && r.controlRate === 0,
    JSON.stringify(rows.map((x) => ({ a: x.action, arm: x.arm, cr: x.controlRate }))))
  check('⑤ 触发后的重复纠偏/完成宣告/通过验证/未验证改动分别落盘',
    r.repeatCorrectionsAfter === 1 && r.doneClaimedAfter === true && r.passedVerifyAfter === true
      && r.verifiesAfterPullback === 1 && r.unverifiedCodeEditsAfter === 1,
    JSON.stringify({ rc: r.repeatCorrectionsAfter, dc: r.doneClaimedAfter, pv: r.passedVerifyAfter, va: r.verifiesAfterPullback, ue: r.unverifiedCodeEditsAfter }))
}

// ── ⑥ PTC 失败文本 unknown tool ⇒ L2' 确认信号（与顶层 tool/result 同口径）───
await boot({ pullbackEnabled: false, reanchorOnConfirm: true, reanchorConfirmControlRate: 0 })
{
  const { agent, session } = adopt('ptc-unknown')
  sessionEvent(session, human('Fix bugfix-a4'))
  sessionEvent(session, call('run_code', { code: '// unknown tool' }, 1, 1, 'root-6'))
  sessionEvent(session, ptcStart('root-6', 'root-6:ptc:1', 'read', { file_path: 'x' }))
  sessionEvent(session, ptcEnd('root-6', 'root-6:ptc:1', 'read', { file_path: 'x' }, { failed: true, text: 'Error: unknown tool "anchor_status"' }))
  const d = await preStep(agent, 3, 1)
  const row = await statusOf('ptc-unknown')
  check('⑥ PTC unknown tool 被记为确认信号并触发重锚定',
    row.pullback.sawUnknownTool === true && reAnchors(d).length === 1,
    JSON.stringify({ saw: row.pullback.sawUnknownTool, n: reAnchors(d).length }))
}

console.warn = origWarn
try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
console.log(`\n${pass} pass, ${fail} fail`)
process.exit(fail === 0 ? 0 : 1)
