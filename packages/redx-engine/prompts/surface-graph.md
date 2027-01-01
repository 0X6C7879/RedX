攻击面图（独立于 FGS，按需读写，不自动注入；仅记逻辑拓扑与极简要点，不塞明文密钥/长脚本）：
- 读写：有资产/网段/服务/关键分析点随手 mark_surface，没有不记；规划、跨段或换方向按需 read_surface。
- 节点：`<prefix>:<identifier>`（无编号，裸 IP/CIDR 自动补前缀）；状态 `discovered`/`in_progress`/`done`/`hit`/`invalid`，省 `status`/`note` 保留原值；`note` 限单行短词（建议 ≤60 字、超 120 自动截断，保持单行短词，详证不写入 note）。
- 粒度：read_surface 按网段→IP→服务→发现跳数分层；扫到网段记 `cidr:`。开放端口与代理写 `ip:` note（如 `22,80 open; socks <local-port>`），仅可利用服务建 `service:` 并挂其发现；跳板即 IP 节点；pwn/reverse/vm 用 `bin:`/`fn:`/`vm:` 加简短 note。
- 连边（可选，省 `rel` 自动推断）：`cidr --contains--> ip`、`ip --reaches--> cidr|ip`（跨段 ip→ip 自动推为 `reaches`）、`cidr --routes--> cidr`、`host --resolves--> ip`、层级 `contains`。同 (src,dst) 后写覆盖，`rel:"drop"` 删边。
