import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serveEngine } from '../src/index.ts'
import { Store } from '../src/store.ts'
import { LegionStore } from '../src/legion-store.ts'
import { createPlanGuard } from '../src/plan-guard.ts'
import { FACT_DESCRIPTION_MAX_CHARS, currentTargets, graphTools, launchContext, livePlan, plannerContext } from '../src/runner.ts'
import { readRunTrace } from '../src/run-trace.ts'
import { TRACE_INDEX_TEXT_LIMIT, boundNonExecResult } from '../src/result-summary.ts'
import { CREDS_FILENAME, formatCredentialsFileContent, harvestWorkspaceHits, normalizeCredentialInput, resolveCredentialScope, writeCredentialsFile } from '../src/reusable-state.ts'
import { legionMission } from '../src/legion-missions.ts'
import { STUCK_TASK_TOKEN_THRESHOLD, Scheduler } from '../src/scheduler.ts'
import { finishBenchmarkTask, registerBenchmarkPlatform, submitBenchmarkFlag } from '../src/benchmark.ts'
import { domainTools } from '../../redx-dsh/src/tool-domains.ts'
import type { EngineConfig, Fact, Step, Worker } from '../src/types.ts'

const { executionEvidenceReadGuard, plannerConcludeReadGuard } = await import(new URL('../compat/cordis.mjs', import.meta.url).href)

const worker: Worker = { name: 'sol', roles: ['commander', 'general', 'soldier', 'main', 'planner', 'worker'], backend: 'mock', provider: 'mock', model: 'mock', enabled: true, maxRunning: 6, priority: 0 }

test('P0: plannerConcludeReadGuard blocks read tools during concludeOnly and readRunTrace stays compact', () => {
  let conclude = false
  const guard = plannerConcludeReadGuard(() => conclude)
  assert.equal(guard({ name: 'legion_inspect' }), undefined)
  assert.equal(guard({ name: 'read' }), undefined)
  conclude = true
  for (const blocked of ['read', 'fgs_query', 'evidence_query', 'legion_inspect', 'legion_read_run', 'read_graph', 'legion_experience', 'legion_experience_search']) {
    assert.match(String(guard({ name: blocked })), /收尾窗口/)
  }
  for (const allowed of ['legion_plan', 'legion_todo', 'legion_state', 'legion_messages']) {
    assert.equal(guard({ name: allowed }), undefined)
  }

  const store = new Store(':memory:')
  try {
    const p = store.createProject({ title: 'trace-slim', origin: 'local', goal: 'verify' }).project
    const step = store.addStep(p.id, { description: 'work', sourceIds: ['origin'] })
    const run = store.claim(p.id, 'execute', worker, step.id)
    store.audit({ id: run.id, project_id: p.id }, Array.from({ length: 20 }, (_, i) => ({
      kind: 'tool.completed',
      call_id: `c-${i}`,
      content: `step output #${i} ` + 'x'.repeat(350),
    })))
    const trace = readRunTrace(store, p.id, run.id, {}, run.graphId!)
    assert.equal(trace.events!.length, 15, 'default trace page limit tightened to 15')
    assert.equal('timestamp' in trace.events![0], false)
    assert.ok((trace.events![0].summary?.length ?? 0) <= 301)

    const bigText = JSON.stringify(trace)
    const bounded = boundNonExecResult('legion_read_run', { runId: run.id }, {
      content: [{ type: 'text', text: bigText.repeat(3) }],
      details: trace,
    })
    assert.ok(bounded.content[0].text!.length <= TRACE_INDEX_TEXT_LIMIT)
  } finally {
    store.close()
  }
})

test('P1/P2: submit_fact enforces the description-length cap and returns compact content while keeping details', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-fact-cap-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new Store(':memory:')
  t.after(() => store.close())

  const p = store.createProject({ mode: 'benchmark', title: 'bm', origin: 'local', goal: 'verify' }).project
  const g = store.createGraph(p.id, { taskKey: 't1', title: 't1', origin: 'target', goal: 'solve t1' })
  const scoped = store.forGraph(p.id, g.id)
  const step = scoped.addStep(p.id, { role: 'soldier', taskKey: 't1', description: 'probe', sourceIds: [g.originId] })
  const run = store.claim(p.id, 'execute', worker, step.id)
  run.workspaceRoot = path.join(root, p.id)
  mkdirSync(run.workspaceRoot, { recursive: true })
  store.saveRun(run)
  writeFileSync(path.join(run.workspaceRoot, 'proof.txt'), 'proof body')

  const config = { workspaceRoot: root, maxSteps: 2 } as EngineConfig
  const tools = graphTools({ store: scoped, run, worker, config, signal: new AbortController().signal }, () => {})
  const submit = tools.find(tool => tool.name === 'submit_fact')!
  const sync = tools.find(tool => tool.name === 'sync_step')!

  await assert.rejects(
    submit.execute('over', { title: 'Too long', description: 'A'.repeat(FACT_DESCRIPTION_MAX_CHARS + 1), evidence: [{ path: 'proof.txt' }] }),
    new RegExp(String(FACT_DESCRIPTION_MAX_CHARS)),
  )

  const ok = await submit.execute('ok', { title: 'Concise hit', description: 'Admin panel verified on :8080', evidence: [{ path: 'proof.txt' }] })
  const modelText = JSON.parse((ok.content[0] as { text: string }).text)
  assert.equal(modelText.title, 'Concise hit')
  assert.equal(modelText.evidenceCount, 1)
  assert.equal(modelText.description, undefined, 'model content must not echo full description')
  assert.ok((ok.details as Fact).evidence[0].artifactId, 'details retains full Fact with artifactId')

  const synced = await sync.execute('sync', {})
  const syncModel = JSON.parse((synced.content[0] as { text: string }).text)
  assert.equal(syncModel.step.projectId, undefined, 'sync_step model content strips storage UUIDs')
  assert.equal((synced.details as { step: Step }).step.id, step.id)

  // Board positive/negative partition must NOT misclassify "无鉴权"/"无验证码" as negative facts
  for (let i = 0; i < 10; i++) {
    scoped.addFact(p.id, `否定尝试 ${i}`, { title: `无法登录 0命中 #${i}`, runId: run.id, evidence: [{ path: 'proof.txt', description: 'proof' }] })
  }
  scoped.addFact(p.id, 'OA 登录无验证码', { title: '无验证码 OA 登录口 /login.php', runId: run.id, evidence: [{ path: 'proof.txt', description: 'proof' }] })
  scoped.addFact(p.id, '接口无鉴权泄露配置', { title: '无鉴权 /api/config 泄露凭据', runId: run.id, evidence: [{ path: 'proof.txt', description: 'proof' }] })
  const board = new LegionStore(store, p.id).boardSummary('t1', true)
  const titles = board.details![0].facts.map((f: { title: string }) => f.title)
  assert.ok(titles.slice(0, 3).includes('无验证码 OA 登录口 /login.php'), '无验证码 must stay in positive bucket')
  assert.ok(titles.slice(0, 3).includes('无鉴权 /api/config 泄露凭据'), '无鉴权 must stay in positive bucket')
})

