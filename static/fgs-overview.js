// These classic scripts register globals. Load a plugin only after its dependencies succeeded.
const fgsVendorLoads = new Map();
function loadFgsVendor(file) {
  if (fgsVendorLoads.has(file)) return fgsVendorLoads.get(file);
  const loaded = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/static/vendor/' + file;
    script.onload = () => resolve();
    script.onerror = () => {
      fgsVendorLoads.delete(file);
      script.remove();
      reject(new Error(`图形组件 ${file.split('?')[0]} 加载失败，请重新打开视图。`));
    };
    document.head.append(script);
  });
  fgsVendorLoads.set(file, loaded);
  return loaded;
}
window.loadFgs2D = async () => {
  await Promise.all([loadFgsVendor('dagre.min.js'), loadFgsVendor('cytoscape.min.js')]);
  await loadFgsVendor('cytoscape-dagre.js');
};

// Keep Three objects outside Alpine's reactive proxies. This is a disposable 3D view of /graph -> surface.
const fgsOverview = {
  graph: null,
  container: null,
  observer: null,
  signature: '',
  selection: null,
  fitPending: false,
  textures: {},
  born: new Map(),
};

const SURFACE_STATUS_LIST = [
  { status: 'discovered', label: '待测', color: '#5b9bd5', radius: 4.5 },
  { status: 'in_progress', label: '进行中', color: '#f59e0b', radius: 5.2 },
  { status: 'done', label: '已测', color: '#64748b', radius: 3.8 },
  { status: 'hit', label: '命中', color: '#f43f5e', radius: 6.8 },
  { status: 'invalid', label: '无效', color: '#475569', radius: 3.2 },
];
const SURFACE_STATUS_MAP = Object.fromEntries(SURFACE_STATUS_LIST.map(item => [item.status, item]));
const SURFACE_REL_COLORS = {
  contains: '#64748b',
  reaches: '#38bdf8',
  routes: '#34d399',
  resolves: '#c084fc',
  auth_to: '#fb923c',
  calls: '#a78bfa',
  reads_from: '#34d399',
  writes_to: '#f472b6',
  links: '#94a3b8',
};
const SURFACE_PARTICLE_RELS = new Set(['reaches', 'routes', 'auth_to']);
const SURFACE_HOST_PREFIXES = new Set(['ip', 'host', 'subdomain', 'root_domain']);

const fgsMotion = () => typeof matchMedia === 'function' ? !matchMedia('(prefers-reduced-motion: reduce)').matches : true;
const fgsEaseOutBack = k => 1 + 2.70158 * (k - 1) ** 3 + 1.70158 * (k - 1) ** 2;

function surfaceHandlePrefix(handle) {
  const s = String(handle || '');
  const idx = s.indexOf(':');
  return idx > 0 ? s.slice(0, idx).toLowerCase() : 'other';
}

function surfaceIpv4ToInt(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out = ((out << 8) | n) >>> 0;
  }
  return out;
}

