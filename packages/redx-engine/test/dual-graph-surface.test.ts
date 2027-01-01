import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/store.ts'
import { normalizeSurfaceHandle, surfacePrefix, inferSurfaceEdgeRel, formatSurfaceText } from '../src/surface.ts'
import { graphTools, launchContext, livePlan, plannerContext } from '../src/runner.ts'
import { serveEngine } from '../src/index.ts'
import { legionMission } from '../src/legion-missions.ts'
import type { EngineConfig, SurfaceGraph, Worker } from '../src/types.ts'

const worker: Worker = {
  name: 'surface-fixture',
  provider: 'mock',
  model: 'mock',
  enabled: true,
  maxRunning: 4,
  priority: 0,
  backend: 'mock',
  roles: ['planner', 'worker', 'general', 'soldier'],
}

test('normalizeSurfaceHandle normalizes ARTEX prefixes while preserving case-sensitive paths & code symbols', () => {
  assert.equal(normalizeSurfaceHandle('  ROOT_DOMAIN:Corp.COM.  '), 'root_domain:corp.com')
  assert.equal(normalizeSurfaceHandle('SubDomain:API.Corp.Com.'), 'subdomain:api.corp.com')
  assert.equal(normalizeSurfaceHandle('IP:2001:DB8::1'), 'ip:2001:db8::1')
  assert.equal(normalizeSurfaceHandle('CIDR:10.10.2.0/24'), 'cidr:10.10.2.0/24')
  assert.equal(normalizeSurfaceHandle('Service:API.Corp.Com.:8080(HTTP)'), 'service:api.corp.com:8080(http)')
  assert.equal(normalizeSurfaceHandle('service:10.0.0.5:445/SMB'), 'service:10.0.0.5:445(smb)')
  assert.equal(normalizeSurfaceHandle('endpoint:post   /api/Auth/Login'), 'endpoint:POST /api/Auth/Login')
  assert.equal(normalizeSurfaceHandle('pivot:SOCKS:Bastion.Corp.Local.'), 'pivot:socks:bastion.corp.local')
  assert.equal(normalizeSurfaceHandle('FN:FileController.download'), 'fn:FileController.download')
  assert.equal(normalizeSurfaceHandle('cred:Svc_Backup@corp.local'), 'cred:Svc_Backup@corp.local')
  assert.equal(normalizeSurfaceHandle('10.10.2.15'), 'ip:10.10.2.15')
  assert.equal(normalizeSurfaceHandle('10.10.2.0/24'), 'cidr:10.10.2.0/24')
  assert.equal(normalizeSurfaceHandle('2001:DB8::1'), 'ip:2001:db8::1')
  assert.equal(normalizeSurfaceHandle('ip:[2001:DB8::1]'), 'ip:2001:db8::1')
  assert.equal(normalizeSurfaceHandle('2001:DB8::/32'), 'cidr:2001:db8::/32')
  assert.equal(surfacePrefix('endpoint:POST /api/login'), 'endpoint')
  assert.equal(surfacePrefix('bare-handle'), 'other')
  assert.equal(inferSurfaceEdgeRel('ip:10.0.0.5', 'cidr:10.10.2.0/24'), 'reaches')
  assert.equal(inferSurfaceEdgeRel('cidr:10.0.0.0/24', 'cidr:172.16.0.0/24'), 'routes')
  assert.equal(inferSurfaceEdgeRel('ip:10.0.0.5', 'service:10.0.0.5:8080(http)'), 'contains')
  assert.equal(inferSurfaceEdgeRel('host:oa', 'ip:10.0.0.5'), 'resolves')
  assert.equal(inferSurfaceEdgeRel('bin:chal', 'fn:chal!main'), 'contains')
  assert.equal(inferSurfaceEdgeRel('fn:a', 'fn:b', '  Calls '), 'calls')
  assert.equal(inferSurfaceEdgeRel('fn:a', 'fn:b'), 'links')
  assert.equal(inferSurfaceEdgeRel('ip:10.0.0.5', 'ip:10.0.0.6'), 'links')
  assert.equal(inferSurfaceEdgeRel('ip:10.0.0.5', 'ip:10.10.2.15'), 'reaches')
  assert.equal(inferSurfaceEdgeRel('ip:2001:db8:1::1', 'ip:2001:db8:1::2'), 'links')
  assert.equal(inferSurfaceEdgeRel('ip:2001:db8:1::1', 'ip:2001:db8:2::1'), 'reaches')
})