test('P3/S5: plaintext credential store, REDX_CREDENTIAL_SCOPE, and sibling hit harvest (attack-chain tools removed)', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-reusable-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new Store(':memory:')
  t.after(() => store.close())

  assert.equal(resolveCredentialScope('benchmark', undefined), 'project', 'benchmark defaults to project scope so re-test Projects do not inherit a prior run verified answers')
  assert.equal(resolveCredentialScope('standard', undefined), 'global')
  assert.equal(resolveCredentialScope('benchmark', 'task'), 'task')
  assert.equal(resolveCredentialScope('benchmark', 'global'), 'global')

  const p = store.createProject({ mode: 'benchmark', title: 'bm', origin: 'local', goal: 'verify' }).project
  const g1 = store.createGraph(p.id, { taskKey: 'b-01', title: 'b-01', origin: 't1', goal: 'solve b-01' })
  const g2 = store.createGraph(p.id, { taskKey: 'b-02', title: 'b-02', origin: 't2', goal: 'solve b-02' })
  const s1 = store.forGraph(p.id, g1.id)
  const step1 = s1.addStep(p.id, { role: 'soldier', taskKey: 'b-01', description: 'attack', sourceIds: [g1.originId] })
  const run1 = store.claim(p.id, 'execute', worker, step1.id)
  const taskDir = path.join(root, p.id, 'agents', 'b-01')
  const prevRunDir = path.join(taskDir, 'run-prev')
  run1.workspaceRoot = path.join(taskDir, run1.id)
  mkdirSync(prevRunDir, { recursive: true })
  mkdirSync(run1.workspaceRoot, { recursive: true })
  store.saveRun(run1)

  writeFileSync(path.join(prevRunDir, 'ssh_par.log'), [
    '001/385 root:123456 failed',
    '309/385 admin:DemoPass@2023 OK',
    'login failed 401',
  ].join('\n'))

  const config = { workspaceRoot: root, maxSteps: 2 } as EngineConfig
  const tools = graphTools({ store: s1, run: run1, worker, config, signal: new AbortController().signal }, () => {})
  const recordCred = tools.find(tool => tool.name === 'record_credential')!
  const listCreds = tools.find(tool => tool.name === 'list_credentials')!
  assert.equal(tools.find(tool => tool.name === 'update_attack_chain'), undefined)
  assert.equal(tools.find(tool => tool.name === 'read_attack_chain'), undefined)

  // list_credentials must not expose scope override; fgs_publish items must not merge into anyOf; no chain actions exist
  assert.equal((listCreds.parameters as any).properties?.scope, undefined)
  const domained = domainTools(tools)
  const publishDomain = domained.find(tool => tool.name === 'fgs_publish')!
  const queryDomain = domained.find(tool => tool.name === 'fgs_query')!
  assert.equal((publishDomain.parameters as any).properties?.items?.anyOf, undefined)
  assert.equal((publishDomain.parameters as any).properties?.action?.enum?.includes('chain'), false)
  assert.equal((queryDomain.parameters as any).properties?.action?.enum?.includes('chain'), false)

  // Rejects transient JWTs and flags
  await assert.rejects(recordCred.execute('jwt', { credentials: [{ user: 'a', secret: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghijklmno' }] }), /JWT/)
  await assert.rejects(recordCred.execute('flag', { credentials: [{ user: 'a', secret: 'flag{test_flag_value}' }] }), /Flag/)

  await recordCred.execute('c1', { credentials: [{ user: 'admin', secret: 'DemoPass@2023', source: 'ssh_par.log', verifiedOn: ['172.18.0.3:22'] }] })

  // Materialized .redx-creds.txt exists with plaintext user:secret
  assert.equal(readFileSync(path.join(run1.workspaceRoot, CREDS_FILENAME), 'utf8').trim(), 'admin:DemoPass@2023')

  // Benchmark default (project scope) reuses a credential across the tasks of one run but isolates other Projects; explicit task/global scopes still work
  assert.equal(store.listCredentials(p.id, { graphId: g2.id, taskKey: 'b-02', scope: 'task' }).length, 0)
  assert.equal(store.listCredentials(p.id, { scope: 'task' }).length, 0)
  assert.equal(store.listCredentials(p.id, { graphId: g2.id, taskKey: 'b-02', scope: 'project' }).length, 1)
  assert.equal(store.listCredentials(p.id, { graphId: g2.id, taskKey: 'b-02' }).length, 1, 'benchmark default (project) still reuses within the same run across tasks')

  // Fix ①: a fresh Benchmark re-test Project must NOT inherit this run verified answers under the default scope (the clean-retest footgun)
  const pRetest = store.createProject({ mode: 'benchmark', title: 'bm-retest', origin: 'local', goal: 'verify' }).project
  const gRetest = store.createGraph(pRetest.id, { taskKey: 'b-02', title: 'b-02', origin: 't', goal: 'solve b-02' })
  assert.equal(store.listCredentials(pRetest.id, { graphId: gRetest.id, taskKey: 'b-02' }).length, 0, 'benchmark default must isolate another Project')
  assert.equal(store.listCredentials(pRetest.id, { graphId: gRetest.id, taskKey: 'b-02', scope: 'global' }).length, 1, 'explicit global can still opt back into cross-Project reuse')

  // Cross-project sharing & per-scope triedTargets isolation (10.10.0.2 failure in p1 must NOT leak into p2)
  store.upsertCredentials(p.id, [{ user: 'admin', secret: 'DemoPass@2023', triedTargets: ['10.10.0.2:22'] }], { graphId: g1.id, taskKey: 'b-01' })
  const pOther = store.createProject({ mode: 'standard', title: 'other', origin: 'local', goal: 'verify' }).project
  const gOther = store.projectGraphs(pOther.id)[0]
  const otherCreds = store.listCredentials(pOther.id, { graphId: gOther.id })
  assert.equal(otherCreds.length, 1)
  assert.equal(otherCreds[0].secret, 'DemoPass@2023')
  assert.deepEqual(otherCreds[0].triedTargets, [], 'triedTargets must stay scoped to its originating task')
  assert.deepEqual(store.listCredentials(p.id, { graphId: g1.id, taskKey: 'b-01' })[0].triedTargets, ['10.10.0.2:22'])

  // Launch context auto-injects credentials, credsFile, and sibling delayed HITs without attackChain
  const ctx = launchContext(store, run1.id) as Record<string, any>
  assert.equal(ctx.attackChain, undefined)
  assert.equal(ctx.environmentReset, undefined, 'normal task without oldTargets gets no environmentReset notice')
  assert.equal(ctx.credentials[0].secret, 'DemoPass@2023')
  assert.equal(ctx.credsFile, CREDS_FILENAME)
  assert.ok(ctx.recentBackgroundHits.some((line: string) => line.includes('admin:DemoPass@2023 OK')))

  // Only key credentials (when no non-key password exists in pool) must NOT advertise credsFile
  const keyOnlyStore = new Store(':memory:')
  try {
    const pk = keyOnlyStore.createProject({ mode: 'benchmark', title: 'key-only', origin: 'local', goal: 'verify' }).project
    const gk = keyOnlyStore.createGraph(pk.id, { taskKey: 'k-01', title: 'k-01', origin: 't', goal: 'solve' })
    const sk = keyOnlyStore.forGraph(pk.id, gk.id)
    const stepk = sk.addStep(pk.id, { role: 'soldier', taskKey: 'k-01', description: 'ssh', sourceIds: [gk.originId] })
    const runk = keyOnlyStore.claim(pk.id, 'execute', worker, stepk.id)
    runk.workspaceRoot = path.join(root, pk.id, 'agents', 'k-01', runk.id)
    mkdirSync(runk.workspaceRoot, { recursive: true })
    keyOnlyStore.saveRun(runk)
    keyOnlyStore.upsertCredentials(pk.id, [{ user: 'root', secret: '-----BEGIN KEY-----abc', kind: 'key' }], { graphId: gk.id, taskKey: 'k-01' })
    const ctxKeyOnly = launchContext(keyOnlyStore, runk.id) as Record<string, any>
    assert.equal(ctxKeyOnly.credentials.length, 1)
    assert.equal(ctxKeyOnly.credsFile, undefined)
  } finally {
    keyOnlyStore.close()
  }

  // NativePlanGuard allows credential tools across planVersion bumps
  const liveStep1 = s1.node<Step>(p.id, step1.id, 'step')
  liveStep1.planVersion = 2
  s1.saveNode(liveStep1)
  const planGuard = createPlanGuard(s1, run1.id)
  assert.match(String(planGuard.check({ name: 'bash', rootCallId: 'old-tree' })), /Plan changed/)
  for (const name of ['list_credentials', 'record_credential']) {
    assert.equal(planGuard.check({ name, rootCallId: 'old-tree' }), undefined, `NativePlanGuard must allow ${name}`)
  }

  // Sibling harvest: old dir with >6 newer sibling dirs, >512 KB log tail HIT, tsec{...} match, HTTP 200 OK & status: ok filtered out
  const oldRunDir = path.join(taskDir, 'run-old-orphan')
  mkdirSync(oldRunDir, { recursive: true })
  const bigLog = '001/999 user:bad failed\n'.repeat(25_000) + 'HTTP/1.1 200 OK\nstatus: ok\n777/999 ops:LatePass#9 OK\ntsec{tail_flag_found}\n'
  assert.ok(bigLog.length > 512 * 1024)
  const bigLogPath = path.join(oldRunDir, 'late.log')
  writeFileSync(bigLogPath, bigLog)
  const oldDirTime = new Date(Date.now() - 3 * 60 * 60 * 1000)
  utimesSync(oldRunDir, oldDirTime, oldDirTime)
  for (let i = 0; i < 8; i++) {
    const newer = path.join(taskDir, `run-new-${i}`)
    mkdirSync(newer, { recursive: true })
    writeFileSync(path.join(newer, 'noise.log'), 'HTTP/1.1 200 OK\nGET /index HTTP/1.1\nstatus: ok\n')
  }

  const hits = harvestWorkspaceHits(run1.workspaceRoot, { includeSelf: false, includeSiblings: true })
  assert.ok(hits.some(h => h.includes('admin:DemoPass@2023 OK')))
  assert.ok(hits.some(h => h.includes('ops:LatePass#9 OK')))
  assert.ok(hits.some(h => h.includes('tsec{tail_flag_found}')))
  assert.ok(!hits.some(h => h.includes('HTTP/1.1 200 OK')))
  assert.ok(!hits.some(h => h.includes('status: ok')))

  // plannerContext.overview.facts keeps positive facts visible when >16 facts exist with many negative facts
  const g3 = store.createGraph(p.id, { taskKey: 'b-03', title: 'b-03', origin: 't3', goal: 'solve b-03' })
  const s3 = store.forGraph(p.id, g3.id)
  const planner = store.addPlanner(p.id, g3.id, { description: 'plan b-03', sourceIds: [g3.originId] })
  const s3Step = s3.addStep(p.id, { role: 'soldier', taskKey: 'b-03', description: 'probe', sourceIds: [g3.originId] })
  const s3Run = s3.claim(p.id, 'execute', worker, s3Step.id)
  writeFileSync(path.join(root, p.id, 'p.txt'), 'ok')
  s3.addFact(p.id, '管理员面板 /admin 登录成功', { title: '管理员面板 /admin 弱口令成功', runId: s3Run.id, evidence: [{ path: 'p.txt', description: 'ok' }] })
  for (let i = 0; i < 18; i++) {
    s3.addFact(p.id, `否定枚举 ${i}`, { title: `无法访问 /miss-${i} 0命中`, runId: s3Run.id, evidence: [{ path: 'p.txt', description: 'ok' }] })
  }
  const planRun = s3.claim(p.id, 'plan', worker)
  const pCtx = plannerContext(store, planRun, 2, false) as any
  const pTitles = pCtx.plannerRound.overview.facts.items.map((f: any) => f.title)
  assert.ok(pTitles.includes('管理员面板 /admin 弱口令成功'), 'planner overview must keep positive fact ahead of 18 newer negative facts')
  assert.equal(pCtx.plannerRound.overview.facts.negativeFactCount, 18)
  void planner

  // enterprise-weak-passwords.txt has no comments or blank lines
  const wordlistLines = readFileSync(path.resolve(import.meta.dirname, '../../../tools/wordlists/enterprise-weak-passwords.txt'), 'utf8').split(/\r?\n/)
  const nonTrailing = wordlistLines.at(-1) === '' ? wordlistLines.slice(0, -1) : wordlistLines
  assert.ok(nonTrailing.length >= 100)
  assert.equal(nonTrailing.some(l => !l.trim() || l.trim().startsWith('#')), false)
})

test('P4 & Park/Resume: oldTargets injects role-accurate environmentReset notice and Soldier reads full FGS + General supersedes stale Fact', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-env-reset-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new Store(':memory:')
  t.after(() => store.close())

  const p = store.createProject({ mode: 'benchmark', title: 'bm', origin: 'local', goal: 'verify' }).project
  const g1 = store.createGraph(p.id, { taskKey: 'b-01', title: 'b-01', origin: 't1', goal: 'solve b-01' })
  const gSolo = store.createGraph(p.id, { taskKey: 'b-02', title: 'b-02', origin: 't2', goal: 'solve b-02' })
  const s1 = store.forGraph(p.id, g1.id)
  const sSolo = store.forGraph(p.id, gSolo.id)
  store.addPlanner(p.id, g1.id, { description: 'plan b-01', sourceIds: [g1.originId] })
  const subA = s1.addGoal(p.id, 'subgoal A', g1.goalId)
  const subB = s1.addGoal(p.id, 'subgoal B', g1.goalId)
  const stepA = s1.addStep(p.id, { role: 'soldier', taskKey: 'b-01', goalId: subA.id, description: 'recon A', sourceIds: [g1.originId] })
  const runA = store.claim(p.id, 'execute', worker, stepA.id)
  const staleFact = s1.addFact(p.id, 'OA running on 10.0.174.40:80 and internal .3', { title: 'OA 入口 10.0.174.40:80', runId: runA.id, evidence: [{ description: 'curl' }] })
  store.finishRun(runA.id, 'succeeded')

  const soloStep = sSolo.addStep(p.id, { role: 'soldier', taskKey: 'b-02', description: 'solo', sourceIds: [gSolo.originId] })
  const soloRun = store.claim(p.id, 'execute', worker, soloStep.id)
  sSolo.addFact(p.id, 'login on 10.0.174.42:80', { runId: soloRun.id, evidence: [{ description: 'curl' }] })
  store.setBenchmarkHosts(p.id, 'b-01', ['10.0.174.40:80'])
  store.setBenchmarkHosts(p.id, 'b-02', ['10.0.174.42:80'])

  const beforePark = currentTargets(store, p.id, 'b-01')
  assert.deepEqual(beforePark.currentTargets, ['10.0.174.40:80'])
  assert.deepEqual(beforePark.excludedTargets, ['10.0.174.42:80'])
  assert.equal(beforePark.oldTargets, undefined)
  assert.equal((launchContext(store, soloRun.id) as Record<string, any>).environmentReset, undefined, 'no environmentReset before restart')

  // Park both, simulate container IP change, reactivate
  const legion = new LegionStore(store, p.id)
  legion.park(p.id, 'b-01', 'stalled', 'resume later')
  legion.park(p.id, 'b-02', 'stalled', 'resume later')
  store.finishRun(soloRun.id, 'cancelled')
  store.setBenchmarkHosts(p.id, 'b-01', ['10.0.174.41:80'])
  store.setBenchmarkHosts(p.id, 'b-02', ['10.0.174.40:80'])
  legion.reactivate(p.id, 'b-01', 'resume')
  legion.reactivate(p.id, 'b-02', 'resume')

  const afterResume = currentTargets(store, p.id, 'b-01')
  assert.deepEqual(afterResume.currentTargets, ['10.0.174.41:80'])
  assert.deepEqual(afterResume.oldTargets, ['10.0.174.40:80'])
  assert.deepEqual(afterResume.excludedTargets, ['10.0.174.40:80'])

  // General receives environmentReset mentioning supersede
  const planRun = s1.claim(p.id, 'plan', worker)
  const pCtx = plannerContext(store, planRun, 2, false) as Record<string, any>
  assert.match(pCtx.environmentReset, /编号 ≤ f002 的 Fact/, 'only Facts recorded before the new instance are suspect')
  assert.match(pCtx.environmentReset, /action=supersede/)

  // Step Soldier on SubGoal B receives environmentReset WITHOUT supersede (it lacks that tool), reads full FGS via root goalId, and submits correction Fact
  const stepB = s1.addStep(p.id, { role: 'soldier', taskKey: 'b-01', goalId: subB.id, description: 'reverify', sourceIds: [g1.originId] })
  const runB = store.claim(p.id, 'execute', worker, stepB.id)
  runB.workspaceRoot = path.join(root, p.id)
  mkdirSync(runB.workspaceRoot, { recursive: true })
  store.saveRun(runB)
  writeFileSync(path.join(runB.workspaceRoot, 'reprobe.txt'), '10.0.174.41:80 OA')

  const stepCtx = launchContext(store, runB.id) as Record<string, any>
  assert.match(stepCtx.environmentReset, /编号 ≤ f002 的 Fact/)
  assert.doesNotMatch(stepCtx.environmentReset, /supersede/, 'Step Soldier does not have legion_supersede_fact')

  const config = { workspaceRoot: root, maxSteps: 2 } as EngineConfig
  const stepTools = graphTools({ store: s1, run: runB, worker, config, signal: new AbortController().signal }, () => {})
  const readGraph = stepTools.find(tool => tool.name === 'read_graph')!
  const submitFact = stepTools.find(tool => tool.name === 'submit_fact')!
  assert.equal(stepTools.find(tool => tool.name === 'legion_supersede_fact'), undefined)

  // Default read_graph is scoped to SubGoal B, while passing root goalId returns SubGoal A's Fact title and id returns full description
  const scopedList = (await readGraph.execute('scoped', { kinds: ['fact'] })).details as { facts: Array<{ id: string }> }
  assert.equal(scopedList.facts.some(f => f.id === staleFact.id), false)
  const fullList = (await readGraph.execute('full', { goalId: g1.goalId, kinds: ['fact'] })).details as { facts: Array<{ id: string }> }
  assert.equal(fullList.facts.some(f => f.id === staleFact.id), true, 'Soldier can read full FGS titles by passing root goalId')
  const detail = (await readGraph.execute('detail', { id: staleFact.id })).details as { description: string }
  assert.match(detail.description, /10\.0\.174\.40:80/)

  const fixed = (await submitFact.execute('fix', {
    title: '环境重置后 OA 新入口 10.0.174.41:80',
    description: `纠正旧 Fact ${staleFact.id}：重启后入口已变更为 10.0.174.41:80`,
    evidence: [{ path: 'reprobe.txt' }],
  })).details as Fact

  // General supersedes the stale Fact; it disappears from all context reads (knownFacts, read_graph, plannerContext)
  const genTools = graphTools({ store: s1, run: planRun, worker, config, signal: new AbortController().signal }, () => {})
  const supersede = genTools.find(tool => tool.name === 'legion_supersede_fact')!
  await supersede.execute('sup', { factId: staleFact.id, reason: '容器重启后入口 IP 已变更', replacementFactId: fixed.id })

  const afterFullList = (await readGraph.execute('after-full', { goalId: g1.goalId, kinds: ['fact'] })).details as { facts: Array<{ id: string }> }
  assert.equal(afterFullList.facts.some(f => f.id === staleFact.id), false, 'superseded fact leaves read_graph context')
  assert.equal(afterFullList.facts.some(f => f.id === fixed.id), true)
  const nextStep = s1.addStep(p.id, { role: 'soldier', taskKey: 'b-01', goalId: subB.id, description: 'next', sourceIds: [g1.originId] })
  const nextRun = store.claim(p.id, 'execute', worker, nextStep.id)
  const nextCtx = launchContext(store, nextRun.id) as Record<string, any>
  assert.equal(nextCtx.knownFacts.some((f: any) => f.id === staleFact.id), false, 'superseded fact leaves knownFacts')
  assert.equal(nextCtx.knownFacts.some((f: any) => f.id === fixed.id), true)
  assert.equal(nextCtx.environmentReset, undefined, 'notice stops once every pre-reset Fact is superseded')
  assert.deepEqual(nextCtx.oldTargets, ['10.0.174.40:80'], 'old addresses stay forbidden')
  store.setBenchmarkHosts(p.id, 'b-01', ['10.0.174.41:80'])
  assert.equal(store.project(p.id).benchmarkResetFacts!['b-01'], 'f002', 'a refresh with unchanged hosts is not a reset')

  // Solo Soldier (no General) receives environmentReset referencing supersede
  const soloResumedRun = store.claim(p.id, 'execute', worker, soloStep.id)
  const soloCtx = launchContext(store, soloResumedRun.id) as Record<string, any>
  assert.match(soloCtx.environmentReset, /编号 ≤ f002 的 Fact/)
  assert.match(soloCtx.environmentReset, /action=supersede/)
})

test('P5: Scheduler reserves slot for fresh/booting task, avoids false lock when remainingSteps=0, and throttles high-burn stuck tasks to maxSteps=1', async () => {
  const store = new Store(':memory:')
  const launched: string[] = []
  const seenMaxSteps = new Map<string, number | null>()
  const releases: Array<() => void> = []
  const config: EngineConfig = {
    workers: [{ ...worker, maxRunning: 4 }],
    providers: {},
    maxProjectWorkers: 2,
    maxRunningProjects: 1,
    maxBenchmarkTasks: 3,
    maxSteps: 3,
    decideTimeout: 60,
    executeTimeout: 60,
    concludeTimeout: 10,
    bootstrapTimeout: 60,
    bootstrapConcludeTimeout: 10,
    workspaceRoot: os.tmpdir(),
  }
  const scheduler = new Scheduler(store, config, async ({ run, currentMaxSteps }) => {
    launched.push(`${run.graphId}:${run.stepId}`)
    seenMaxSteps.set(`${run.graphId}:${run.stepId}`, currentMaxSteps ? currentMaxSteps() : null)
    await new Promise<void>(resolve => releases.push(resolve))
  })
  try {
    const p = store.createProject({ mode: 'benchmark', title: 'bm', origin: 'local', goal: 'verify' }).project
    const heavy = store.createGraph(p.id, { taskKey: 'heavy', title: 'heavy', origin: 'h', goal: 'solve heavy' })
    const light = store.createGraph(p.id, { taskKey: 'light', title: 'light', origin: 'l', goal: 'solve light' })

    // Seed heavy with a finished high-token run exceeding STUCK_TASK_TOKEN_THRESHOLD
    const oldStep = store.forGraph(p.id, heavy.id).addStep(p.id, { role: 'soldier', taskKey: 'heavy', description: 'old', sourceIds: [heavy.originId] })
    const oldRun = store.claim(p.id, 'execute', worker, oldStep.id)
    oldRun.cacheReadTokens = STUCK_TASK_TOKEN_THRESHOLD + 100
    store.saveRun(oldRun)
    store.finishRun(oldRun.id, 'succeeded')

    // Queue 2 steps on heavy + 1 step on fresh light
    const h1 = store.forGraph(p.id, heavy.id).addStep(p.id, { role: 'soldier', taskKey: 'heavy', description: 'h1', sourceIds: [heavy.originId] })
    const h2 = store.forGraph(p.id, heavy.id).addStep(p.id, { role: 'soldier', taskKey: 'heavy', description: 'h2', sourceIds: [heavy.originId] })
    const l1 = store.forGraph(p.id, light.id).addStep(p.id, { role: 'soldier', taskKey: 'light', description: 'l1', sourceIds: [light.originId] })

    scheduler.start()
    await new Promise(r => setTimeout(r, 30))

    // Both light (fresh) and only 1 step of heavy (throttled to 1) should launch; h2 stays pending
    assert.ok(launched.includes(`${light.id}:${l1.id}`), 'fresh task must launch immediately without starvation')
    assert.equal(launched.filter(x => x.startsWith(`${heavy.id}:`)).length, 1, 'high-burn stuck task throttled to 1 step')
    assert.equal(seenMaxSteps.get(`${heavy.id}:${h1.id}`), 1, 'throttled task sees currentMaxSteps=1')
    assert.equal(seenMaxSteps.get(`${light.id}:${l1.id}`), 3, 'healthy task keeps configured maxSteps=3')
    assert.equal(store.node<Step>(p.id, h2.id, 'step').status, 'pending')
    assert.equal(store.node<Step>(p.id, h1.id, 'step').status, 'running')
  } finally {
    for (const r of releases) r()
    await scheduler.close()
    store.close()
  }

  // Case 2: non-throttled busy task MUST reserve last slot while fresh task container is actively booting (startPending, no startFailures).
  const store2 = new Store(':memory:')
  const launched2: string[] = []
  const releases2: Array<() => void> = []
  const scheduler2 = new Scheduler(store2, config, async ({ run }) => {
    launched2.push(`${run.graphId}:${run.stepId}`)
    await new Promise<void>(resolve => releases2.push(resolve))
  })
  try {
    const p2 = store2.createProject({ mode: 'benchmark', title: 'bm2', origin: 'local', goal: 'verify' }).project
    const busy = store2.createGraph(p2.id, { taskKey: 'busy', title: 'busy', origin: 'b', goal: 'solve busy' })
    const booting = store2.createGraph(p2.id, { taskKey: 'booting', title: 'booting', origin: 'bo', goal: 'solve booting' })
    const b1 = store2.forGraph(p2.id, busy.id).addStep(p2.id, { role: 'soldier', taskKey: 'busy', description: 'b1', sourceIds: [busy.originId] })
    const b2 = store2.forGraph(p2.id, busy.id).addStep(p2.id, { role: 'soldier', taskKey: 'busy', description: 'b2', sourceIds: [busy.originId] })
    store2.forGraph(p2.id, booting.id).addStep(p2.id, { role: 'soldier', taskKey: 'booting', description: 'bo1', sourceIds: [booting.originId] })
    store2.db.prepare('INSERT INTO legion_tasks(project_id,task_key,data) VALUES (?,?,?)').run(p2.id, 'booting', JSON.stringify({ startPending: true }))

    scheduler2.start()
    await new Promise(r => setTimeout(r, 30))
    assert.deepEqual(launched2, [`${busy.id}:${b1.id}`], 'busy task must leave last slot reserved for actively-booting fresh task')
    assert.equal(store2.node<Step>(p2.id, b2.id, 'step').status, 'pending')

    // Case 3: once another task has no remaining capacity (3 unknown runs fill maxSteps=3), it must NOT falsely lock the last slot.
    store2.db.prepare("UPDATE legion_tasks SET data='{}' WHERE project_id=? AND task_key='booting'").run(p2.id)
    for (let i = 0; i < 3; i++) {
      const st = store2.forGraph(p2.id, booting.id).addStep(p2.id, { role: 'soldier', taskKey: 'booting', description: `unk-${i}`, sourceIds: [booting.originId] })
      const unk = store2.claim(p2.id, 'execute', worker, st.id)
      store2.finishRun(unk.id, 'unknown', 'unconfirmed')
    }
    scheduler2.wake()
    await new Promise(r => setTimeout(r, 30))
    assert.ok(launched2.includes(`${busy.id}:${b2.id}`), 'fresh task with remainingSteps=0 must not lock the last slot')
  } finally {
    for (const r of releases2) r()
    await scheduler2.close()
    store2.close()
  }
})

test('P7: submitBenchmarkFlag cancels sibling steps immediately and finishBenchmarkTask skips redundant list when host is known live', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-fast-close-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new Store(':memory:')
  t.after(() => store.close())

  const p = store.createProject({ mode: 'benchmark', title: 'bm', origin: 'local', goal: 'verify' }).project
  const ws = path.join(root, p.id)
  mkdirSync(ws, { recursive: true })
  const callsLog = path.join(ws, 'calls.log')
  const scriptPath = path.join(ws, 'platform.py')
  writeFileSync(scriptPath, `#!/usr/bin/env python3
import json, sys, pathlib
log = pathlib.Path(${JSON.stringify(callsLog)})
cmd = sys.argv[1]
with log.open('a') as f: f.write(cmd + '\\n')
if cmd == 'list':
    print(json.dumps({"challenges": [{"unique_code": "A", "title": "A", "description": "d", "flag_count": 1, "correct_flag_count": 0, "is_completed": False, "container_status": "available", "container_addr": ["10.0.174.10:80"]}]}))
elif cmd == 'submit':
    print(json.dumps({"correct": True, "correct_flag_count": 1, "total_flag_count": 1}))
elif cmd == 'close':
    print(json.dumps({"closed": True}))
`, { mode: 0o755 })

  const config = { workspaceRoot: root, maxSteps: 2 } as EngineConfig
  await registerBenchmarkPlatform(store, config, p.id, { script: 'platform.py', instances: true })
  store.setBenchmarkHosts(p.id, 'A', ['10.0.174.10:80'])
  const g = store.projectGraphs(p.id).find(x => x.taskKey === 'A')!
  const scoped = store.forGraph(p.id, g.id)
  const s1 = scoped.addStep(p.id, { role: 'soldier', taskKey: 'A', description: 'submitter', sourceIds: [g.originId] })
  const s2 = scoped.addStep(p.id, { role: 'soldier', taskKey: 'A', description: 'sibling', sourceIds: [g.originId] })
  const r1 = store.claim(p.id, 'execute', worker, s1.id)

  const sub = await submitBenchmarkFlag(store, config, p.id, 'A', 'flag{ok}', undefined, r1.id)
  assert.equal(sub.completed, true)
  assert.equal(store.node<Step>(p.id, s2.id, 'step').status, 'cancelled', 'sibling step cancelled immediately on final flag')
  store.finishRun(r1.id, 'succeeded')

  await finishBenchmarkTask(store, config, p.id, 'A')
  const calls = readFileSync(callsLog, 'utf8').trim().split('\n')
  assert.deepEqual(calls, ['list', 'submit', 'close'], 'no redundant pre-close list when host is known live')
})

test('HTTP API: global credentials CRUD/bulk import, project-deletion survival, and removed attack-chain route', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-http-creds-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const engine = await serveEngine({ root, database: path.join(root, 'engine.db'), autoStart: false, port: 0 })
  t.after(() => engine.close())
  const port = (engine.server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}`

  const p1 = engine.store.createProject({ mode: 'standard', title: 'Alpha', origin: 'local', goal: 'audit' }).project
  const g1 = engine.store.projectGraphs(p1.id)[0]

  // Bulk import into global vault (no projectId)
  const bulkRes = await fetch(`${base}/v2/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bulkText: '# comment\nadmin:Admin@2025\nroot:toor\nOnlyPass!\n', source: '预置弱口令' }),
  })
  assert.equal(bulkRes.status, 201)
  const bulkJson = await bulkRes.json() as { count: number; saved: Array<{ id: string }> }
  assert.equal(bulkJson.count, 3)

  // Task-attributed credential
  const taskCredRes = await fetch(`${base}/v2/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectId: p1.id,
      graphId: g1.id,
      credentials: [{ user: 'ops', secret: 'Ops#99', source: 'config.php', verifiedOn: ['10.0.0.2:22'] }],
    }),
  })
  assert.equal(taskCredRes.status, 201)
  const taskCredJson = await taskCredRes.json() as { saved: Array<{ id: string }> }

  // PUT /attack-chain is removed (404), and GET /graph returns task credentials + globalCredentialCount without attackChain
  const putChain = await fetch(`${base}/v2/projects/${p1.id}/attack-chain?graphId=${g1.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notes: 'removed' }),
  })
  assert.equal(putChain.status, 404)
  const graphRes = await fetch(`${base}/v2/projects/${p1.id}/graph?graphId=${g1.id}`)
  assert.equal(graphRes.status, 200)
  const graphJson = await graphRes.json() as {
    attackChain?: unknown
    credentials: Array<{ user: string }>
    globalCredentialCount: number
    credentialScope: string
  }
  assert.equal(graphJson.attackChain, undefined)
  assert.equal(graphJson.credentials.length, 1)
  assert.equal(graphJson.credentials[0].user, 'ops')
  assert.equal(graphJson.globalCredentialCount, 4)
  assert.equal(graphJson.credentialScope, 'global')

  // Board reusable summary exposes credential counts per graph
  const board = engine.legion.board()
  assert.deepEqual(board.projects.find(pr => pr.id === p1.id)?.reusable[g1.id], { credentials: 1 })

  // Deleting a project does NOT cascade-delete its harvested credentials from the global vault
  engine.store.db.prepare('DELETE FROM projects WHERE id=?').run(p1.id)
  const listAfterDel = await (await fetch(`${base}/v2/credentials`)).json() as {
    credentials: Array<{ id: string; user: string }>
    exportText: string
  }
  assert.equal(listAfterDel.credentials.length, 4)
  assert.match(listAfterDel.exportText, /ops:Ops#99/)
  assert.match(listAfterDel.exportText, /admin:Admin@2025/)

  // DELETE /v2/credentials/:id removes single credential
  const delRes = await fetch(`${base}/v2/credentials/${taskCredJson.saved[0].id}`, { method: 'DELETE' })
  assert.equal(delRes.status, 200)
  const listAfterRemove = await (await fetch(`${base}/v2/credentials`)).json() as { credentials: Array<{ id: string }> }
  assert.equal(listAfterRemove.credentials.length, 3)
})

