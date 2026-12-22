# Tailscale 管理网络

D3.6.5.1 适用于**项目专用的 Tailscale 网络**。同机部署继续用[双入口代理](README.md)。Tailscale 客户端与设备审批由网络负责人管理，项目只生成和比对本地策略，既不持有控制台令牌，也不会变更线上规则。生产开通前保留独立的云控制台恢复路径。本机开发继续使用 `platform/dev.py`。

阿里云生产安装按[上线与接管手册](LAUNCH.md)使用[托管模式](sites.managed.example.json)，私网另需设备证书清单和有效的撤销列表，管理端口使用 9443 等非特权端口。下方配置保留为现有 Tailscale 部署的通用模式。

## 1. 先建立设备边界

1. 在身份服务启用[多因素登录](https://tailscale.com/docs/integrations/identity)，在 Tailscale 控制台开启[新设备审批](https://tailscale.com/docs/features/access-control/device-management/device-approval)。清点原有成员、已批准设备、预授权密钥、共享和路由。先关闭管理端口，保持私网代理停止。只在独立网络操作，不能把下文的整份策略覆盖到其他业务共用的网络。
2. **服务器**使用 Linux 的 `tailscale0` 接口。核对服务器身份再审批，在控制台和主机上核对实际分配的[节点地址](https://tailscale.com/docs/concepts/ip-and-dns-addresses)。公网代理继续绑定另一张网卡的地址。私网代理直接绑定 Tailscale IPv4 和 HTTPS 端口。禁用本项目的 Funnel、Serve、出口节点、共享、子网中转和第二跳代理，保留设备源地址。不要把内部服务改绑到 Tailscale 地址。
3. **主力 Mac 和备用设备**逐台登录，审批前比对设备归属、节点标识、系统更新、磁盘加密和锁屏设置。每台单独登记地址和客户端证书，私钥不出设备。账号相同也要分开审批。未登记的新电脑不得沿用原设备地址或证书。换机、重装或重新加入后重新核对地址和所有权。
4. 私网域名可使用 MagicDNS 分配的完整机器名，例如 `https://ops-01.sample-net.ts.net:9443`。以实际完整域名为准，Java 的 `READER_ADMIN_URL` 和私网代理保持一致。使用 [Tailscale HTTPS 证书](https://tailscale.com/docs/how-to/set-up-https-certificates)时，机器域名进入公开证书透明度记录，使用无敏感信息的名称并安排磁盘证书续期。设备客户端证书仍按[专用 CA 流程](README.md#设备登记与撤销)管理。模板只监听 IPv4，确认客户端能解析并连接该 IPv4，未启用的 IPv6 路径也要实测。
5. 云安全组不放行管理端口。主机防火墙只允许来自 `tailscale0` 的已登记单个源地址到本站私网地址的管理 TCP 端口，拒绝其他接口和源地址，核对 IPv6。Linux 上检查 [Tailscale 自动添加的过滤规则及顺序](https://tailscale.com/docs/reference/netfilter-modes)，实测本机限制生效。即使设备通过审批，也不应直连 Java、数据库、Agent 或解析服务。

## 2. 准备配置并离线生成

以下文件使用同一套合成样例。真实配置和审批台账放在仓库外。先在受限工作目录内准备，审批人员在控制台逐项核实，使用代号代替姓名和邮箱。

| 文件 | 内容和检查 |
| --- | --- |
| [sites.json](sites.tailscale.example.json) | `admin.network` 必须为 `tailscale`。私网使用 `100.64.0.0/10` 内的单个节点地址，排除[保留地址](https://tailscale.com/docs/reference/reserved-ip-addresses)。公网不能绑定这一地址池。管理端口取自来源，缺省 443，不能是 Java 端口、22、80、3306、3307 或 8101 |
| [devices.json](devices.example.json) | D3.6.4 的设备地址与证书序列号配对，最多 128 台 |
| [tailnet.json](tailnet.example.json) | `server` 锁定获批私网地址和端口。`operators` 列出获准人员代号。`devices` 逐台记录唯一代号、人员、地址、证书序列号、已审批、合规及 UTC 截止时间。`blocked` 填 1 至 128 个不应获权的对照地址，可包含被撤销地址。该列表用于拒绝测试 |
| [tailnet-policy.json](tailnet-policy.example.json) | 仅包含地址别名、单条授权和原生策略测试。不得包含人员代号、证书序列号、密钥或业务数据 |

`approved` 和 `compliant` 均须为布尔真，且审批台账必须与证书清单完全配对。`until` 采用 `YYYY-MM-DDTHH:MM:SSZ`，建议不晚于任期及设备证书到期日。台账由审批方维护，不能由申请设备自填。**工具校验人工核对后的快照，不会查询在线身份、合规状态或防火墙。** 注册身份变化、地址重分配或人员离任时，必须立即执行撤销。示例审批日期仅供演示，过期后需在独立副本填入重新审批的时间。

在项目根目录运行以下命令，示例目录由部署人员提前创建并限制为 `0700`，输入文件已经按上述名称准备好。

```sh
python3 -B platform/edge/tailnet.py render /etc/hmr/sites.json /etc/hmr/admin/devices.json /etc/hmr/admin/tailnet.json /etc/hmr/review/candidate.json
python3 -B platform/edge/tailnet.py check /etc/hmr/sites.json /etc/hmr/admin/devices.json /etc/hmr/admin/tailnet.json /etc/hmr/review/candidate.json
```

`render` 只新建文件，权限 `0600`，不会覆盖已有策略。`check` 对比整份严格 JSON，包括地址、授权和测试。重复字段、额外 ACL、通配授权、旧设备、额外字段、缺失测试等均拒绝。JSON 对象键顺序可变，列表顺序必须保持一致。输入不支持 HuJSON 注释或尾随逗号。检查失败退出码为 2，保持入口关闭并排查，禁止回退到未检查的旧文件。

## 3. 在控制台验证

- 先保存已验证的原配置和带外恢复方式。打开专用网络的访问控制编辑器，逐项复核候选策略。授予已登记单机地址到管理服务器的一个 TCP 端口，未授予其他 TCP、UDP 权限。不要把组、用户或全体成员追加到来源，也不要保留默认全通 ACL。多项授权会累加。Tailscale 允许相关 ping，不能用 ping 判断管理服务是否开放。详见[授权语义](https://tailscale.com/docs/features/access-control/grants/grants-explained)。
- 在获准的测试网络验证[原生策略测试](https://tailscale.com/docs/reference/syntax/policy-file)。示例含六条，覆盖主力、备用、未登记对照地址、内部端口、UDP、设备之间及服务器反向新建连接。拒绝断言用来检查规则，不会直接阻断流量。其他内部端口仍由单端口授权范围排除，按部署清单另行实测。任何测试失败都不发布。
- 控制台保存后复核生效的完整策略，对读回的等价严格 JSON 再运行 `check`。记录策略版本、时间、审批人和脱敏测试结果。只有确认一致后才将复核通过的副本交给私网进程，命名为 `/etc/hmr/admin/tailnet-policy.json`，与 `tailnet.json` 一起放到私网凭据目录。保持文件仅对应账号可读，禁止软链接。公网进程无需这两份文件。
- 按[启动说明](README.md#分开配置与启动)分别预检。两端检查共享站点，私网 `check` 和 `serve` 还核对审批与本地策略副本。删除网络标识却保留任一策略文件会被拒绝。旧版程序不认识新站点字段，先升级两个代理程序再切换配置。Java 和数据库无需迁移。
- 先在预发布环境完成[七组现场验收](README.md#现场验收记录)，特别验证同账号未登记设备无法建立管理 TCP 连接、Mac 切换网络、备用设备接管、旧设备撤销、隧道中断及恢复。只在批准范围内使用合成账号。保留控制台、网络和应用三类证据。离线比对不能证明线上策略已生效。

## 4. 到期、撤销与恢复

- 运行中的 Apache 按 UTC 在每次请求时检查设备截止时间。到期后该设备的下一次请求被拒绝，其他未到期设备仍可使用。若清单含过期设备，私网进程下次预检或启动将失败，须在到期前更新或移除。时间控制依赖主机时钟。**截止时间不会自动改写 Tailscale 规则、断开已有连接或撤销应用会话**。
- 丢失、离任或不合规时先在 Tailscale [移除设备](https://tailscale.com/docs/features/access-control/device-management/how-to/remove)，收回人员权限、阻断主机访问并清理连接。停止私网代理，撤销应用会话和必要的管理席位，吊销证书。同步删除两个清单中的设备，将其地址列入 `blocked`，重新生成、验证并应用策略，再预检启动。旧地址分配给新设备前须另外审批并更新对照地址。
- 最后一台移除时保持私网关闭，在控制台撤掉现有授权并确认默认拒绝，不能依赖空清单自动改写线上规则。隔离失败时按[恢复流程](README.md#现场验收记录)封闭管理入口、关闭两个管理开关。恢复公网可使用 `admin: null` 的站点配置。重新启用前用最新名单做全套验收，禁止直接恢复含离任设备的策略。
