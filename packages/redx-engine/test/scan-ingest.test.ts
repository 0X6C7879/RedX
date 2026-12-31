import test from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../src/store.ts'
import { graphTools, livePlan } from '../src/runner.ts'
import { INERT_SCAN_CREATOR, SCAN_SUMMARY_CREATOR } from '../src/graph-content.ts'
import { ingestScanFile, isInScope, parseBbotJsonl, parseFscan, parseGhidraJson, parseNmSymbols, parseNmapXml, parseScope, resolveScanFile } from '../src/scan-ingest.ts'
import type { EngineConfig, Fact, Step, Worker } from '../src/types.ts'

const worker: Worker = { name: 'scanner-worker', backend: 'mock', provider: 'mock', model: 'mock', enabled: true, maxRunning: 2, priority: 0 }

const SAMPLE_NMAP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE nmaprun>
<nmaprun scanner="nmap">
  <host>
    <status state="up"/>
    <address addr="10.0.0.5" addrtype="ipv4"/>
    <hostnames><hostname name="web01.internal.local" type="PTR"/></hostnames>
    <ports>
      <port protocol="tcp" portid="80">
        <state state="open"/>
        <service name="http" product="nginx" version="1.18.0" extrainfo="Ubuntu banner-xyz"/>
        <script id="http-title" output="Welcome to Admin Panel"/>
      </port>
      <port protocol="tcp" portid="443">
        <state state="open"/>
        <service name="https" product="nginx" version="1.18.0"/>
      </port>
      <port protocol="tcp" portid="22">
        <state state="closed"/>
        <service name="ssh"/>
      </port>
    </ports>
  </host>
  <host>
    <status state="up"/>
    <address addr="192.168.99.9" addrtype="ipv4"/>
    <hostnames><hostname name="outside.example.org" type="PTR"/></hostnames>
    <ports>
      <port protocol="tcp" portid="8080"><state state="open"/><service name="http"/></port>
    </ports>
  </host>
