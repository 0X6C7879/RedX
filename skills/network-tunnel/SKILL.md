---
name: network-tunnel
description: "内网端口转发与 SOCKS5 代理通道管理：优先使用 SSH 端口转发或专业隧道工具替代手写不稳定转发脚本，后台常驻并同步记录至 FGS 与攻击面图。"
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Network Tunnel

用于访问隔离网段服务的稳定连接与代理通道管理。核心原则：**优先用成熟标准隧道工具（避免手写脆弱单线程转发脚本导致频繁连接重置）、通道后台常驻、建好即复用并登记到 FGS 与攻击面图。**

## 适用边界

- 严禁经隧道访问 `excludedTargets` 或范围外网段。
- 通道建立后，资产扫描交 `surface-scan`，认证校验交 `credential-spray`，Web 审计交 `source-web-audit`。

## 一、通道选型优先级（稳定性优先）

1. **复用已有通道**：先检查启动上下文 `knownFacts` / `read_surface` 及本机已监听端口（`lsof -iTCP -sTCP:LISTEN` / `ss -tulnp`），已有健康通道直接复用，不重复起端口。
2. **原生 SSH 转发（已有 SSH 访问时首选）**：
   - 动态 SOCKS5 代理（访问多台内网主机/多端口）：
     ```bash
     ssh -N -D 127.0.0.1:1080 -o StrictHostKeyChecking=no -o ServerAliveInterval=30 <user>@<bastion>
     ```
   - 单目标本地端口转发（延迟最低、适合高频连接）：
     ```bash
     ssh -N -L 127.0.0.1:18080:<internal-host>:<internal-port> -o StrictHostKeyChecking=no -o ServerAliveInterval=30 <user>@<bastion>
     ```
3. **HTTP/TCP 隧道工具（仅有应用层通道、无 SSH 时）**：
   - 当本机与目标架构匹配且具备标准隧道二进制（如本机 `chisel` 与 `$REDX_TOOLS_BIN` 中对应目标 OS/arch 的二进制）时，优先建立稳定多路复用 SOCKS/TCP 通道，替代易断连的临时单线程脚本转发器。
   - 若环境受限只能临时做端口映射，需明确控制下游并发度（如降低并发连接数）并区分「转发器连接重置（传输失败）」与「目标服务拒绝（认证/目标否定）」。

## 二、后台运行与健康检查（强制）

- 持久隧道命令**必须使用 `bash(run_in_background:true)` 启动**，禁止前台阻塞当前会话。
- 启动后立即验证本地监听端口就绪（如 `nc -z 127.0.0.1 <port>`）以及通过代理访问单个已知内网端点确认连通，再把高并发扫描或认证任务路由进来。
- 若下游工具出现大量 `connection reset` / `EOF` / 超时，先核查通道进程是否存活以及并发数是否超过中转节点承受上限，不要把传输失败误判为目标服务不可用或凭据无效。

## 三、下游工具代理对接

- **HTTP 客户端**：`curl --socks5-hostname 127.0.0.1:1080 http://<internal-host>:<port>/` 或设置 `ALL_PROXY=socks5h://127.0.0.1:1080`。
- **认证校验工具**：原生支持代理的 CLI 优先走环境变量（如 `HYDRA_PROXY=socks5://127.0.0.1:1080`），比外层包装更稳。
- **通用 TCP CLI**：使用 `proxychains4 -q -f <custom.conf> <cmd>`（在当前工作目录写独立 `proxychains.conf` 指定本次本地端口，不改全局系统配置）；经代理跑 `nmap` 时必须附加 `-sT -Pn`。

## 四、持久化交接（避免后续 Run 重建）

- 通道验证畅通后，立即调用：
  1. `mark_surface` 记录逻辑跳板节点与连通边（如 `pivot:<entry>->intranet`，`reaches` 到目标网段/服务）；
  2. `submit_fact` 记录本地监听端口、连通的内网目标与重建命令，便于并发同伴或后续 Run 直接复用。