function surfaceIntToIpv4(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function surfaceParseCidr(id) {
  const m = String(id || '').match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (!m) return null;
  const ip = surfaceIpv4ToInt(m[1]);
  const prefix = Number(m[2]);
  if (ip === null || !(prefix >= 0 && prefix <= 32)) return null;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { base: (ip & mask) >>> 0, mask };
}

function surfaceCanonicalHost(host) {
  const trimmed = String(host || '').trim().toLowerCase().replace(/\.+$/, '');
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
}

function surfaceIpv6ToBigInt(raw) {
  const addr = surfaceCanonicalHost(raw);
  if (!addr || !addr.includes(':')) return null;
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side, allowIpv4Tail) => {
    if (!side) return [];
    const tokens = side.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (allowIpv4Tail && i === tokens.length - 1 && tok.includes('.')) {
        const v4 = surfaceIpv4ToInt(tok);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };
  let groups;
  if (halves.length === 2) {
    const left = parseSide(halves[0], false);
    const right = parseSide(halves[1], true);
    if (!left || !right || left.length + right.length >= 8) return null;
    groups = [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
  } else {
    const parsed = parseSide(halves[0], true);
    if (!parsed || parsed.length !== 8) return null;
    groups = parsed;
  }
  let out = 0n;
  for (const group of groups) out = (out << 16n) | BigInt(group);
  return out;
}

function surfaceParseIpv6Cidr(id) {
  const m = String(id || '').match(/^(.+)\/(\d{1,3})$/);
  if (!m || surfaceIpv4ToInt(m[1]) !== null) return null;
  const ip = surfaceIpv6ToBigInt(m[1]);
  const prefix = Number(m[2]);
  if (ip === null || !(prefix >= 0 && prefix <= 128)) return null;
  const all = (1n << 128n) - 1n;
  const mask = prefix === 0 ? 0n : (all << BigInt(128 - prefix)) & all;
  return { base: ip & mask, mask };
}

function surfaceHostPortOf(handle) {
  const s = String(handle || '');
  const idx = s.indexOf(':');
  if (idx <= 0) return null;
  const prefix = s.slice(0, idx).toLowerCase();
  const rest = s.slice(idx + 1);
  if (SURFACE_HOST_PREFIXES.has(prefix)) return { host: surfaceCanonicalHost(rest) };
  if (prefix === 'service') {
    if (rest.startsWith('[')) {
      const end = rest.indexOf(']');
      if (end < 0) return null;
      const pm = rest.slice(end + 1).match(/^:(\d+)/);
      return { host: surfaceCanonicalHost(rest.slice(0, end + 1)), port: pm?.[1] };
    }
    const m = rest.match(/^([^:()\s]+)(?::(\d+))?/);
    return m ? { host: surfaceCanonicalHost(m[1]), port: m[2] } : null;
  }
  if (prefix === 'endpoint') {
    try {
      const url = new URL(rest.replace(/^[A-Z]+\s+/, ''));
      if (!url.hostname) return null;
      const port = url.port || (url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : undefined);
      return { host: surfaceCanonicalHost(url.hostname), port };
    } catch {
      return null;
    }
  }
  return null;
}

function surfaceHostOf(handle) {
  return surfaceHostPortOf(handle)?.host || null;
}

/**
 * Enriches cloned 3D graph `{ nodes, links }` with inferred intranet topology structure:
 * - inferred `cidr -> ip`, `ip -> service`, `service -> endpoint` links when no explicit link exists
 * - virtual segment hubs for every inferred or explicit segment, including a single host
 * - BFS hop-layer assignment (`hopLayer`) from `reaches`/`routes` so multi-layer networks spread left-to-right
 * Never mutates the caller's `overviewData()` or `fgs.surface`.
 */
function build3dTopologyData(baseData) {
  const nodes = baseData.nodes.map(n => ({ ...n }));
  const links = baseData.links.map(l => ({ ...l }));
  const nodeById = new Map(nodes.map(n => [n.id, n]));
  const pairHasLink = new Set(links.flatMap(l => [`${l.src}\u0000${l.dst}`, `${l.dst}\u0000${l.src}`]));

  const ipv4Cidrs = [];
  const ipv6Cidrs = [];
  const explicitCidrBySeg = new Map();
  for (const n of nodes) {
    if (n.prefix !== 'cidr') continue;
    const segId = n.handle.slice(n.handle.indexOf(':') + 1);
    explicitCidrBySeg.set(segId, n.handle);
    const parsed4 = surfaceParseCidr(segId);
    if (parsed4) ipv4Cidrs.push({ id: segId, handle: n.handle, ...parsed4 });
    else {
      const parsed6 = surfaceParseIpv6Cidr(segId);
      if (parsed6) ipv6Cidrs.push({ id: segId, handle: n.handle, ...parsed6 });
    }
  }

  const canon = new Map();
  for (const l of links) {
    if (l.rel !== 'resolves') continue;
    const a = surfaceHostOf(l.src), b = surfaceHostOf(l.dst);
    if (a && b && surfaceIpv4ToInt(a) !== null && surfaceIpv4ToInt(b) === null) canon.set(surfaceCanonicalHost(b), surfaceCanonicalHost(a));
    else if (a && b && surfaceIpv4ToInt(b) !== null && surfaceIpv4ToInt(a) === null) canon.set(surfaceCanonicalHost(a), surfaceCanonicalHost(b));
  }
  const hostKey = h => {
    const key = surfaceCanonicalHost(h);
    return canon.get(key) || key;
  };

  const explicitHostSeg = new Map();
  for (const l of links) {
    if (l.rel !== 'contains' || surfaceHandlePrefix(l.src) !== 'cidr') continue;
    const host = surfaceHostOf(l.dst);
    if (!host) continue;
    const key = hostKey(host);
    if (!explicitHostSeg.has(key)) explicitHostSeg.set(key, l.src.slice(l.src.indexOf(':') + 1));
  }

  const segmentOf = host => {
    const key = hostKey(host);
    if (explicitHostSeg.has(key)) return explicitHostSeg.get(key);
    const n = surfaceIpv4ToInt(key);
    if (n !== null) {
      let best = null;
      for (const c of ipv4Cidrs) {
        if (((n & c.mask) >>> 0) === c.base && (!best || c.mask > best.mask)) best = c;
      }
      return best ? best.id : `${surfaceIntToIpv4((n & 0xffffff00) >>> 0)}/24`;
    }
    const n6 = surfaceIpv6ToBigInt(key);
    if (n6 !== null) {
      let best = null;
      for (const c of ipv6Cidrs) {
        if ((n6 & c.mask) === c.base && (!best || c.mask > best.mask)) best = c;
      }
      if (best) return best.id;
    }
    return null;
  };

  const primaryHostAnchor = new Map();
  const serviceByHostPort = new Map();
  const hostsBySeg = new Map();

  for (const n of nodes) {
    if (n.prefix === 'cidr') {
      n.segment = n.handle.slice(n.handle.indexOf(':') + 1);
      n.clusterKey = `seg:${n.segment}`;
      continue;
    }
    const hp = surfaceHostPortOf(n.handle);
    if (!hp) continue;
    const key = hostKey(hp.host);
    const seg = segmentOf(key);
    if (seg) {
      n.segment = seg;
      n.clusterKey = `seg:${seg}`;
    }
    if (SURFACE_HOST_PREFIXES.has(n.prefix)) {
      if (!primaryHostAnchor.has(key) || n.prefix === 'ip') primaryHostAnchor.set(key, n.handle);
      if (seg) {
        const list = hostsBySeg.get(seg) || [];
        list.push(n.handle);
        hostsBySeg.set(seg, list);
      }
    } else if (n.prefix === 'service' && hp.port) {
      serviceByHostPort.set(`${key}\u0000${hp.port}`, n.handle);
    }
  }

  const addInferredLink = (src, dst) => {
    if (!src || !dst || src === dst || pairHasLink.has(`${src}\u0000${dst}`)) return;
    pairHasLink.add(`${src}\u0000${dst}`);
    pairHasLink.add(`${dst}\u0000${src}`);
    links.push({
      id: `${src}\u0000${dst}\u0000inferred`,
      source: src,
      target: dst,
      src,
      dst,
      rel: 'contains',
      inferred: true,
    });
    const sn = nodeById.get(src), dn = nodeById.get(dst);
    if (sn) sn.degree = (sn.degree || 0) + 1;
    if (dn) dn.degree = (dn.degree || 0) + 1;
  };

  // Virtual segment hub for every grouped segment, including a single host, unless an explicit cidr: node already exists.
  for (const [seg, hostHandles] of hostsBySeg) {
    let hub = explicitCidrBySeg.get(seg);
    if (!hub && hostHandles.length >= 1) {
      hub = `__seg__:${seg}`;
      const vnode = {
        id: hub,
        handle: seg,
        status: 'discovered',
        prefix: 'cidr',
        note: `${hostHandles.length} 台主机（自动归段）`,
        segment: seg,
        clusterKey: `seg:${seg}`,
        degree: 0,
        color: '#38bdf8',
        radius: 5.0,
        virtual: true,
      };
      nodes.push(vnode);
      nodeById.set(hub, vnode);
    }
    if (hub) {
      for (const h of hostHandles) addInferredLink(hub, h);
    }
  }

  // Infer ip -> service and service -> endpoint links when the model skipped `contains`.
  for (const n of nodes) {
    if (n.virtual) continue;
    const hp = surfaceHostPortOf(n.handle);
    if (!hp) continue;
    const key = hostKey(hp.host);
    if (n.prefix === 'service') {
      const hostHandle = primaryHostAnchor.get(key);
      if (hostHandle) addInferredLink(hostHandle, n.handle);
      else if (n.segment && explicitCidrBySeg.has(n.segment)) addInferredLink(explicitCidrBySeg.get(n.segment), n.handle);
    } else if (n.prefix === 'endpoint') {
      const svcHandle = hp.port ? serviceByHostPort.get(`${key}\u0000${hp.port}`) : null;
      const parent = svcHandle || primaryHostAnchor.get(key);
      if (parent) addInferredLink(parent, n.handle);
    }
  }

  // Compute BFS hop layers across segments from `reaches` / `routes`.
  const segInbound = new Map();
  const segOutbound = new Map();
  const segOfNode = h => {
    const n = nodeById.get(h);
    if (n?.segment) return n.segment;
    if (surfaceHandlePrefix(h) === 'cidr') return h.slice(h.indexOf(':') + 1);
    const host = surfaceHostOf(h);
    return host ? segmentOf(host) : null;
  };
  for (const l of links) {
    if (l.rel !== 'reaches' && l.rel !== 'routes') continue;
    const from = segOfNode(l.src), to = segOfNode(l.dst);
    if (!from || !to || from === to) continue;
    const out = segOutbound.get(from) || new Set(); out.add(to); segOutbound.set(from, out);
    const inc = segInbound.get(to) || new Set(); inc.add(from); segInbound.set(to, inc);
  }
  const allSegs = [...new Set(nodes.map(n => n.segment).filter(Boolean))].sort();
  const segLayer = new Map();
  const roots = allSegs.filter(s => !(segInbound.get(s)?.size));
  const queue = roots.length ? [...roots] : (allSegs.length ? [allSegs[0]] : []);
  for (const r of queue) segLayer.set(r, 0);
  while (queue.length) {
    const cur = queue.shift();
    const next = (segLayer.get(cur) ?? 0) + 1;
    for (const nxt of segOutbound.get(cur) || []) {
      if (!segLayer.has(nxt)) { segLayer.set(nxt, next); queue.push(nxt); }
    }
  }
  for (const s of allSegs) if (!segLayer.has(s)) segLayer.set(s, 0);
  const maxLayer = allSegs.length ? Math.max(...allSegs.map(s => segLayer.get(s) ?? 0)) : 0;
  for (const n of nodes) {
    if (n.segment && segLayer.has(n.segment)) {
      n.hopLayer = segLayer.get(n.segment);
      n.maxHopLayer = maxLayer;
    }
  }
  return { nodes, links, segmentCount: allSegs.length };
}

/** Deterministic Fibonacci-sphere anchor for each cluster key so edgeless nodes form non-overlapping star clusters. */
function surfacePrefixAnchor(prefix, sortedPrefixes, radius = 95) {
  const count = sortedPrefixes.length;
  if (count <= 1) return { x: 0, y: 0, z: 0 };
  const idx = Math.max(0, sortedPrefixes.indexOf(prefix));
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const y = 1 - (idx / (count - 1)) * 2;
  const r = Math.sqrt(Math.max(0, 1 - y * y));
  const theta = goldenAngle * idx;
  return {
    x: Math.cos(theta) * r * radius,
    y: y * radius * 0.72,
    z: Math.sin(theta) * r * radius,
  };
}

/** Custom 3D force: pulls isolated (degree === 0) nodes toward their segment/prefix cluster anchor, and gently layers multi-hop segments along X. */
function createPrefixClusterForce(strength = 0.08, radius = 95) {
  let nodes = [];
  let anchors = new Map();
  const keyOf = node => node.clusterKey || node.prefix || 'other';
  function force(alpha) {
    const k = strength * alpha;
    for (const node of nodes) {
      if (Number.isFinite(node.hopLayer) && node.maxHopLayer > 0) {
        const targetX = (node.hopLayer - node.maxHopLayer / 2) * 115;
        node.vx = (node.vx || 0) + (targetX - (node.x || 0)) * (0.045 * alpha);
      }
      if (node.degree > 0) continue;
      const anchor = anchors.get(keyOf(node));
      if (!anchor) continue;
      node.vx = (node.vx || 0) + (anchor.x - (node.x || 0)) * k;
      node.vy = (node.vy || 0) + (anchor.y - (node.y || 0)) * k;
      node.vz = (node.vz || 0) + (anchor.z - (node.z || 0)) * k;
    }
  }
  force.initialize = (nextNodes) => {
    nodes = nextNodes || [];
    const keys = [...new Set(nodes.map(keyOf))].sort();
    anchors = new Map(keys.map(p => [p, surfacePrefixAnchor(p, keys, radius)]));
  };
  return force;
}

// Selection ring texture is drawn once and shared by every node.
function fgsTexture(name, draw, size = 128) {
  if (fgsOverview.textures[name]) return fgsOverview.textures[name];
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  draw(canvas.getContext('2d'), size);
  return fgsOverview.textures[name] = new THREE.CanvasTexture(canvas);
}
const fgsRingTexture = () => fgsTexture('ring', (ctx, s) => {
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(s / 2, s / 2, s / 2 - 6, 0, Math.PI * 2);
  ctx.stroke();
});

function fgsLabelSprite(text, muted = false) {
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
  const font = '600 24px system-ui, -apple-system, "PingFang SC", sans-serif';
  ctx.font = font;
  canvas.width = Math.ceil(ctx.measureText(text).width) + 24;
  canvas.height = 40;
  ctx.font = font;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = muted ? 'rgba(203,213,225,.72)' : 'rgba(255,255,255,.94)';
  ctx.fillText(text, 12, 21);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: new THREE.CanvasTexture(canvas),
    transparent: true,
    depthWrite: false,
    depthTest: false,
  }));
  sprite.scale.set(canvas.width / canvas.height * 4.0, 4.0, 1);
  sprite.renderOrder = 10;
  return sprite;
}