test('Postmortem v2 §1: benchmark restart with pending tools settles without unknown slot deadlock while standard keeps unknown', async () => {
  const makeConfig = (): EngineConfig => ({
    workers: [{ ...worker, maxRunning: 6 }],
    providers: {},
    maxProjectWorkers: 4,
    maxRunningProjects: 2,
    maxBenchmarkTasks: 2,
    maxSteps: 2,
    decideTimeout: 60,
    executeTimeout: 60,
    concludeTimeout: 10,
    bootstrapTimeout: 60,
    bootstrapConcludeTimeout: 10,
    workspaceRoot: os.tmpdir(),
  })

  // Case 1: Benchmark General-led step interrupted mid-tool by scheduler.close() settles as cancelled (engine_restart), no unknown
  const store = new Store(':memory:')
  let bmRunId = ''
  let soloRunId = ''
  let stdRunId = ''
  const startedSteps = new Set<string>()
  const scheduler = new Scheduler(store, makeConfig(), async ({ run, signal }) => {
    store.toolStarted(run.id, 'call-1', { name: 'bash', arguments: {} })
    if (run.stepId) startedSteps.add(run.stepId)
    await new Promise<void>(resolve => {
      if (signal.aborted) return resolve()
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
  })
  try {
    const bm = store.createProject({ mode: 'benchmark', title: 'bm', origin: 'local', goal: 'verify' }).project
    const gLed = store.createGraph(bm.id, { taskKey: 'led', title: 'led', origin: 'o1', goal: 'solve led' })
    store.addPlanner(bm.id, gLed.id, { description: 'plan led', sourceIds: [gLed.originId] })
    const ledStep = store.forGraph(bm.id, gLed.id).addStep(bm.id, { role: 'soldier', taskKey: 'led', description: 'work', sourceIds: [gLed.originId] })

    const gSolo = store.createGraph(bm.id, { taskKey: 'solo', title: 'solo', origin: 'o2', goal: 'solve solo' })
    const soloStep = store.forGraph(bm.id, gSolo.id).addStep(bm.id, { role: 'soldier', taskKey: 'solo', description: 'solo work', sourceIds: [gSolo.originId] })

    const std = store.createProject({ mode: 'standard', title: 'std', origin: 'local', goal: 'verify' }).project
    const stdStep = store.addStep(std.id, { role: 'worker', taskKey: 'std', description: 'std work', sourceIds: ['origin'] })

    scheduler.start()
    const deadline = Date.now() + 2000
    while (startedSteps.size < 3 && Date.now() < deadline) await new Promise(r => setTimeout(r, 15))
    bmRunId = store.latestRun(bm.id, ledStep.id)!.id
    soloRunId = store.latestRun(bm.id, soloStep.id)!.id
    stdRunId = store.latestRun(std.id, stdStep.id)!.id

    await scheduler.close()

    const ledRun = store.run(bmRunId)
    assert.equal(ledRun.status, 'cancelled')
    assert.equal(ledRun.cancelReason, 'engine_restart')
    assert.deepEqual(ledRun.pendingTools, [])
    assert.equal(store.runsByStatus('unknown', bm.id).filter(r => r.activity === 'execute').length, 0)

    const soloRun = store.run(soloRunId)
    assert.equal(soloRun.status, 'cancelled')
    assert.equal(soloRun.cancelReason, 'engine_restart')
    assert.equal(store.node<Step>(bm.id, soloStep.id, 'step').status, 'pending', 'solo Soldier auto-hands off back to pending on restart')
    assert.equal(store.node<Step>(bm.id, soloStep.id, 'step').predecessorRunId, soloRunId)

    const stdRun = store.run(stdRunId)
    assert.equal(stdRun.status, 'unknown', 'standard mode preserves unknown on unconfirmed tool interruption')
  } finally {
    store.close()
  }
})

test('Postmortem v2 §2: cross-SubGoal knownFacts, SubGoal-scoped peerFacts and same-task sibling artifact read guard', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-fact-reuse-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new Store(':memory:')
  t.after(() => store.close())

  const p = store.createProject({ mode: 'benchmark', title: 'bm', origin: 'local', goal: 'verify' }).project
  const g = store.createGraph(p.id, { taskKey: 'b-02', title: 'b-02', origin: 'target', goal: 'solve' })
  const scoped = store.forGraph(p.id, g.id)
  const reconGoal = scoped.addGoal(p.id, 'recon', g.goalId)
  const exploitGoal = scoped.addGoal(p.id, 'exploit', g.goalId)
  const sRecon = scoped.addStep(p.id, { role: 'soldier', taskKey: 'b-02', goalId: reconGoal.id, description: 'scan', sourceIds: [g.originId] })
  const rRecon = store.claim(p.id, 'execute', worker, sRecon.id)
  const reconFact = scoped.addFact(p.id, 'ports mapped', { title: '内网存活 .2/.3/.4/.5 端口测绘完成', runId: rRecon.id, evidence: [{ description: 'nmap' }] })
  for (let i = 0; i < 18; i++) {
    scoped.addFact(p.id, `miss ${i}`, { title: `无法登录 0命中 #${i}`, runId: rRecon.id, evidence: [{ description: 'log' }] })
  }
  store.finishRun(rRecon.id, 'succeeded')

  // Serial Soldier on a different SubGoal with no parallel steps and without reconFact in sourceIds
  const sExploit = scoped.addStep(p.id, { role: 'soldier', taskKey: 'b-02', goalId: exploitGoal.id, description: 'exploit', sourceIds: [g.originId] })
  const rExploit = store.claim(p.id, 'execute', worker, sExploit.id)
  const ctx = launchContext(store, rExploit.id) as Record<string, any>
  assert.ok(Array.isArray(ctx.knownFacts) && ctx.knownFacts.some((f: any) => f.id === reconFact.id), 'knownFacts must include cross-SubGoal positive Fact even with 0 parallel steps')

  // While running, only new Facts of the same SubGoal arrive as peerFacts; launch knownFacts are never repeated.
  const sRecon2 = scoped.addStep(p.id, { role: 'soldier', taskKey: 'b-02', goalId: reconGoal.id, description: 'enum2', sourceIds: [g.originId] })
  const rRecon2 = store.claim(p.id, 'execute', worker, sRecon2.id)
  const newReconFact = scoped.addFact(p.id, 'found backup', { title: '发现 /backup/init.sql', runId: rRecon2.id, evidence: [{ description: 'curl' }] })
  const sPeer = scoped.addStep(p.id, { role: 'soldier', taskKey: 'b-02', goalId: exploitGoal.id, description: 'exploit peer', sourceIds: [g.originId] })
  const rPeer = store.claim(p.id, 'execute', worker, sPeer.id)
  await new Promise(resolve => setTimeout(resolve, 5))
  const samePathFact = scoped.addFact(p.id, 'login works', { title: '登录成功', runId: rPeer.id, evidence: [{ description: 'curl' }] })
  await new Promise(resolve => setTimeout(resolve, 5))
  const rLate = store.claim(p.id, 'execute', worker, scoped.addStep(p.id, { role: 'soldier', taskKey: 'b-02', goalId: exploitGoal.id, description: 'late', sourceIds: [g.originId] }).id)
  const live = livePlan(store, rExploit.id)
  assert.ok(live.includes(samePathFact.id) && !live.includes(newReconFact.id))
  assert.ok((launchContext(store, rLate.id) as Record<string, any>).knownFacts.some((f: any) => f.id === samePathFact.id))
  assert.ok(!livePlan(store, rLate.id).includes(samePathFact.id))

  // Sibling run artifact read guard permits ../run-prev/* within same taskAgentsDir, denies other task dir
  const spillDir = path.join(root, 'spill')
  const taskDir = path.join(root, p.id, 'agents', 'b-02')
  const otherTaskDir = path.join(root, p.id, 'agents', 'b-01')
  const prevDir = path.join(taskDir, 'run-prev')
  const curDir = path.join(taskDir, 'run-cur')
  mkdirSync(spillDir, { recursive: true })
  mkdirSync(prevDir, { recursive: true })
  mkdirSync(curDir, { recursive: true })
  mkdirSync(otherTaskDir, { recursive: true })
  writeFileSync(path.join(prevDir, 'init.sql'), '-- dump')
  writeFileSync(path.join(otherTaskDir, 'secret.txt'), 'other')

  const guard = executionEvidenceReadGuard(spillDir, curDir, taskDir)
  assert.equal(guard({ name: 'read', arguments: { file_path: '../run-prev/init.sql' } }), undefined)
  assert.match(String(guard({ name: 'read', arguments: { file_path: '../../b-01/secret.txt' } })), /denied/)
})

test('Postmortem v2 §3/§4: credential hygiene, .redx-creds.txt priority layering, wordlist cleanup, and prompt alignment', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-cred-hygiene-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  // Rejects descriptive commentary masquerading as a password
  assert.throws(
    () => normalizeCredentialInput({ user: 'ops_admin', secret: 'ops_admin@127.0.0.1:5432/tiandun_ops (user only, password not disclosed)' }),
    /Descriptive notes/,
  )
  assert.doesNotThrow(() => normalizeCredentialInput({ user: 'admin', secret: 'P@ssword' }))

  // .redx-creds.txt ordering: current-task verified -> current-task unverified -> cross-task verified; cross-task unverified excluded
  const now = Date.now()
  const creds = [
    { id: '1', projectId: 'p-other', taskKey: 't-other', graphId: 'g0', user: 'noise', secret: 'CrossUnverified1', kind: 'password' as const, source: '', verifiedOn: [], triedTargets: [], createdAt: now, updatedAt: now },
    { id: '2', projectId: 'p-other', taskKey: 't-other', graphId: 'g0', user: 'cross', secret: 'CrossVerified1', kind: 'password' as const, source: '', verifiedOn: ['10.0.0.1:22'], triedTargets: [], createdAt: now, updatedAt: now },
    { id: '3', projectId: 'p1', taskKey: 'b-02', graphId: 'g1', user: 'cur_u', secret: 'CurUnverified1', kind: 'password' as const, source: '', verifiedOn: [], triedTargets: [], createdAt: now, updatedAt: now },
    { id: '4', projectId: 'p1', taskKey: 'b-02', graphId: 'g1', user: 'cur_v', secret: 'CurVerified1', kind: 'password' as const, source: '', verifiedOn: ['172.20.0.3:80'], triedTargets: [], createdAt: now, updatedAt: now },
  ]
  const content = formatCredentialsFileContent(creds, { projectId: 'p1', taskKey: 'b-02' })
  assert.deepEqual(content.trim().split('\n'), [
    'cur_v:CurVerified1',
    'cur_u:CurUnverified1',
    'cross:CrossVerified1',
  ])
  const written = writeCredentialsFile(root, creds, { projectId: 'p1', taskKey: 'b-02' })
  assert.equal(readFileSync(written!, 'utf8'), content)

  // enterprise-weak-passwords.txt removes single-challenge hardcoded entries while keeping generic weak passwords
  const words = readFileSync(path.resolve(import.meta.dirname, '../../../tools/wordlists/enterprise-weak-passwords.txt'), 'utf8').split(/\r?\n/)
  assert.ok(words.includes('P@ssword'))
  assert.equal(words.includes('Weaver@2023'), false)
  assert.equal(words.includes('Weaver@123'), false)

  // Role prompts stay strictly focused on role responsibilities and runtime mechanics;
  // domain/tactical experience and specific skill names live in skills/ and <available_skills>.
  const commander = legionMission('commander', 'benchmark')
  const general = legionMission('general', 'benchmark')
  const soldier = legionMission('soldier', 'benchmark', false)
  // Role invariants that remain in role prompts
  assert.match(general, /不替执行者设人为尝试次数限额/)
  assert.doesNotMatch(soldier, /≤50|≤300/)
  assert.match(soldier, /run_in_background:true/)
  assert.match(soldier, /严禁前台阻塞等待/)
  assert.match(soldier, /<available_skills>/)
  // Role prompts must NOT hardcode skill catalogs, tactical heuristics, or stale global-scope claims
  for (const prompt of [commander, general, soldier]) {
    assert.doesNotMatch(prompt, /credential-spray|surface-scan|foothold-loot|source-web-audit|network-tunnel/)
    assert.doesNotMatch(prompt, /rockyou|交叉组合字典|SecLists 权重最低|FTP 530|高频跑偏|短表快测|跨任务全局共享/)
  }
  // Directional experience lives once inside each skill file
  const skillText = (name: string) => readFileSync(path.resolve(import.meta.dirname, `../../../skills/${name}/SKILL.md`), 'utf8')
  const spray = skillText('credential-spray')
  assert.match(spray, /四层优先级/)
  assert.match(spray, /不设人为条数上限|不限条数/)
  assert.match(spray, /rockyou/)
  assert.match(spray, /scope\/origin/)
  assert.match(spray, /严禁据此从 SSH 等其他服务剔除/)
  assert.doesNotMatch(spray, /命令注入类参数/, 'web command-injection rules must not be misplaced inside credential-spray')
  assert.match(skillText('surface-scan'), /不重扫已确证/)
  assert.match(skillText('foothold-loot'), /record_credential/)
  assert.match(skillText('source-web-audit'), /入口到 Sink 前向追踪/)
  assert.match(skillText('source-web-audit'), /不做草率否定/)
  assert.match(skillText('network-tunnel'), /run_in_background:true/)
  assert.match(skillText('network-tunnel'), /submit_fact/)
  assert.doesNotMatch(skillText('network-tunnel'), /update_attack_chain/)
  assert.doesNotMatch(skillText('foothold-loot'), /update_attack_chain/)
})
