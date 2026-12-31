---
name: foothold-loot
description: "任意立足点后的全面探索与权限评估：覆盖已认证应用/API、文件读/SSRF/数据库与主机容器 Shell，系统清点功能面、必读启动/部署脚本与配置、搜刮凭据、枚举提权面与内网拓扑。"
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Foothold Loot（立足点后的全面探索与权限评估）

**通用原则**：每获得任意类型的新立足点或权限升级（应用后台/API 凭据、受限文件读/SSRF/数据库权限、SSH/WebShell/命令执行），**不要只浏览表面页面或当前目录就离开，也不要急着去盲测无关目标**。先把当前立足点的全部可见资产、功能面、配置/启动脚本、升级路径与横向线索摸清，高价值发现按文末纪律及时入库。

## 按立足点类型的全面探索清单

### 1. 已认证应用 / Web 后台 / API 立足点
- **清点可见功能面与线索**：遍历该角色可见菜单、隐藏路由、前端路由表与 API 契约（不只看首页），同步检查系统信息、配置页、用户列表、审计日志与备份导出中暴露的凭据、版本号或内网地址。
- **高危管理/业务接口移交审计**：遇到文件操作、模板/脚本执行、网络探针、导入导出、插件/Webhook 等疑似升级点，交由 `source-web-audit` 做完整输入边界与越权审计，评估是否能升级为文件读写或命令执行。

### 2. 受限能力立足点（任意文件读取 / SSRF / 数据库 / 存储与文件共享）
- **任意文件读取**：按高信号清单系统读取——应用源码与路由（转为灰盒审计交 `source-web-audit`）、配置文件与连接串、启动/部署脚本（`/entrypoint*.sh`、`Dockerfile`、`docker-compose*`、Web/Supervisor/Systemd 配置）、进程环境（`/proc/self/environ`、`/proc/1/environ`、`/proc/self/cmdline`）、网络与用户线索（`/etc/hosts`、`/proc/net/tcp`、`/proc/net/fib_trie`、`/etc/passwd`、密钥与历史文件）。
- **SSRF**：探测本机回环（`127.0.0.1` 常见内部端口）与内网邻近服务、实例/容器元数据接口，并验证可用协议（如 `file://`、`gopher://`、`dict://`；具备文件读时按上条清单推进）。
- **数据库 / 缓存 / 对象存储 / FTP / SMB**：枚举全部库表、配置/用户/密钥记录与备份文件，同时检查当前账户是否具备写文件、加载扩展或命令执行能力以升级为主机立足点。

### 3. 主机 / 容器 Shell 立足点（SSH / WebShell / 命令执行）

拿到命令执行后，**成熟枚举器后台跑 + 业务线索手查，两者并行**——系统提权面交现成工具，不自己手搓；题目特定线索手查补成熟工具淹没或漏掉的部分。

**① 后台跑成熟提权枚举器**（全部 `bash(run_in_background:true)` 启动、输出重定向文件，不前台阻塞）：
- **有 SSH 立足点（首选）**：本机把脚本管道喂给远端，免上传落地目标、输出直接落本机当前目录可 `evidence[].path` 引用：
  ```bash
  ssh <target> 'sh -s -- -q -s' < "$REDX_TOOLS_BIN/linpeas.sh" > linpeas.out 2>&1   # -q 去横幅，-s 快速模式；需深度检查再换 -q -a
  ssh <target> 'sh -s'          < "$REDX_TOOLS_BIN/les.sh"     > les.out 2>&1       # linux-exploit-suggester 内核 CVE 匹配
  ```
- **仅 WebShell / 命令执行**：先 `uname -m` 定 arch（`x86_64`→64、`i686`/`i386`→32，静态链接报错再用 `pspy*s`），从 `$REDX_TOOLS_BIN` 上传对应二进制。目标侧短连接用 `nohup ... </dev/null &` 落盘（裸 `&` 会被 SIGHUP 杀）；本机仍用 `bash(run_in_background:true)` 收割，不 `sleep` 轮询：
  ```bash
  nohup ./linpeas.sh -q -s > linpeas.out 2>&1 </dev/null &    # SUID/SGID、sudo、capabilities、cron、可写路径、容器逃逸、内核
  nohup timeout 90 ./pspy64 > pspy.out 2>&1 </dev/null &      # pspy 永不自退，需限时收集 cron/服务命令行及其中密钥（无 timeout 时 60-90s 后手动结束）
  ```