</nmaprun>
`

test('ingest_scan parses nmap -oX directly into surface_nodes/surface_edges + 1 summary Fact; banners/PTR/out-of-scope stay inert', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-nmap-'))
  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'Scan', origin: 'Authorized scope: 10.0.0.0/24', goal: 'Enumerate target' }).project
    const g = store.projectGraphs(p.id)[0]
    const s = store.forGraph(p.id, g.id)
    const step = s.addStep(p.id, { description: 'run nmap', sourceIds: [g.originId] })
    const run = store.claim(p.id, 'execute', worker, step.id)
    run.workspaceRoot = work
    store.saveRun(run)

    mkdirSync(path.join(work, 'scans'), { recursive: true })
    writeFileSync(path.join(work, 'scans', 'out.xml'), SAMPLE_NMAP_XML)

    const tools = graphTools({ store: s, run, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    const ingest = tools.find(t => t.name === 'ingest_scan')!
    assert.ok(ingest, 'executor has ingest_scan tool')

    const planRun = s.claim(p.id, 'plan', worker)
    const planTools = graphTools({ store: s, run: planRun, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    assert.ok(!planTools.some(t => t.name === 'ingest_scan'), 'planner must not receive ingest_scan')

    const res = (await ingest.execute('scan1', { format: 'nmap-xml', path: 'scans/out.xml' }) as any).details
    assert.equal(res.newHandleCount, 1)
    assert.equal(res.edgesCreated, 0)
    assert.ok(res.summaryFactId, 'writes exactly one summary Fact')
    assert.deepEqual(res.handles.sort(), ['ip:10.0.0.5'])
    assert.equal(res.outOfScopeCount, 1)
    assert.ok(res.inertFactIds.length >= 1)

    // Verify surface graph directly
    const surface = s.readSurface(p.id)
    assert.deepEqual(surface.nodes.map(n => n.handle).sort(), ['ip:10.0.0.5'])
    assert.ok(surface.nodes.every(n => n.status === 'discovered'))
    assert.equal(surface.nodes[0].note, '80,443 open')
    assert.equal(surface.edges.length, 0)
    assert.ok(!surface.nodes.some(n => n.handle.startsWith('service:') || n.handle.includes('192.168.99.9') || n.handle.includes('web01.internal.local') || n.handle.includes('banner-xyz')))

    // Only 1 summary Fact (not 3 per-asset candidate Facts) added to FGS alongside origin
    const nonInertFacts = s.nodes<Fact>(p.id, ['fact'], { context: true })
    assert.equal(nonInertFacts.filter(f => f.id === res.summaryFactId).length, 1)

    // Banner and PTR details must be retained in inert fact descriptions
    const inertFacts = res.inertFactIds.map((id: string) => s.node<Fact>(p.id, id, 'fact'))
    const inertText = inertFacts.map((f: Fact) => f.description).join('\n')
    assert.match(inertText, /web01\.internal\.local/)
    assert.match(inertText, /Ubuntu banner-xyz/)
    assert.match(inertText, /Welcome to Admin Panel/)
    assert.match(inertText, /192\.168\.99\.9/)
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('parseBbotJsonl builds ARTEX-aligned hierarchy + contains edges and counts overlong/invalid lines', () => {
  const scope = parseScope('Target example.com and 10.0.0.5')
  const overlong = JSON.stringify({ type: 'URL', scope_distance: 0, data: 'https://example.com/' + 'a'.repeat(70_000) })
  const jsonl = [
    JSON.stringify({ type: 'DNS_NAME', scope_distance: 0, data: 'api.example.com' }),
    JSON.stringify({ type: 'IP_ADDRESS', scope_distance: 0, data: '10.0.0.5' }),
    JSON.stringify({ type: 'OPEN_TCP_PORT', scope_distance: 0, data: '10.0.0.5:8443' }),
    JSON.stringify({ type: 'URL', scope_distance: 0, data: 'https://api.example.com/v1/login' }),
    JSON.stringify({ type: 'DNS_NAME', scope_distance: 1, data: 'cdn.other.net' }),
    JSON.stringify({ type: 'TECHNOLOGY', scope_distance: 0, data: 'nginx 1.18' }),
    overlong,
    'not valid json {',
    '42',
  ].join('\n')

  const parsed = parseBbotJsonl(jsonl, scope)
  assert.deepEqual([...new Set(parsed.items.map(c => c.handle))].sort(), [
    'endpoint:GET /v1/login',
    'ip:10.0.0.5',
    'root_domain:example.com',
    'subdomain:api.example.com',
  ])
  assert.equal(parsed.items.find(i => i.handle === 'ip:10.0.0.5')!.summary, '8443 open')
  assert.equal(parsed.items.find(i => i.handle === 'subdomain:api.example.com')!.summary, '443 open')
  assert.ok(!parsed.items.some(i => i.handle.startsWith('service:')))
  assert.ok(parsed.edges.some(e => e.src === 'root_domain:example.com' && e.dst === 'subdomain:api.example.com' && e.rel === 'contains'))
  assert.ok(parsed.edges.some(e => e.src === 'subdomain:api.example.com' && e.dst === 'endpoint:GET /v1/login' && e.rel === 'contains'))
  assert.equal(parsed.outOfScopeCount, 1)
  assert.equal(parsed.nonAssetCount, 1)
  assert.equal(parsed.skippedOverlong, 1)
  assert.equal(parsed.skippedInvalid, 2)
  assert.ok(parsed.inertDetails.some(line => line.includes('cdn.other.net')))
  assert.ok(parsed.inertDetails.some(line => line.includes('nginx 1.18')))
})

test('resolveScanFile rejects path traversal, absolute paths, symlinks and hardlinks', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-path-'))
  const work = path.join(root, 'work')
  mkdirSync(work, { recursive: true })
  const outside = path.join(root, 'outside.xml')
  writeFileSync(outside, SAMPLE_NMAP_XML)
  const regular = path.join(work, 'ok.xml')
  writeFileSync(regular, SAMPLE_NMAP_XML)
  const sym = path.join(work, 'sym.xml')
  symlinkSync(regular, sym)
  const hard = path.join(work, 'hard.xml')
  linkSync(outside, hard)

  try {
    assert.equal(resolveScanFile(work, 'ok.xml'), path.join(path.dirname(resolveScanFile(work, 'ok.xml')), 'ok.xml'))
    assert.throws(() => resolveScanFile(work, '../outside.xml'), /traverse outside/)
    assert.throws(() => resolveScanFile(work, outside), /must be relative/)
    assert.throws(() => resolveScanFile(work, 'sym.xml'), /Symbolic links are not allowed/)
    assert.throws(() => resolveScanFile(work, 'hard.xml'), /Hard-linked files are not allowed/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('parseNmapXml skips overlong lines and rejects non-nmap payload', () => {
  const scope = parseScope('10.0.0.5')
  const invalid = parseNmapXml('plain text without xml', scope)
  assert.equal(invalid.items.length, 0)
  assert.equal(invalid.skippedInvalid, 1)

  const withOverlong = `${SAMPLE_NMAP_XML}\n<!-- ${'x'.repeat(70_000)} -->`
  const parsed = parseNmapXml(withOverlong, scope)
  assert.equal(parsed.skippedOverlong, 1)
  assert.ok(parsed.items.some(c => c.handle === 'ip:10.0.0.5' && c.summary === '80,443 open'))
  assert.ok(!parsed.items.some(c => c.handle.startsWith('service:')))
})

test('I1: inert scan facts stay folded out of read_graph context unless referenced by an active Step, while summary Fact stays visible', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-i1-'))
  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'Inert Folding', origin: 'Authorized scope: 10.0.0.0/24', goal: 'Test folding' }).project
    const g = store.projectGraphs(p.id)[0]
    const s = store.forGraph(p.id, g.id)
    const step = s.addStep(p.id, { description: 'run nmap', sourceIds: [g.originId] })
    const run = store.claim(p.id, 'execute', worker, step.id)
    run.workspaceRoot = work
    store.saveRun(run)

    writeFileSync(path.join(work, 'scan.xml'), SAMPLE_NMAP_XML)
    const tools = graphTools({ store: s, run, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    const ingest = tools.find(t => t.name === 'ingest_scan')!
    const readGraph = tools.find(t => t.name === 'read_graph')!

    const normalFact = s.addFact(p.id, 'Verified normal application fact', { stepId: step.id, creator: 'worker', evidence: [{ description: 'manual' }] })
    const res = (await ingest.execute('scan1', { format: 'nmap-xml', path: 'scan.xml' }) as any).details
    const inertId: string = res.inertFactIds[0]

    assert.equal(s.node<Fact>(p.id, inertId, 'fact').creator, INERT_SCAN_CREATOR)
    assert.equal(s.node<Fact>(p.id, res.summaryFactId, 'fact').creator, SCAN_SUMMARY_CREATOR)
    assert.equal(s.node<Fact>(p.id, res.summaryFactId, 'fact').producerRunId, run.id)

    const full = (await readGraph.execute('full', {}) as any).details
    const fullIds = new Set(full.facts.map((f: Fact) => f.id))
    assert.ok(fullIds.has(normalFact.id), 'normal fact remains visible')
    assert.ok(fullIds.has(res.summaryFactId), 'single summary fact remains visible')
    assert.ok(!fullIds.has(inertId), 'inert scan fact is folded out of full read_graph')

    const byId = (await readGraph.execute('byId', { id: inertId }) as any).details
    assert.equal(byId.id, inertId)

    s.addStep(p.id, { description: 'inspect inert banner', sourceIds: [inertId] })
    const withActiveRef = (await readGraph.execute('withRef', {}) as any).details
    assert.ok(withActiveRef.facts.some((f: Fact) => f.id === inertId), 'inert fact referenced by active Step remains visible')
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('I4: ingesting the same scan file twice is idempotent on surface_nodes and creates no duplicate summary Fact', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-i4-'))
  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'Dedupe Ingest', origin: 'Authorized scope: 10.0.0.0/24', goal: 'Test dedupe' }).project
    const g = store.projectGraphs(p.id)[0]
    const s = store.forGraph(p.id, g.id)
    const step = s.addStep(p.id, { description: 'run nmap', sourceIds: [g.originId] })
    const run = store.claim(p.id, 'execute', worker, step.id)
    run.workspaceRoot = work
    store.saveRun(run)

    writeFileSync(path.join(work, 'scan.xml'), SAMPLE_NMAP_XML)
    const tools = graphTools({ store: s, run, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    const ingest = tools.find(t => t.name === 'ingest_scan')!

    const first = (await ingest.execute('scan1', { format: 'nmap-xml', path: 'scan.xml' }) as any).details
    assert.equal(first.newHandleCount, 1)
    assert.ok(first.summaryFactId)

    const second = (await ingest.execute('scan2', { format: 'nmap-xml', path: 'scan.xml' }) as any).details
    assert.equal(second.newHandleCount, 0)
    assert.equal(second.edgesCreated, 0)
    assert.equal(second.summaryFactId, null)

    assert.equal(s.readSurface(p.id).nodes.length, 1, 'surface graph holds no duplicates across repeated ingestion')
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('I5: parseScope and isInScope support IPv6 literals (compressed/expanded) and IPv6 CIDRs with fail-closed behavior', () => {
  const literalScope = parseScope('Target literal 2001:db8::1 and loopback ::1')
  assert.equal(isInScope('2001:db8::1', literalScope), true)
  assert.equal(isInScope('2001:0db8:0000:0000:0000:0000:0000:0001', literalScope), true)
  assert.equal(isInScope('http://[2001:db8::1]:8443/login', literalScope), true)
  assert.equal(isInScope('::1', literalScope), true)
  assert.equal(isInScope('2001:db8::2', literalScope), false)

  const cidrScope = parseScope('Authorized IPv6 block: 2001:db8:abcd::/48')
  assert.equal(isInScope('2001:db8:abcd::42', cidrScope), true)
  assert.equal(isInScope('2001:db8:abcd:ffff::1', cidrScope), true)
  assert.equal(isInScope('2001:db8:abce::1', cidrScope), false)

  assert.equal(isInScope('2001:db8::1', parseScope('no targets here')), false)
})

test('ingest_scan supports ghidra-json (ExportFunctions & ExportCalls) and nm-symbols as bin-only reverse surface ingestion', async () => {
  const ghidraFuncs = JSON.stringify({
    program: 'validator',
    architecture: 'x86',
    functions: [
      { name: '_start', address: '0x1000', isExternal: false, isThunk: false, calls: ['main'] },
      { name: 'printf', address: '0x1010', isExternal: true, isThunk: true, calls: [] },
      { name: 'main', address: '0x1100', isExternal: false, isThunk: false, calls: ['vm_dispatcher', 'printf'] },
      { name: 'vm_dispatcher', address: '0x1200', isExternal: false, isThunk: false, calls: ['check_key'] },
      { name: 'check_key', address: '0x1300', isExternal: false, isThunk: false, calls: [] },
    ],
  })
  const parsedFuncs = parseGhidraJson(ghidraFuncs)
  assert.deepEqual(parsedFuncs.items.map(i => i.handle), ['bin:validator'])
  assert.equal(parsedFuncs.items[0].summary, '5 functions')
  assert.equal(parsedFuncs.edges.length, 0)

  const ghidraCalls = JSON.stringify({
    program: 'gateway_fw',
    callGraph: {
      handle_cmd: { address: '0x401000', calls: ['parse_packet'] },
      parse_packet: { address: '0x401200', calls: [] },
      frame_dummy: { address: '0x400900', calls: [] },
    },
  })
  const parsedCalls = parseGhidraJson(ghidraCalls)
  assert.deepEqual(parsedCalls.items.map(i => i.handle), ['bin:gateway_fw'])
  assert.equal(parsedCalls.items[0].summary, '3 functions')
  assert.equal(parsedCalls.edges.length, 0)

  const nmOutput = [
    '                 U system@GLIBC_2.2.5',
    '0000000000401000 T _start',
    '0000000000401120 T handle_put',
    '0000000000401280 t lru_evict',
    '0000000000404010 D global_buf',
  ].join('\n')
  const parsedNm = parseNmSymbols(nmOutput, 'lru_cache')
  assert.deepEqual(parsedNm.items.map(i => i.handle), ['bin:lru_cache'])
  assert.equal(parsedNm.items[0].summary, '3 functions')
  assert.equal(parsedNm.edges.length, 0)

  const work = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-bin-'))
  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'Reverse Ingest', origin: 'Local binary analysis', goal: 'Reverse validator' }).project
    const g = store.projectGraphs(p.id)[0]
    const s = store.forGraph(p.id, g.id)
    const step = s.addStep(p.id, { description: 'export ghidra', sourceIds: [g.originId] })
    const run = store.claim(p.id, 'execute', worker, step.id)
    run.workspaceRoot = work
    store.saveRun(run)

    writeFileSync(path.join(work, 'validator_functions.json'), ghidraFuncs)
    writeFileSync(path.join(work, 'lru.nm'), nmOutput)
    const tools = graphTools({ store: s, run, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    const ingest = tools.find(t => t.name === 'ingest_scan')!

    const r1 = (await ingest.execute('gh1', { format: 'ghidra-json', path: 'validator_functions.json' }) as any).details
    assert.equal(r1.newHandleCount, 1)
    assert.equal(r1.edgesCreated, 0)
    const r2 = (await ingest.execute('nm1', { format: 'nm-symbols', path: 'lru.nm', target: 'lru_cache' }) as any).details
    assert.equal(r2.newHandleCount, 1)
    assert.equal(r2.edgesCreated, 0)

    const surface = s.readSurface(p.id)
    assert.deepEqual(surface.nodes.map(n => n.handle).sort(), ['bin:lru_cache', 'bin:validator'])
    assert.equal(surface.nodes.find(n => n.handle === 'bin:validator')!.note, '5 functions')
    assert.equal(surface.nodes.find(n => n.handle === 'bin:lru_cache')!.note, '3 functions')
    assert.equal(surface.edges.length, 0)
    assert.ok(!surface.nodes.some(n => n.handle.startsWith('fn:')))

    // Without target the binary is named after the file; ingest still writes only bin: plus a count note.
    s.addStep(p.id, { description: 'peer', sourceIds: [g.originId] })
    s.addFact(p.id, 'peer result', { title: 'PEER FACT', evidence: [{ description: 'log' }] })
    writeFileSync(path.join(work, 'httpd_symbols.txt'), Array.from({ length: 700 }, (_, i) => `00401000 T ${i ? 'fn_' + i : 'handle_put'}`).join('\n'))
    const r3 = (await ingest.execute('nm2', { format: 'nm-symbols', path: 'httpd_symbols.txt' }) as any).details
    assert.deepEqual(r3.handles, ['bin:httpd'])
    assert.equal(s.readSurface(p.id).nodes.find(n => n.handle === 'bin:httpd')!.note, '700 functions')
    for (let i = 0; i < 15; i++) s.addFact(p.id, `inert ${i}`, { creator: 'ingest_scan_inert', evidence: [{ description: 'log' }] })
    assert.match(livePlan(s, run.id), /PEER FACT/)
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('ingest_scan writes nodes and its summary Fact without waking the Planner; a Worker Fact still wakes it', () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-wake-')), store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'Wake', origin: 'Local binary', goal: 'Reverse' }).project
    const s = store.forGraph(p.id, store.projectGraphs(p.id)[0].id)
    const plan = s.claim(p.id, 'plan', worker)
    store.finishRun(plan.id, 'succeeded')
    const wakeAt = () => store.plannerWakeAt(store.projectGraphs(p.id)[0].planner!)
    assert.equal(wakeAt(), Infinity)
    writeFileSync(path.join(work, 'httpd.nm'), '00401000 T main')
    const result = ingestScanFile(s, p.id, { workspaceRoot: work, format: 'nm-symbols', filePath: 'httpd.nm', scopeText: '', creator: worker.name })
    assert.ok(result.summaryFactId)
    assert.equal(wakeAt(), Infinity)
    s.addFact(p.id, 'worker result', { creator: worker.name, evidence: [{ description: 'log' }] })
    assert.notEqual(wakeAt(), Infinity)
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})

const SAMPLE_FSCAN_TXT = `# ===== 开放端口 =====
127.0.0.1:22
10.0.0.5:80
192.168.99.9:8080