test('surface CRUD: idempotent upsert, 5 statuses including invalid, legacy DB migration, cascade delete, and zero planningRevision bump', () => {
  const store = new Store(':memory:')
  try {
    const project = store.createProject({ title: 'Dual Graph', origin: '10.10.0.0/16', goal: 'Map & test surface' }).project
    const graphId = store.projectGraphs(project.id)[0].id
    const scoped = store.forGraph(project.id, graphId)

    const revBefore = store.project(project.id).planningRevision
    const graphRevBefore = store.projectGraph(project.id, graphId).revision
    let changeEmits = 0
    store.changes.on('change', () => { changeEmits++ })

    scoped.addFact(project.id, 'Port scan found 8080 open', { title: 'Port scan 10.0.0.5' })
    const revAfterFact = store.project(project.id).planningRevision
    assert.equal(revAfterFact, revBefore + 1)

    // First upsert sets status='in_progress' and auto-creates edge endpoint as discovered
    const r1 = scoped.upsertSurface(project.id, {
      items: [
        { handle: 'ip:10.0.0.5', status: 'in_progress' },
        { handle: 'endpoint:GET http://10.0.0.5:8080/false-positive', status: 'invalid' },
      ],
      edges: [{ src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(HTTP)', rel: 'contains' }],
    })
    assert.deepEqual(r1.createdHandles.sort(), [
      'endpoint:GET http://10.0.0.5:8080/false-positive',
      'ip:10.0.0.5',
      'service:10.0.0.5:8080(http)',
    ])
    assert.equal(r1.edgesCreated, 1)

    // Writing surface MUST NOT bump planningRevision or graph.revision
    assert.equal(store.project(project.id).planningRevision, revAfterFact)
    assert.equal(store.projectGraph(project.id, graphId).revision, graphRevBefore + 1)
    const planner = store.projectGraph(project.id, graphId).planner!
    const eventsBeforeAck = store.events(project.id, 0, 500, undefined, true)
    assert.ok(!eventsBeforeAck.some(e => e.type === 'surface.updated'), 'surface.updated stays excluded from STATE_EVENT_SQL')
    assert.ok(store.events(project.id, 0, 500, undefined, false).some(e => e.type === 'surface.updated'), 'surface.updated is recorded in events table')

    // Re-upserting without status preserves existing status ('in_progress') and does not duplicate node/edge
    const r2 = scoped.upsertSurface(project.id, {
      items: [{ handle: '  IP:10.0.0.5 ' }],
      edges: [{ src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(http)', rel: 'contains' }],
    })
    assert.deepEqual(r2.createdHandles, [])
    assert.equal(r2.edgesCreated, 0)

    const surface = scoped.readSurface(project.id)
    assert.equal(surface.nodes.length, 3)
    assert.equal(surface.edges.length, 1)
    const ipNode = surface.nodes.find(n => n.handle === 'ip:10.0.0.5')!
    const svcNode = surface.nodes.find(n => n.handle === 'service:10.0.0.5:8080(http)')!
    const invNode = surface.nodes.find(n => n.handle === 'endpoint:GET http://10.0.0.5:8080/false-positive')!
    assert.equal(ipNode.status, 'in_progress')
    assert.equal(svcNode.status, 'discovered', 'auto-created edge endpoint defaults to discovered')
    assert.equal(invNode.status, 'invalid')
    assert.equal((ipNode as any).factIds, undefined)
    assert.equal((ipNode as any).facts, undefined)

    // surface_anchors table is retired
    assert.equal(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='surface_anchors'").get(), undefined)

    // Deleting the Project cascades surface_nodes and surface_edges
    store.db.prepare('DELETE FROM projects WHERE id=?').run(project.id)
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM surface_nodes').get() as { n: number }).n, 0)
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM surface_edges').get() as { n: number }).n, 0)
    assert.equal(store.db.prepare('PRAGMA foreign_key_check').all().length, 0)
    void planner; void changeEmits
  } finally {
    store.close()
  }

  // Verify legacy 4-state DB table + surface_anchors migrates smoothly to 5-state schema
  const dir = mkdtempSync(path.join(os.tmpdir(), 'redx-surface-migrate-'))
  const dbPath = path.join(dir, 'legacy.db')
  try {
    const initial = new Store(dbPath)
    const project = initial.createProject({ title: 'Legacy', origin: '10.0.0.1', goal: 'Migrate' }).project
    const graphId = initial.projectGraphs(project.id)[0].id
    initial.close()

    // Simulate old 4-state surface_nodes CHECK constraint + surface_anchors table
    const raw = new DatabaseSync(dbPath)
    raw.exec('PRAGMA foreign_keys = OFF')
    raw.exec(`
      DROP TABLE surface_edges;
      DROP TABLE surface_nodes;
      CREATE TABLE surface_nodes (
        project_id  TEXT NOT NULL,
        graph_id    TEXT NOT NULL,
        handle      TEXT NOT NULL,
        status      TEXT NOT NULL DEFAULT 'discovered' CHECK (status IN ('discovered', 'in_progress', 'done', 'hit')),
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        PRIMARY KEY (project_id, graph_id, handle),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE TABLE surface_edges (
        project_id  TEXT NOT NULL,
        graph_id    TEXT NOT NULL,
        src         TEXT NOT NULL,
        dst         TEXT NOT NULL,
        rel         TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (project_id, graph_id, src, dst, rel),
        FOREIGN KEY (project_id, graph_id, src) REFERENCES surface_nodes(project_id, graph_id, handle) ON DELETE CASCADE,
        FOREIGN KEY (project_id, graph_id, dst) REFERENCES surface_nodes(project_id, graph_id, handle) ON DELETE CASCADE
      );
      CREATE TABLE surface_anchors (
        project_id TEXT NOT NULL, graph_id TEXT NOT NULL, surface_handle TEXT NOT NULL, fact_id TEXT NOT NULL, created_at INTEGER NOT NULL
      );
    `)
    raw.prepare('INSERT INTO surface_nodes VALUES (?,?,?,?,?,?)').run(project.id, graphId, 'ip:10.0.0.1', 'done', 1, 1)
    raw.prepare('INSERT INTO surface_nodes VALUES (?,?,?,?,?,?)').run(project.id, graphId, 'service:10.0.0.1:80(http)', 'discovered', 1, 1)
    raw.prepare('INSERT INTO surface_edges VALUES (?,?,?,?,?,?)').run(project.id, graphId, 'ip:10.0.0.1', 'service:10.0.0.1:80(http)', 'contains', 1)
    raw.close()

    const migrated = new Store(dbPath)
    try {
      const scoped = migrated.forGraph(project.id, graphId)
      assert.equal(migrated.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='surface_anchors'").get(), undefined)
      scoped.upsertSurface(project.id, { items: [{ handle: 'service:10.0.0.1:80(http)', status: 'invalid', note: 'migrated note' }] })
      const surface = scoped.readSurface(project.id)
      assert.equal(surface.nodes.length, 2)
      assert.equal(surface.edges.length, 1)
      assert.equal(surface.nodes.find(n => n.handle === 'service:10.0.0.1:80(http)')!.status, 'invalid')
      assert.equal(surface.nodes.find(n => n.handle === 'service:10.0.0.1:80(http)')!.note, 'migrated note')
      assert.ok(migrated.db.prepare('PRAGMA table_info(surface_nodes)').all().some(c => c.name === 'note'))
      assert.equal(migrated.db.prepare('PRAGMA foreign_key_check').all().length, 0)
    } finally {
      migrated.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // Already-upgraded 5-state tables created before the note column must still gain it.
  const noteDir = mkdtempSync(path.join(os.tmpdir(), 'redx-surface-note-migrate-'))
  const noteDbPath = path.join(noteDir, 'five-state.db')
  try {
    const initial = new Store(noteDbPath)
    const project = initial.createProject({ title: 'FiveState', origin: '10.0.0.1', goal: 'Note migrate' }).project
    const graphId = initial.projectGraphs(project.id)[0].id
    initial.close()

    const raw = new DatabaseSync(noteDbPath)
    raw.exec('PRAGMA foreign_keys = OFF')
    raw.exec(`
      DROP TABLE surface_edges;
      DROP TABLE surface_nodes;
      CREATE TABLE surface_nodes (
        project_id  TEXT NOT NULL,
        graph_id    TEXT NOT NULL,
        handle      TEXT NOT NULL,
        status      TEXT NOT NULL DEFAULT 'discovered' CHECK (status IN ('discovered', 'in_progress', 'done', 'hit', 'invalid')),
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        PRIMARY KEY (project_id, graph_id, handle),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE TABLE surface_edges (
        project_id  TEXT NOT NULL,
        graph_id    TEXT NOT NULL,
        src         TEXT NOT NULL,
        dst         TEXT NOT NULL,
        rel         TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (project_id, graph_id, src, dst, rel),
        FOREIGN KEY (project_id, graph_id, src) REFERENCES surface_nodes(project_id, graph_id, handle) ON DELETE CASCADE,
        FOREIGN KEY (project_id, graph_id, dst) REFERENCES surface_nodes(project_id, graph_id, handle) ON DELETE CASCADE
      );
    `)
    raw.prepare('INSERT INTO surface_nodes VALUES (?,?,?,?,?,?)').run(project.id, graphId, 'ip:10.0.0.1', 'discovered', 1, 1)
    raw.close()

    const migrated = new Store(noteDbPath)
    try {
      const scoped = migrated.forGraph(project.id, graphId)
      assert.ok(migrated.db.prepare('PRAGMA table_info(surface_nodes)').all().some(c => c.name === 'note'))
      scoped.upsertSurface(project.id, { items: [{ handle: 'ip:10.0.0.1', status: 'in_progress', note: '22 open' }] })
      const surface = scoped.readSurface(project.id)
      assert.equal(surface.nodes.find(n => n.handle === 'ip:10.0.0.1')!.status, 'in_progress')
      assert.equal(surface.nodes.find(n => n.handle === 'ip:10.0.0.1')!.note, '22 open')
      assert.equal(migrated.db.prepare('PRAGMA foreign_key_check').all().length, 0)
    } finally {
      migrated.close()
    }
  } finally {
    rmSync(noteDir, { recursive: true, force: true })
  }
})

test('mark_surface & read_surface are shared, decoupled from Fact, support invalid, and never enter Planner or Worker context on their own', async () => {
  const store = new Store(':memory:')
  const config = { workspaceRoot: os.tmpdir(), maxSteps: 4 } as EngineConfig
  try {
    const project = store.createProject({ mode: 'standard', title: 'Shared Surface', origin: '10.0.0.5', goal: 'Explore' }).project
    const graph = store.projectGraphs(project.id)[0]
    const scoped = store.forGraph(project.id, graph.id)

    const planRun = scoped.claim(project.id, 'plan', worker)
    const planTools = graphTools({ store: scoped, run: planRun, worker, config, signal: new AbortController().signal }, () => {})
    const step = scoped.addStep(project.id, { description: 'probe', sourceIds: [graph.originId] })
    const execRun = store.claim(project.id, 'execute', worker, step.id)
    const execTools = graphTools({ store: scoped, run: execRun, worker, config, signal: new AbortController().signal }, () => {})

    // Both Planner and Worker get mark_surface and read_surface; neither gets read_frontier
    for (const tools of [planTools, execTools]) {
      assert.ok(tools.some(t => t.name === 'mark_surface'))
      assert.ok(tools.some(t => t.name === 'read_surface'))
      assert.ok(!tools.some(t => t.name === 'read_frontier'))
    }

    // Worker casually marks surfaces via mark_surface without needing Fact IDs
    const execMark = execTools.find(t => t.name === 'mark_surface')!
    await execMark.execute('c1', {
      items: [
        { handle: 'endpoint:post /api/login', status: 'done' },
        { handle: 'endpoint:POST /api/upload', status: 'hit' },
        { handle: 'endpoint:GET /fake-404', status: 'invalid' },
      ],
    })

    // Planner marks additional nodes and edges via mark_surface (rel omitted -> inferred; return payload stays slim)
    const planMark = planTools.find(t => t.name === 'mark_surface')!
    const markRes = await planMark.execute('m1', {
      items: [
        { handle: 'ip:10.0.0.5', status: 'done', note: '22,80,8080 open' },
        { handle: '10.10.2.15', status: 'in_progress' },
        { handle: 'cred:svc_backup', status: 'discovered' },
      ],
      edges: [
        { src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(http)' },
        { src: 'service:10.0.0.5:8080(http)', dst: 'endpoint:POST /api/login' },
        { src: 'service:10.0.0.5:8080(http)', dst: 'endpoint:POST /api/upload' },
        { src: 'ip:10.0.0.5', dst: 'ip:10.10.2.15' },
      ],
    }) as any
    const markJson = JSON.parse(markRes.content[0].text)
    assert.deepEqual(Object.keys(markJson).sort(), ['created', 'edges', 'nodes'])
    assert.equal(markJson.edges, 4)

    const readSurface = planTools.find(t => t.name === 'read_surface')!
    assert.equal((readSurface.parameters as { properties?: Record<string, unknown> }).properties?.status, undefined)
    assert.equal((readSurface.parameters as { properties?: Record<string, unknown> }).properties?.prefix, undefined)
    const full = await readSurface.execute('r1', {}) as any
    const text: string = full.content[0].text
    assert.match(text, /\[SURFACE\] total=7 \(discovered=2, in_progress=1, done=2, hit=1, invalid=1\)/)
    assert.match(text, /\n10\.0\.0\.0\/24\n/)                                        // segment inferred from IPs, no cidr: node needed
    assert.match(text, /\n  ip:10\.0\.0\.5 \[done\] 22,80,8080 open\n/)               // host anchors its /24, ports on the note (round-trips through the store)
    assert.match(text, /\n    service:10\.0\.0\.5:8080\(http\) \[discovered\]\n      endpoint:POST \/api\/login \[done\]\n      endpoint:POST \/api\/upload \[hit\]/) // endpoints nested directly under their service
    assert.match(text, /\n10\.10\.2\.0\/24 <- via ip:10\.0\.0\.5\n  ip:10\.10\.2\.15 \[in_progress\]/) // reached via the ip-as-pivot without repeating its note
    assert.match(text, /UNSCOPED\n(?:.*\n)*?  endpoint:GET \/fake-404 \[invalid\]/)
    assert.match(text, /UNSCOPED\n(?:.*\n)*?  cred:svc_backup \[discovered\]/)
    assert.doesNotMatch(text, /<- f\d+|建议|推荐|next step|converg/i)

    // The surface is only ever read on demand: full, incremental and audit Planner rounds, and Worker context, all omit it
    planRun.challenge = 6
    const contexts = [plannerContext(scoped, planRun, 4), plannerContext(scoped, planRun, 4, true), launchContext(store, execRun.id, 4), livePlan(store, execRun.id)]
    for (const context of contexts) assert.doesNotMatch(JSON.stringify(context), /\[SURFACE\]|\/api\/upload|svc_backup/)
  } finally {
    store.close()
  }
})

test('formatSurfaceText renders segment -> ip -> service topology, per-node notes, and ip-as-pivot reachability', () => {
  const surface: SurfaceGraph = {
    nodes: [
      { handle: 'ip:10.0.0.5', status: 'done', prefix: 'ip', note: '22,80,8080 open; socks 1080', createdAt: 1, updatedAt: 1 },
      { handle: 'host:oa', status: 'discovered', prefix: 'host', createdAt: 2, updatedAt: 2 },
      { handle: 'service:10.0.0.5:8080(http)', status: 'hit', prefix: 'service', note: 'Struts2 S2-045', createdAt: 3, updatedAt: 3 },
      { handle: 'foothold:portal(rce)', status: 'hit', prefix: 'foothold', createdAt: 4, updatedAt: 4 },
      { handle: 'service:10.10.2.7:445(smb)', status: 'discovered', prefix: 'service', createdAt: 5, updatedAt: 5 },
      { handle: 'fn:vm!dispatch', status: 'discovered', prefix: 'fn', note: 'switch-based VM, 0x40 handlers', createdAt: 6, updatedAt: 6 },
    ],
    edges: [
      { src: 'host:oa', dst: 'ip:10.0.0.5', rel: 'resolves', createdAt: 1 },
      { src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(http)', rel: 'contains', createdAt: 2 },
      { src: 'foothold:portal(rce)', dst: 'ip:10.0.0.5', rel: 'auth_to', createdAt: 3 },
      { src: 'ip:10.0.0.5', dst: 'cidr:10.10.2.0/24', rel: 'reaches', createdAt: 4 },
    ],
  }
  const text = formatSurfaceText(surface)
  // /24 inferred from the IP; host:oa merges into ip:10.0.0.5 via resolves; open ports ride on the note.
  assert.match(text, /\n10\.0\.0\.0\/24\n/)
  assert.match(text, /\n  ip:10\.0\.0\.5 \[done\] 22,80,8080 open; socks 1080 = host:oa \[discovered\]/)
  // Exploitable service is its own node under the IP, carrying its own fingerprint note.
  assert.match(text, /\n    service:10\.0\.0\.5:8080\(http\) \[hit\] Struts2 S2-045/)
  // Loot with no host-string of its own nests under the host it is linked to.
  assert.match(text, /\* foothold:portal\(rce\) \[hit\] \(auth_to\)/)
  // The target segment is reached through the IP acting as a pivot (already printed above, so no duplicate note).
  assert.match(text, /\n10\.10\.2\.0\/24 <- via ip:10\.0\.0\.5\n/)
  assert.match(text, /\n    service:10\.10\.2\.7:445\(smb\) \[discovered\]/)
  // Reverse/VM key info rides on a plain fn node with no topology links.
  assert.match(text, /UNSCOPED\n(?:.*\n)*?  fn:vm!dispatch \[discovered\] switch-based VM, 0x40 handlers/)
})

test('formatSurfaceText orders multi-hop layers by reachability, keeps explicit/named cidr notes, nests service findings and bin/fn trees', () => {
  const surface: SurfaceGraph = {
    nodes: [
      { handle: 'ip:192.168.1.10', status: 'hit', prefix: 'ip', note: '80,22 open; socks5 :1080', createdAt: 1, updatedAt: 1 },
      { handle: 'cidr:10.10.2.0/24', status: 'done', prefix: 'cidr', note: 'DMZ fscan完成', createdAt: 2, updatedAt: 2 },
      { handle: 'ip:10.10.2.5', status: 'hit', prefix: 'ip', note: '445,8080 open; pivot to core', createdAt: 3, updatedAt: 3 },
      { handle: 'service:10.10.2.5:8080(http)', status: 'hit', prefix: 'service', note: 'Jenkins 2.400', createdAt: 4, updatedAt: 4 },
      { handle: 'endpoint:POST http://10.10.2.5:8080/script', status: 'hit', prefix: 'endpoint', note: 'Groovy RCE', createdAt: 5, updatedAt: 5 },
      { handle: 'cidr:172.16.5.0/24', status: 'in_progress', prefix: 'cidr', note: '核心域控段', createdAt: 6, updatedAt: 6 },
      { handle: 'ip:172.16.5.20', status: 'discovered', prefix: 'ip', note: '88,389,445 open; DC01', createdAt: 7, updatedAt: 7 },
      { handle: 'cidr:isolated-lab', status: 'discovered', prefix: 'cidr', note: '命名隔离区', createdAt: 8, updatedAt: 8 },
      { handle: 'host:lab-box', status: 'discovered', prefix: 'host', createdAt: 9, updatedAt: 9 },
      { handle: 'bin:chal', status: 'in_progress', prefix: 'bin', note: 'ELF64 PIE+NX', createdAt: 10, updatedAt: 10 },
      { handle: 'fn:chal!parse', status: 'hit', prefix: 'fn', note: 'stack overflow +0x40', createdAt: 11, updatedAt: 11 },
    ],
    edges: [
      { src: 'ip:192.168.1.10', dst: 'cidr:10.10.2.0/24', rel: 'reaches', createdAt: 1 },
      { src: 'ip:10.10.2.5', dst: 'cidr:172.16.5.0/24', rel: 'reaches', createdAt: 2 },
      { src: 'cidr:isolated-lab', dst: 'host:lab-box', rel: 'contains', createdAt: 3 },
      { src: 'bin:chal', dst: 'fn:chal!parse', rel: 'contains', createdAt: 4 },
    ],
  }
  const text = formatSurfaceText(surface)
  // Entry segment (192.168.1.0/24) comes BEFORE hop-1 (10.10.2.0/24) which comes BEFORE hop-2 (172.16.5.0/24) despite numeric IP order.
  const idxEntry = text.indexOf('\n192.168.1.0/24\n')
  const idxHop1 = text.indexOf('\n10.10.2.0/24 [done] DMZ fscan完成 <- via ip:192.168.1.10')
  const idxHop2 = text.indexOf('\n172.16.5.0/24 [in_progress] 核心域控段 <- via ip:10.10.2.5')
  assert.ok(idxEntry >= 0 && idxHop1 > idxEntry && idxHop2 > idxHop1, `expected hop order entry < hop1 < hop2, got:\n${text}`)
  // Full-URL endpoint matches service host:port and nests directly under the service.
  assert.match(text, /\n    service:10\.10\.2\.5:8080\(http\) \[hit\] Jenkins 2\.400\n      endpoint:POST http:\/\/10\.10\.2\.5:8080\/script \[hit\] Groovy RCE/)
  // Named segment stays visible with its note and contained host.
  assert.match(text, /\ncidr:isolated-lab \[discovered\] 命名隔离区\n  host:lab-box \[discovered\]/)
  // Binary -> function `contains` nests in UNSCOPED and does not leak duplicate `contains` edges into LINKS.
  assert.match(text, /UNSCOPED\n  bin:chal \[in_progress\] ELF64 PIE\+NX\n    fn:chal!parse \[hit\] stack overflow \+0x40/)
  assert.doesNotMatch(text, /LINKS/)
})

test('Step surfaceHandles lifecycle: claim marks in_progress, finish settles to done/discovered without clobbering hit/invalid or active peers', () => {
  const store = new Store(':memory:')
  try {
    const project = store.createProject({ mode: 'standard', title: 'Step Surface Lifecycle', origin: '10.0.0.5', goal: 'Cover' }).project
    const graph = store.projectGraphs(project.id)[0]
    const scoped = store.forGraph(project.id, graph.id)

    scoped.upsertSurface(project.id, {
      items: [
        { handle: 'service:10.0.0.5:80(http)', status: 'discovered' },
        { handle: 'service:10.0.0.5:22(ssh)', status: 'discovered' },
        { handle: 'bin:validator', status: 'hit' },
      ],
    })

    const s1 = scoped.addStep(project.id, {
      description: 'Test HTTP and validator',
      sourceIds: [graph.originId],
      surfaceHandles: ['service:10.0.0.5:80(HTTP)', 'bin:validator'],
    })
    assert.deepEqual(s1.surfaceHandles, ['service:10.0.0.5:80(http)', 'bin:validator'])

    const r1 = store.claim(project.id, 'execute', worker, s1.id)
    const duringR1 = scoped.readSurface(project.id).nodes
    assert.equal(duringR1.find(n => n.handle === 'service:10.0.0.5:80(http)')!.status, 'in_progress')
    assert.equal(duringR1.find(n => n.handle === 'bin:validator')!.status, 'hit', 'claim must not downgrade hit')

    // Completing Step with Fact settles in_progress -> done
    scoped.addFact(project.id, 'Checked HTTP 80', { stepId: s1.id, runId: r1.id, evidence: [{ description: 'log' }] })
    store.finishRun(r1.id, 'succeeded')
    assert.equal(scoped.readSurface(project.id).nodes.find(n => n.handle === 'service:10.0.0.5:80(http)')!.status, 'done')

    // Cancelled Step reverts in_progress -> discovered unless another active Step also owns it
    const s2 = scoped.addStep(project.id, { description: 'Test SSH #1', sourceIds: [graph.originId], surfaceHandles: ['service:10.0.0.5:22(ssh)'] })
    const s3 = scoped.addStep(project.id, { description: 'Test SSH #2', sourceIds: [graph.originId], surfaceHandles: ['service:10.0.0.5:22(ssh)'] })
    const r2 = store.claim(project.id, 'execute', worker, s2.id)
    assert.equal(scoped.readSurface(project.id).nodes.find(n => n.handle === 'service:10.0.0.5:22(ssh)')!.status, 'in_progress')

    // Cancel s2 while s3 is still pending -> stays in_progress
    store.finishRun(r2.id, 'cancelled', 'aborted')
    assert.equal(scoped.readSurface(project.id).nodes.find(n => n.handle === 'service:10.0.0.5:22(ssh)')!.status, 'in_progress')

    // Cancel s3 -> no active owners left, reverts to discovered
    scoped.updateStep(project.id, s3.id, { status: 'cancelled' })
    assert.equal(scoped.readSurface(project.id).nodes.find(n => n.handle === 'service:10.0.0.5:22(ssh)')!.status, 'discovered')
  } finally {
    store.close()
  }
})

test('Step surface settlement keeps earlier results and never blocks a Run from finishing', () => {
  const setup = () => {
    const store = new Store(':memory:'), handle = 'ip:10.0.0.5'
    const project = store.createProject({ mode: 'standard', title: 'Settle', origin: '10.0.0.5', goal: 'Cover' }).project
    const graph = store.projectGraphs(project.id)[0], scoped = store.forGraph(project.id, graph.id)
    const addStep = (description: string) => scoped.addStep(project.id, { description, sourceIds: [graph.originId], surfaceHandles: [handle] })
    const claim = (stepId: string) => store.claim(project.id, 'execute', worker, stepId)
    const succeed = (stepId: string) => {
      const run = claim(stepId), fact = scoped.addFact(project.id, 'Checked', { runId: run.id, stepId, evidence: [{ description: 'log' }] })
      store.finishRun(run.id, 'succeeded')
      return fact
    }
    return { store, project, scoped, handle, addStep, claim, succeed, status: () => scoped.readSurface(project.id).nodes.find(n => n.handle === handle)!.status }
  }

  // A finished Step stays recorded when a queued peer on the same handle is cancelled.
  const queued = setup(), first = queued.addStep('first'), second = queued.addStep('second')
  queued.succeed(first.id)
  queued.scoped.updateStep(queued.project.id, second.id, { status: 'cancelled' })
  assert.equal(queued.status(), 'done')

  // So does it when a later retest fails.
  const retest = queued.claim(queued.addStep('retest').id)
  queued.store.finishRun(retest.id, 'failed', 'API 503')
  assert.equal(queued.status(), 'done')
  queued.store.close()

  // Deleting the Project mid-Run: the Run settles, and restart recovery does not throw.
  for (const settle of [(s: Store, id: string) => { s.finishRun(id, 'cancelled') }, (s: Store) => s.recover()]) {
    const deleting = setup(), run = deleting.claim(deleting.addStep('running').id)
    deleting.store.markDeleting(deleting.project.id)
    settle(deleting.store, run.id)
    assert.notEqual(deleting.store.run(run.id).status, 'running')
    deleting.store.close()
  }

  // Project completed while a cancelled Worker had just re-marked the handle.
  const completed = setup(), fact = completed.succeed(completed.addStep('proof').id)
  const straggler = completed.addStep('straggler'), run = completed.claim(straggler.id)
  completed.scoped.updateStep(completed.project.id, straggler.id, { status: 'cancelled' })
  completed.scoped.upsertSurface(completed.project.id, { items: [{ handle: completed.handle, status: 'in_progress' }] })
  completed.scoped.updateGoal(completed.project.id, 'goal', { status: 'achieved', evidenceIds: [fact.id] })
  completed.store.finishRun(run.id, 'cancelled')
  assert.equal(completed.store.run(run.id).status, 'cancelled')
  completed.store.close()
})

test('GET /v2/projects/:project/graph returns symmetric dual-graph { fgs, surface } without attackSurface or topology', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-dual-api-'))
  const engine = await serveEngine({ root, port: 0, autoStart: false })
  const base = 'http://127.0.0.1:' + (engine.server.address() as any).port
  try {
    const created = await (await fetch(`${base}/v2/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'standard', title: 'Dual API', origin: '10.0.0.5', goal: 'Verify API' }),
    })).json() as any
    const projectId = created.project.id
    engine.store.upsertSurface(projectId, {
      items: [{ handle: 'service:10.0.0.5:8080(http)', status: 'in_progress' }],
      edges: [{ src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(http)', rel: 'contains' }],
    })

    const res = await fetch(`${base}/v2/projects/${projectId}/graph`)
    assert.equal(res.status, 200)
    const data = await res.json() as any

    assert.equal(data.attackSurface, undefined, 'legacy attackSurface must be removed')
    assert.equal(data.topology, undefined, 'legacy topology must be removed')
    assert.ok(Array.isArray(data.fgs.nodes) && data.fgs.nodes.length >= 2)
    assert.ok(Array.isArray(data.fgs.edges))
    assert.equal(data.surface.nodes.length, 2)
    assert.deepEqual(data.surface.edges, [{ src: 'ip:10.0.0.5', dst: 'service:10.0.0.5:8080(http)', rel: 'contains' }])
    const svc = data.surface.nodes.find((n: any) => n.handle === 'service:10.0.0.5:8080(http)')
    assert.equal(svc.prefix, 'service')
    assert.equal(svc.status, 'in_progress')
    assert.equal(svc.factIds, undefined)
    assert.equal(svc.facts, undefined)
    assert.equal(typeof svc.updatedAt, 'number')
  } finally {
    await engine.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Planner and Worker System Prompts include open-vocabulary lightweight surface guidance without legacy observation/anchor rules', () => {
  for (const [role, mode] of [['planner', 'standard'], ['worker', 'standard'], ['general', 'benchmark'], ['soldier', 'benchmark']] as const) {
    const prompt = legionMission(role, mode)
    assert.match(prompt, /攻击面图/)
    assert.match(prompt, /不自动注入/)
    assert.match(prompt, /有资产\/网段\/服务/)
    assert.match(prompt, /`invalid`/)
    assert.match(prompt, /<prefix>:<identifier>/)
    assert.match(prompt, /网段→IP→服务/)
    assert.match(prompt, /note/)
    assert.doesNotMatch(prompt, /leavesUntested|payloadClass="reachability"|subjectKind|read_frontier|surfaces:\[\{handle/)
  }
})

test('store replaces same-pair rel, drop removes without creating phantom nodes, and notes collapse to single line <= 120 chars', () => {
  const store = new Store(':memory:')
  try {
    const project = store.createProject({ title: 'Edge rewrite', origin: '10.0.0.0/24', goal: 'Rewrite edges' }).project
    store.upsertSurface(project.id, {
      items: [
        { handle: 'ip:10.0.0.5', note: 'line1\n  line2\t' + 'n'.repeat(180) },
        { handle: 'ip:10.10.2.15' },
      ],
      edges: [{ src: 'ip:10.0.0.5', dst: 'ip:10.10.2.15', rel: 'links' }],
    })
    const first = store.readSurface(project.id)
    const note = first.nodes.find(n => n.handle === 'ip:10.0.0.5')!.note!
    assert.equal(note.length, 120)
    assert.ok(note.startsWith('line1 line2 n'), 'newlines and tabs collapse into single spaces')
    assert.deepEqual(first.edges.map(e => e.rel), ['links'])

    store.upsertSurface(project.id, { edges: [{ src: 'ip:10.0.0.5', dst: 'ip:10.10.2.15', rel: 'reaches' }] })
    assert.deepEqual(store.readSurface(project.id).edges.map(e => `${e.src} --${e.rel}--> ${e.dst}`), ['ip:10.0.0.5 --reaches--> ip:10.10.2.15'])

    // Dropping a non-existent edge must not create phantom nodes.
    const dropGhost = store.upsertSurface(project.id, { edges: [{ src: 'ip:10.0.0.5', dst: 'ip:10.99.99.99', rel: 'drop' }] })
    assert.deepEqual(dropGhost.createdHandles, [])
    assert.equal(store.readSurface(project.id).nodes.some(n => n.handle === 'ip:10.99.99.99'), false)

    const dropped = store.upsertSurface(project.id, { edges: [{ src: 'ip:10.0.0.5', dst: 'ip:10.10.2.15', rel: 'drop' }] })
    assert.equal(dropped.edgesCreated, 0)
    assert.equal(store.readSurface(project.id).edges.length, 0)
  } finally {
    store.close()
  }
})

test('formatSurfaceText infers cross-/24 ip pivot, merges IPv6 hosts, and keeps a second named contains in LINKS', () => {
  const pivot: SurfaceGraph = {
    nodes: [
      { handle: 'ip:10.0.0.5', status: 'hit', prefix: 'ip', note: 'socks 1080', createdAt: 1, updatedAt: 1 },
      { handle: 'ip:10.10.2.15', status: 'discovered', prefix: 'ip', note: '22 open', createdAt: 2, updatedAt: 2 },
    ],
    edges: [
      { src: 'ip:10.0.0.5', dst: 'ip:10.10.2.15', rel: 'reaches', createdAt: 1 },
    ],
  }
  const pivotText = formatSurfaceText(pivot)
  assert.match(pivotText, /\n10\.10\.2\.0\/24 <- via ip:10\.0\.0\.5\n  ip:10\.10\.2\.15 \[discovered\] 22 open/)

  const ipv6: SurfaceGraph = {
    nodes: [
      { handle: 'cidr:2001:db8::/32', status: 'discovered', prefix: 'cidr', createdAt: 1, updatedAt: 1 },
      { handle: 'ip:2001:db8::1', status: 'done', prefix: 'ip', note: '80 open', createdAt: 2, updatedAt: 2 },
      { handle: 'service:[2001:db8::1]:80(http)', status: 'hit', prefix: 'service', note: 'login bypass', createdAt: 3, updatedAt: 3 },
    ],
    edges: [
      { src: 'cidr:2001:db8::/32', dst: 'ip:2001:db8::1', rel: 'contains', createdAt: 1 },
    ],
  }
  const ipv6Text = formatSurfaceText(ipv6)
  assert.match(ipv6Text, /\n2001:db8::\/32\n  ip:2001:db8::1 \[done\] 80 open\n    service:\[2001:db8::1\]:80\(http\) \[hit\] login bypass/)
  assert.doesNotMatch(ipv6Text, /\(hostnames\)/)

  const ipv6Auto: SurfaceGraph = {
    nodes: [
      { handle: 'ip:2001:db8:cafe::1', status: 'done', prefix: 'ip', note: '443 open', createdAt: 1, updatedAt: 1 },
      { handle: 'host:v6gw', status: 'discovered', prefix: 'host', createdAt: 2, updatedAt: 2 },
      { handle: 'ip:10.0.0.5', status: 'hit', prefix: 'ip', createdAt: 3, updatedAt: 3 },
    ],
    edges: [
      { src: 'host:v6gw', dst: 'ip:2001:db8:cafe::1', rel: 'resolves', createdAt: 1 },
      { src: 'ip:10.0.0.5', dst: 'ip:2001:db8:cafe::1', rel: 'reaches', createdAt: 2 },
    ],
  }
  const ipv6AutoText = formatSurfaceText(ipv6Auto)
  assert.match(ipv6AutoText, /\n2001:db8:cafe::\/64 <- via ip:10\.0\.0\.5\n  ip:2001:db8:cafe::1 \[done\] 443 open = host:v6gw \[discovered\]/)
  assert.doesNotMatch(ipv6AutoText, /\(hostnames\)/)

  const named: SurfaceGraph = {
    nodes: [
      { handle: 'cidr:dmz', status: 'discovered', prefix: 'cidr', createdAt: 1, updatedAt: 1 },
      { handle: 'cidr:lab', status: 'discovered', prefix: 'cidr', createdAt: 2, updatedAt: 2 },
      { handle: 'ip:10.0.0.5', status: 'discovered', prefix: 'ip', createdAt: 3, updatedAt: 3 },
      { handle: 'ip:10.0.0.6', status: 'discovered', prefix: 'ip', createdAt: 4, updatedAt: 4 },
    ],
    edges: [
      { src: 'cidr:dmz', dst: 'ip:10.0.0.5', rel: 'contains', createdAt: 1 },
      { src: 'cidr:lab', dst: 'ip:10.0.0.5', rel: 'contains', createdAt: 2 },
    ],
  }
  const namedText = formatSurfaceText(named)
  assert.match(namedText, /\ncidr:dmz \[discovered\]\n  ip:10\.0\.0\.5 \[discovered\]/)
  assert.match(namedText, /\n10\.0\.0\.0\/24\n  ip:10\.0\.0\.6 \[discovered\]/)
  assert.match(namedText, /LINKS\n  cidr:lab --contains--> ip:10\.0\.0\.5/)

  const nested: SurfaceGraph = {
    nodes: [
      { handle: 'root_domain:example.com', status: 'discovered', prefix: 'root_domain', createdAt: 1, updatedAt: 1 },
      { handle: 'subdomain:api.example.com', status: 'discovered', prefix: 'subdomain', createdAt: 2, updatedAt: 2 },
      { handle: 'service:10.0.0.5:8080(http)', status: 'hit', prefix: 'service', createdAt: 3, updatedAt: 3 },
      { handle: 'endpoint:POST /login', status: 'hit', prefix: 'endpoint', createdAt: 4, updatedAt: 4 },
      { handle: 'cred:svc_backup', status: 'discovered', prefix: 'cred', createdAt: 5, updatedAt: 5 },
    ],
    edges: [
      { src: 'root_domain:example.com', dst: 'subdomain:api.example.com', rel: 'contains', createdAt: 1 },
      { src: 'service:10.0.0.5:8080(http)', dst: 'endpoint:POST /login', rel: 'contains', createdAt: 2 },
      { src: 'endpoint:POST /login', dst: 'cred:svc_backup', rel: 'auth_to', createdAt: 3 },
    ],
  }
  const nestedText = formatSurfaceText(nested)
  assert.match(nestedText, /\n  root_domain:example.com \[discovered\]\n    subdomain:api.example.com \[discovered\]/)
  assert.doesNotMatch(nestedText, /root_domain:example.com --contains--> subdomain:api.example.com/)
  assert.match(nestedText, /\n    service:10\.0\.0\.5:8080\(http\) \[hit\]\n      endpoint:POST \/login \[hit\]\n        \* cred:svc_backup \[discovered\] \(auth_to\)/)
})
