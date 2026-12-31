---
name: network-tunnel
description: "内网端口转发与 SOCKS5 代理通道管理：优先使用 SSH 端口转发或专业隧道工具替代手写不稳定转发脚本，当前 Run 内后台运行并将重建命令同步记录至 FGS 与攻击面图。"
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Network Tunnel

用于访问隔离网段服务的稳定连接与代理通道管理。核心原则：**优先用成熟标准隧道工具（避免手写脆弱单线程转发脚本导致频繁连接重置）、当前 Run 后台运行、建好即登记到 FGS 与攻击面图便于同 Run 复用或跨 Run 一键重建。**

## 适用边界

- 隧道流量也避开 `excludedTargets` 和范围外网段。
- 通道建立后，资产扫描交 `surface-scan`，认证校验交 `credential-spray`，Web 审计交 `source-web-audit`。

## 一、通道选型优先级（稳定性优先）

1. **先确认当前 Run 是否已有存活通道**：`bash(run_in_background:true)` 启动的隧道随当前 Run 结束由引擎清理，不会跨 Run 存活。同 Run 内已建好且端口就绪的通道直接复用，不重复起端口；跨 Run 接手时，按 `knownFacts` 中记录的跳板入口与重建命令重新动态选端口启动。`lsof`/`ss` 查到的本机监听端口可能属同宿主其他题，非本题 Fact 登记过的不要复用。
2. **先动态选本机空闲端口**：多题并行时避免硬编码常见固定端口，先向系统申请一个空闲端口再建隧道，并将该端口写入本题 Fact：
   ```bash
   PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
   ```
3. **原生 SSH 转发（已有 SSH 访问时首选）**：带上 `-o ExitOnForwardFailure=yes`，端口冲突时立刻失败，避免静默连上他题隧道：
   - 动态 SOCKS5 代理（访问多台内网主机/多端口）：
     ```bash
     ssh -N -D 127.0.0.1:<local-port> -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=no -o ServerAliveInterval=30 <user>@<bastion>
     ```
   - 单目标本地端口转发（延迟最低、适合高频连接）：
     ```bash
     ssh -N -L 127.0.0.1:<local-port>:<internal-host>:<internal-port> -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=no -o ServerAliveInterval=30 <user>@<bastion>
     ```
4. **HTTP/TCP 隧道工具（仅有应用层通道、无 SSH 时）**：
   - 当本机与目标架构匹配且具备标准隧道二进制（如本机 `chisel` 与 `$REDX_TOOLS_BIN` 中对应目标 OS/arch 的二进制）时，优先建立稳定多路复用 SOCKS/TCP 通道（监听端口同样用动态空闲端口 `<local-port>`），替代易断连的临时单线程脚本转发器。
   - 若环境受限只能临时做端口映射，需明确控制下游并发度（如降低并发连接数）并区分「转发器连接重置（传输失败）」与「目标服务拒绝（认证/目标否定）」。

## 二、后台运行与健康检查

- 隧道命令优先用 `bash(run_in_background:true)` 启动，避免前台阻塞当前会话；该后台进程仅在当前 Run 存活，Session 结束时会自动停止。
- 启动后立即验证本地监听端口就绪（如 `nc -z 127.0.0.1 <port>`）以及通过代理访问单个已知内网端点确认连通，再把高并发扫描或认证任务路由进来。
- 若下游工具出现大量 `connection reset` / `EOF` / 超时，先核查通道进程是否存活以及并发数是否超过中转节点承受上限，不要把传输失败误判为目标服务不可用或凭据无效。

## 三、下游工具代理对接

- **HTTP 客户端**：`curl --socks5-hostname 127.0.0.1:<local-port> http://<internal-host>:<port>/` 或设置 `ALL_PROXY=socks5h://127.0.0.1:<local-port>`。
- **内网综合扫描**：`"$REDX_TOOLS_BIN/fscan" -h <CIDR> -socks5 127.0.0.1:<local-port> -np -o fscan-<slug>.txt`（走原生 `-socks5`，不套 `proxychains4`）。
- **认证校验工具**：原生支持代理的 CLI 优先走环境变量（如 `HYDRA_PROXY=socks5://127.0.0.1:<local-port>`），比外层包装更稳。
- **通用 TCP CLI**：使用 `proxychains4 -q -f <custom.conf> <cmd>`（在当前工作目录写独立 `proxychains.conf` 指定本次本地端口，不改全局系统配置）；经代理跑 `nmap` 时加上 `-sT -Pn`。

## 四、记录与交接（便于后续 Run 一键重建）

- 通道验证畅通后，立即调用：
  1. `fgs_publish(action=surface)` 记录跳板连通关系：跳板是 IP 节点。把代理端口写进该 `ip:` 的 note（例如 `socks <local-port>`），并连 `ip:<跳板> --reaches--> cidr:<目标段>` 或 `ip:<跳板> --reaches--> ip:<内网主机>`。跨 /24 的 ip→ip 可省略 rel，会推断为 reaches；
  2. `fgs_publish(action=fact)` 记录跳板入口、连通的内网目标与完整重建命令（含动态空闲端口写法），便于并发同伴或后续 Run 一键重建（勿假设旧 Run 的本地监听端口仍存活）。
