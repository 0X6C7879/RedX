---
name: surface-scan
description: "攻击面测绘：内网网段一次性全要素探测（fscan）、单目标端口/服务（nmap）与目录/vhost（ffuf）后台并行扫描，避免重复扫已确证目标并自动隔离输出文件名，结果喂给 ingest_scan。"
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Surface Scan

资产与服务测绘流程。核心原则：**后台非阻塞启动、不重扫已确证主机/端口、多任务并行输出不互相覆盖。**

## 扫描前核对

- 先查看启动上下文 `knownFacts` / `currentTargets` 与攻击面图：**已确证存活的主机、已测绘的端口、已枚举过的目录/vhost 不再重扫**，仅对新证据指向的新入口或新机制发起测绘。
- 避开 `excludedTargets` / `oldTargets`；无新网段或新跳板证据时，不必因当前线索受阻就回退到大网段（如 `/16`）或全 65535 端口重扫。

## 后台非阻塞执行

较长扫描优先用 `bash(run_in_background:true)` 启动，避免前台阻塞或轮询，并按目标 `<slug>` 隔离输出文件名避免并行覆盖。启动后可在当前会话继续当前任务内的接口审计或配置核查，收到完成通知后再收割结果。

## 内网网段测绘优先用 fscan（一次过完成，省多轮）

拿到新内网网段/跳板后，**优先用 `"$REDX_TOOLS_BIN/fscan"` 做一次性全要素探测**（存活发现 + 端口 + 服务识别 + 常见弱口令 + Web 指纹），比 nmap→ffuf→hydra 串联省多轮。本机可直连或经 SOCKS5 隧道时直接在本机跑；仅能从跳板机内部扫描时，按跳板 OS/arch 上传 `$REDX_TOOLS_BIN/fscan_*` 对应变体。

```bash
# 本机直连：一次性测绘整个新网段
"$REDX_TOOLS_BIN/fscan" -h 10.0.0.0/24 -o fscan-<slug>.txt
# 经 SOCKS5 隧道：优先走 fscan 原生 -socks5（不套 proxychains4），并加 -np 关 ICMP 探测
"$REDX_TOOLS_BIN/fscan" -h 10.0.0.0/24 -socks5 127.0.0.1:<local-port> -np -o fscan-<slug>.txt
```

- 收割后直接调用 `ingest_scan({format:"fscan", path:"fscan-<slug>.txt", target:"<CIDR>"})`（json 输出同样用 format `fscan`），自动写入 CIDR、存活 `ip:` 及开放端口 note（无需手工重复抄写）。ingest 只按本题 scope/`currentTargets` 过滤，`excludedTargets`/`oldTargets` 不写入。命中的弱口令立即 `fgs_publish(action=credential)` 入库；仅确证可利用服务另建 `service:` 并附极简短词 note。
- **与 `credential-spray` 分工**：`fscan` 负责网段一次性普查与默认常见弱口令快检；未命中或需要四层优先级字典 / `gen_candidates.py` 环境线索衍生口令做定向校验时，交 `credential-spray`。

## 单目标端口/目录/vhost（直接调用 nmap / ffuf）

```bash
# 端口与服务指纹（默认 -Pn 避免容器/内网禁 ICMP 误判离线；经 proxychains4 代理时加 -sT）
nmap -Pn -sV -oX scan-ports-<slug>.nmap.xml <target>
# Web 目录发现
ffuf -w "$REDX_WORDLISTS_DIR/SecLists/Discovery/Web-Content/common.txt" \
  -u http://<host>:<port>/FUZZ -of json -o scan-dir-<slug>.ffuf.json
# Virtual Host 发现（先测一次随机子域获取基线响应长度填 -fs）
ffuf -w "$REDX_WORDLISTS_DIR/SecLists/Discovery/Web-Content/common.txt" \
  -u http://<host>:<port>/ -H "Host: FUZZ.<domain>" -fs <baseline-size> \
  -of json -o scan-vhost-<slug>.ffuf.json
```

## 结果收割

- **端口**：直接调用 `ingest_scan({format:"nmap-xml", path:"<output.nmap.xml>", target:"<CIDR>"})` 写入攻击面图。ingest 把开放端口写入对应 `ip:` note，不手抄端口表，也不为每个开放端口建 `service:`。扫描网段时把 target 填成该 CIDR。
- **目录 / vhost**：读取输出 JSON 的有效命中项，对高价值新入口继续跟进；完整输出保留在工作目录并通过 `evidence[].path` 引用，`fgs_publish(action=fact)` 仅提交增量结论。
- `ingest_scan` 会写一条不唤醒 Planner、不挂本 Step 的扫描汇总 Fact；扫描行为本身仍不是结论 Fact。确认新服务、新入口或新版本后再提交结论 Fact；`finish_step` 需要结论 Fact，扫描汇总 Fact 不够。
