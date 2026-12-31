---
name: credential-spray
description: "认证校验：复用凭据库 → 优先找泄露 → 环境线索交叉组合（高权重）→ 通用弱口令/SecLists 最低权重兜底；不设人为条数上限，耗时校验后台并行。"
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Credential Spray

认证校验流程：按**四层优先级**推进：**复用凭据库 > 优先/并行找环境泄露 > 环境线索交叉组合 > 通用字典兜底（SecLists 权重最低）**；不设人为条数上限，耗时校验优先 `bash(run_in_background:true)` 后台启动，避免阻塞当前任务内其他工作。

## 四层优先级（建议按此顺序）

1. **L1 复用全局共用凭据库**：先按需调用 `fgs_query(action=credentials)` 或直接读取 `$DSH_CREDS_FILE`（`.redx-creds.txt`）获取全局共用凭据库中的全部明文凭据，像密码字典一样横向验证全部已发现服务（同一凭据跨服务复测）。
2. **L2 找环境凭据泄露（先于或并行于字典校验）**：具备文件读或命令执行能力时，优先加载 `foothold-loot` skill 排查配置、`.env`、初始化脚本（`/entrypoint.sh`、`docker-compose*`）、环境变量、源码连接串、DB dump、备份归档、`.ssh` 与历史记录。发现的明文或疑似口令/密钥立即 `fgs_publish(action=credential)` 入库（只填真实值，非凭据占位说明别入），再回到 L1 横向复测。
3. **L3 环境线索交叉组合（字典阶段最高权重）**：许多目标凭据不在任何通用字典中，而是由环境实体线索交叉组合而成。进入字典校验时，优先基于目标环境线索生成候选：
   - `--keyword` 尽量覆盖：**任务 `scope/origin` 描述 + 页面标题/版权/域名 + 公司/产品/项目名与缩写 + 源码常量 + banner/证书 CN + 已发现用户名**（换皮系统常只在 `origin` 保留原产品名，新旧名称都可传入）。
   - 与年份窗口（`2020..当前年+1`）、常用分隔符（`@`/`_`/`#`/`!`）及多关键词交叉组合生成候选，排在一切通用字典之前。
4. **L4 通用字典兜底（`SecLists` 权重最低，放最后且不设条数上限）**：
   - 在 L1 + L3 之后依次接 `$REDX_WORDLISTS_DIR/enterprise-weak-passwords.txt`，最后才用权重最低的 `$REDX_WORDLISTS_DIR/SecLists` 兜底（`xato-net-10-million-passwords-1000.txt` → `10k-most-common.txt` → 全量 `rockyou.txt`）。
   - 直接调用专业 CLI 工具并**后台非阻塞启动**（`bash(run_in_background:true)`），同时在当前会话继续当前任务内的泄露排查或分析；内网不可直连先加载 `network-tunnel` skill 建立稳定代理通道。

## 用法（脚本相对本 Skill 基目录解析）

```bash
scripts/spray.sh <service> <target> [--user admin | --userfile users.txt] \
  [--keyword <产品名> --keyword <公司名>] [--passfile-only] [--dry-run] [-- <额外 hydra 参数>]
```

- `service`：支持 `ssh` / `ftp` 等 `hydra` 协议；传 `--passfile-only` 可仅生成按 L1→L3→L4 排序的候选文件供 HTTP 表单或归档工具复用。
- 脚本分两阶段执行：第一阶段拼接「`$DSH_CREDS_FILE` → `gen_candidates.py` → `enterprise-weak-passwords.txt` → `xato-1000` / `10k-most-common`」并运行 `hydra -f`；仅在第一阶段未命中时，第二阶段才原地直接读取 `rockyou.txt` 兜底（不向工作目录复制 133MB 大文件）。
- 默认先测高价值账号 `admin`、并发 `-t 4`，避免把不稳定转发器打断。

## 候选生成（独立调用）

```bash
scripts/gen_candidates.py --keyword <产品名> --keyword <公司名> [--year-min 2020] [--year-max <当前年+1>] [--out cand.txt]
```

确定性输出关键词交叉组合及年份/分隔符变体（年份窗口默认 `2020..当前年+1`，取自系统时钟）。自检：`gen_candidates.py --selftest`。

## 其他服务

- **内网网段普查分工**：新内网网段的存活/端口/常见弱口令快检先交 `surface-scan`（`fscan`）；需按本 skill 四层优先级与环境线索衍生字典做定向认证校验时，走本节或上方 `spray.sh`。
- **HTTP 登录表单**（无验证码）：先用 `--passfile-only` 生成「凭据库 → 环境线索交叉组合 → `enterprise-weak-passwords.txt` → SecLists Top」优先级字典，再后台运行 `hydra -f`（`http-post-form`）或 `ffuf`，最后兜底 `rockyou.txt`。
- **加密归档（zip/7z）**：同样按 L1→L3→L4 优先级字典（含短数字口令）后台运行 `fcrackzip -u -D -p <passfile>`，失败再 `zip2john` + `john --wordlist=<passfile>`；解包获得的新凭据立即 `fgs_publish(action=credential)` 入库并回到 L1。

## 泛化纪律

- **用户名跨服务独立**：FTP/SMTP/Web 单服务拒绝或黑名单（如 vsFTPd `530 Permission denied`）只说明该服务，不要据此从 SSH 等其他服务剔除 `admin`/`root`/`sysadmin`。
- 字典类否定结论宜以实际跑完对应优先级阶段为前提，避免凭少量样本主观放弃。
- 候选关键词只从当前目标的环境线索动态提取，不硬编码任何单题口令。
- **命中即入库**：`hydra`/`fcrackzip`/`john` 命中，或凭任意口令认证登录成功，立即 `fgs_publish(action=credential)` 入库（回写 `$DSH_CREDS_FILE`）再横向复测；口令写进 Fact 正文不等于入库。password/token 最长 256；超过 256 或 PEM/私钥用 `kind:"key"`（最长 4096，不同步 `$DSH_CREDS_FILE`）。
