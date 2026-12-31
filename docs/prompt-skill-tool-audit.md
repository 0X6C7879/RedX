# Prompt / Skill / Tool Schema 输入 Token 审计

> 审计日期：2026-12-30（初审） / 2026-12-31（复审与修复落地） · 范围：角色提示词、Skill 正文、工具 Schema（域聚合）与 DSH 运行时装配注入模型的全部输入 token。
> 目的：排查冲突、重复、跨模式泄露、退化 Schema 与无效 token 消耗，并在不增加模型使用负担、减少报错的前提下完成修复。

## 结论

三块输入 token **没有会导致运行错误的冲突、断引用或重名**。结构不变量由测试锁死，`prompt-contract` + `native-runtime` 共 17/17 全绿。唯一的“重复”是有意的分层设计（基座常驻 + Skill 按需补细节），不是缺陷。

## 装配链路（为什么敢下结论）

工具是**域聚合**的：模型看到的是 `fgs_publish` / `evidence_query` / `legion_inspect` 这类域名 + `action` 枚举，映射表在 `packages/redx-engine/src/native/src/runtime/domain-catalog.json`。

两种书写风格、收敛到同一出口：

- **Prompt** 用**原始工具名**写（`read_surface` / `read_graph` / `legion_board`…），由 native `rewrite_units`（`domains.rs:46`）整词改写成域名。`legion-missions.ts:11-14` 把 `benchmark-commander` / `standard-main` / `surface-graph` 三份原文传进 native；`legion_mission` 把 asset 拼进角色文本后，**最后统一过一次 rewrite**（`missions.rs` 末尾 `legion_mission`）。
  - `surface` asset 挂到 general / planner / soldier / worker；commander 用 `commander` asset，main 用 `main` asset；每份 asset 只注入到用到它的角色，不浪费。
- **Skill** 正文**逐字注入、不过 rewrite**，所以必须直接写域名形式（`fgs_publish(action=credential)`）。`prompt-contract.test.ts:94-95` 有测试禁止 Skill 出现任何 pre-domain 原始名。
- 两条路最终都收敛到同一套域名，**互不冲突**。

## 逐项核对

| 检查项 | 结果 | 依据 |
|---|---|---|
| 每个角色 prompt 点名的工具，该角色都能调 | ✅ | 测试 `every tool a role prompt names is callable`，覆盖 commander/general/soldier/planner/worker/main/report |
| 三份 asset + `reporter.md` 的每个工具 token 可映射到 catalog 或合法非域化工具 | ✅ | 手查无悬空名 |
| Skill 无原始名泄漏、无未知 `domain(action=x)`、无死路径引用 | ✅ | 测试 `enabled Skill catalog descriptions …` 锁死 |
| `actionDescriptions` 的 key 全部 ⊆ catalog | ✅ | 手查无孤儿描述条目 |
| catalog 无重复 original 映射、域名/原始名无交叉 | ✅ | `domainTools` 把已映射原始名从独立工具列表删除，不会双份出现 |
| Skill 互相引用的名字全部指向真实 Skill | ✅ | foothold-loot ↔ credential-spray ↔ network-tunnel ↔ surface-scan ↔ source-web-audit ↔ playwright / ghidra ↔ leanrea |
| Skill 引用的脚本/文档全部存在 | ✅ | spray.sh、gen_candidates.py、run.js、helpers.js、API_REFERENCE.md、ghidra-analyze.sh、find-ghidra.sh、6 个 `Export*.java`、tsecbench.py、sdk-contract.md |

## 三个“知道就行”的点（均非 bug）

1. **有意的分层重复（唯一的“重复”）**
   常驻 prompt 里的 `run_in_background:true 后台非阻塞`、`命中即 record_credential 入库`、`大输出存 evidence.path`、`不碰 excludedTargets/oldTargets` 等句子，在 `surface-scan` / `credential-spray` / `network-tunnel` / `foothold-loot` / `source-web-audit` 中又各写一遍。Skill 加载时模型会同时看到两份。
   这是“基座常驻 + Skill 按需补细节”的分层设计，Skill 版本更具体。按 token 经济优先可将 Skill 里纯复述基座的句子删掉，但收益很小、会削弱 Skill 独立可读性 —— **建议保持不动**。

2. **`legion_stop` vs `legion_task_stop` 两个停止工具**
   前者非域化、项目级、只给 Standard 的 main；后者映射 `legion_plan(action=stop)`、任务级、给 planner/soldier。名字相近、语义不同，但**模式/角色隔离**，同一角色不会同时看到两个，且都被测试确认为真实可调用。留个心眼即可。

