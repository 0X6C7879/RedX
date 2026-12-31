import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { Store } from '../src/store.ts'

function createSurfaceApp(surface: { nodes: any[]; edges: any[] }) {
  const context = vm.createContext({ window: {} as any })
  vm.runInContext(readFileSync(new URL('../../../static/fgs-overview.js', import.meta.url), 'utf8'), context)
  return {
    app: {
      ...context.window.redxOverview,
      fgs: { surface },
      renderOverview() {},
      highlightOverviewSelection() {},
    },
    helpers: context.window.redxSurfaceHelpers,
  }
}

test('3D surface view clones fgs.surface cleanly, encodes 5 statuses, filters by status, and computes focus', () => {
  const store = new Store(':memory:')
  try {
    const id = store.createProject({ title: 'Surface 3D', origin: '10.0.0.0/24', goal: 'Map surface' }).project.id
    store.upsertSurface(id, {
      items: [
        { handle: 'ip:10.0.0.5', status: 'done' },
        { handle: 'endpoint:POST /api/upload', status: 'hit' },
        { handle: 'service:10.0.0.5:8080(http)', status: 'in_progress' },
        { handle: 'cred:svc_backup', status: 'discovered' },
        { handle: 'bin:false_positive', status: 'invalid' },
      ],
      edges: [
        { src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(http)', rel: 'contains' },
        { src: 'service:10.0.0.5:8080(http)', dst: 'endpoint:POST /api/upload', rel: 'contains' },
      ],
    })

    const surface = store.readSurface(id)
    const before = JSON.stringify(surface)
    const { app, helpers } = createSurfaceApp(surface)

    // Non-mutating clone + degree tracking
    const data = app.overviewData()
    assert.equal(data.nodes.length, 5)
    assert.equal(data.links.length, 2)
    assert.equal(data.nodes.find((n: any) => n.handle === 'cred:svc_backup').degree, 0)
    assert.equal(data.nodes.find((n: any) => n.handle === 'service:10.0.0.5:8080(http)').degree, 2)
    assert.equal(data.nodes.find((n: any) => n.handle === 'endpoint:POST /api/upload').radius, 6.8)
    assert.equal(data.nodes.find((n: any) => n.handle === 'bin:false_positive').radius, 3.2)
    data.nodes[0].x = 42
    data.links[0].source = data.nodes[0]
    assert.equal(JSON.stringify(surface), before, '3D force layout mutations must never leak into fgs.surface')

    // 5-state counts & filtering
    assert.deepEqual({ ...app.surfaceStatusCounts() }, { all: 5, discovered: 1, in_progress: 1, done: 1, hit: 1, invalid: 1 })
    app.setSurfaceStatusFilter('invalid')
    const invalidOnly = app.overviewData()
    assert.deepEqual(invalidOnly.nodes.map((n: any) => n.handle), ['bin:false_positive'])
    assert.equal(invalidOnly.links.length, 0)
    app.setSurfaceStatusFilter('all')

    // Middle-ellipsis preserves prefix and tail for long handles
    const short = helpers.surfaceShortHandle('endpoint:POST http://172.19.0.3:8080/api/v1/admin/login', 32)
    assert.ok(short.startsWith('endpoint:…'))
    assert.ok(short.endsWith('/admin/login'))
    assert.equal(short.length, 32)

    // Search matches handle, prefix, and status literally
    app.overviewQuery = 'cred:'
    assert.deepEqual(app.overviewSearchResults().map((n: any) => n.handle), ['cred:svc_backup'])
    app.overviewQuery = 'invalid'
    assert.deepEqual(app.overviewSearchResults().map((n: any) => n.handle), ['bin:false_positive'])
    app.overviewQuery = '.*'
    assert.equal(app.overviewSearchResults().length, 0)

    // Focus drawer data includes incoming/outgoing edges without Fact coupling
    const focus = structuredClone(app.surfaceFocusOf('service:10.0.0.5:8080(http)'))
    assert.equal(focus.status, 'in_progress')
    assert.deepEqual(focus.incoming, [{ src: 'ip:10.0.0.5', rel: 'contains' }])
    assert.deepEqual(focus.outgoing, [{ dst: 'endpoint:POST /api/upload', rel: 'contains' }])
    assert.equal(focus.facts, undefined)
  } finally {
    store.close()
  }
})

test('prefix cluster force pulls isolated nodes toward distinct prefix anchors without disturbing connected nodes', () => {
  const { helpers } = createSurfaceApp({ nodes: [], edges: [] })
  const force = helpers.createPrefixClusterForce(0.1, 100)
  const nodes = [
    { id: 'cred:a', prefix: 'cred', degree: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 },
    { id: 'bin:b', prefix: 'bin', degree: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 },
    { id: 'ip:10.0.0.1', prefix: 'ip', degree: 2, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 },
  ]
  force.initialize(nodes)
  force(1.0)

  // Connected node velocity untouched
  assert.deepEqual([nodes[2].vx, nodes[2].vy, nodes[2].vz], [0, 0, 0])
  // Isolated nodes with different prefixes pulled toward distinct non-zero 3D directions
  assert.notDeepEqual([nodes[0].vx, nodes[0].vy, nodes[0].vz], [nodes[1].vx, nodes[1].vy, nodes[1].vz])
  assert.ok(Math.hypot(nodes[0].vx, nodes[0].vy, nodes[0].vz) > 0)
  assert.ok(Math.hypot(nodes[1].vx, nodes[1].vy, nodes[1].vz) > 0)
})

test('frontend consolidates to 2 Tabs [FGS 图 | 攻击面] and removes legacy fgs-surface/topology/anchor dead code', () => {
  assert.equal(existsSync(new URL('../../../static/fgs-surface.js', import.meta.url)), false, 'static/fgs-surface.js must be removed')
  const html = readFileSync(new URL('../../../static/index.html', import.meta.url), 'utf8')
  assert.match(html, /setFgsMode\('graph'\).*FGS 图/)
  assert.match(html, /setFgsMode\('surface'\).*攻击面/)
  assert.doesNotMatch(html, /fgs-surface\.js|redxSurface|attackSurface|fgs\.topology|cyTopo|cySurface|fgs-surface-meter|fgs-card-facts|setFgsMode\('coverage'\)|setFgsMode\('topology'\)|setFgsMode\('overview'\)/)
})

test('3D surface graph infers segment/host/service links, virtual /24 hubs, hop layers, and note search without mutating overviewData', () => {
  const surface = {
    nodes: [
      { handle: 'ip:192.168.1.5', status: 'hit', prefix: 'ip', note: '22,80 open; socks5 :1080', updatedAt: 1 },
      { handle: 'ip:192.168.1.6', status: 'done', prefix: 'ip', note: '22 open', updatedAt: 2 },
      { handle: 'service:192.168.1.5:80(http)', status: 'hit', prefix: 'service', note: 'Portal RCE', updatedAt: 3 },
      { handle: 'cidr:10.10.2.0/24', status: 'in_progress', prefix: 'cidr', note: '内网业务段', updatedAt: 4 },
      { handle: 'ip:10.10.2.9', status: 'discovered', prefix: 'ip', note: '445,3389 open', updatedAt: 5 },
    ],
    edges: [
      { src: 'ip:192.168.1.5', dst: 'cidr:10.10.2.0/24', rel: 'reaches' },
    ],
  }
  const { app, helpers } = createSurfaceApp(surface)
  const base = app.overviewData()
  assert.equal(base.nodes.length, 5)
  assert.equal(base.links.length, 1)

  const scene = helpers.build3dTopologyData(base)
  // Original overviewData untouched
  assert.equal(base.nodes.length, 5)
  assert.equal(base.links.length, 1)
  // Virtual /24 hub connects the two 192.168.1.x hosts; explicit cidr connects 10.10.2.9; host connects service
  assert.ok(scene.nodes.some((n: any) => n.virtual && n.handle === '192.168.1.0/24'))
  assert.ok(scene.links.some((l: any) => l.inferred && l.src === '__seg__:192.168.1.0/24' && l.dst === 'ip:192.168.1.5'))
  assert.ok(scene.links.some((l: any) => l.inferred && l.src === 'ip:192.168.1.5' && l.dst === 'service:192.168.1.5:80(http)'))
  assert.ok(scene.links.some((l: any) => l.inferred && l.src === 'cidr:10.10.2.0/24' && l.dst === 'ip:10.10.2.9'))
  // Hop layers separate entry segment (0) from pivoted segment (1)
  assert.equal(scene.nodes.find((n: any) => n.handle === 'ip:192.168.1.5').hopLayer, 0)
  assert.equal(scene.nodes.find((n: any) => n.handle === 'ip:10.10.2.9').hopLayer, 1)
  // Search matches note content & edge colors include routes/resolves
  app.overviewQuery = 'socks5'
  assert.deepEqual(structuredClone(app.overviewSearchResults().map((n: any) => n.handle)), ['ip:192.168.1.5'])
  assert.ok(helpers.SURFACE_REL_COLORS.routes)
  assert.ok(helpers.SURFACE_REL_COLORS.resolves)
})

test('3D surface graph gives a single host a segment hub and clusters by explicit CIDR rather than /24', () => {
  const surface = {
    nodes: [
      { handle: 'cidr:10.10.0.0/16', status: 'discovered', prefix: 'cidr', updatedAt: 1 },
      { handle: 'ip:10.10.2.9', status: 'discovered', prefix: 'ip', note: '445 open', updatedAt: 2 },
      { handle: 'ip:192.168.9.4', status: 'done', prefix: 'ip', note: '22 open', updatedAt: 3 },
    ],
    edges: [],
  }
  const { helpers } = createSurfaceApp(surface)
  const scene = helpers.build3dTopologyData(createSurfaceApp(surface).app.overviewData())
  assert.ok(scene.nodes.some((n: any) => n.virtual && n.handle === '192.168.9.0/24'))
  assert.ok(scene.links.some((l: any) => l.inferred && l.src === '__seg__:192.168.9.0/24' && l.dst === 'ip:192.168.9.4'))
  assert.ok(scene.links.some((l: any) => l.inferred && l.src === 'cidr:10.10.0.0/16' && l.dst === 'ip:10.10.2.9'))
  assert.equal(scene.nodes.find((n: any) => n.handle === 'ip:10.10.2.9').clusterKey, 'seg:10.10.0.0/16')
  assert.equal(scene.nodes.find((n: any) => n.handle === 'ip:10.10.2.9').segment, '10.10.0.0/16')
})
