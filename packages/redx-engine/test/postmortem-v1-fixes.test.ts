import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serveEngine } from '../src/index.ts'
import { Store } from '../src/store.ts'
import { LegionStore } from '../src/legion-store.ts'
import { createPlanGuard } from '../src/plan-guard.ts'
import { FACT_DESCRIPTION_MAX_CHARS, currentTargets, graphTools, launchContext, plannerContext } from '../src/runner.ts'
import { readRunTrace } from '../src/run-trace.ts'
import { TRACE_INDEX_TEXT_LIMIT, boundNonExecResult } from '../src/result-summary.ts'
import { CREDS_FILENAME, formatAttackChainCard, harvestWorkspaceHits, resolveCredentialScope } from '../src/reusable-state.ts'
import { STUCK_TASK_TOKEN_THRESHOLD, Scheduler } from '../src/scheduler.ts'
import { finishBenchmarkTask, registerBenchmarkPlatform, submitBenchmarkFlag } from '../src/benchmark.ts'
import { domainTools } from '../../redx-dsh/src/tool-domains.ts'
import type { EngineConfig, Fact, Step, Worker } from '../src/types.ts'

const { plannerConcludeReadGuard } = await import(new URL('../compat/cordis.mjs', import.meta.url).href)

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

test('P1/P2: submit_fact enforces 1200-char description cap and returns compact content while keeping details', async t => {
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
    /1200/,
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

test('P3/S5: plaintext credential store, REDX_CREDENTIAL_SCOPE, attack-chain card, and sibling hit harvest', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-reusable-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new Store(':memory:')
  t.after(() => store.close())

  assert.equal(resolveCredentialScope('benchmark', undefined), 'global')
  assert.equal(resolveCredentialScope('standard', undefined), 'global')
  assert.equal(resolveCredentialScope('benchmark', 'task'), 'task')
  assert.equal(resolveCredentialScope('benchmark', 'project'), 'project')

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
  const updateChain = tools.find(tool => tool.name === 'update_attack_chain')!

  // list_credentials must not expose scope override; fgs_publish items must not merge into anyOf
  assert.equal((listCreds.parameters as any).properties?.scope, undefined)
  const publishDomain = domainTools(tools).find(tool => tool.name === 'fgs_publish')!
  assert.equal((publishDomain.parameters as any).properties?.items?.anyOf, undefined)

  // Empty update_attack_chain rejected with 422
  await assert.rejects(updateChain.execute('empty', {}), /at least one of hops, footholds, or notes/)

  // Rejects transient JWTs and flags
  await assert.rejects(recordCred.execute('jwt', { credentials: [{ user: 'a', secret: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghijklmno' }] }), /JWT/)
  await assert.rejects(recordCred.execute('flag', { credentials: [{ user: 'a', secret: 'flag{test_flag_value}' }] }), /Flag/)

  await recordCred.execute('c1', { credentials: [{ user: 'admin', secret: 'DemoPass@2023', source: 'ssh_par.log', verifiedOn: ['172.18.0.3:22'] }] })
  await updateChain.execute('ch1', {
    hops: [{ hop: 1, target: 'portal ($TARGET)', method: 'LFI->RCE', access: 'www-data', repro: 'curl "$TARGET/shell.php"', outcome: 'Flag1(已交)' }],
    footholds: [{ name: 'portal-ws', kind: 'webshell', access: '$TARGET/backup/sh.php', repro: 'curl "$TARGET/lfi"', persistent: false }],
  })

  // Materialized .redx-creds.txt exists with plaintext user:secret
  assert.equal(readFileSync(path.join(run1.workspaceRoot, CREDS_FILENAME), 'utf8').trim(), 'admin:DemoPass@2023')

  // Global default shares credentials across tasks & projects while isolating triedTargets per scope; explicit task/project scopes still work
  assert.equal(store.listCredentials(p.id, { graphId: g2.id, taskKey: 'b-02', scope: 'task' }).length, 0)
  assert.equal(store.listCredentials(p.id, { scope: 'task' }).length, 0)
  assert.equal(store.listCredentials(p.id, { graphId: g2.id, taskKey: 'b-02', scope: 'project' }).length, 1)
  assert.equal(store.listCredentials(p.id, { graphId: g2.id, taskKey: 'b-02' }).length, 1)

  // Cross-project sharing & per-scope triedTargets isolation (10.10.0.2 failure in p1 must NOT leak into p2)
  store.upsertCredentials(p.id, [{ user: 'admin', secret: 'DemoPass@2023', triedTargets: ['10.10.0.2:22'] }], { graphId: g1.id, taskKey: 'b-01' })
  const pOther = store.createProject({ mode: 'standard', title: 'other', origin: 'local', goal: 'verify' }).project
  const gOther = store.projectGraphs(pOther.id)[0]
  const otherCreds = store.listCredentials(pOther.id, { graphId: gOther.id })
  assert.equal(otherCreds.length, 1)
  assert.equal(otherCreds[0].secret, 'DemoPass@2023')
  assert.deepEqual(otherCreds[0].triedTargets, [], 'triedTargets must stay scoped to its originating task')
  assert.deepEqual(store.listCredentials(p.id, { graphId: g1.id, taskKey: 'b-01' })[0].triedTargets, ['10.10.0.2:22'])

  // Launch context auto-injects attackChain without duplicating credentials, plus credentials, credsFile, and sibling delayed HITs
  const ctx = launchContext(store, run1.id) as Record<string, any>
  assert.match(ctx.attackChain, /\[Hop 1\] portal \(\$TARGET\)/)
  assert.match(ctx.attackChain, /portal-ws\(webshell\)/)
  assert.doesNotMatch(ctx.attackChain, /已存明文凭据/, 'launchContext must not duplicate credentials inside attackChain')
  assert.equal(ctx.credentials[0].secret, 'DemoPass@2023')
  assert.equal(ctx.credsFile, CREDS_FILENAME)
  assert.ok(ctx.recentBackgroundHits.some((line: string) => line.includes('admin:DemoPass@2023 OK')))

  // Restart drift warning survives truncation under long attack chains
  const longCard = formatAttackChainCard({
    hops: Array.from({ length: 12 }, (_, idx) => ({
      hop: idx + 1,
      target: `host-${idx} ($TARGET)`,
      method: 'm'.repeat(160),
      access: 'root',
      repro: 'curl "$TARGET/' + 'x'.repeat(160) + '"',
    })),
    footholds: [],
    notes: 'n'.repeat(260),
  }, [], { restarted: true, maxChars: 600 })
  assert.ok(longCard.length <= 600)
  assert.match(longCard, /角色可能漂移/)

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

  // NativePlanGuard allows all 4 credential/chain tools across planVersion bumps
  const liveStep1 = s1.node<Step>(p.id, step1.id, 'step')
  liveStep1.planVersion = 2
  s1.saveNode(liveStep1)
  const planGuard = createPlanGuard(s1, run1.id)
  assert.match(String(planGuard.check({ name: 'bash', rootCallId: 'old-tree' })), /Plan changed/)
  for (const name of ['list_credentials', 'record_credential', 'read_attack_chain', 'update_attack_chain']) {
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

test('P4 & Park/Resume: currentTargets includes excludedTargets for peer tasks and oldTargets after restart', () => {
  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'benchmark', title: 'bm', origin: 'local', goal: 'verify' }).project
    const g1 = store.createGraph(p.id, { taskKey: 'b-01', title: 'b-01', origin: 't1', goal: 'solve b-01' })
    store.createGraph(p.id, { taskKey: 'b-02', title: 'b-02', origin: 't2', goal: 'solve b-02' })
    store.forGraph(p.id, g1.id).addStep(p.id, { role: 'soldier', taskKey: 'b-01', description: 'run', sourceIds: [g1.originId] })
    store.setBenchmarkHosts(p.id, 'b-01', ['10.0.174.40:80'])
    store.setBenchmarkHosts(p.id, 'b-02', ['10.0.174.42:80'])

    const beforePark = currentTargets(store, p.id, 'b-01')
    assert.deepEqual(beforePark.currentTargets, ['10.0.174.40:80'])
    assert.deepEqual(beforePark.excludedTargets, ['10.0.174.42:80'])
    assert.equal(beforePark.oldTargets, undefined)

    new LegionStore(store, p.id).park(p.id, 'b-01', 'stalled', 'resume later')
    store.setBenchmarkHosts(p.id, 'b-01', ['10.0.174.41:80'])
    store.setBenchmarkHosts(p.id, 'b-02', ['10.0.174.40:80'])

    const afterResume = currentTargets(store, p.id, 'b-01')
    assert.deepEqual(afterResume.currentTargets, ['10.0.174.41:80'])
    assert.deepEqual(afterResume.oldTargets, ['10.0.174.40:80'])
    assert.deepEqual(afterResume.excludedTargets, ['10.0.174.40:80'])
  } finally {
    store.close()
  }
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

test('HTTP API: global credentials CRUD/bulk import, project-deletion survival, and graph attack-chain endpoints', async t => {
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

  // PUT /attack-chain & GET /graph returns attackChain + task credentials + globalCredentialCount
  const putChain = await fetch(`${base}/v2/projects/${p1.id}/attack-chain?graphId=${g1.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hops: [{ hop: 1, target: '$TARGET:8080', method: '弱口令登录', access: 'admin', repro: 'curl "$TARGET:8080/admin"' }],
      footholds: [{ name: 'ws-1', kind: 'webshell', access: '$TARGET/sh.php', persistent: true }],
      notes: '内网段待探',
    }),
  })
  assert.equal(putChain.status, 200)
  const graphRes = await fetch(`${base}/v2/projects/${p1.id}/graph?graphId=${g1.id}`)
  assert.equal(graphRes.status, 200)
  const graphJson = await graphRes.json() as {
    attackChain: { hops: Array<{ target: string }>; footholds: Array<{ name: string }>; notes: string }
    credentials: Array<{ user: string }>
    globalCredentialCount: number
    credentialScope: string
  }
  assert.equal(graphJson.attackChain.hops[0].target, '$TARGET:8080')
  assert.equal(graphJson.attackChain.footholds[0].name, 'ws-1')
  assert.equal(graphJson.credentials.length, 1)
  assert.equal(graphJson.credentials[0].user, 'ops')
  assert.equal(graphJson.globalCredentialCount, 4)
  assert.equal(graphJson.credentialScope, 'global')

  // Board reusable summary exposes counts per graph
  const board = engine.legion.board()
  assert.deepEqual(board.projects.find(pr => pr.id === p1.id)?.reusable[g1.id], { credentials: 1, hops: 1, footholds: 1 })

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