3. **潜在边界（当前未触发）**
   `rewrite_units` 对空参调用 `tool({})` 会生成 `domain({action:"x",})` 的尾逗号。当前所有 prompt 均无 `({})` 空体写法，不触发；今后若有人写空参调用会出现此小瑕疵，记一笔即可。

## 验证命令与范围

```bash
node --test packages/redx-engine/test/prompt-contract.test.ts packages/redx-engine/test/native-runtime.test.ts
```

- 结果：`tests 17 / pass 17 / fail 0`。
- 未跑全量 engine 测试与 Benchmark：本次改动集中在 prompt/skill/tool-schema 装配，上述两个文件是其契约守门人，全量 build/bench 对本审计无增量信息。

---

## 2026-12-31 复审与修复记录

结合真实 DSH Core 挂载实测，复审发现了初审未覆盖的运行时装配、跨模式泄露、退化 JSON Schema 与 Skill 生命周期冲突问题，并已全部落地修复与补齐回归测试。

### 已修复项

| 类别 | 问题根因 | 修复内容 | 涉及文件 |
|---|---|---|---|
| Commander 权限与 Skill 泄露 | Benchmark Commander 在 `needsShell=true` 时挂载了完整 `mountExecutionTools`，泄露 `write`/`edit`/`skill` 与全部 `<available_skills>` | 新增只读 `mountCommanderShell`（仅挂 `bash`/`pwsh` + `read`，关闭 `write`/`edit`/`readImage`/`applyPatch`，不挂 `skill` 与 `redx:tools`） | `packages/redx-dsh/src/execution-tools.ts`, `packages/redx-dsh/src/index.ts`, `packages/redx-engine/compat/cordis.mjs` |
| 空资产目录与禁用工具误导 | `toolsSectionText` 仅用 `existsSync`，导致空目录 `tools/payloads`、`tools/poc` 及已禁用的 `ligolo` 注入 `redx:tools` | 改为 `hasDirEntries`（忽略空目录与隐藏文件），并从 `bin` 提示移除 `ligolo` | `packages/redx-dsh/src/execution-tools.ts` |
| 模式隔离泄露 | Standard Worker 未排除 `tsecbench-api` Skill；`tool-domains.ts` 硬编码 `legion_plan.stop` 将 Benchmark 术语“整题 / 发 HELP”泄露给 Standard Planner；Benchmark `fgs_query.kinds` 仍暴露 `finding` | `mountExecutionTools` 对非 Benchmark 执行者排除 `tsecbench-api`；移除 `actionDescriptions.legion_plan.stop` 覆盖并按模式生成描述；Benchmark `read_graph.kinds` 移除 `finding` | `packages/redx-dsh/src/execution-tools.ts`, `packages/redx-dsh/src/tool-domains.ts`, `packages/redx-engine/src/legion-tools.ts`, `packages/redx-engine/src/runner.ts` |
| 退化 `anyOf` 与 Schema 膨胀 | 域聚合遇到同名 string 属性差异时输出退化 `anyOf`（导致 `fgs_publish.description` 的 `maxLength: 3000` 被吞掉、`evidence_query.run_id` 与 `resource_manage.kind` 出现冗余 `anyOf`）；`chatTools` 未经 `compactSchema` | `tool-domains.ts` 导出 `compactSchema` 并新增 `mergeConflictSchemas` 合并同类 string 字段；源头对齐 `submit_finding.description`（`maxLength: 3000`）、`read_execution.run_id`（`maxLength: 96`）与 `resource_list.kind`（`resourceKinds` 枚举）；`chat.mjs` 注册时应用 `compactSchema` | `packages/redx-dsh/src/tool-domains.ts`, `packages/redx-engine/src/runner.ts`, `packages/redx-engine/src/reporter.ts`, `packages/redx-engine/src/capability-verbs.ts`, `packages/redx-engine/compat/chat.mjs` |
| 工具名与参数说明漂移 | `c2_manage.kinds` 误写为“列监听类型”；`capability-verbs.ts` 的 `establish` 与超时提示含旧名 `webshell_register`/`c2_*`/`remote.session.probe`/`pivot.socks`/`remote.task`；`legion_message` 列出自身或不存在的 `taskPlanner`；`record_credential` 未说明 `kind:"key"` 不同步 `$DSH_CREDS_FILE` | 全部修正为模型实际可见的域聚合名与角色准确说明 | `packages/redx-dsh/src/tool-domains.ts`, `packages/redx-engine/src/capability-verbs.ts`, `packages/redx-engine/src/legion-tools.ts`, `packages/redx-engine/src/runner.ts` |
| 一线执行者提示词缺口 | Step Soldier 与 Standard Worker 缺少 `DIAGNOSTIC` 诊断分类纪律；无提交接口时 `submit_flag` 表述未条件化 | `missions.rs` 为 Step Soldier 与 Standard Worker 补入 `DIAGNOSTIC`，并明确“有 `submit_flag` 时拿到 Flag 立即提交” | `packages/redx-engine/src/native/src/runtime/missions.rs` |
| Skill 生命周期、校验与路径冲突 | `network-tunnel` 声称 `bash(run_in_background:true)` 隧道可跨 Run 存活，与 DSH `jobs-local` 会话结束清理冲突；`foothold-loot` 未提示服务端拒收 JWT/Flag/说明文字；3 份 Skill 使用 DSH 不替换的 `{baseDir}` 占位符 | 修正 `network-tunnel` 为当前 Run 存活并记录重建命令；`foothold-loot` 补齐拒收边界；`credential-spray`、`playwright-skill`、`ghidra-headless` 统一改为按 `<skill_resources>` 解析的相对路径 | `skills/network-tunnel/SKILL.md`, `skills/foothold-loot/SKILL.md`, `skills/credential-spray/SKILL.md`, `skills/playwright-skill/SKILL.md`, `skills/ghidra-headless/SKILL.md` |
| 契约测试盲区 | 原测试未校验 `domainTools` 聚合后描述、退化 `anyOf`、空目录过滤、`mountCommanderShell` 最小集、模式 Skill 隔离与 `{baseDir}` 残留 | 补齐对应回归断言并锁死不变量 | `packages/redx-dsh/test/execution-tools.test.mjs`, `packages/redx-engine/test/prompt-contract.test.ts` |