function surfaceShortHandle(handle, max = 38) {
  const s = String(handle || '');
  if (s.length <= max) return s;
  const colon = s.indexOf(':');
  if (colon > 0 && colon < max - 8) {
    const prefix = s.slice(0, colon + 1);
    const keepTail = max - prefix.length - 1;
    return prefix + '…' + s.slice(s.length - keepTail);
  }
  return s.slice(0, max - 1) + '…';
}

function fgsNodeGeometry(prefix, radius, geometries) {
  const shape = prefix === 'cidr' ? 'cidr' : prefix === 'pivot' ? 'pivot' : prefix === 'service' ? 'service' : 'sphere';
  const key = `${shape}:${radius}`;
  if (geometries.has(key)) return geometries.get(key);
  let geom;
  if (shape === 'cidr') geom = new THREE.OctahedronGeometry(radius * 1.35, 0);
  else if (shape === 'pivot') geom = new THREE.OctahedronGeometry(radius * 1.15, 0);
  else if (shape === 'service') geom = new THREE.BoxGeometry(radius * 1.55, radius * 1.55, radius * 1.55);
  else geom = new THREE.SphereGeometry(radius, 36, 24);
  geometries.set(key, geom);
  return geom;
}

function fgsNodeObject(node, geometries) {
  const meta = SURFACE_STATUS_MAP[node.status] || SURFACE_STATUS_LIST[0];
  const radius = node.radius ?? meta.radius;
  const color = new THREE.Color(node.color || meta.color);
  const group = new THREE.Group();
  const isMuted = node.status === 'done' || node.status === 'invalid';
  const isHit = node.status === 'hit';
  const core = new THREE.Mesh(
    fgsNodeGeometry(node.prefix, radius, geometries),
    node.virtual
      ? new THREE.MeshBasicMaterial({ color, wireframe: true, transparent: true, opacity: .62 })
      : new THREE.MeshPhysicalMaterial({
        color,
        roughness: isMuted ? .65 : .36,
        metalness: .04,
        clearcoat: isMuted ? .2 : .6,
        clearcoatRoughness: .26,
        sheen: isMuted ? .3 : 1,
        sheenColor: color,
        sheenRoughness: .35,
        emissive: color,
        emissiveIntensity: isHit ? .42 : isMuted ? .08 : .22,
      }),
  );
  const ring = new THREE.Sprite(new THREE.SpriteMaterial({ map: fgsRingTexture(), transparent: true, opacity: .95, depthWrite: false }));
  ring.scale.setScalar(radius * 3.3);
  ring.visible = false;
  group.add(core, ring);

  const label = fgsLabelSprite(surfaceShortHandle(node.handle || node.id), isMuted || node.virtual);
  label.position.set(0, -(radius + 4.8), 0);
  group.add(label);

  if (!fgsOverview.born.has(node.id)) fgsOverview.born.set(node.id, performance.now());
  const born = fgsOverview.born.get(node.id), motion = fgsMotion(), phase = Math.random() * 6.28;
  const baseEmissive = isHit ? .42 : isMuted ? .08 : .22;
  const parts = group.userData = {
    ring,
    radius,
    selected: false,
    scale: 1,
    targetScale: 1,
    live: !node.virtual && node.status === 'in_progress',
    hit: !node.virtual && isHit,
  };
  core.onBeforeRender = () => {
    const now = performance.now(), grow = motion ? Math.min(1, (now - born) / 650) : 1;
    parts.scale += (parts.targetScale - parts.scale) * (motion ? .16 : 1);
    group.scale.setScalar(Math.max(.001, parts.scale * (grow < 1 ? fgsEaseOutBack(grow) : 1)));
    const wave = motion ? Math.sin(now / 280) : 0;
    if (parts.selected) {
      ring.material.opacity = .8 + .2 * wave;
      ring.scale.setScalar(radius * 3.3 * (1 + .05 * wave));
    }
    if (node.virtual) return;
    if (parts.live && motion) {
      core.material.emissiveIntensity = .32 + .26 * Math.sin(now / 380 + phase);
    } else if (parts.hit && motion) {
      core.material.emissiveIntensity = .42 + .14 * Math.sin(now / 520 + phase);
    } else {
      core.material.emissiveIntensity = baseEmissive;
    }
  };
  return group;
}

