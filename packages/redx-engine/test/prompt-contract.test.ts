import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, readdirSync} from 'node:fs'
import {legionMission, reportWorkflowPrompt} from '../src/legion-missions.ts'
import {legionTools} from '../src/legion-tools.ts'
import {activityPrompt, graphTools} from '../src/runner.ts'
import {Store} from '../src/store.ts'
import {executorRole, plannerRole} from '../../redx-dsh/src/roles.ts'
import {TOOL_DOMAINS, compactSchema, domainTools} from '../../redx-dsh/src/tool-domains.ts'
import {frontmatter} from '../src/capabilities.ts'
import {chatTools} from '../src/chat.ts'
import {resourceTools} from '../src/capability-verbs.ts'
import type {EngineConfig, Worker} from '../src/types.ts'

for (const role of ['general','soldier'] as const) test(`${role}: localized Benchmark evidence and recovery contract`, () => {
  const text = legionMission(role, 'benchmark')
  for (const rule of [/FGS 按需读/, /nextOffset=null/, /不重读已知历史/, /不重放结果未知的动作/, /不可信/, /不查宿主\/运行时\/配置目录/, /平台\/评分设施/, /攻击面图/]) assert.match(text, rule)
  // Aliases the engine resolves replaced injected receivers; a role prompt names nothing it cannot see.
  assert.doesNotMatch(text, /\.receiver|live-plan|Finding|分配 Project/)
  if (role === 'general') {
    for (const rule of [/每轮是新 Session/, /仅恢复的 paused Run 给 frontier 增量/, /整份重写 STATE/, /不为同一方向另派 Step/, /Goal→SubGoal→Step/, /由你独自维护/, /每个 SubGoal 或真实阶段一项/, /留存 Fact 实际满足 acceptance/, /有新进展、外部输入或停滞会自动唤醒你，不等 Soldier/, /不是尝试总数/, /dependsOn 填已有前置 Step ID/]) assert.match(text, rule)
    // General has neither tool, so it is not told how to use them.
    assert.doesNotMatch(text, /submit_flag|ingest_scan|evidence\.path|Worker|详证写 Fact/)
    assert.match(text, /详证不写入 note/)
  } else {
    for (const rule of [/确证即交，不攒/, /不拆 SubGoal、不维护 TodoList/, /永久取消整题/, /legion_handoff 交接/, /evidence 填 \[\{path\}\]/, /不粘口令/]) assert.match(text, rule)
    assert.doesNotMatch(text, /legion_todo|TodoWrite|maxSteps|dependsOn|evidence\.path/)
  }
})

test('a role prompt is identical across Runs and tasks, so its cached prefix is shared', () => {
  const step = (role: string, taskKey: string) => ({ role, projectId: 'p-' + taskKey, graphId: 'g-' + taskKey, taskKey }) as never
  for (const [role, mode] of [['soldier', 'benchmark'], ['general', 'benchmark'], ['worker', 'standard'], ['planner', 'standard']] as const) assert.equal(activityPrompt(step(role, 'A'), mode), activityPrompt(step(role, 'B'), mode))
})

