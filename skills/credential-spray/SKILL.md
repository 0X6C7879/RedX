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

认证校验流程：严格按**四层优先级**推进：**复用凭据库 > 优先/并行找环境泄露 > 环境线索交叉组合 > 通用字典兜底（SecLists 权重最低）**；不设人为条数上限，所有耗时校验一律 `bash(run_in_background:true)` 后台启动、不阻塞其他方向。

## 四层优先级（不可倒置）

1. **L1 复用环境与凭据库**：先用启动上下文 `credentials` 与 `$DSH_CREDS_FILE`（`.redx-creds.txt`）中的已知明文凭据，横向验证全部已发现服务（同一凭据跨服务复测）。
2. **L2 找环境凭据泄露（先于或并行于字典校验）**：具备文件读或命令执行能力时，优先加载 `foothold-loot` skill 排查配置、`.env`、初始化脚本（`/entrypoint.sh`、`docker-compose*`）、环境变量、源码连接串、DB dump、备份归档、`.ssh` 与历史记录。发现明文立即 `record_credential` 入库，再回到 L1 横向复测。
3. **L3 环境线索交叉组合（字典阶段最高权重）**：许多目标凭据不在任何通用字典中，而是由环境实体线索交叉组合而成。进入字典校验时，**必须优先基于目标全部环境线索生成候选**：
   - `--keyword` 来源必须覆盖：**任务 `scope/origin` 描述 + 页面标题/版权/域名 + 公司/产品/项目名与缩写 + 源码常量 + banner/证书 CN + 已发现用户名**（换皮系统常只在 `origin` 保留原产品名，新旧名称均需传入）。
   - 与年份窗口（`2020..当前年+1`）、常用分隔符（`@`/`_`/`#`/`!`）及多关键词交叉组合生成候选，排在一切通用字典之前。
4. **L4 通用字典兜底（`SecLists` 权重最低，放最后且不设条数上限）**：
   - 在 L1 + L3 之后依次接 `$REDX_WORDLISTS_DIR/enterprise-weak-passwords.txt`，最后才用权重最低的 `$REDX_WORDLISTS_DIR/SecLists` 兜底（`xato-net-10-million-passwords-1000.txt` → `10k-most-common.txt` → 全量 `rockyou.txt`）。
   - 直接调用专业 CLI 工具并**后台非阻塞启动**（`bash(run_in_background:true)`），同时在当前会话继续并行排查泄露或其他服务；内网不可直连先加载 `network-tunnel` skill 建立稳定代理通道。

## 用法

```bash
{baseDir}/scripts/spray.sh <service> <target> [--user admin | --userfile users.txt] \
  [--keyword weaver --keyword deeptech] [--passfile-only] [--dry-run] [-- <额外 hydra 参数>]
```

- `service`：支持 `ssh` / `ftp` 等 `hydra` 协议；传 `--passfile-only` 可仅生成按 L1→L3→L4 排序的候选文件供 HTTP 表单或归档工具复用。
- 脚本分两阶段执行：第一阶段拼接「`$DSH_CREDS_FILE` → `gen_candidates.py` → `enterprise-weak-passwords.txt` → `xato-1000` / `10k-most-common`」并运行 `hydra -f`；仅在第一阶段未命中时，第二阶段才原地直接读取 `rockyou.txt` 兜底（不向工作目录复制 133MB 大文件）。
- 默认先测高价值账号 `admin`、并发 `-t 4`，避免把不稳定转发器打断。

## 候选生成（独立调用）

```bash
{baseDir}/scripts/gen_candidates.py --keyword weaver --keyword deeptech [--year-min 2020] [--year-max <当前年+1>] [--out cand.txt]
```

确定性输出关键词交叉组合及年份/分隔符变体（年份窗口默认 `2020..当前年+1`，取自系统时钟）。自检：`gen_candidates.py --selftest`。

## 其他服务

- **HTTP 登录表单**（无验证码）：先用 `--passfile-only` 生成「凭据库 → 环境线索交叉组合 → `enterprise-weak-passwords.txt` → SecLists Top」优先级字典，再后台运行 `hydra -f`（`http-post-form`）或 `ffuf`，最后兜底 `rockyou.txt`。
- **加密归档（zip/7z）**：同样按 L1→L3→L4 优先级字典（含短数字口令）后台运行 `fcrackzip -u -D -p <passfile>`，失败再 `zip2john` + `john --wordlist=<passfile>`；解包获得的新凭据立即 `record_credential` 入库并回到 L1。

## 泛化纪律

- **用户名跨服务独立**：FTP/SMTP/Web 单服务拒绝或黑名单（如 vsFTPd `530 Permission denied`）仅排除该服务，**严禁据此从 SSH 等其他服务剔除 `admin`/`root`/`sysadmin`**。
- 字典类否定结论必须以实际跑完对应优先级阶段为前提，不凭少量样本主观放弃。
- 候选关键词只从当前目标的环境线索动态提取，不硬编码任何单题口令。
