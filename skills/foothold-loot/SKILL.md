---
name: foothold-loot
description: "立足点后信息收集与权限评估：系统排查环境变量、配置文件、初始化脚本、源码连接串、备份归档、内网拓扑与本地权限配置，发现明文凭据立即 record_credential 入库。"
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

# Foothold Loot（立足点后的搜刮 + 提权）

一旦拿到任意立足点(SSH/WebShell/RCE),**先搜刮再爆破别处**:环境里的明文泄露几乎总比盲爆快。这是 credential-spray 第②层「找泄露」在已有立足点时的落地动作。拿到的明文立即 `record_credential` 入库(会回写 `$DSH_CREDS_FILE`),再横向复用到其他服务/主机。

## 用法

脚本在**立足点上**跑(上传或粘贴执行,不是本机)。长扫用 `run_in_background` 起,期间继续别的方向:

```bash
{baseDir}/scripts/loot.sh [--root /]        # 全盘搜刮(默认 /)
{baseDir}/scripts/loot.sh --root /var/www   # 限定目录,快
{baseDir}/scripts/loot.sh --selftest        # 自检(临时目录植入样例验证命中)
```

目标环境可能很精简,脚本对每个工具 `command -v` 守卫,缺了就跳过不报错。

## 搜刮清单（命中即 `record_credential`）

1. **环境变量与进程环境**：`env`、`/proc/1/environ`（容器/微服务常将数据库、后台口令或密钥直接注入环境变量）。
2. **配置文件与连接串**：`/app`、`/var/www`、`/opt`、`/srv`、`/home`、`/root`、`/etc` 下的 `.env`/`config.*`/`settings.*`/`*.ini`/`*.yml` 与源码连接串；`wp-config.php`/`.pgpass`/`.my.cnf`/`.netrc`（全盘扫描必须跳过 `/proc`、`/sys`、`/dev`、`/usr/lib` 等低信号或伪文件系统目录）。
3. **初始化/部署脚本**：`/entrypoint*.sh`、`docker-compose*.y*ml`、`Dockerfile`、`init*.sql`/`setup*.sh`。
4. **备份与归档**：`*.zip`/`*.tar.gz`/`*.sql`/`*.bak`/`credentials*`/`backup*`；发现加密归档后交由 `credential-spray` 流程处理，解包出的新凭据立即 `record_credential` 入库。
5. **用户痕迹与内网拓扑**：`~/.ssh/id_*`、`known_hosts`、shell 历史、`.aws/credentials`；同步查看 `ip a`、`ip route`、`/etc/hosts`、`ip neigh`、`ss -tulnp` 以发现内网子网与相邻服务（新内网段交 `network-tunnel` 建通道、`surface-scan` 测绘）。

## 提权面(枚举后按最省力路径走)

- **SUID**:`find / -perm -4000 -type f 2>/dev/null`——命中非标准二进制(如 `python3`/`find`/`vim`)直接查 GTFOBins 式提权(如 SUID python 读 root-only flag)。
- **sudo**:`sudo -n -l`(免密可用项)。
- **capabilities**:`getcap -r / 2>/dev/null`(如 `cap_setuid`)。
- **cron/定时**:`/etc/cron*`、`crontab -l`——可写脚本或 PATH 劫持。
- **可写敏感文件**:可写的 `/etc/passwd`、service unit、被 root 周期执行的脚本。

## 纪律

- 发现的明文**不论是否已验证**都立即 `record_credential`(secret 只填真实值,不写说明语);提权拿到的新身份也立即入库并用 `submit_fact` 记录复现路径。
- 搜刮产物存当前工作目录相对路径,`submit_fact` 只写结论(拿到哪个账号/哪条提权路径),完整输出填 `evidence.path`,不贴全量。
- 不碰平台/评分设施,不使目标崩溃。
