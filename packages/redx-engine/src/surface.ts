import { HttpError, SURFACE_STATUSES, type SurfaceEdge, type SurfaceGraph, type SurfaceNode, type SurfaceStatus } from './types.ts'

const STATUS_SET = new Set<string>(SURFACE_STATUSES)
const HOST_PREFIXES = new Set(['ip', 'host', 'subdomain', 'root_domain'])
const HOSTNAMES = '(hostnames)'
export const NOTE_MAX = 120

/** Collapses newlines/whitespace to a single line and caps at NOTE_MAX so notes stay compact and never break indented tree output. */
export function normalizeSurfaceNote(raw: string): string {
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  return oneLine.length > NOTE_MAX ? oneLine.slice(0, NOTE_MAX) : oneLine
}

function formatSurfaceNote(raw: string | undefined): string {
  if (!raw) return ''
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  if (!oneLine) return ''
  return oneLine.length > NOTE_MAX ? `${oneLine.slice(0, NOTE_MAX - 3)}...` : oneLine
}

export function assertSurfaceStatus(value: unknown, name = 'status'): SurfaceStatus {
  if (typeof value !== 'string' || !STATUS_SET.has(value)) {
    throw new HttpError(422, `${name} must be one of: ${SURFACE_STATUSES.join(', ')}`)
  }
  return value as SurfaceStatus
}

function stripTrailingDot(host: string): string {
  return host.replace(/\.+$/, '')
}

/** Parse an IPv4 dotted-quad to a uint32, or null when it is not a valid IPv4 literal. */
export function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let out = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    out = ((out << 8) | n) >>> 0
  }
  return out
}

function intToIpv4(n: number): string {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
}

export function parseIpv4Cidr(id: string): { base: number; mask: number } | null {
  const m = id.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/)
  if (!m) return null
  const ip = ipv4ToInt(m[1])
  const prefix = Number(m[2])
  if (ip === null || !(prefix >= 0 && prefix <= 32)) return null
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return { base: (ip & mask) >>> 0, mask }
}

const IPV6_ALL_ONES = (1n << 128n) - 1n

/** Parse an IPv6 literal (compressed or expanded) to a 128-bit integer, or null. */
export function ipv6ToBigInt(raw: string): bigint | null {
  const addr = raw.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!addr || !addr.includes(':')) return null
  const halves = addr.split('::')
  if (halves.length > 2) return null

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (!tok) return null
      if (allowIpv4Tail && i === tokens.length - 1 && tok.includes('.')) {
        const v4 = ipv4ToInt(tok)
        if (v4 === null) return null
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(Number.parseInt(tok, 16))
      }
    }
    return out
  }

  let groups: number[]
  if (halves.length === 2) {
    const left = parseSide(halves[0], false)
    const right = parseSide(halves[1], true)
    if (!left || !right || left.length + right.length >= 8) return null
    groups = [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right]
  } else {
    const parsed = parseSide(halves[0], true)
    if (!parsed || parsed.length !== 8) return null
    groups = parsed
  }

  let out = 0n
  for (const group of groups) out = (out << 16n) | BigInt(group)
  return out
}

export function ipv6Mask(prefix: number): bigint {
  return prefix === 0 ? 0n : (IPV6_ALL_ONES << BigInt(128 - prefix)) & IPV6_ALL_ONES
}

function ipv6Prefix64(addr: bigint): string {
  const groups = [
    Number((addr >> 112n) & 0xffffn),
    Number((addr >> 96n) & 0xffffn),
    Number((addr >> 80n) & 0xffffn),
    Number((addr >> 64n) & 0xffffn),
  ]
  while (groups.length > 1 && groups[groups.length - 1] === 0) groups.pop()
  return `${groups.map(g => g.toString(16)).join(':')}::/64`
}

export function isIpHost(host: string): boolean {
  return ipv4ToInt(host) !== null || ipv6ToBigInt(host) !== null
}

export function parseIpv6Cidr(id: string): { base: bigint; mask: bigint } | null {
  const m = id.match(/^(.+)\/(\d{1,3})$/)
  if (!m || ipv4ToInt(m[1]) !== null) return null
  const ip = ipv6ToBigInt(m[1])
  const prefix = Number(m[2])
  if (ip === null || !(prefix >= 0 && prefix <= 128)) return null
  const mask = ipv6Mask(prefix)
  return { base: ip & mask, mask }
}

/** Canonical host key: lowercase, strip IPv6 brackets and a trailing DNS dot. */
export function canonicalHostKey(host: string): string {
  const trimmed = host.trim().toLowerCase().replace(/\.+$/, '')
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
}

/** Bare CIDR handle (`cidr:…`) when `raw` is an IPv4/IPv6 network, otherwise null. */
export function surfaceCidrHandle(raw: string | undefined): string | null {
  if (!raw?.trim()) return null
  const trimmed = raw.trim()
  const id = (trimmed.toLowerCase().startsWith('cidr:') ? trimmed.slice(trimmed.indexOf(':') + 1) : trimmed).trim().toLowerCase()
  return parseIpv4Cidr(id) || parseIpv6Cidr(id) ? `cidr:${id}` : null
}