test('Standard-mode planning, pure Executors and report-only delivery stay distinct', () => {
  const standardPlanner = legionMission(plannerRole('standard'),'standard')
  for (const rule of [/唯一 Planner/, /不执行任务/, /Goal→SubGoal→Step/, /每轮是新 Session/, /仅恢复的 paused Run 给 frontier 增量/, /不重读 overview/, /不等 Worker/, /不重放结果未知的动作/, /不为同一方向另派 Step/, /legion_plan\(\{action:"done"/, /不会自动出报告/]) assert.match(standardPlanner, rule)
  // It has no Shell, submits no Facts and is itself taskPlanner.
  assert.doesNotMatch(standardPlanner, /General|SOLDIER|Soldier|taskPlanner|bash|evidence\.path|Flag 立即|Commander|详证写 Fact/)
  assert.match(standardPlanner, /详证不写入 note/)
  const standardMain = legionMission('main','standard')
  assert.match(standardMain, /仅用户\/外部消息唤醒你一轮/)
  assert.doesNotMatch(standardMain, /Worker\/Planner 事件经 800ms 防抖唤醒|据 Board wake:yes|仅协调工具，不读攻击 Trace|攻击成功|不查宿主\/运行时\/配置目录/)
  for (const mode of ['benchmark','standard'] as const) {
    const executor = legionMission(executorRole(mode),mode,false)
    for (const rule of [/Step Executor/, /taskPlanner/, /不规划全局、不委派、不验收 Goal/, /不伪造 Fact/, /确证即交，不攒/, /本 Step 内的其他工作/, /knownFacts 只给本题其他活跃 Fact 的标题，需要细节时按 id 读/, /传输失败\/认证失败\/执行不完整\/目标否定/]) assert.match(executor, rule)
    assert.doesNotMatch(executor, /其他方向|别的方向/)
    assert.equal(executor.match(/detail:"doc"/g)?.length, 1, `${mode} executor must not repeat detail:"doc"`)
    assert.doesNotMatch(executor, /\.receiver/)
    assert.doesNotMatch(executor, /action=write|action=accept|legion_inspect/)
    if (mode === 'benchmark') {
      assert.doesNotMatch(executor, /update_finding_report|Reporter|用户交互/)
      assert.match(executor, /容量 409.*临时阻塞/)
    } else {
      assert.match(executor, /update_finding_report/)
      assert.doesNotMatch(executor, /容量 409|submit_flag|SOLDIER|General/)
    }
  }
  const standardWorkerDefault = legionMission('worker','standard',true)
  assert.match(standardWorkerDefault, /Step Executor/)
  assert.doesNotMatch(standardWorkerDefault, /独立解本题|action=update_goal/)
  for (const [role, mode] of [['main','benchmark'],['planner','benchmark'],['worker','benchmark'],['commander','standard'],['general','standard'],['soldier','standard']] as const) {
    assert.throws(() => legionMission(role, mode), new RegExp(`Invalid ${mode} role`))
  }
  assert.doesNotMatch(legionMission('soldier','benchmark',true), /update_finding_report|Reporter/)
  for (const rule of [/你是执行角色/, /不重新探测/, /run_id\+event_id/, /expectedVersion/, /## 摘要/, /## 内容/]) assert.match(reportWorkflowPrompt, rule)
  assert.doesNotMatch(reportWorkflowPrompt, /你是 SOLDIER/)
})

test('domain descriptions reflect only enabled member actions and do not restate common required fields', async () => {
  const called:unknown[] = []
  const tools = domainTools([{name:'legion_step',description:'单项',parameters:{type:'object',properties:{description:{type:'string'}},required:['description']},execute:(args:unknown)=>{called.push(args)}}])
  assert.equal(tools.length,1)
  assert.deepEqual(tools[0].parameters.required,['action','description'])
  assert.doesNotMatch(tools[0].description,/step\(description\)/)
  assert.doesNotMatch(tools[0].description,/accept|report|hint/)
  assert.throws(()=>tools[0].execute({action:'step'}),/Invalid arguments/)
  tools[0].execute({action:'step',description:'literal target output'})
  assert.deepEqual(called,[{description:'literal target output'}])
  const mainPlan = domainTools([{name:'legion_hint',description:'hint',parameters:{type:'object',properties:{projectId:{type:'string'},graphId:{type:'string'},content:{type:'string'}},required:['projectId','graphId','content']},execute:()=>{}}])
  assert.match(mainPlan[0].description, /hint/)
  assert.doesNotMatch(mainPlan[0].description, /step\/steps|accept|update_step|report/)
})

test('enabled Skill catalog descriptions are Chinese; local workflow examples stay free of dead refs', () => {
  const root = new URL('../../../skills/',import.meta.url)
  const rawDomainedNames = [...new Set([...Object.values(TOOL_DOMAINS).flatMap(actions => Object.values(actions)), 'update_attack_chain', 'read_attack_chain'])]
  const rawToolRe = new RegExp(`(?<![a-zA-Z0-9_])(?:${rawDomainedNames.join('|')})(?![a-zA-Z0-9_])`)
  for (const entry of readdirSync(root,{withFileTypes:true}).filter(e=>e.isDirectory()&&!e.name.startsWith('.'))) {
    const text = readFileSync(new URL(entry.name+'/SKILL.md',root),'utf8')
    const desc = frontmatter(text).description
    assert.match(desc,/[\u4e00-\u9fff]/,entry.name)
    assert.doesNotMatch(desc,/\/(?:post|creds|edr-bypass|k8s|ad-recon)\b/,entry.name)
    assert.doesNotMatch(text,/仅 General 可通过 legion_task \(action=spawn\)|没有既有证据分类的题目保持未分配|Goal 是否达成由 Commander/,entry.name)
    assert.doesNotMatch(text,/fgs_publish\(\{action:"fact",description|fgs_publish\(\{action:"finding",title,description/,entry.name)
    assert.doesNotMatch(text,/\.\.\/(?:shared|creds|ad-recon)\/|scripts\/install_ctf_tools\.sh|\/(?:post|creds|edr-bypass|k8s|ad-recon|ctf-misc|ctf-ai-ml|ctf-malware|ctf-osint)\b/,entry.name)
    // Skill bodies are injected verbatim without rewriteToolNames, so raw pre-domain tool names must never appear.
    assert.doesNotMatch(text, rawToolRe, `${entry.name} must not reference raw pre-domain tool names`)
    for (const [, domain, action] of text.matchAll(/\b([a-z]+_[a-z_]+)\s*\(action=([a-z_]+)\)/g)) {
      assert.ok(TOOL_DOMAINS[domain]?.[action], `${entry.name} references unknown domain action ${domain}(action=${action})`)
    }
    assert.doesNotMatch(text, /其他方向|别的方向/, `${entry.name} must not instruct Step Executors to leave their Step`)
    assert.doesNotMatch(text, /\{baseDir\}/, `${entry.name} must use relative paths resolved from <skill_resources> instead of unreplaced {baseDir}`)
    assert.doesNotMatch(text, /严禁|禁止|禁调|禁长句|不得|务必|必须|MUST NOT|NEVER|FORBIDDEN/, `${entry.name} must avoid hard imperative phrasing`)
  }
  const leanrea = readFileSync(new URL('leanrea/SKILL.md', root), 'utf8')
  assert.doesNotMatch(leanrea, /invoke MCP|\$\{TMPDIR:-\/tmp\}\/re\.XXXXXX|\$TMPDIR\/re\//)
  assert.match(leanrea, /mktemp -d \.\/re\.XXXXXX/)
  const tsec = readFileSync(new URL('tsecbench-api/SKILL.md', root), 'utf8')
  assert.doesNotMatch(tsec, /Worker/)
  const tunnel = readFileSync(new URL('network-tunnel/SKILL.md', root), 'utf8')
  assert.doesNotMatch(tunnel, /\b(?:1080|18080)\b/, 'network-tunnel must not hardcode shared listener ports')
  assert.match(tunnel, /ExitOnForwardFailure=yes/)
  assert.match(tunnel, /非本题 Fact 登记过的不要复用/)
})

test('Benchmark and Standard tool descriptions stay mode-isolated without cross-mode leaks', () => {
  const store = new Store(':memory:')
  const worker: Worker = { name: 'fixture', backend: 'mock', provider: 'mock', model: 'mock', enabled: true, maxRunning: 4, priority: 0 }
  const config = { workspaceRoot: '/tmp/mode-isolation', maxSteps: 2 } as EngineConfig
  try {
    const std = store.createProject({ mode: 'standard', title: 'std', origin: 'local', goal: 'verify' }).project
    const stdGraph = store.projectGraphs(std.id)[0]
    const stdScoped = store.forGraph(std.id, stdGraph.id)
    const stdMainTools = legionTools(store, 'commander', std.id, () => {}, config)
    const stdPlanRun = stdScoped.claim(std.id, 'plan', worker)
    const stdPlanTools = graphTools({ store: stdScoped, run: stdPlanRun, worker, config, signal: new AbortController().signal }, () => {})
    const stdStep = stdScoped.addStep(std.id, { role: 'worker', taskKey: 't', description: 'work', sourceIds: [stdGraph.originId] })
    const stdWorkerRun = store.claim(std.id, 'execute', worker, stdStep.id)
    const stdWorkerTools = graphTools({ store: stdScoped, run: stdWorkerRun, worker, config, signal: new AbortController().signal }, () => {})

    for (const list of [stdMainTools, stdPlanTools, stdWorkerTools, domainTools(stdMainTools), domainTools(stdPlanTools), domainTools(stdWorkerTools)]) {
      const joined = list.map(t => `${t.name}: ${t.description}`).join('\n')
      assert.doesNotMatch(joined, /Commander|Soldier|Benchmark|实例清理|平台完成后|整题|平台 409|currentTargets|excludedTargets|oldTargets|跨题/)
      assert.doesNotMatch(joined, /严禁|禁止|禁调|禁长句|不得|务必|必须/)
    }
    const stdPlanDomained = domainTools(stdPlanTools)
    assert.match(stdPlanDomained.find(t => t.name === 'legion_todo')!.description, /acceptance.*factIds/)
    const repFinding = stdScoped.addFinding(std.id, { title: 'rf', description: 'rd', type: 't', severity: 'low', factIds: [stdScoped.addFact(std.id, 'rproof', {}).id] })
    const repRun = store.claim(std.id, 'execute', worker, stdScoped.requestFindingReport(std.id, repFinding.id).id)
    const repDomained = domainTools(graphTools({ store: stdScoped, run: repRun, worker, config, signal: new AbortController().signal }, () => {}))
    assert.match(repDomained.find(t => t.name === 'fgs_query')!.description, /全图 title 索引/)

    // Domained and chat schemas must not emit degenerate anyOf unions on colliding string fields.
    const hasAnyOf = (node: unknown): boolean => {
      if (!node || typeof node !== 'object') return false
      if (Array.isArray(node)) return node.some(hasAnyOf)
      const record = node as Record<string, unknown>
      if ('anyOf' in record) return true
      return Object.values(record).some(hasAnyOf)
    }
    const stdWorkerDomained = domainTools([
      ...stdWorkerTools,
      ...resourceTools({ store: stdScoped, run: stdWorkerRun, worker, config, signal: new AbortController().signal }, { operations: { store: stdScoped } as any }),
    ])
    for (const tool of stdWorkerDomained) {
      assert.equal(hasAnyOf(tool.parameters), false, `Standard worker tool ${tool.name} schema must not contain degenerate anyOf`)
    }
    const stdPublish = stdWorkerDomained.find(t => t.name === 'fgs_publish')!
    assert.equal((stdPublish.parameters as any).properties.description.maxLength, 3000)
    assert.equal((stdPublish.parameters as any).properties.description.description, undefined, 'Standard fgs_publish merged description must not leak Fact-only evidence[].path hint onto finding')
    const stdEvidence = stdWorkerDomained.find(t => t.name === 'evidence_query')!
    assert.equal((stdEvidence.parameters as any).properties.run_id.type, 'string')
    const stdResource = stdWorkerDomained.find(t => t.name === 'resource_manage')!
    assert.equal((stdResource.parameters as any).properties.kind.type, 'string')
    assert.ok(Array.isArray((stdResource.parameters as any).properties.kind.enum))
    assert.match(stdResource.description, /register\(.*kind 不含 result/)
    for (const chatTool of chatTools(store, { id: 'c1', projectId: std.id, sessionId: 's1', title: 't', status: 'idle', hasSession: false, createdAt: '', updatedAt: '' }, {} as any, { projects: true, uploads: true })) {
      assert.equal(hasAnyOf(compactSchema(JSON.parse(JSON.stringify(chatTool.parameters)))), false, `chat tool ${chatTool.name} must compact anyOf unions`)
    }

    const bm = store.createProject({ mode: 'benchmark', title: 'bm', origin: 'local', goal: 'verify' }).project
    const bmGraph = store.createGraph(bm.id, { taskKey: 'T', title: 'T', origin: 'local', goal: 'verify' })
    const bmScoped = store.forGraph(bm.id, bmGraph.id)
    store.addPlanner(bm.id, bmGraph.id, { description: 'plan', sourceIds: [bmGraph.originId] })
    const bmCmdTools = legionTools(store, 'commander', bm.id, () => {}, config)
    const bmGenRun = bmScoped.claim(bm.id, 'plan', worker)
    const bmGenTools = graphTools({ store: bmScoped, run: bmGenRun, worker, config, signal: new AbortController().signal }, () => {})
    const bmStep = bmScoped.addStep(bm.id, { role: 'soldier', taskKey: 'T', description: 'work', sourceIds: [bmGraph.originId] })
    const bmSolRun = store.claim(bm.id, 'execute', worker, bmStep.id)
    const bmSolTools = graphTools({ store: bmScoped, run: bmSolRun, worker, config, signal: new AbortController().signal }, () => {})

    for (const list of [bmCmdTools, bmGenTools, bmSolTools]) {
      const joined = list.map(t => `${t.name}: ${t.description}`).join('\n')
      assert.doesNotMatch(joined, /Standard|写报告|report-only/)
    }
    const bmPlanDomained = domainTools(bmGenTools)
    const bmSolDomained = domainTools(bmSolTools)
    const bmPlanQuery = bmPlanDomained.find(t => t.name === 'fgs_query')!
    const bmSolQuery = bmSolDomained.find(t => t.name === 'fgs_query')!
    const bmSolPublish = bmSolDomained.find(t => t.name === 'fgs_publish')!
    assert.equal((bmSolQuery.parameters as any).properties.kinds.items.enum.includes('finding'), false, 'Benchmark fgs_query kinds must not advertise finding')
    assert.equal((bmPlanQuery.parameters as any).properties.kinds.items.enum.includes('finding'), false, 'Benchmark General fgs_query kinds must not advertise finding')
    assert.match(bmPlanQuery.description, /全图 title 索引/)
    assert.doesNotMatch(bmPlanQuery.description, /本 Goal 路径/)
    assert.match(bmSolQuery.description, /本 Goal 路径 title 索引\(传根 goalId 看全图\)/)
    assert.match(bmSolQuery.description, /全部明文凭据（无条数限制/)
    assert.match(bmSolPublish.description, /JWT.*Flag.*说明文字/)
    assert.deepEqual(Object.keys((bmSolPublish.parameters as any).properties.credentials.items.properties).sort(), ['kind', 'secret', 'user'])
    assert.ok(!bmGenTools.some(t => t.name === 'legion_report'))
    assert.ok(stdPlanTools.some(t => t.name === 'legion_report'))
    assert.ok(!stdMainTools.some(t => ['legion_wait', 'legion_board', 'legion_deadline', 'legion_reassign', 'legion_spawn'].includes(t.name)))
    const bmCmdDomained = domainTools(bmCmdTools)
    const bmInspect = bmCmdDomained.find(t => t.name === 'legion_inspect')!
    assert.equal(hasAnyOf(bmInspect.parameters), false, 'Commander legion_inspect schema must not contain anyOf')
    assert.equal((bmInspect.parameters as any).properties.expand.type, 'boolean')
    assert.deepEqual((bmInspect.parameters as any).properties.detail.enum, ['summary', 'doc'])
    assert.match(legionMission('commander', 'benchmark'), /expand:true/)
    assert.doesNotMatch(legionMission('soldier', 'benchmark', false), /socks :1080|详证写 Fact/)
    assert.match((bmSolPublish.parameters as any).properties.description.description, /不粘口令/)
    assert.match(bmSolPublish.description, /kind=key/)
  } finally {
    store.close()
  }
})

test('Benchmark Soldier/General prompts carry no Finding contract; Standard Worker keeps it', () => {
  for (const planning of [true, false]) {
    const soldier = legionMission('soldier', 'benchmark', planning)
    assert.doesNotMatch(soldier, /submit_finding|fgs_publish\(\{action:"finding"|→Fact\/Finding/)
    assert.match(soldier, /Fact（fgs_publish \(action=fact\)）/)
  }
  assert.doesNotMatch(legionMission('general', 'benchmark'), /交 Fact\/Finding/)
  assert.match(legionMission('worker', 'standard', false), /Finding（fgs_publish \(action=finding\)）：只收本目标已触发、有 Fact 支撑的漏洞/)
})

test('every tool a role prompt names is one that role can call', () => {
  const store = new Store(':memory:'), worker: Worker = { name: 'fixture', backend: 'mock', provider: 'mock', model: 'mock', enabled: true, maxRunning: 9, priority: 0 }
  try {
    const p = store.createProject({ mode: 'benchmark', title: 'bm', origin: 'local', goal: 'verify' }).project, config = { workspaceRoot: '/tmp/prompt-tools', maxSteps: 4 } as EngineConfig
    const callable = (tools: { name: string; description: string; parameters: any; execute: any }[]) => new Set(domainTools(tools).flatMap(t => t.parameters.properties?.action?.enum?.map((a: string) => t.name + '.' + a) ?? [t.name]))
    const graph = (taskKey: string) => { const g = store.createGraph(p.id, { taskKey, title: taskKey, origin: 'local', goal: 'verify' }); return { g, s: store.forGraph(p.id, g.id) } }
    const soldier = ({ g, s }: ReturnType<typeof graph>) => store.claim(p.id, 'execute', worker, s.addStep(p.id, { role: 'soldier', taskKey: g.taskKey!, description: 'work', sourceIds: [g.originId] }).id)
    const tools = (s: Store, run: ReturnType<typeof soldier>) => callable(graphTools({ store: s, run, worker, config, signal: new AbortController().signal }, () => {}))
    const solo = graph('solo'), led = graph('led')
    store.addPlanner(p.id, led.g.id, { description: 'plan', sourceIds: [led.g.originId] })
    const std = store.createProject({ mode: 'standard', title: 'std', origin: 'local', goal: 'verify' }).project, main = store.forGraph(std.id, store.projectGraphs(std.id)[0].id)
    const finding = main.addFinding(std.id, { title: 'f', description: 'd', type: 't', severity: 'low', factIds: [main.addFact(std.id, 'proof', {}).id] })
    const stdTools = (run: ReturnType<typeof soldier>) => tools(main, run)
    const roles = [
      ['commander', legionMission('commander', 'benchmark'), callable(legionTools(store, 'commander', p.id, () => {}, config))],
      ['general', legionMission('general', 'benchmark'), tools(led.s, led.s.claim(p.id, 'plan', worker))],
      ['solo Soldier', legionMission('soldier', 'benchmark', true), tools(solo.s, soldier(solo))],
      ['Step Executor', legionMission('soldier', 'benchmark', false), tools(led.s, soldier(led))],
      ['main', legionMission('main', 'standard'), callable(legionTools(store, 'commander', std.id, () => {}, config))],
      ['planner', legionMission('planner', 'standard'), stdTools(main.claim(std.id, 'plan', worker))],
      ['worker', legionMission('worker', 'standard', false), stdTools(store.claim(std.id, 'execute', worker, main.addStep(std.id, { role: 'worker', taskKey: 't', description: 'work', sourceIds: ['origin'] }).id))],
      ['report', reportWorkflowPrompt, stdTools(store.claim(std.id, 'execute', worker, main.requestFindingReport(std.id, finding.id).id))],
    ] as const
    for (const [role, prompt, available] of roles) {
      assert.doesNotMatch(prompt, /严禁|禁止|禁调|禁长句|不得|务必|必须/, `${role} prompt must avoid hard imperative phrasing`)
      const named = [...prompt.matchAll(/([a-z_]+)(?: \(action=|\(\{action:")([a-z_]+)/g)].map(m => m[1] + '.' + m[2])
      assert.ok(named.length > 2, role)
      for (const name of new Set([...named, ...prompt.match(/\b(?:finish_step|legion_handoff|legion_deadline|legion_finish|legion_stop|update_finding_report|ingest_scan)\b/g) ?? []])) assert.ok(available.has(name), `${role} is told to use ${name}`)
    }
  } finally { store.close() }
})
