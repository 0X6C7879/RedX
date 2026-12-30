---
name: surface-scan
description: "攻击面测绘：端口/服务（nmap）、目录与 vhost（ffuf）后台并行扫描，避免重复扫已确证目标并自动隔离输出文件名，结果喂给 ingest_scan。"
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
- 严禁访问 `excludedTargets` / `oldTargets`；无新网段或新跳板证据时，不因其他方向受阻而回退派发大网段（如 `/16`）或全 65535 端口重扫。

## 后台非阻塞执行

脚本本身会运行至扫描结束，调用时**必须使用 `bash(run_in_background:true)` 启动**，不前台阻塞等待、不轮询。启动后立即在当前会话并行推进其他端口、接口审计或配置核查，收到完成通知后再收割结果。

## 用法

```bash
{baseDir}/scripts/scan.sh ports <target> [--out FILE] [-- <额外 nmap 参数>]
{baseDir}/scripts/scan.sh dir   <http://host[:port]> [--wordlist W] [--out FILE] [-- <额外 ffuf 参数>]
{baseDir}/scripts/scan.sh vhost <http://host[:port]> --domain D [--fs N] [--wordlist W] [--out FILE] [-- <额外 ffuf 参数>]
```

- 默认按 `<mode>-<target>` 自动生成独立输出文件名（`scan-ports-<slug>.nmap.xml`、`scan-dir-<slug>.ffuf.json`、`scan-vhost-<slug>.ffuf.json`），支持同目录并行跑多个目标而互不覆盖。
- `ports` 模式默认带 `-Pn`（避免容器/内网禁 ICMP 时误判主机离线）；经代理（如 `proxychains4`）扫描时附加 `-- -sT`。
- `--dry-run` 仅打印最终命令便于核对。

## 结果收割

- **端口**：直接调用 `ingest_scan({format:"nmap-xml", path:"<output.nmap.xml>"})` 写入攻击面图，不手抄端口表。
- **目录 / vhost**：读取输出 JSON 的有效命中项，对高价值新入口继续跟进；完整输出保留在工作目录并通过 `evidence.path` 引用，`submit_fact` 仅提交增量结论。
- 扫描行为本身不是 Fact；仅当确认新服务、新入口或新版本时才提交 Fact。

## 默认字典

- 目录与 vhost：`$REDX_WORDLISTS_DIR/SecLists/Discovery/Web-Content/common.txt`（vhost 需配合 `--domain` 与 `--fs` 基线过滤误报）。
