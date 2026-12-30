import { Type } from 'typebox'
import type { Todo } from './legion-todos.ts'
import { Router, body, projectMode, queryNumber, send } from './http.ts'
import type { RequestContext } from './http.ts'
import { Store } from './store.ts'
import { legacyProjectInfo, legacySummary } from './legacy.ts'
import { projectFgs, liveSteps } from './fgs.ts'
import { HttpError } from './types.ts'
import { graphContent, nodeContent } from './graph-content.ts'
import { formatCredentialsFileContent, parseBulkCredentialsText, resolveCredentialScope } from './reusable-state.ts'
import type { AttackFoothold, AttackHop, CredentialKind } from './reusable-state.ts'

const text = Type.String({ minLength: 1, pattern: '\\S' })

export function graphRoutes(router: Router, store: Store, planningTodos?: (projectId: string, graphId: string) => Todo[]) {
  const view = (c:RequestContext) => {
    if(!c.params.project)return store
    const id=c.params.project, graphId=c.url.searchParams.get('graphId')
    if(graphId)return store.forGraph(id,graphId)
    if(store.project(id).mode==='standard')return store.forGraph(id,store.projectGraphs(id)[0].id)
    if(/\/(?:graph|nodes|facts|goals|steps|findings|observations|intents|evidence|attack-chain)(?:\/|$)/.test(c.url.pathname))throw new HttpError(422,'Select graphId in a Benchmark Project')
    return store.forProject(id)
  }
  const p = (c: RequestContext) => c.params.project
  const currentOnly = (c: RequestContext) => {
    if (c.url.searchParams.has('revision') || c.url.searchParams.has('includeInactive')) throw new HttpError(422, 'FGS history has been removed; read current state without revision/includeInactive')
  }
  const createSchema = Type.Object({ mode: text, title: text, origin: text, goal: text, bootstrap: Type.Optional(Type.Boolean()), hints: Type.Optional(Type.Union([Type.Null(), Type.Array(Type.Object({ content: text, creator: text }))])) })
  router.add('POST', '/v2/projects', async c => {
    const input = await body(c.req, createSchema)
    send(c.res, store.createProject({ ...input, mode: projectMode(input.mode), hints: input.hints ?? [] }), 201)
  })
  router.add('GET', '/v2/projects/:project', c => store.project(p(c)).mode==='benchmark'&&!c.url.searchParams.has('graphId') ? {project:store.project(p(c)),graphs:store.projectGraphs(p(c))} : view(c).graph(p(c)))
  router.add('GET', '/projects', c => view(c).projects().map(project => legacySummary(view(c), project)))
  router.add('PUT', '/v2/projects/:project/title', async c => view(c).rename(p(c), (await body(c.req, Type.Object({ title: text }))).title))
  router.add('PUT', '/v2/projects/:project/status', async c => view(c).setStatus(p(c), (await body(c.req, Type.Object({ status: Type.Union([Type.Literal('active'), Type.Literal('stopped')]) }))).status))
  router.add('POST', '/v2/projects/:project/hints', async c => {
    const b=await body(c.req,Type.Object({content:text,creator:text}))
    send(c.res,store.commanderInput(p(c),b.content,b.creator,c.url.searchParams.get('graphId')??undefined),201)
  })
  router.add('GET','/v2/projects/:project/graphs',c=>store.projectGraphs(p(c)))
  router.add('POST','/v2/projects/:project/graphs',async c=>send(c.res,store.createGraph(p(c),await body(c.req,Type.Object({taskKey:text,title:text,origin:text,goal:text}))),201))
  router.add('GET', '/v2/projects/:project/graph', c => {
    currentOnly(c)
    const scoped = view(c)
    const graph = scoped.graph(p(c))
    const projection = projectFgs(graph), live = liveSteps(graph)
    const fgsNodes = [...projection.nodes, ...live.nodes]
    const fgsEdges = [...projection.edges, ...live.edges]
    const rawSurface = scoped.readSurface(p(c))
    const surface = {
      nodes: rawSurface.nodes.map(({ handle, status, prefix, updatedAt }) => ({
        handle, status, prefix, updatedAt,
      })),
      edges: rawSurface.edges.map(({ src, dst, rel }) => ({ src, dst, rel })),
    }
    const graphId = scoped.graphScope ?? graph.graph?.id, taskKey = graph.graph?.taskKey ?? undefined
    const attackChain = graphId ? scoped.getAttackChain(p(c), graphId) : null
    const taskCredentials = graphId ? scoped.listCredentials(p(c), { graphId, taskKey, scope: 'task' }) : []
    const availableCredentials = scoped.listCredentials(p(c), { graphId, taskKey })
    // The live layer is a canvas-only virtual overlay; exports and tools keep the pure projection.
    return {
      ...graphContent(graph, false),
      ...projection,
      ...(planningTodos && graphId ? { planningTodos: planningTodos(p(c), graphId) } : {}),
      nodes: fgsNodes,
      edges: fgsEdges,
      fgs: { nodes: fgsNodes, edges: fgsEdges },
      surface,
      attackChain,
      credentials: taskCredentials,
      globalCredentialCount: availableCredentials.length,
      credentialScope: resolveCredentialScope(store.project(p(c)).mode),
    }
  })
  const credentialKind = Type.Union([Type.Literal('password'), Type.Literal('key'), Type.Literal('token')])
  const credentialItemSchema = Type.Object({
    user: Type.Optional(Type.String()),
    secret: Type.String({ minLength: 1 }),
    kind: Type.Optional(credentialKind),
    source: Type.Optional(Type.String()),
    verifiedOn: Type.Optional(Type.Array(Type.String())),
    triedTargets: Type.Optional(Type.Array(Type.String())),
  }, { additionalProperties: false })
  router.add('GET', '/v2/credentials', c => {
    const projectId = c.url.searchParams.get('projectId') ?? undefined
    const rawKind = c.url.searchParams.get('kind')
    const kind = rawKind && ['password', 'key', 'token'].includes(rawKind) ? rawKind as CredentialKind : undefined
    const q = c.url.searchParams.get('q') ?? undefined
    const credentials = store.listGlobalCredentials({ projectId, kind, q })
    return {
      scope: resolveCredentialScope('standard'),
      credentials,
      projects: store.projects().map(pr => ({ id: pr.id, title: pr.title })),
      exportText: formatCredentialsFileContent(credentials),
    }
  })
  router.add('POST', '/v2/credentials', async c => {
    const input = await body(c.req, Type.Object({
      credentials: Type.Optional(Type.Array(credentialItemSchema, { minItems: 1, maxItems: 200 })),
      bulkText: Type.Optional(Type.String()),
      kind: Type.Optional(credentialKind),
      source: Type.Optional(Type.String()),
      projectId: Type.Optional(Type.String()),
      graphId: Type.Optional(Type.String()),
      taskKey: Type.Optional(Type.String()),
    }, { additionalProperties: false }))
    const items = input.credentials?.length
      ? input.credentials
      : input.bulkText?.trim()
        ? parseBulkCredentialsText(input.bulkText, { kind: input.kind, source: input.source })
        : []
    if (!items.length) throw new HttpError(422, 'Provide credentials or non-empty bulkText')
    send(c.res, store.upsertGlobalCredentials(items, { projectId: input.projectId, graphId: input.graphId, taskKey: input.taskKey }), 201)
  })
  router.add('DELETE', '/v2/credentials/:id', c => store.deleteCredential(c.params.id))
  const attackChainSchema = Type.Object({
    hops: Type.Optional(Type.Array(Type.Object({
      hop: Type.Integer({ minimum: 1, maximum: 32 }),
      target: Type.String({ minLength: 1 }),
      method: Type.String({ minLength: 1 }),
      access: Type.String({ minLength: 1 }),
      repro: Type.Optional(Type.String()),
      outcome: Type.Optional(Type.String()),
    }, { additionalProperties: false }))),
    footholds: Type.Optional(Type.Array(Type.Object({
      name: Type.String({ minLength: 1 }),
      kind: Type.Union([Type.Literal('webshell'), Type.Literal('shell'), Type.Literal('tunnel'), Type.Literal('session'), Type.Literal('script')]),
      access: Type.String({ minLength: 1 }),
      repro: Type.Optional(Type.String()),
      persistent: Type.Optional(Type.Boolean()),
    }, { additionalProperties: false }))),
    notes: Type.Optional(Type.String()),
    replace: Type.Optional(Type.Boolean()),
  }, { additionalProperties: false })
  router.add('PUT', '/v2/projects/:project/attack-chain', async c => {
    const scoped = view(c)
    const input = await body(c.req, attackChainSchema)
    return scoped.upsertAttackChain(p(c), {
      hops: input.hops as AttackHop[] | undefined,
      footholds: input.footholds as AttackFoothold[] | undefined,
      notes: input.notes,
    }, { graphId: scoped.graphScope, replace: input.replace ?? true })
  })
  router.add('GET', '/v2/projects/:project/nodes/:node', c => {
    const detail = c.url.searchParams.get('detail') ?? 'summary'
    if (detail !== 'summary' && detail !== 'doc') throw new HttpError(422, 'detail must be summary or doc')
    return view(c).readNode(p(c), c.params.node, detail)
  })
  router.add('GET', '/v2/projects/:project/runs', c => { view(c).project(p(c)); return view(c).runs(p(c)) })
  router.add('GET', '/v2/projects/:project/steps/:node/runs', c => { const scoped=view(c); scoped.node(p(c), c.params.node, 'step'); return scoped.runs(p(c),{stepId:c.params.node}) })
  router.add('GET', '/v2/projects/:project/runs/:run/events', c => {
    const run=store.run(c.params.run)
    if (run.projectId !== p(c) || c.url.searchParams.has('graphId')&&run.graphId!==c.url.searchParams.get('graphId')) throw new HttpError(404, 'Run not found')
    return view(c).db.prepare('SELECT id,data FROM audit_events WHERE project_id=? AND run_id=? AND id<? ORDER BY id DESC LIMIT ?')
      .all(p(c), c.params.run, queryNumber(c.url, 'before', Number.MAX_SAFE_INTEGER), queryNumber(c.url, 'limit', 100, 1, 500))
      .map(row => ({ ...JSON.parse(String(row.data)), id: Number(row.id) })).reverse()
  })
  for (const kind of ['goals', 'steps', 'findings', 'facts', 'observations'] as const) router.add('GET', `/v2/projects/:project/${kind}`, c => { currentOnly(c); return view(c).nodes(p(c), [kind.slice(0, -1) as 'goal' | 'step' | 'finding' | 'fact' | 'observation'], { context: true, ...(c.url.searchParams.has('limit') ? { limit: queryNumber(c.url, 'limit', 100, 1, 100), offset: queryNumber(c.url, 'offset', 0) } : {}) }).map(node => nodeContent(node)) })
  router.add('GET', '/v2/projects/:project/graph/delta', c => view(c).graphDelta(p(c), queryNumber(c.url, 'after', 0), queryNumber(c.url, 'limit', 100, 1, 100)))
  router.add('POST', '/v2/projects/:project/runs/:run/resolve', async c => {
    if (view(c).run(c.params.run).projectId !== p(c)) throw new HttpError(404, 'Run not found')
    return view(c).resolveUnknown(c.params.run, (await body(c.req, Type.Object({ resolution: text }))).resolution)
  })
  router.add('POST', '/v2/projects/:project/findings/:node/report', c => view(c).requestFindingReport(p(c), c.params.node))
  router.add('GET', '/v2/projects/:project/events', c => view(c).events(p(c), queryNumber(c.url, 'after', 0), queryNumber(c.url, 'limit', 100, 1, 500)))
  router.add('POST', '/projects/:project/reopen', async c => { const b = await body(c.req, Type.Object({ description: text, creator: text })), hint = view(c).reopen(p(c), b.description, b.creator); return { project: legacyProjectInfo(view(c).project(p(c))), hint } })
}