window.redxSurfaceHelpers = {
  surfacePrefixAnchor,
  createPrefixClusterForce,
  surfaceShortHandle,
  build3dTopologyData,
  SURFACE_STATUS_LIST,
  SURFACE_REL_COLORS,
};

window.redxOverview = {
  overviewQuery: '',
  overviewFrozen: false,
  overviewAutoRotate: true,
  overviewMessage: '',
  surfaceStatusFilter: 'all',
  surfaceFocus: null,
  surfaceStatuses: SURFACE_STATUS_LIST,
  surfaceStatusLabel(status) {
    return SURFACE_STATUS_MAP[status]?.label || status;
  },
  surfaceStatusColor(status) {
    return SURFACE_STATUS_MAP[status]?.color || '#5b9bd5';
  },
  surfaceStatusCounts() {
    const nodes = this.fgs?.surface?.nodes || [];
    const counts = { all: nodes.length, discovered: 0, in_progress: 0, done: 0, hit: 0, invalid: 0 };
    for (const node of nodes) if (node.status in counts) counts[node.status]++;
    return counts;
  },
  setSurfaceStatusFilter(status) {
    this.surfaceStatusFilter = (status === 'all' || this.surfaceStatusFilter === status) ? 'all' : status;
    if (this.surfaceFocus && this.surfaceStatusFilter !== 'all' && this.surfaceFocus.status !== this.surfaceStatusFilter) {
      this.surfaceFocus = null;
    }
    this.renderOverview();
  },
  surfaceFocusOf(handle) {
    const surface = this.fgs?.surface;
    const node = surface?.nodes?.find(n => n.handle === handle);
    if (!node) return null;
    const edges = surface.edges || [];
    const meta = SURFACE_STATUS_MAP[node.status] || SURFACE_STATUS_LIST[0];
    return {
      handle: node.handle,
      prefix: node.prefix || 'other',
      status: node.status,
      statusLabel: meta.label,
      color: meta.color,
      note: node.note || '',
      incoming: edges.filter(e => e.dst === handle).map(e => ({ src: e.src, rel: e.rel })),
      outgoing: edges.filter(e => e.src === handle).map(e => ({ dst: e.dst, rel: e.rel })),
      updatedAt: node.updatedAt,
    };
  },
  clearSurfaceFocus() {
    this.surfaceFocus = null;
    this.highlightOverviewSelection();
  },
  overviewData() {
    const surface = this.fgs?.surface || { nodes: [], edges: [] };
    const rawNodes = surface.nodes || [];
    const rawEdges = surface.edges || [];
    const filter = this.surfaceStatusFilter || 'all';
    const degree = new Map();
    for (const edge of rawEdges) {
      degree.set(edge.src, (degree.get(edge.src) || 0) + 1);
      degree.set(edge.dst, (degree.get(edge.dst) || 0) + 1);
    }
    const visibleNodes = filter === 'all' ? rawNodes : rawNodes.filter(n => n.status === filter);
    const visibleSet = new Set(visibleNodes.map(n => n.handle));
    return {
      nodes: visibleNodes.map(node => {
        const meta = SURFACE_STATUS_MAP[node.status] || SURFACE_STATUS_LIST[0];
        const prefix = node.prefix || surfaceHandlePrefix(node.handle);
        const host = surfaceHostOf(node.handle);
        const v4 = host ? surfaceIpv4ToInt(host) : null;
        const clusterKey = prefix === 'cidr'
          ? `seg:${node.handle.slice(node.handle.indexOf(':') + 1)}`
          : v4 !== null ? `seg:${surfaceIntToIpv4((v4 & 0xffffff00) >>> 0)}/24` : prefix;
        return {
          id: node.handle,
          handle: node.handle,
          status: node.status,
          prefix,
          note: node.note || '',
          clusterKey,
          updatedAt: node.updatedAt,
          degree: degree.get(node.handle) || 0,
          color: meta.color,
          radius: meta.radius,
        };
      }),
      links: rawEdges
        .filter(edge => visibleSet.has(edge.src) && visibleSet.has(edge.dst))
        .map(edge => ({
          id: `${edge.src}\u0000${edge.dst}\u0000${edge.rel}`,
          source: edge.src,
          target: edge.dst,
          src: edge.src,
          dst: edge.dst,
          rel: edge.rel,
        })),
    };
  },
  overviewSearchResults() {
    const query = this.overviewQuery.trim().toLowerCase();
    if (!query) return [];
    const nodes = this.fgs?.surface?.nodes || [];
    return nodes
      .filter(node => `${node.handle} ${node.note || ''} ${node.prefix || ''} ${node.status || ''}`.toLowerCase().includes(query))
      .slice(0, 8);
  },
  overviewLabel(text) {
    const label = document.createElement('div');
    label.className = 'fgs-overview-tooltip';
    label.textContent = text;
    return label;
  },
  async openOverview() {
    this.overviewMessage = '正在加载 3D 攻击面…';
    try {
      await loadFgsVendor('three.min.js?v=0.187.0');
      await loadFgsVendor('3d-force-graph.min.js?v=1.80.3');
    } catch (error) {
      this.overviewMessage = error.message;
      return;
    }
    this.overviewMessage = '';
    this.$nextTick(() => this.renderOverview());
  },
  renderOverview() {
    if (this.overviewMessage || this.appPage !== 'workspace' || this.view !== 'graph' || this.fgsMode !== 'surface' || !this.fgs) return;
    const container = document.getElementById('fgsOverview');
    if (!container?.clientWidth || !container.clientHeight) return;
    if (!fgsOverview.graph) {
      const graph = new ForceGraph3D(container, { controlType: 'orbit' });
      fgsOverview.graph = graph;
      fgsOverview.container = container;
      fgsOverview.fitPending = true;
      graph.backgroundColor('rgba(0,0,0,0)')
        .showNavInfo(false)
        .nodeLabel(node => this.overviewLabel(
          node.virtual
            ? `${node.handle}\n${node.note}`
            : `${node.handle}\n${this.surfaceStatusLabel(node.status)} · ${node.prefix}${node.note ? `\n${node.note}` : ''}`,
        ))
        .linkColor(link => link.inferred ? '#475569' : (SURFACE_REL_COLORS[link.rel] || '#7c8ba1'))
        .linkOpacity(link => link.inferred ? 0.24 : link.rel === 'contains' ? 0.38 : 0.82)
        .linkWidth(link => link.inferred ? 0.3 : link.rel === 'contains' ? 0.45 : SURFACE_PARTICLE_RELS.has(link.rel) ? 1.15 : 0.7)
        .linkCurvature(link => link.inferred || link.rel === 'contains' ? 0.04 : 0.14)
        .linkDirectionalArrowLength(link => link.inferred ? 0 : 3.2)
        .linkDirectionalArrowRelPos(0.88)
        .linkDirectionalParticles(link => !link.inferred && SURFACE_PARTICLE_RELS.has(link.rel) ? 3 : 0)
        .linkDirectionalParticleWidth(1.5)
        .linkDirectionalParticleSpeed(0.006)
        .linkLabel(link => link.inferred ? null : this.overviewLabel(`${link.rel}\n${link.src} → ${link.dst}`))
        .d3Force('prefixCluster', createPrefixClusterForce())
        .d3Force('charge').strength(-75);
      graph.d3Force('link').distance(link => link.inferred || link.rel === 'contains' ? 28 : 48);
      graph.cooldownTicks(this.overviewFrozen ? 0 : 120)
        .onNodeClick(node => { if (!node.virtual) this.focusOverviewNode(node.handle || node.id); })
        .onBackgroundClick(() => this.clearSurfaceFocus())
        .onNodeHover(node => { container.style.cursor = node && !node.virtual ? 'pointer' : ''; })
        .onEngineStop(() => {
          if (fgsOverview.fitPending) { fgsOverview.fitPending = false; graph.zoomToFit(450, 64); }
        });
      const controls = graph.controls();
      controls.autoRotate = !this.overviewFrozen && this.overviewAutoRotate && fgsMotion();
      controls.autoRotateSpeed = 0.45;
      controls.addEventListener('start', () => {
        fgsOverview.fitPending = false;
        this.overviewAutoRotate = false;
        controls.autoRotate = false;
      });
      fgsOverview.observer = new ResizeObserver(() => {
        if (!container.clientWidth || !container.clientHeight) return;
        graph.width(container.clientWidth).height(container.clientHeight);
        if (fgsOverview.fitPending && graph.graphData().nodes.some(node => Number.isFinite(node.x))) graph.zoomToFit(0, 64);
      });
      fgsOverview.observer.observe(container);
    }
    const graph = fgsOverview.graph, data = build3dTopologyData(this.overviewData());
    const signature = JSON.stringify([
      data.nodes.map(node => [node.id, node.status, node.prefix, node.note, node.degree, node.hopLayer ?? -1]),
      data.links.map(link => [link.src, link.dst, link.rel, !!link.inferred]),
    ]);
    if (signature !== fgsOverview.signature) {
      const previous = new Map(graph.graphData().nodes.map(node => [node.id, node]));
      data.nodes = data.nodes.map(node => previous.has(node.id) ? Object.assign(previous.get(node.id), node) : node);
      const geometries = new Map();
      graph.nodeThreeObject(node => fgsNodeObject(node, geometries)).graphData(data);
      fgsOverview.signature = signature;
      fgsOverview.selection = null;
      if (this.surfaceFocus) {
        this.surfaceFocus = this.surfaceFocusOf(this.surfaceFocus.handle);
      }
    }
    graph.width(container.clientWidth).height(container.clientHeight).resumeAnimation();
    this.highlightOverviewSelection();
  },
  highlightOverviewSelection() {
    const graph = fgsOverview.graph;
    if (!graph) return;
    const selectedHandle = this.surfaceFocus?.handle || null;
    if (selectedHandle === fgsOverview.selection) return;
    fgsOverview.selection = selectedHandle;
    for (const node of graph.graphData().nodes) {
      const parts = node.__threeObj?.userData;
      if (!parts) continue;
      const selected = node.id === selectedHandle;
      parts.selected = selected;
      parts.ring.visible = selected;
      parts.targetScale = selected ? 1.24 : 1;
    }
    const touches = link => !!selectedHandle && (link.src === selectedHandle || link.dst === selectedHandle);
    graph
      .linkWidth(link => touches(link) ? 1.5 : link.inferred ? 0.3 : link.rel === 'contains' ? 0.45 : SURFACE_PARTICLE_RELS.has(link.rel) ? 1.15 : 0.7)
      .linkDirectionalParticles(link => touches(link) && !link.inferred ? 3 : !link.inferred && SURFACE_PARTICLE_RELS.has(link.rel) ? 3 : 0);
  },
  focusOverviewNode(handle) {
    const focus = this.surfaceFocusOf(handle);
    if (!focus) return;
    // If the searched node was hidden by a status filter, switch back to 'all' so it is visible.
    if (this.surfaceStatusFilter !== 'all' && focus.status !== this.surfaceStatusFilter) {
      this.surfaceStatusFilter = 'all';
      this.renderOverview();
    }
    if (typeof this.clearSelection === 'function') this.clearSelection();
    this.surfaceFocus = focus;
    this.sideTab = 'detail';
    this.fgsPanelOpen = true;
    this.highlightOverviewSelection();
    const graph = fgsOverview.graph, node = graph?.graphData().nodes.find(n => n.id === handle);
    if (node && [node.x, node.y, node.z].every(Number.isFinite)) {
      const distance = 120, ratio = 1 + distance / Math.hypot(node.x, node.y, node.z || 1);
      graph.cameraPosition({ x: node.x * ratio, y: node.y * ratio, z: node.z * ratio }, { x: node.x, y: node.y, z: node.z }, 550);
    }
  },
  fitOverview() { fgsOverview.graph?.zoomToFit(450, 64); },
  freezeOverview() {
    this.overviewFrozen = !this.overviewFrozen;
    const graph = fgsOverview.graph;
    if (!graph) return;
    graph.controls().autoRotate = !this.overviewFrozen && this.overviewAutoRotate && fgsMotion();
    graph.cooldownTicks(this.overviewFrozen ? 0 : 120).d3ReheatSimulation();
  },
  toggleOverviewRotate() {
    this.overviewAutoRotate = !this.overviewAutoRotate;
    const graph = fgsOverview.graph;
    if (!graph) return;
    graph.controls().autoRotate = !this.overviewFrozen && this.overviewAutoRotate && fgsMotion();
  },
  pauseOverview() { fgsOverview.graph?.pauseAnimation(); },
  destroyOverview() {
    fgsOverview.observer?.disconnect();
    fgsOverview.graph?._destructor();
    fgsOverview.container?.replaceChildren();
    Object.assign(fgsOverview, { graph: null, container: null, observer: null, signature: '', selection: null, fitPending: false, born: new Map() });
    this.overviewQuery = '';
    this.overviewFrozen = false;
    this.overviewAutoRotate = true;
    this.surfaceStatusFilter = 'all';
    this.surfaceFocus = null;
  },
};