/**
 * Normalizes a surface handle:
 * - trim and collapse consecutive whitespace
 * - auto-prefix bare IPv4 literals (`ip:`) and bare IPv4 CIDRs (`cidr:`)
 * - lowercase `<prefix>:` and network identifiers (hosts/IPs/CIDRs/protocols)
 * - uppercase HTTP method in `endpoint:` while preserving case-sensitive paths and code identifiers
 */
export function normalizeSurfaceHandle(raw: unknown): string {
  if (typeof raw !== 'string') throw new HttpError(422, 'handle must be a non-empty string')
  const collapsed = raw.trim().replace(/\s+/g, ' ')
  if (!collapsed) throw new HttpError(422, 'handle must be a non-empty string')

  if (parseIpv6Cidr(collapsed) !== null) return `cidr:${collapsed.toLowerCase()}`
  if (ipv6ToBigInt(collapsed) !== null) return `ip:${canonicalHostKey(collapsed)}`

  const colon = collapsed.indexOf(':')
  if (colon <= 0) {
    if (ipv4ToInt(collapsed) !== null) return `ip:${collapsed}`
    if (parseIpv4Cidr(collapsed) !== null) return `cidr:${collapsed}`
    return collapsed
  }

  const prefix = collapsed.slice(0, colon).trim().toLowerCase()
  const rest = collapsed.slice(colon + 1).trim()
  if (!prefix || !rest) throw new HttpError(422, `invalid surface handle: ${raw}`)

  if (prefix === 'root_domain' || prefix === 'subdomain' || prefix === 'host') {
    const cleaned = stripTrailingDot(rest.toLowerCase())
    if (!cleaned) throw new HttpError(422, `invalid surface handle: ${raw}`)
    return `${prefix}:${cleaned}`
  }

  if (prefix === 'ip') {
    const cleaned = canonicalHostKey(rest)
    if (!cleaned) throw new HttpError(422, `invalid surface handle: ${raw}`)
    return `ip:${cleaned}`
  }

  if (prefix === 'cidr') {
    return `cidr:${rest.toLowerCase()}`
  }

  if (prefix === 'service') {
    const paren = rest.match(/^(\[[^\]]+\]|[^:()\s]+):(\d+)\(([^)]+)\)$/)
    if (paren) {
      const host = paren[1].startsWith('[')
        ? paren[1].toLowerCase()
        : stripTrailingDot(paren[1].toLowerCase())
      return `service:${host}:${paren[2]}(${paren[3].trim().toLowerCase()})`
    }
    const slash = rest.match(/^(\[[^\]]+\]|[^:/\s]+):(\d+)\/([^\s]+)$/)
    if (slash) {
      const host = slash[1].startsWith('[')
        ? slash[1].toLowerCase()
        : stripTrailingDot(slash[1].toLowerCase())
      return `service:${host}:${slash[2]}(${slash[3].trim().toLowerCase()})`
    }
    return `service:${stripTrailingDot(rest.toLowerCase())}`
  }

  if (prefix === 'endpoint') {
    const methodMatch = rest.match(/^([A-Za-z]+)\s+(.+)$/)
    if (methodMatch) {
      const method = methodMatch[1].toUpperCase()
      const target = normalizeEndpointTarget(methodMatch[2].trim())
      return `endpoint:${method} ${target}`
    }
    return `endpoint:${normalizeEndpointTarget(rest)}`
  }

  if (prefix === 'pivot') {
    const parts = rest.split(':')
    if (parts.length >= 2) {
      const proto = parts[0].trim().toLowerCase()
      const target = stripTrailingDot(parts.slice(1).join(':').trim().toLowerCase())
      return `pivot:${proto}:${target}`
    }
    return `pivot:${stripTrailingDot(rest.toLowerCase())}`
  }

  return `${prefix}:${rest}`
}

function normalizeEndpointTarget(target: string): string {
  if (/^https?:\/\//i.test(target)) {
    try {
      const url = new URL(target)
      const host = stripTrailingDot(url.hostname.toLowerCase())
      const port = url.port ? `:${url.port}` : ''
      return `${url.protocol.toLowerCase()}//${host}${port}${url.pathname}${url.search}`
    } catch {
      return target
    }
  }
  return target
}

/** Extracts lowercase prefix before the first ':', or 'other' if unprefixed. */
export function surfacePrefix(handle: string): string {
  const colon = handle.indexOf(':')
  if (colon <= 0) return 'other'
  return handle.slice(0, colon).toLowerCase()
}