### 刻意未改动项（减少模型使用负担与回归风险）

- **保留现有角色工具集**（`sync_step`、`legion_handoff`、`legion_state`、`evidence_query(action=execution)`、`evidence_query(action=run)`）：合法边界场景仍需调用，裁剪会增加模型缺工具报错风险。
- **保留 Commander system prompt 中的 `Project=` 与任务范围**（`packages/redx-engine/compat/legion.mjs`）：`checkpointCommanderPatrol` 会折叠替换 `user/message` 历史，移出 system prompt 会在首轮巡检折叠后丢失原始任务范围。
- **不拆分 `skills/leanrea/SKILL.md`**：按需加载不常驻，拆分为多份参考文档会增加模型额外 `read` 回合。
- **不清理未生效的 `allowed-tools` frontmatter**：DSH 加载前会剥离 frontmatter，零运行时 token 消耗。

### 复审修复后验证

```bash
npm run dsh:build && node scripts/build-native.mjs
npm --prefix packages/redx-engine run check
node --test packages/redx-engine/test/prompt-contract.test.ts \
  packages/redx-engine/test/native-runtime.test.ts \
  packages/redx-engine/test/role-context-slimming.test.ts \
  packages/redx-engine/test/prompt-cache-alignment.test.ts \
  packages/redx-engine/test/postmortem-v1-fixes.test.ts \
  packages/redx-engine/test/skill-usage.test.ts \
  packages/redx-engine/test/activity-prompt.test.ts \
  packages/redx-engine/test/tool-catalog.test.ts \
  packages/redx-dsh/test/execution-tools.test.mjs \
  packages/redx-dsh/test/family-tools.test.mjs
node --test packages/redx-engine/test/capability-verbs.test.ts \
  packages/redx-engine/test/operations.test.ts \
  packages/redx-engine/test/pivot-validation.test.ts \
  packages/redx-engine/test/legion-organization.test.ts \
  packages/redx-engine/test/legion-state.test.ts \
  packages/redx-engine/test/legion-todos.test.ts
```

- 结果：DSH 与 native 编译通过，`tsc --noEmit` 0 错误，两批测试共 `128 / 128` 全部通过（73 + 55）。
- 实测 `toolsSectionText("./tools")` 仅输出已填充的 `REDX_WORDLISTS_DIR` 与 `REDX_TOOLS_BIN`，不含空目录与 `ligolo`。
- 未运行全量无关 UI/HTTP 测试与真实 LLM Benchmark。