- **Windows**：`winPEASx64.exe`（无 .NET 用 `winPEAS.bat`），或 PowerShell `PrivescCheck.ps1`（`. .\PrivescCheck.ps1; Invoke-PrivescCheck -Extended`）；输出同样重定向文件。
- 工具缺失或 arch 不匹配时才回退手敲等效命令（`find / -perm -4000`、`sudo -n -l`、`getcap -r /`、`/etc/cron*`、`/var/run/docker.sock`）。

**② 枚举器跑的同时，并行手查业务高价值面**（成熟工具会淹没或漏的题目特定线索）：
- **启动/部署脚本的内容（优先读内容，不只列路径）**：`/entrypoint*.sh`、`Dockerfile`、`docker-compose*.y*ml`、`init*.sql`、`setup*.sh`、systemd/supervisor unit——业务口令、特殊权限配置（如 `chmod u+s <解释器>`）、受保护资产路径（flag/备份位置）常成对写在这里，往往比枚举器结果更直接。
- **业务数据与凭据**：应用配置/连接串、业务 DB、备份归档、受保护资产目录（flag/备份/密钥常见落点）、`~/.ssh/id_*`、shell/DB 历史、`.aws/credentials`。
- **内网拓扑**：`ip a`/`ip route`/`/etc/hosts`/`ip neigh`/`ss -tulnp`——新网段记 `cidr:`，存活主机记 `ip:`，本机开放端口写在该 IP note；跳板连通写 `ip --reaches--> cidr` 或 `ip --reaches--> ip`。按需 `network-tunnel` 建通道、`surface-scan` 测绘。

**③ 枚举器跑完 grep 高信号收割**（避免把全量输出塞进上下文）：
- linpeas 标红/红底才是高危项，正文无 `RED` 字样，按 ANSI 色码提取再去色，配合关键字：
  ```bash
  grep -aE $'\x1b\\[1;31' linpeas.out | sed -E $'s/\x1b\\[[0-9;]*m//g'   # 红/红底高危（99%/95% 命中）
  grep -aiE 'SUID|sudo|capabilit|CVE-[0-9]|password|Vulnerable' linpeas.out | sed -E $'s/\x1b\\[[0-9;]*m//g'
  ```
- les：取 `Highly probable`/`Probable` 行；pspy：取周期执行命令及其参数里的密钥/路径；winPEAS/PrivescCheck：取 `[!]`/`Vulnerable`/高危项。
- 把命中的提权向量和 ② 的启动脚本线索结合落地（典型：非标准 SUID 解释器/工具——如被 `chmod u+s` 的 `python`/`perl`/`find`——配合仅高权限可读的受保护文件 → 越权读取或提权）。

## 纪律

- **权限每升一级宜重跑一轮**：新角色、新主机或提权后的可见路由、文件、凭据与网络拓扑都会变化，低权时期的旧印象可能已经过时。
- 发现的明文凭据以及**疑似口令/密钥的高熵字符串或可疑配置值**，拿不准也可以先收，尽快 `fgs_publish(action=credential)` 当字典料入库并横向复用（只填真实明文值，排除一次性 JWT、Flag 与非凭据占位说明，以免被校验拒收）。password/token 最长 256；超过 256 或 PEM/私钥用 `kind:"key"`（最长 4096，不同步 `$DSH_CREDS_FILE`）。新立足点、跳板或提权路径同步记入 `fgs_publish(action=surface)`（开放端口写在 IP note，可利用服务才建 `service:`）并用 `fgs_publish(action=fact)` 记录复现结论。
- 搜刮产物存当前工作目录相对路径，`fgs_publish(action=fact)` 只写增量结论，完整输出填 `evidence[].path`，不贴全量。
- 不碰平台/评分设施，不使目标崩溃。