/** Normalizes an explicit edge relation, or infers the natural topology relation when omitted. */
export function inferSurfaceEdgeRel(src: string, dst: string, rawRel?: unknown): string {
  if (typeof rawRel === 'string' && rawRel.trim()) return rawRel.trim().toLowerCase()
  const sp = surfacePrefix(src), dp = surfacePrefix(dst)
  if (sp === 'cidr' && dp === 'cidr') return 'routes'
  if (sp === 'cidr' && HOST_PREFIXES.has(dp)) return 'contains'
  if (HOST_PREFIXES.has(sp) && (dp === 'service' || dp === 'endpoint')) return 'contains'
  if (sp === 'service' && dp === 'endpoint') return 'contains'
  if (sp === 'bin' && (dp === 'fn' || dp === 'vm' || dp === 'mod')) return 'contains'
  if ((sp === 'ip' || sp === 'pivot' || sp === 'foothold' || sp === 'host' || sp === 'service') && dp === 'cidr') return 'reaches'
  if ((sp === 'ip' && dp !== 'ip' && HOST_PREFIXES.has(dp)) || (dp === 'ip' && sp !== 'ip' && HOST_PREFIXES.has(sp))) return 'resolves'
  if (sp === 'ip' && dp === 'ip') {
    const sa = canonicalHostKey(src.slice(src.indexOf(':') + 1))
    const sb = canonicalHostKey(dst.slice(dst.indexOf(':') + 1))
    const a4 = ipv4ToInt(sa), b4 = ipv4ToInt(sb)
    if (a4 !== null && b4 !== null) {
      if (((a4 & 0xffffff00) >>> 0) !== ((b4 & 0xffffff00) >>> 0)) return 'reaches'
    } else {
      const a6 = ipv6ToBigInt(sa), b6 = ipv6ToBigInt(sb)
      if (a6 !== null && b6 !== null) {
        const m64 = ipv6Mask(64)
        if ((a6 & m64) !== (b6 & m64)) return 'reaches'
      } else if ((a4 !== null && b6 !== null) || (a6 !== null && b4 !== null)) {
        return 'reaches'
      }
    }
  }
  return 'links'
}

/** Extracts host/IP and optional port from a handle for topology placement. */
function hostPortOf(handle: string): { host: string; port?: string } | null {
  const colon = handle.indexOf(':')
  if (colon <= 0) return null
  const prefix = handle.slice(0, colon).toLowerCase()
  const rest = handle.slice(colon + 1)
  switch (prefix) {
    case 'ip':
    case 'host':
    case 'subdomain':
    case 'root_domain':
      return { host: canonicalHostKey(rest) }
    case 'service': {
      if (rest.startsWith('[')) {
        const end = rest.indexOf(']')
        if (end < 0) return null
        const portMatch = rest.slice(end + 1).match(/^:(\d+)/)
        return { host: canonicalHostKey(rest.slice(0, end + 1)), ...(portMatch ? { port: portMatch[1] } : {}) }
      }
      const m = rest.match(/^([^:()\s]+)(?::(\d+))?/)
      return m ? { host: canonicalHostKey(m[1]), ...(m[2] ? { port: m[2] } : {}) } : null
    }
    case 'endpoint': {
      try {
        const url = new URL(rest.replace(/^[A-Z]+\s+/, ''))
        if (!url.hostname) return null
        const port = url.port || (url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : undefined)
        return { host: canonicalHostKey(url.hostname), ...(port ? { port } : {}) }
      } catch {
        return null
      }
    }
    default:
      return null
  }
}

function hostStringOf(handle: string): string | null {
  return hostPortOf(handle)?.host ?? null
}

function edgeKey(e: SurfaceEdge): string {
  return `${e.rel}\u0000${e.src}\u0000${e.dst}`
}

export interface SurfaceChildItem {
  handle: string
  rel: string
  children: SurfaceChildItem[]
}

export interface SurfaceServiceGroup {
  handle: string
  children: SurfaceChildItem[]
}

export interface SurfaceHostGroup {
  seg: string
  key: string
  anchors: string[]
  services: SurfaceServiceGroup[]
  endpoints: string[]
  extras: SurfaceChildItem[]
  nested: SurfaceHostGroup[]
}

export interface SurfaceSegmentGroup {
  id: string
  named: boolean
  layer: number
  cidrNode?: SurfaceNode
  access: string[]
  hosts: SurfaceHostGroup[]
  extras: SurfaceChildItem[]
}

export interface SurfaceTopology {
  counts: Record<SurfaceStatus, number>
  nodeMap: Map<string, SurfaceNode>
  segments: SurfaceSegmentGroup[]
  unscoped: SurfaceChildItem[]
  links: SurfaceEdge[]
}

/**
 * Projects a flat `{ nodes, edges }` surface graph into a layered topology:
 *   segment (explicit cidr: or inferred /24, ordered by hop layer)
 *     -> host (ip:/host: merged via resolves)
 *       -> service (exploitable services) -> service-linked endpoints/findings
 *       -> host-level endpoints & loot
 *   plus nested `contains` trees under UNSCOPED (for bin:/fn:/vm: etc.) and remaining cross-links.
 */
