/* The canvas consumes the server's FGS projection. Active Steps render as yellow circle nodes with dashed edges; once they complete into facts, only the recorded edges remain. */
window.redxFgsView = {
  fgsFocusGoal: '',
  fgsPanelOpen: false,
  fgsEdgeSelection: null,
  fgsStepFilter: '',
  fgsRuns: [],
  fgsRunId: '',
  fgsRunEvents: [],
  fgsRunHasMore: false,
  fgsNodeDetail: null,
  fgsDocumentLoaded: false,
  fgsArtifactPreview: null,
  fgsShownFacts: [],
  fgsShownGraph: '',
  clearMissingFgsSelection() {
    if (this.fgsShownGraph !== this.fgs?.graph?.id) {
      this.fgsShownGraph = this.fgs?.graph?.id; this.fgsShownFacts = []; this.fgsNodeDetail = null; this.fgsArtifactPreview = null; this.fgsDocumentLoaded = false;
    }
    const selected = this.fgsSelection;
    if (selected && !(selected.type === 'step' ? this.fgsReferenceSteps() : this.fgs?.[selected.type === 'fact' || selected.type === 'scope' ? 'facts' : selected.type === 'finding' ? 'findings' : 'goals'])?.some(n => n.id === selected.id)) {
      this.fgsSelection = null; this.fgsRuns = []; this.fgsRunId = ''; this.fgsRunEvents = []; this.fgsRunHasMore = false;
    }
    if (this.fgsEdgeSelection && !this.fgs?.edges?.some(e => e.id === this.fgsEdgeSelection.id)) this.fgsEdgeSelection = null;
  },
  async openIntentLog(stepId) {
    try {
      this.fgsRuns = await this.api('GET', `/v2/projects/${this.selectedProjectId}/steps/${stepId}/runs`);
      this.fgsRunId = this.fgsRuns.at(-1)?.id || '';
      await this.loadFgsRunLog();
    } catch (e) { this.showToast(e.message, 'error'); }
  },
  async loadFgsRunLog(older = false) {
    if (!this.fgsRunId) { this.fgsRunEvents = []; return; }
    const id = this.fgsRunId;
    try {
      const page = await this.api('GET', `/v2/projects/${this.selectedProjectId}/runs/${id}/events?limit=100${older && this.fgsRunEvents.length ? '&before=' + this.fgsRunEvents[0].id : ''}`);
      if (id !== this.fgsRunId) return;
      this.fgsRunEvents = older ? [...page, ...this.fgsRunEvents] : page;
      this.fgsRunHasMore = page.length === 100;
    } catch (e) { this.showToast(e.message, 'error'); }
  },
  fgsRelationLabel(relation) {
    return { scope: '范围约定', derived: '执行产出', supports: '事实支撑', pursues: '执行归属', evidence: '验收依据', subgoal: '子目标归属', executes: '执行中' }[relation] || relation;
  },
  fgsBuildElements() {
    const selected = this.fgsFocusIds();
    const nodes = this.fgs.nodes.filter(n => (!n.folded || this.fgsShownFacts.includes(n.id)) && (!selected || selected.has(n.id))).map(n => {
      const chars = Array.from(n.label.replace(/\s+/g, ' ').trim());
      const short = chars.slice(0, 44).join('') + (chars.length > 44 ? '…' : '');
      // Drop the id when it only repeats the type (root scope/goal UUIDs); keep real handles (f044, finding_001, g1).
      const handle = this.factDisplayId(n.id);
      const head = handle === n.nodeType ? n.nodeType.toUpperCase() : `${n.nodeType.toUpperCase()} · ${handle}`;
      const meta = [n.factCount !== undefined ? `${n.factCount} Facts` : '', n.status ? n.status + (n.worker ? ` · ${n.worker}` : '') + (n.activeSteps ? ` · ${n.activeSteps} Steps` : '') : ''].filter(Boolean);
      const label = [head, short, ...meta].join('\n');
      // ~23 mono columns fit text-max-width; CJK takes two. Size the box to the wrapped line count so text never spills.
      const lines = [head, short, ...meta].reduce((sum, line) => sum + (Math.ceil(Array.from(line).reduce((w, c) => w + (c.charCodeAt(0) > 0x2e80 ? 2 : 1), 0) / 23) || 1), 0);
      return { data: { ...n, label, fgs: true, width: 188, height: 30 + 16 * lines } };
    });
    const ids = new Set(nodes.map(n => n.data.id));
    const edges = this.fgs.edges.filter(e => ids.has(e.source) && ids.has(e.target)).map(e => ({ data: { ...e, fgs: true, label: this.fgsRelationLabel(e.relation) } }));
    return { nodes, edges };
  },
  fgsFocusIds() {
    if (!this.fgsFocusGoal || !this.fgs?.nodes) return null;
    const ids = new Set([this.fgsFocusGoal]);
    // Follow evidence upstream, then preserve the selected goal's path to the root.
    let changed = true;
    while (changed) {
      changed = false;
      for (const edge of this.fgs.edges) if (ids.has(edge.target) && !ids.has(edge.source)) { ids.add(edge.source); changed = true; }
    }
    let goal = this.fgs.goals.find(g => g.id === this.fgsFocusGoal);
    const visited = new Set();
    while (goal?.parentId && !visited.has(goal.id)) { visited.add(goal.id); ids.add(goal.parentId); goal = this.fgs.goals.find(g => g.id === goal.parentId); }
    return ids;
  },
  focusFgsGoal(id) {
    this.fgsFocusGoal = id || '';
    this.fgsStepFilter = id || '';
    this.updateGraph();
    this.fitGraph();
  },
  fgsStyles() {
    return [
      { selector: 'node[fgs]', style: { 'font-family': 'RedX Mono, Cascadia Mono, Consolas, monospace', 'font-weight': 'bold', 'text-outline-width': 1, 'text-outline-color': '#050a10', 'text-outline-opacity': 0.95 } },
      { selector: 'node[fgs]', style: { 'background-opacity': 0.98, 'text-overflow-wrap': 'anywhere', 'line-height': 1.25 } },
      { selector: 'node[fgs]', style: { shape: 'round-rectangle', label: 'data(label)', width: 'data(width)', height: 'data(height)', 'text-wrap': 'wrap', 'text-max-width': 172, 'font-size': 12, 'text-valign': 'center', 'text-halign': 'center', 'background-color': '#0c1a28', color: '#dbeeff', 'border-color': '#2c9ed0', 'border-width': 2 } },
      { selector: 'node[nodeType="scope"]', style: { 'background-color': '#0b241c', 'border-color': '#42df86', color: '#d9ffe8' } },
      { selector: 'node[fgs][nodeType="goal"], node[fgs][nodeType="subgoal"]', style: { 'background-color': '#321115', 'border-color': '#ff7a7d' } },
      { selector: 'node[fgs][nodeType="finding"]', style: { 'background-color': '#19122f', 'border-color': '#a783ff' } },
      { selector: 'node[fgs][nodeType="step"]', style: { shape: 'ellipse', 'background-color': '#2b1c08', 'border-color': '#ffb82e', color: '#ffe6ae', 'border-width': 2.5 } },
      { selector: 'node[fgs][nodeType="step"][status="parked"]', style: { 'background-color': '#111c27', 'border-color': '#7ba8cf', 'border-style': 'dotted', 'border-width': 1.5, color: '#bbd5ec' } },
      { selector: 'node[fgs][nodeType="step"][status="pending"], node[fgs][nodeType="step"][status="paused"], node[fgs][nodeType="step"][status="blocked"]', style: { 'background-color': '#101722', 'border-color': '#c9a23f', 'border-style': 'dashed', 'border-width': 1.5, color: '#ffe6ae' } },
      { selector: 'node[fgs][status="achieved"]', style: { 'border-color': '#42df86' } },
      { selector: 'node[fgs][status="cancelled"]', style: { opacity: 0.6, 'border-style': 'dashed' } },
      { selector: 'edge[fgs]', style: { width: 1.5, 'curve-style': 'bezier', 'target-arrow-shape': 'triangle', 'line-color': '#547d96', 'target-arrow-color': '#547d96', label: '', 'font-size': 10, color: '#dbeeff', 'text-background-color': '#070d14', 'text-background-opacity': 1, 'text-background-padding': 3 } },
      { selector: 'edge[relation="executes"]', style: { 'line-style': 'dashed', 'line-dash-pattern': [8, 4], 'line-color': '#ffb82e', 'target-arrow-color': '#ffb82e', width: 2 } },
      { selector: 'edge[relation="scope"], edge[relation="subgoal"], edge[relation="pursues"]', style: { 'line-style': 'dashed', 'line-color': '#80515b', 'target-arrow-color': '#80515b', opacity: 0.65 } },
      { selector: 'edge[relation="evidence"]', style: { width: 2.5, 'line-color': '#42df86', 'target-arrow-color': '#42df86' } },
      { selector: 'edge[relation="supports"]', style: { 'line-color': '#a783ff', 'target-arrow-color': '#a783ff' } },
      { selector: 'edge[fgs].focus, edge[fgs]:selected', style: { label: 'data(label)', width: 3, opacity: 1, 'z-index': 1000, 'overlay-color': '#ff585b', 'overlay-opacity': 0.2, 'overlay-padding': 5 } },
      { selector: 'node[fgs].focus, node[fgs]:selected', style: { 'border-width': 4, 'border-color': '#ffffff', 'border-opacity': 0.98, 'z-index': 1000 } },
    ];
  },
  updateFgsGraph() {
    const { nodes, edges } = this.fgsBuildElements(), elements = [...nodes, ...edges];
    const ids = new Set(elements.map(e => e.data.id));
    let structural = false;
    const zoom = this.cy.zoom(), pan = { ...this.cy.pan() };
    this.cy.batch(() => {
      this.cy.elements().forEach(e => { if (!ids.has(e.id())) { e.remove(); structural = true; } });
      for (const item of elements) {
        const existing = this.cy.getElementById(item.data.id);
        if (!existing.length) { this.cy.add(item); structural = true; }
        else existing.data(item.data);
      }
    });
    if (structural) { this.cy.layout(this.layoutOpts()).run(); this.cy.zoom(zoom); this.cy.pan(pan); }
    this.highlightFgsSelection();
  },
  highlightFgsSelection() {
    if (!this.cy || !this.fgs?.nodes) return;
    this.cy.elements().removeClass('focus faded highlight');
    if (this.fgsEdgeSelection) this.cy.getElementById(this.fgsEdgeSelection.id).addClass('focus');
    else if (this.fgsSelection?.type === 'step') {
      this.cy.edges().filter(e => (e.data('stepIds') || []).includes(this.fgsSelection.id)).addClass('focus');
    } else if (this.fgsSelection) {
      const node = this.cy.getElementById(this.fgsSelection.id);
      node.addClass('focus'); node.connectedEdges().addClass('focus');
    }
  },
  async selectNativeFgsNode(type, id) {
    const projectId = this.selectedProjectId, graphId = this.selectedGraphId;
    this.fgsRuns = []; this.fgsRunId = ''; this.fgsRunEvents = [];
    this.fgsSelection = { type: type === 'subgoal' ? 'goal' : type, id };
    this.fgsNodeDetail = null; this.fgsDocumentLoaded = false; this.fgsArtifactPreview = null;
    if (type === 'fact' && !this.fgsShownFacts.includes(id)) { this.fgsShownFacts.push(id); this.updateGraph(); }
    this.fgsEdgeSelection = null;
    this.fgsPanelOpen = true;
    this.sideTab = 'detail';
    this.highlightFgsSelection();
    if (type !== 'step' && this.cy?.getElementById(id).length) {
      this.cy.zoom(Math.max(this.cy.zoom(), 0.8));
      this.cy.center(this.cy.getElementById(id));
    }
    if (['fact', 'scope', 'finding'].includes(type)) {
      try {
        const record = await this.api('GET', `/v2/projects/${this.selectedProjectId}/nodes/${id}`);
        if (this.selectedProjectId === projectId && this.selectedGraphId === graphId && this.fgsSelection?.id === id) this.fgsNodeDetail = record;
      } catch (e) { this.showToast(e.message, 'error'); }
    }
  },
  async loadFgsDocument() {
    const id = this.fgsSelection?.id, projectId = this.selectedProjectId, graphId = this.selectedGraphId;
    if (!id) return;
    try {
      const record = await this.api('GET', `/v2/projects/${this.selectedProjectId}/nodes/${id}?detail=doc`);
      if (this.selectedProjectId === projectId && this.selectedGraphId === graphId && this.fgsSelection?.id === id) { this.fgsNodeDetail = record; this.fgsDocumentLoaded = true; }
    } catch (e) { this.showToast(e.message, 'error'); }
  },
  async openFgsArtifact(reference) {
    if (!reference?.artifactId) return;
    const projectId = this.selectedProjectId, graphId = this.selectedGraphId, id = this.fgsSelection?.id;
    try {
      const page = await this.api('GET', `/v2/projects/${this.selectedProjectId}/evidence/${reference.artifactId}`);
      if (this.selectedProjectId === projectId && this.selectedGraphId === graphId && this.fgsSelection?.id === id) this.fgsArtifactPreview = { ...page, title: reference.description, parts: [page] };
    } catch (e) { this.showToast(e.message, 'error'); }
  },
  async nextFgsArtifactPage() {
    const prior = this.fgsArtifactPreview;
    if (!prior || prior.nextOffset === null) return;
    try {
      const page = await this.api('GET', `/v2/projects/${this.selectedProjectId}/evidence/${prior.id}?offset=${prior.nextOffset}`);
      if (this.fgsArtifactPreview === prior) this.fgsArtifactPreview = { ...page, title: prior.title, parts: [...prior.parts, page] };
    } catch (e) { this.showToast(e.message, 'error'); }
  },
  async openFgsReport() {
    const id = this.fgsSelection?.id;
    await this.loadFgsDocument();
    if (this.fgsSelection?.id === id) await this.openFgsArtifact(this.fgsNodeDetail?.report);
  },
  async requestFgsReport() {
    try {
      await this.api('POST', `/v2/projects/${this.selectedProjectId}/findings/${this.fgsSelection.id}/report`, {});
      this.showToast('Reporter Mission 已登记；运行状态请查看关联 Step');
    } catch (e) { this.showToast(e.message, 'error'); }
  },
  fgsArtifactBytes() {
    const parts = (this.fgsArtifactPreview?.parts || []).map(p => p.encoding === 'base64' ? Uint8Array.from(atob(p.content), c => c.charCodeAt(0)) : new TextEncoder().encode(p.content));
    const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0; for (const part of parts) { bytes.set(part, offset); offset += part.length; }
    return bytes;
  },
  fgsArtifactText() { return new TextDecoder().decode(this.fgsArtifactBytes()); },
  downloadFgsArtifact() {
    const preview = this.fgsArtifactPreview;
    if (!preview || preview.nextOffset !== null) return;
    const url = URL.createObjectURL(new Blob([this.fgsArtifactBytes()])), link = document.createElement('a');
    link.href = url; link.download = (preview.title || preview.id).replace(/[/\\]/g, '_'); link.click(); URL.revokeObjectURL(url);
  },
  selectFgsEdge(edge) {
    this.fgsSelection = null;
    this.fgsEdgeSelection = { ...edge };
    this.sideTab = 'detail'; this.fgsPanelOpen = true;
    this.highlightFgsSelection();
  },
  fgsRelatedEdges() {
    const id = this.fgsSelection?.id;
    return id ? (this.fgs?.edges || []).filter(e => e.source === id || e.target === id) : this.fgsEdgeSelection ? [this.fgsEdgeSelection] : [];
  },
  fgsReferenceSteps() { return [...(this.fgs?.steps || []), ...(this.fgs?.graph?.planner?.legacyAssignments || [])]; },
  fgsRelatedSteps() {
    const id = this.fgsSelection?.id, edgeSteps = this.fgsRelatedEdges().flatMap(edge => edge.stepIds);
    return this.fgsReferenceSteps().filter(s => !s.deleted && (edgeSteps.includes(s.id) || s.goalId === id || s.sourceIds.includes(id) || s.factIds.includes(id)));
  },
  fgsVisibleSteps() { return (this.fgs?.steps || []).filter(s => !s.deleted && (!this.fgsStepFilter || s.goalId === this.fgsStepFilter)); },
  fgsOpenReference(id) { const n = this.fgs?.nodes.find(n => n.id === id); if (n) this.selectFgsNode(n.nodeType, id); else if (this.fgsReferenceSteps().some(s => s.id === id && !s.deleted)) this.selectFgsNode('step', id); },

  handoffEditing: false,
  handoffSaving: false,
  handoffDraft: { hops: [], footholds: [], notes: '' },
  handoffRevealed: {},
  quickCredOpen: false,
  quickCredSaving: false,
  quickCred: { user: '', secret: '', kind: 'password', source: '', verifiedOn: '' },
  fgsHandoffCount() {
    return (this.fgs?.attackChain?.hops?.length || 0) + (this.fgs?.attackChain?.footholds?.length || 0) + (this.fgs?.credentials?.length || 0);
  },
  credentialScopeLabel(scope) { return ({ global: '全局共享', project: '项目共享', task: '单题隔离' })[scope] || '全局共享'; },
  footholdKindLabel(kind) { return ({ webshell: 'WebShell', shell: 'Shell', tunnel: '隧道', session: '会话', script: '脚本' })[kind] || kind; },
  fgsMatchSurfaceHandle(item) {
    const nodes = this.fgs?.surface?.nodes || [];
    if (!nodes.length || !item) return '';
    const probes = [item.name, item.target, item.access].filter(Boolean).map(s => String(s).toLowerCase());
    const exact = nodes.find(n => probes.includes(n.handle.toLowerCase()));
    if (exact) return exact.handle;
    const partial = nodes.find(n => {
      const h = n.handle.toLowerCase();
      return probes.some(p => p.length >= 4 && (h.includes(p) || p.includes(h)));
    });
    return partial?.handle || '';
  },
  jumpToSurfaceFromHandoff(handle) {
    if (!handle) return;
    this.setFgsMode('surface');
    this.$nextTick(() => this.focusOverviewNode(handle));
  },
  async copyHandoffValue(text, label = '已复制') {
    try {
      await navigator.clipboard.writeText(text);
      this.showToast(label);
    } catch {
      this.showToast('复制失败', 'error');
    }
  },
  copyHandoffCard() {
    const card = this.fgs?.attackChain;
    const lines = [];
    if (card?.hops?.length) {
      lines.push('攻击链:');
      for (const h of card.hops) lines.push(`[Hop ${h.hop}] ${h.target} --(${h.method})--> ${h.access}${h.repro ? ' | 复现: ' + h.repro : ''}${h.outcome ? ' | 产出: ' + h.outcome : ''}`);
    }
    if (card?.footholds?.length) {
      lines.push('立足点:');
      for (const f of card.footholds) lines.push(`- ${f.name}(${f.kind}): ${f.access}${f.repro ? ' | 重建: ' + f.repro : ''}`);
    }
    if (card?.notes) lines.push('备注: ' + card.notes);
    if (!lines.length) { this.showToast('当前暂无交接卡内容'); return; }
    void this.copyHandoffValue(lines.join('\n'), '已复制攻击链交接卡');
  },
  startEditHandoff() {
    const card = this.fgs?.attackChain || {};
    this.handoffDraft = {
      hops: (card.hops || []).map(h => ({ hop: h.hop, target: h.target || '', method: h.method || '', access: h.access || '', repro: h.repro || '', outcome: h.outcome || '' })),
      footholds: (card.footholds || []).map(f => ({ name: f.name || '', kind: f.kind || 'shell', access: f.access || '', repro: f.repro || '', persistent: !!f.persistent })),
      notes: card.notes || '',
    };
    this.handoffEditing = true;
  },
  addDraftHop() {
    const nextHop = this.handoffDraft.hops.reduce((m, h) => Math.max(m, Number(h.hop) || 0), 0) + 1;
    this.handoffDraft.hops.push({ hop: nextHop, target: '$TARGET', method: '', access: '', repro: '', outcome: '' });
  },
  removeDraftHop(index) { this.handoffDraft.hops.splice(index, 1); },
  addDraftFoothold() {
    this.handoffDraft.footholds.push({ name: '', kind: 'shell', access: '', repro: '', persistent: false });
  },
  removeDraftFoothold(index) { this.handoffDraft.footholds.splice(index, 1); },
  async saveHandoff() {
    if (this.handoffSaving) return;
    this.handoffSaving = true;
    try {
      const hops = this.handoffDraft.hops
        .filter(h => h.target.trim() || h.method.trim() || h.access.trim())
        .map((h, i) => ({
          hop: Number(h.hop) || i + 1,
          target: h.target.trim(),
          method: h.method.trim(),
          access: h.access.trim(),
          ...(h.repro.trim() ? { repro: h.repro.trim() } : {}),
          ...(h.outcome.trim() ? { outcome: h.outcome.trim() } : {}),
        }));
      const footholds = this.handoffDraft.footholds
        .filter(f => f.name.trim() || f.access.trim())
        .map(f => ({
          name: f.name.trim(),
          kind: f.kind || 'shell',
          access: f.access.trim(),
          ...(f.repro.trim() ? { repro: f.repro.trim() } : {}),
          persistent: !!f.persistent,
        }));
      const updated = await this.api('PUT', `/v2/projects/${encodeURIComponent(this.selectedProjectId)}/attack-chain`, {
        hops,
        footholds,
        notes: this.handoffDraft.notes,
        replace: true,
      });
      if (this.fgs) this.fgs.attackChain = (updated.hops.length || updated.footholds.length || updated.notes) ? updated : null;
      this.handoffEditing = false;
      this.showToast('攻击链交接卡已保存');
    } catch (e) {
      this.showToast(e.message, 'error');
    } finally {
      this.handoffSaving = false;
    }
  },
  async submitQuickCred() {
    if (this.quickCredSaving) return;
    if (!this.quickCred.secret.trim()) { this.showToast('请输入密码 / 密钥 / Token', 'error'); return; }
    this.quickCredSaving = true;
    try {
      const verifiedOn = this.quickCred.verifiedOn.split(/[,，\n]+/).map(s => s.trim()).filter(Boolean);
      await this.api('POST', '/v2/credentials', {
        projectId: this.selectedProjectId,
        graphId: this.selectedGraphId,
        taskKey: this.fgs?.graph?.taskKey || '',
        credentials: [{
          user: this.quickCred.user.trim(),
          secret: this.quickCred.secret,
          kind: this.quickCred.kind,
          source: this.quickCred.source.trim() || '手动录入',
          ...(verifiedOn.length ? { verifiedOn } : {}),
        }],
      });
      this.quickCred = { user: '', secret: '', kind: 'password', source: '', verifiedOn: '' };
      this.quickCredOpen = false;
      await this.loadProject(this.selectedProjectId);
      this.showToast('凭据已加入全局凭据库并同步到 Worker');
    } catch (e) {
      this.showToast(e.message, 'error');
    } finally {
      this.quickCredSaving = false;
    }
  },
  async deleteTaskCred(id) {
    try {
      await this.api('DELETE', '/v2/credentials/' + encodeURIComponent(id));
      await this.loadProject(this.selectedProjectId);
      this.showToast('已从全局凭据库删除');
    } catch (e) {
      this.showToast(e.message, 'error');
    }
  },

};