# ===== 服务信息 =====
127.0.0.1:22 ssh SSH-2.0-OpenSSH_10.6
10.0.0.5:80 http nginx
10.0.0.8:22 open
(icmp) Target 10.0.0.9 is alive
[+] ssh 10.0.0.5:22:root 123456
`

const SAMPLE_FSCAN_JSON = JSON.stringify({
  ports: [
    { target: '10.0.0.5', status: 'open', details: { port: 22 } },
    { target: '10.0.0.5', status: 'open', details: { port: 80 } },
    { target: '192.168.99.9', status: 'open', details: { port: 8080 } },
  ],
  services: [
    { target: '10.0.0.5:22', details: { port: 22, service: 'ssh', product: 'OpenSSH', version: '10.6', banner: 'SSH-2.0-OpenSSH_10.6' } },
  ],
  vulns: [
    { target: '10.0.0.6:3306', status: 'weak_credential: root:123456', details: { port: 3306, username: 'root', password: '123456' } },
  ],
})

test('parseFscan reads txt, json, alive lines, and older IP:PORT open lines; vulns/weak passwords stay inert', () => {
  const scope = parseScope('Authorized scope: 10.0.0.0/24 127.0.0.1')
  const txt = parseFscan(SAMPLE_FSCAN_TXT, scope)
  assert.deepEqual(txt.items.map(i => i.handle).sort(), ['ip:10.0.0.5', 'ip:10.0.0.8', 'ip:10.0.0.9', 'ip:127.0.0.1'])
  assert.equal(txt.items.find(i => i.handle === 'ip:127.0.0.1')!.summary, '22 open')
  assert.equal(txt.items.find(i => i.handle === 'ip:10.0.0.5')!.summary, '80 open')
  assert.equal(txt.items.find(i => i.handle === 'ip:10.0.0.8')!.summary, '22 open')
  assert.equal(txt.items.find(i => i.handle === 'ip:10.0.0.9')!.summary, '')
  assert.ok(!txt.items.some(i => i.handle.startsWith('service:') || i.handle.startsWith('cred:')))
  assert.equal(txt.outOfScopeCount, 1)
  assert.ok(txt.inertDetails.some(line => line.includes('123456')))

  const json = parseFscan(SAMPLE_FSCAN_JSON, parseScope('Authorized scope: 10.0.0.0/24'))
  assert.deepEqual(json.items.map(i => i.handle), ['ip:10.0.0.5'])
  assert.equal(json.items[0].summary, '22,80 open')
  assert.equal(json.outOfScopeCount, 1)
  assert.ok(json.inertDetails.some(line => line.includes('weak_credential')))
  assert.ok(!json.items.some(i => i.handle.startsWith('service:') || i.handle === 'ip:10.0.0.6'))
})

test('ingest_scan fscan writes cidr contains only for matching IPs, includes handles in summary Fact, and preserves existing notes', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-fscan-'))
  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'standard', title: 'Fscan', origin: 'Authorized scope: 10.0.0.0/16 127.0.0.1', goal: 'Map intranet' }).project
    const g = store.projectGraphs(p.id)[0]
    const s = store.forGraph(p.id, g.id)
    const step = s.addStep(p.id, { description: 'run fscan', sourceIds: [g.originId] })
    const run = store.claim(p.id, 'execute', worker, step.id)
    run.workspaceRoot = work
    store.saveRun(run)
    writeFileSync(path.join(work, 'fscan.txt'), SAMPLE_FSCAN_TXT)
    writeFileSync(path.join(work, 'fscan.json'), SAMPLE_FSCAN_JSON)
    s.upsertSurface(p.id, { items: [{ handle: 'ip:10.0.0.5', note: 'operator note' }] })

    const tools = graphTools({ store: s, run, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    const ingest = tools.find(t => t.name === 'ingest_scan')!
    const txt = (await ingest.execute('fs1', { format: 'fscan', path: 'fscan.txt', target: '10.0.0.0/16' }) as any).details
    assert.ok(txt.handles.includes('cidr:10.0.0.0/16'))
    const summaryFact = s.node<Fact>(p.id, txt.summaryFactId, 'fact')
    assert.match(summaryFact.description, /cidr:10\.0\.0\.0\/16/)
    assert.match(summaryFact.description, /ip:10\.0\.0\.5 \(80 open\)/)
    const afterTxt = s.readSurface(p.id)
    assert.equal(afterTxt.nodes.find(n => n.handle === 'ip:10.0.0.5')!.note, 'operator note')
    assert.ok(afterTxt.edges.some(e => e.src === 'cidr:10.0.0.0/16' && e.dst === 'ip:10.0.0.5' && e.rel === 'contains'))
    assert.ok(!afterTxt.edges.some(e => e.src === 'cidr:10.0.0.0/16' && e.dst === 'ip:127.0.0.1'), 'out-of-CIDR IP must not be attached to target CIDR')
    assert.ok(!afterTxt.nodes.some(n => n.handle.startsWith('service:')))

    const json = (await ingest.execute('fs2', { format: 'fscan', path: 'fscan.json', target: '10.0.0.0/16' }) as any).details
    assert.ok(json.summaryFactId === null || typeof json.summaryFactId === 'string')
    assert.equal(s.readSurface(p.id).nodes.find(n => n.handle === 'ip:10.0.0.5')!.note, 'operator note')
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('parseScope keeps current-task hosts and drops excludedTargets even inside a shared CIDR', () => {
  const scope = parseScope('Authorized scope: 10.0.174.0/24', { T1: ['10.0.174.40:80'] }, ['10.0.174.42:80'])
  assert.equal(isInScope('10.0.174.40', scope), true)
  assert.equal(isInScope('10.0.174.42', scope), false)
  assert.equal(isInScope('10.0.174.41', scope), true)
})

test('benchmark ingest_scan ignores other-task hosts and its summary Fact does not satisfy finish_step', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'redx-scan-bench-'))
  const store = new Store(':memory:')
  try {
    const p = store.createProject({ mode: 'benchmark', title: 'Bench', origin: 'Authorized scope: 10.0.0.0/24', goal: 'verify' }).project
    const g = store.createGraph(p.id, { taskKey: 'T1', title: 'T1', origin: 'T1', goal: 'verify' })
    store.createGraph(p.id, { taskKey: 'T2', title: 'T2', origin: 'T2', goal: 'verify' })
    store.setBenchmarkHosts(p.id, 'T1', ['10.0.0.5:80'])
    store.setBenchmarkHosts(p.id, 'T2', ['10.0.0.8:80'])
    const s = store.forGraph(p.id, g.id)
    store.addPlanner(p.id, g.id, { description: 'plan', sourceIds: [g.originId] })
    const step = s.addStep(p.id, { role: 'soldier', taskKey: 'T1', description: 'scan', sourceIds: [g.originId] })
    const run = store.claim(p.id, 'execute', worker, step.id)
    run.workspaceRoot = work
    store.saveRun(run)
    writeFileSync(path.join(work, 'scan.xml'), SAMPLE_NMAP_XML.replace('192.168.99.9', '10.0.0.8'))
    const tools = graphTools({ store: s, run, worker, config: { workspaceRoot: work, maxSteps: null } as EngineConfig, signal: new AbortController().signal }, () => {})
    const ingest = tools.find(t => t.name === 'ingest_scan')!
    const res = (await ingest.execute('scan-b', { format: 'nmap-xml', path: 'scan.xml' }) as any).details
    assert.ok(res.handles.includes('ip:10.0.0.5'))
    assert.ok(!res.handles.includes('ip:10.0.0.8'), 'excluded other-task host must not enter this task surface')
    assert.equal(s.node<Step>(p.id, step.id, 'step').factIds.length, 0)
    await assert.rejects(tools.find(t => t.name === 'finish_step')!.execute('fin', { summary: 'scan only' }), /at least one Fact/)
  } finally {
    store.close()
    rmSync(work, { recursive: true, force: true })
  }
})