export function buildSurfaceTopology(surface: SurfaceGraph): SurfaceTopology {
  const counts = Object.fromEntries(SURFACE_STATUSES.map(status => [status, 0])) as Record<SurfaceStatus, number>
  const nodeMap = new Map<string, SurfaceNode>()
  for (const node of surface.nodes) {
    counts[node.status]++
    nodeMap.set(node.handle, node)
  }

  const ipv4Cidrs: Array<{ id: string; handle: string; base: number; mask: number }> = []
  const ipv6Cidrs: Array<{ id: string; handle: string; base: bigint; mask: bigint }> = []
  const explicitCidrs = new Map<string, SurfaceNode>()
  const namedSegments = new Set<string>()
  for (const node of surface.nodes) {
    if (surfacePrefix(node.handle) !== 'cidr') continue
    const id = node.handle.slice(node.handle.indexOf(':') + 1)
    explicitCidrs.set(id, node)
    const parsed4 = parseIpv4Cidr(id)
    if (parsed4) ipv4Cidrs.push({ id, handle: node.handle, ...parsed4 })
    else {
      const parsed6 = parseIpv6Cidr(id)
      if (parsed6) ipv6Cidrs.push({ id, handle: node.handle, ...parsed6 })
      else namedSegments.add(id)
    }
  }

  // resolves: canonicalize hostname to IP (v4/v6) so host: and ip: of the same machine merge.
  const canon = new Map<string, string>()
  const mergedResolves = new Set<string>()
  for (const e of surface.edges) {
    if (e.rel !== 'resolves') continue
    const a = hostStringOf(e.src), b = hostStringOf(e.dst)
    if (a && b && isIpHost(a) && !isIpHost(b)) {
      canon.set(b, a)
      mergedResolves.add(edgeKey(e))
    } else if (a && b && isIpHost(b) && !isIpHost(a)) {
      canon.set(a, b)
      mergedResolves.add(edgeKey(e))
    }
  }
  const hostKey = (h: string) => canon.get(canonicalHostKey(h)) ?? canonicalHostKey(h)

  // Explicit cidr: --contains--> host/ip assignment (supports named segments like cidr:dmz and explicit overrides).
  // First contains wins placement; a later named-segment contains for the same host stays visible in LINKS.
  const explicitHostSeg = new Map<string, string>()
  const renderedEdges = new Set<string>(mergedResolves)
  for (const e of surface.edges) {
    if (e.rel !== 'contains' || surfacePrefix(e.src) !== 'cidr') continue
    const host = hostStringOf(e.dst)
    if (!host) continue
    const key = hostKey(host)
    const segId = e.src.slice(e.src.indexOf(':') + 1)
    if (!explicitHostSeg.has(key)) {
      explicitHostSeg.set(key, segId)
      renderedEdges.add(edgeKey(e))
    } else if (explicitHostSeg.get(key) === segId) {
      renderedEdges.add(edgeKey(e))
    }
  }

  const segmentOf = (host: string): string => {
    const key = hostKey(host)
    const explicit = explicitHostSeg.get(key)
    if (explicit) return explicit
    const n = ipv4ToInt(key)
    if (n !== null) {
      let best: { id: string; mask: number } | null = null
      for (const c of ipv4Cidrs) {
        if (((n & c.mask) >>> 0) === c.base && (!best || c.mask > best.mask)) best = c
      }
      return best ? best.id : `${intToIpv4((n & 0xffffff00) >>> 0)}/24`
    }
    const n6 = ipv6ToBigInt(key)
    if (n6 !== null) {
      let best: { id: string; mask: bigint } | null = null
      for (const c of ipv6Cidrs) {
        if ((n6 & c.mask) === c.base && (!best || c.mask > best.mask)) best = c
      }
      return best ? best.id : ipv6Prefix64(n6)
    }
    return HOSTNAMES
  }

  const groupId = (host: string) => `${segmentOf(host)}\u0000${hostKey(host)}`
  const hostGroups = new Map<string, SurfaceHostGroup>()
  const serviceMap = new Map<string, SurfaceServiceGroup>()
  const serviceByHostPort = new Map<string, SurfaceServiceGroup>()
  const placed = new Set<string>()

  // Pass 1: place hosts and services into segment -> host groups.
  for (const node of surface.nodes) {
    const prefix = surfacePrefix(node.handle)
    if (prefix === 'cidr' || prefix === 'pivot') continue
    const hp = hostPortOf(node.handle)
    if (!hp) continue
    const key = hostKey(hp.host)
    const seg = segmentOf(key)
    const id = `${seg}\u0000${key}`
    const g = hostGroups.get(id) ?? { seg, key, anchors: [], services: [], endpoints: [], extras: [], nested: [] }
    hostGroups.set(id, g)
    if (HOST_PREFIXES.has(prefix)) {
      g.anchors.push(node.handle)
      placed.add(node.handle)
    } else if (prefix === 'service') {
      const svc: SurfaceServiceGroup = { handle: node.handle, children: [] }
      g.services.push(svc)
      serviceMap.set(node.handle, svc)
      if (hp.port) serviceByHostPort.set(`${id}\u0000${hp.port}`, svc)
      placed.add(node.handle)
    }
  }

  // Put IP anchors before hostname anchors for consistent `ip:x = host:y` display.
  for (const g of hostGroups.values()) {
    g.anchors.sort((a, b) => Number(surfacePrefix(a) !== 'ip') - Number(surfacePrefix(b) !== 'ip') || a.localeCompare(b))
  }

  // Pass 2: nest endpoints & service-linked nodes directly under their service node.
  const edgesByNode = new Map<string, SurfaceEdge[]>()
  for (const e of surface.edges) {
    const a = edgesByNode.get(e.src); if (a) a.push(e); else edgesByNode.set(e.src, [e])
    if (e.dst !== e.src) {
      const b = edgesByNode.get(e.dst); if (b) b.push(e); else edgesByNode.set(e.dst, [e])
    }
  }

  // 2a: explicit edges connecting a non-placed node to a service (prefer `contains` first).
  for (const node of surface.nodes) {
    if (placed.has(node.handle) || surfacePrefix(node.handle) === 'cidr' || surfacePrefix(node.handle) === 'pivot') continue
    const inc = edgesByNode.get(node.handle) ?? []
    const svcEdge = inc.find(e => e.rel === 'contains' && serviceMap.has(e.src) && e.dst === node.handle)
      ?? inc.find(e => {
        const other = e.src === node.handle ? e.dst : e.src
        return serviceMap.has(other)
      })
    if (svcEdge) {
      const svcHandle = svcEdge.src === node.handle ? svcEdge.dst : svcEdge.src
      serviceMap.get(svcHandle)!.children.push({ handle: node.handle, rel: svcEdge.rel, children: [] })
      placed.add(node.handle)
      renderedEdges.add(edgeKey(svcEdge))
    }
  }

  const serviceTree = new Map<string, SurfaceChildItem>()
  const indexServiceTree = (items: SurfaceChildItem[]) => {
    for (const item of items) {
      serviceTree.set(item.handle, item)
      indexServiceTree(item.children)
    }
  }
  for (const svc of serviceMap.values()) indexServiceTree(svc.children)

  // 2b: full-URL endpoints not yet placed — nest under matching host:port service or host.endpoints.
  for (const node of surface.nodes) {
    if (placed.has(node.handle) || surfacePrefix(node.handle) !== 'endpoint') continue
    const hp = hostPortOf(node.handle)
    if (!hp) continue
    const id = groupId(hp.host)
    const matchedSvc = hp.port ? serviceByHostPort.get(`${id}\u0000${hp.port}`) : undefined
    if (matchedSvc) {
      const child = { handle: node.handle, rel: 'contains', children: [] as SurfaceChildItem[] }
      matchedSvc.children.push(child)
      serviceTree.set(node.handle, child)
      placed.add(node.handle)
      continue
    }
    const key = hostKey(hp.host)
    const seg = segmentOf(key)
    const g = hostGroups.get(id) ?? { seg, key, anchors: [], services: [], endpoints: [], extras: [], nested: [] }
    hostGroups.set(id, g)
    g.endpoints.push(node.handle)
    placed.add(node.handle)
  }

  // 2c: expand service trees more than one level so a cred linked to an endpoint under a service stays under that service.
  let grew = true
  while (grew) {
    grew = false
    for (const node of surface.nodes) {
      if (placed.has(node.handle) || HOST_PREFIXES.has(surfacePrefix(node.handle))) continue
      const prefix = surfacePrefix(node.handle)
      if (prefix === 'cidr' || prefix === 'pivot' || prefix === 'service') continue
      const inc = edgesByNode.get(node.handle) ?? []
      const hit = inc.find(e => e.rel === 'contains' && serviceTree.has(e.src) && e.dst === node.handle)
        ?? inc.find(e => serviceTree.has(e.src === node.handle ? e.dst : e.src) || serviceMap.has(e.src === node.handle ? e.dst : e.src))
      if (!hit) continue
      const parentHandle = hit.src === node.handle ? hit.dst : hit.src
      const child: SurfaceChildItem = { handle: node.handle, rel: hit.rel, children: [] }
      if (serviceMap.has(parentHandle)) serviceMap.get(parentHandle)!.children.push(child)
      else serviceTree.get(parentHandle)!.children.push(child)
      serviceTree.set(node.handle, child)
      placed.add(node.handle)
      renderedEdges.add(edgeKey(hit))
      grew = true
    }
  }

  // Nest root_domain --contains--> subdomain in the hostname tree instead of leaving it in LINKS.
  const nestedHostIds = new Set<string>()
  for (const e of surface.edges) {
    if (e.rel !== 'contains' || surfacePrefix(e.src) !== 'root_domain' || surfacePrefix(e.dst) !== 'subdomain') continue
    const parentHost = hostStringOf(e.src), childHost = hostStringOf(e.dst)
    if (!parentHost || !childHost) continue
    const parent = hostGroups.get(groupId(parentHost))
    const child = hostGroups.get(groupId(childHost))
    if (!parent || !child || parent === child || parent.seg !== child.seg) continue
    const childId = `${child.seg}\u0000${child.key}`
    if (nestedHostIds.has(childId)) continue
    parent.nested.push(child)
    nestedHostIds.add(childId)
    renderedEdges.add(edgeKey(e))
  }

  // Pass 3: non-host nodes linked to a host anchor (and their linked descendants) nest under that host's extras.
  const hostExtraTree = new Map<string, SurfaceChildItem>()
  for (const node of surface.nodes) {
    if (placed.has(node.handle) || surfacePrefix(node.handle) === 'cidr' || surfacePrefix(node.handle) === 'pivot') continue
    for (const e of edgesByNode.get(node.handle) ?? []) {
      const other = e.src === node.handle ? e.dst : e.src
      const host = hostStringOf(other)
      const g = host ? hostGroups.get(groupId(host)) : undefined
      if (g) {
        const child: SurfaceChildItem = { handle: node.handle, rel: e.rel, children: [] }
        g.extras.push(child)
        hostExtraTree.set(node.handle, child)
        placed.add(node.handle)
        renderedEdges.add(edgeKey(e))
        break
      }
    }
  }
  let extraGrew = true
  while (extraGrew) {
    extraGrew = false
    for (const node of surface.nodes) {
      const prefix = surfacePrefix(node.handle)
      if (placed.has(node.handle) || HOST_PREFIXES.has(prefix) || prefix === 'cidr' || prefix === 'pivot' || prefix === 'service') continue
      const inc = edgesByNode.get(node.handle) ?? []
      const hit = inc.find(e => e.rel === 'contains' && hostExtraTree.has(e.src) && e.dst === node.handle)
        ?? inc.find(e => hostExtraTree.has(e.src === node.handle ? e.dst : e.src))
      if (!hit) continue
      const parentHandle = hit.src === node.handle ? hit.dst : hit.src
      const child: SurfaceChildItem = { handle: node.handle, rel: hit.rel, children: [] }
      hostExtraTree.get(parentHandle)!.children.push(child)
      hostExtraTree.set(node.handle, child)
      placed.add(node.handle)
      renderedEdges.add(edgeKey(hit))
      extraGrew = true
    }
  }

  // Pass 4: non-host nodes linked directly to a cidr: node nest under that segment's extras.
  const segExtras = new Map<string, SurfaceChildItem[]>()
  for (const node of surface.nodes) {
    if (placed.has(node.handle) || surfacePrefix(node.handle) === 'cidr' || surfacePrefix(node.handle) === 'pivot') continue
    for (const e of edgesByNode.get(node.handle) ?? []) {
      const other = e.src === node.handle ? e.dst : e.src
      if (surfacePrefix(other) !== 'cidr') continue
      const segId = other.slice(other.indexOf(':') + 1)
      const list = segExtras.get(segId) ?? []
      list.push({ handle: node.handle, rel: e.rel, children: [] })
      segExtras.set(segId, list)
      placed.add(node.handle)
      renderedEdges.add(edgeKey(e))
      break
    }
  }

  // Mark host -> service `contains` edges as rendered since services are nested under their host.
  for (const e of surface.edges) {
    if (e.rel !== 'contains') continue
    if (HOST_PREFIXES.has(surfacePrefix(e.src)) && surfacePrefix(e.dst) === 'service') {
      const sh = hostStringOf(e.src), dh = hostStringOf(e.dst)
      if (sh && dh && hostKey(sh) === hostKey(dh)) renderedEdges.add(edgeKey(e))
    }
  }

  // Reachability: pivot/ip/cidr --reaches/routes--> segment.
  const access = new Map<string, string[]>()
  const segInbound = new Map<string, Set<string>>()
  const segOutbound = new Map<string, Set<string>>()
  const pushAccess = (seg: string, text: string) => {
    const a = access.get(seg)
    if (a) { if (!a.includes(text)) a.push(text) }
    else access.set(seg, [text])
  }
  const linkSegs = (from: string | null, to: string) => {
    if (!from || from === to || from === HOSTNAMES || to === HOSTNAMES) return
    const out = segOutbound.get(from) ?? new Set<string>(); out.add(to); segOutbound.set(from, out)
    const inc = segInbound.get(to) ?? new Set<string>(); inc.add(from); segInbound.set(to, inc)
  }
  const shownPivots = new Set<string>()
  const segOfHandle = (h: string): string | null => {
    if (surfacePrefix(h) === 'cidr') return h.slice(h.indexOf(':') + 1)
    const host = hostStringOf(h)
    return host ? segmentOf(host) : null
  }
  const tagInline = (h: string): string => {
    const n = nodeMap.get(h)
    if (!n) return h
    const shortNote = formatSurfaceNote(n.note)
    return `${h} [${n.status}]${shortNote ? ` ${shortNote}` : ''}`
  }

  for (const e of surface.edges) {
    if (e.rel === 'reaches') {
      const to = segOfHandle(e.dst), from = segOfHandle(e.src)
      if (to && to !== from) {
        // Already printed as a host/service node above: keep only its handle to avoid repeating its note.
        pushAccess(to, `via ${placed.has(e.src) ? e.src : tagInline(e.src)}`)
        linkSegs(from, to)
        renderedEdges.add(edgeKey(e))
        if (surfacePrefix(e.src) === 'pivot') shownPivots.add(e.src)
      }
    } else if (e.rel === 'routes') {
      const from = segOfHandle(e.src), to = segOfHandle(e.dst)
      if (from && to && from !== to) {
        pushAccess(to, `from ${from}`)
        linkSegs(from, to)
        renderedEdges.add(edgeKey(e))
      }
    }
  }

  // Order segments by BFS hop layer from entry segments, then IPv4 numeric order, then name; (hostnames) last.
  const segIds = new Set<string>([
    ...[...hostGroups.values()].map(g => g.seg),
    ...explicitCidrs.keys(),
    ...access.keys(),
    ...segExtras.keys(),
  ])
  const segRank = (s: string) => {
    const m = s.match(/^(\d{1,3}(?:\.\d{1,3}){3})/)
    return m ? (ipv4ToInt(m[1]) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER
  }
  const nonHostSegs = [...segIds].filter(s => s !== HOSTNAMES).sort((a, b) => segRank(a) - segRank(b) || a.localeCompare(b))
  const layers = new Map<string, number>()
  const roots = nonHostSegs.filter(s => !(segInbound.get(s)?.size))
  const queue: string[] = roots.length ? [...roots] : (nonHostSegs.length ? [nonHostSegs[0]] : [])
  for (const r of queue) layers.set(r, 0)
  while (queue.length) {
    const cur = queue.shift()!
    const nextLayer = (layers.get(cur) ?? 0) + 1
    for (const nxt of segOutbound.get(cur) ?? []) {
      if (!layers.has(nxt)) {
        layers.set(nxt, nextLayer)
        queue.push(nxt)
      }
    }
  }
  for (const s of nonHostSegs) if (!layers.has(s)) layers.set(s, 0)

  const orderedSegs = [...nonHostSegs].sort((a, b) =>
    (layers.get(a) ?? 0) - (layers.get(b) ?? 0) || segRank(a) - segRank(b) || a.localeCompare(b),
  )
  if (segIds.has(HOSTNAMES)) orderedSegs.push(HOSTNAMES)

  const segments: SurfaceSegmentGroup[] = orderedSegs.map(id => {
    const hosts = [...hostGroups.values()]
      .filter(g => g.seg === id && !nestedHostIds.has(`${g.seg}\u0000${g.key}`))
      .sort((a, b) => segRank(a.key) - segRank(b.key) || a.key.localeCompare(b.key))
    const sortHost = (g: SurfaceHostGroup) => {
      g.services.sort((a, b) => a.handle.localeCompare(b.handle))
      const sortKids = (items: SurfaceChildItem[]) => {
        items.sort((a, b) => a.handle.localeCompare(b.handle))
        for (const item of items) sortKids(item.children)
      }
      for (const s of g.services) sortKids(s.children)
      g.endpoints.sort()
      sortKids(g.extras)
      g.nested.sort((a, b) => a.key.localeCompare(b.key))
      for (const nested of g.nested) sortHost(nested)
    }
    for (const g of hosts) sortHost(g)
    const extras = [...(segExtras.get(id) ?? [])].sort((a, b) => a.handle.localeCompare(b.handle))
    return {
      id,
      named: namedSegments.has(id),
      layer: id === HOSTNAMES ? -1 : (layers.get(id) ?? 0),
      ...(explicitCidrs.has(id) ? { cidrNode: explicitCidrs.get(id) } : {}),
      access: access.get(id) ?? [],
      hosts,
      extras,
    }
  })

  // Unscoped nodes (bin:, fn:, vm:, standalone cred:, etc.): nest `contains` trees so binary/pwn/vm graphs stay compact.
  const unscopedNodes = surface.nodes.filter(n =>
    !placed.has(n.handle)
    && !(surfacePrefix(n.handle) === 'pivot' && shownPivots.has(n.handle))
    && surfacePrefix(n.handle) !== 'cidr',
  )
  const unscopedSet = new Set(unscopedNodes.map(n => n.handle))
  const unscopedChildren = new Map<string, string[]>()
  const unscopedHasParent = new Set<string>()
  for (const e of surface.edges) {
    if (e.rel !== 'contains' || e.src === e.dst) continue
    if (!unscopedSet.has(e.src) || !unscopedSet.has(e.dst)) continue
    if (unscopedHasParent.has(e.dst)) continue
    const list = unscopedChildren.get(e.src) ?? []
    list.push(e.dst)
    unscopedChildren.set(e.src, list)
    unscopedHasParent.add(e.dst)
    renderedEdges.add(edgeKey(e))
  }
  const visitedUnscoped = new Set<string>()
  const buildUnscopedTree = (handle: string): SurfaceChildItem => {
    visitedUnscoped.add(handle)
    const kids: SurfaceChildItem[] = []
    for (const child of unscopedChildren.get(handle) ?? []) {
      if (!visitedUnscoped.has(child)) kids.push(buildUnscopedTree(child))
    }
    return { handle, rel: 'contains', children: kids }
  }
  const unscoped: SurfaceChildItem[] = []
  for (const n of unscopedNodes) {
    if (!unscopedHasParent.has(n.handle) && !visitedUnscoped.has(n.handle)) {
      unscoped.push(buildUnscopedTree(n.handle))
    }
  }
  // Break any pure `contains` cycle cleanly by emitting remaining nodes as roots.
  for (const n of unscopedNodes) {
    if (!visitedUnscoped.has(n.handle)) unscoped.push(buildUnscopedTree(n.handle))
  }

  const links = surface.edges.filter(e => !renderedEdges.has(edgeKey(e)))
  return { counts, nodeMap, segments, unscoped, links }
}

/**
 * Formats the Attack Surface Graph as neutral, compact plain text:
 * layered segment -> host -> service -> service-findings topology derived from handles and edges.
 * Never folds `done` nodes, never sorts by recommendation, and never emits "next step" hints.
 */
export function formatSurfaceText(surface: SurfaceGraph): string {
  const topo = buildSurfaceTopology(surface)
  const header = `[SURFACE] total=${surface.nodes.length} (${SURFACE_STATUSES.map(s => `${s}=${topo.counts[s]}`).join(', ')})`
  if (!surface.nodes.length) return `${header}\n\n(empty)`

  const tag = (h: string): string => {
    const n = topo.nodeMap.get(h)
    if (!n) return h
    const note = formatSurfaceNote(n.note)
    return `${h} [${n.status}]${note ? ` ${note}` : ''}`
  }

  const lines = [header]
  for (const seg of topo.segments) {
    let segHead = seg.named ? `cidr:${seg.id}` : seg.id
    if (seg.cidrNode && (seg.named || seg.cidrNode.status !== 'discovered' || seg.cidrNode.note)) {
      const note = formatSurfaceNote(seg.cidrNode.note)
      segHead = `${segHead} [${seg.cidrNode.status}]${note ? ` ${note}` : ''}`
    }
    lines.push('', seg.id === HOSTNAMES || !seg.access.length ? segHead : `${segHead} <- ${seg.access.join('; ')}`)
    if (!seg.hosts.length && !seg.extras.length) {
      lines.push('  (no hosts mapped)')
      continue
    }
    const emitChild = (child: SurfaceChildItem, depth: number) => {
      const pad = '  '.repeat(depth)
      lines.push(child.rel === 'contains' ? `${pad}${tag(child.handle)}` : `${pad}* ${tag(child.handle)} (${child.rel})`)
      for (const kid of child.children) emitChild(kid, depth + 1)
    }
    const emitExtra = (extra: SurfaceChildItem, depth: number) => {
      const pad = '  '.repeat(depth)
      lines.push(extra.rel === 'contains' ? `${pad}* ${tag(extra.handle)}` : `${pad}* ${tag(extra.handle)} (${extra.rel})`)
      for (const kid of extra.children) emitChild(kid, depth + 1)
    }
    const emitHost = (g: SurfaceHostGroup, depth: number) => {
      const pad = '  '.repeat(depth)
      lines.push(`${pad}${g.anchors.length ? g.anchors.map(tag).join(' = ') : g.key}`)
      for (const svc of g.services) {
        lines.push(`${pad}  ${tag(svc.handle)}`)
        for (const child of svc.children) emitChild(child, depth + 2)
      }
      for (const ep of g.endpoints) lines.push(`${pad}  ${tag(ep)}`)
      for (const x of g.extras) emitExtra(x, depth + 1)
      for (const nested of g.nested) emitHost(nested, depth + 1)
    }
    for (const g of seg.hosts) emitHost(g, 1)
    for (const x of seg.extras) emitExtra(x, 1)
  }

  if (topo.unscoped.length) {
    lines.push('', 'UNSCOPED')
    const emitTree = (item: SurfaceChildItem, depth: number) => {
      lines.push(`${'  '.repeat(depth)}${tag(item.handle)}`)
      for (const kid of item.children) emitTree(kid, depth + 1)
    }
    for (const root of topo.unscoped) emitTree(root, 1)
  }

  if (topo.links.length) {
    lines.push('', 'LINKS')
    for (const e of topo.links) lines.push(`  ${e.src} --${e.rel}--> ${e.dst}`)
  }

  return lines.join('\n')
}
