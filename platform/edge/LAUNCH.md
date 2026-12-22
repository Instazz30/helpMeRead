# Alibaba Cloud Linux 3.2104 上线与私网演练

适用单机部署。先准备读者站点和发信测试，再独立开通管理网络。这里的命令用于目标机或指定离线环境，仓库回归只在本机执行。开发环境继续用 `platform/dev.py`。没有实际批准前不改生产策略、不对外发信、不重启现有服务。

## A. 先准备公网读者站点

**现阶段可以先做 SMTP 配置。** 不需要先安装 Tailscale。私网未验收时用[仅公网示例](sites.public.example.json)，`admin` 保持 `null`。Java 显式设 `READER_ADMIN_ENABLED=false`、`READER_ADMIN_WRITES=false`，省略私网域名和令牌。原有验证器密钥必须保留。不启用私网单元和定时器，不创建 `/etc/hmr/admin.enabled`。

### 系统和程序

- 按[阿里云 Python 说明](https://help.aliyun.com/zh/alinux/support/install-a-newer-python-3-on-alibaba-cloud-linux-3)另装 `python3.11`，保留系统 Python。按 [Apache SSL 说明](https://help.aliyun.com/zh/ssl-certificate/how-do-i-install-the-mod-ssl-so-module-on-an-apache-server)确认 `httpd`、`mod_ssl`。核对 `cat /etc/os-release`、`systemctl --version`、`httpd -v`、`httpd -l`、`rpm -ql httpd mod_ssl` 和实际模块目录。模板按 systemd 239 设计，默认 `/usr/sbin/httpd`、`/usr/lib64/httpd/modules`，实际路径不同时同步修订服务和预检单元。不要额外启动发行版默认站点。保留 SELinux 和防火墙，若被拦截按审计记录核准所需的最小权限。
- 安装 Java 21、MySQL 8 及 Node.js 22.16+。确认 `/usr/bin/java` 和服务账号 PATH 内的 `node` 版本。复核数据库备份、文件及删除账本恢复演练和告警接收人。只使用[生产构建和预检](../README.md#生产模式与预检)，不要把开发数据或本机依赖目录打包上传。
- 由部署方维护 `/opt/hmr/edge`（本目录的程序、模板及依赖清单），`/opt/hmr/app`（同版 `reader-platform.jar`、`agent/`、`parser/`、`web/` 和共享模块）。服务账号只读。网关依赖使用 `python3.11 -m venv /opt/hmr/venv` 和 `/opt/hmr/venv/bin/python -m pip install -r /opt/hmr/edge/requirements.txt`。Agent 依赖另建 `/opt/hmr/agent-venv`，按[内部服务部署](../README.md#内部服务与凭据轮换)安装 Python、Node 依赖并解包 PDF 资源。不要将离线签发库、CSR、开发邮箱或密钥放进应用目录。

若使用本轮本地生成的候选包，先核对随附的 SHA-256 并解包到新的受限暂存目录，核对包内 `SHA256SUMS`。`app/` 对应 `/opt/hmr/app/`，`platform/edge/` 对应 `/opt/hmr/edge/`。`platform/` 下的部署工具和说明用于受控运维，禁止映射为静态站点。包内无真实配置、设备私钥、数据库或运行时依赖，仍需在目标机按上文安装运行环境。以下示例从解包目录或源码根目录执行，服务器安装后按对应路径调整。

### 账号与文件

每个服务使用一个同名、禁交互登录的独立系统用户和组。无需给代理登录权限或 Tailscale 管理权限。以下是 [systemd 模板](systemd/)的固定布局，实际变更路径须同步核对权限和单元。

| 账号 | root 持有的单独环境文件 | 需要的文件与目录 |
| --- | --- | --- |
| `hmr-java` | `/etc/hmr/java.env`，按生产预检逐项填入 | `/opt/hmr/app/reader-platform.jar`。数据、独立删除账本及告警分别挂载到 `/var/lib/hmr-java/` 下不同子目录，权限 `0700`。变更位置须同步调整 `ReadWritePaths` |
| `hmr-agent` | `/etc/hmr/agent.env`，仅生产模式、双向服务凭据、回环地址、解析资源和所需模型配置 | `/opt/hmr/app`。模板使用 `READER_AI_TRACE=false`，解析依然可用。启用诊断时另设 Agent 专属目录和 `READER_AI_TRACE_DIR`，在单元覆盖文件增加对应的 `ReadWritePaths` 并实测权限。无数据库、SMTP、代理和用户文件权限 |
| `hmr-public` | `/etc/hmr/public.env`，仅 `READER_MODE=production`、`READER_PORT`、`READER_PUBLIC_URL`、`READER_PROXY_TOKEN` | `/etc/hmr/public/server.crt` 和 `server.key`，只绑定公网对应的本机 IPv4。仅此单元获低端口绑定权限 |
| `hmr-admin` | `/etc/hmr/admin.env`，仅 `READER_MODE=production`、`READER_PORT`、`READER_ADMIN_URL`、`READER_ADMIN_PROXY_TOKEN` | 私网证书、设备清单和策略见 C 节。管理使用 9443 或其他获准的非特权端口 |

环境文件由 root 持有，权限 `0600`，只供 systemd 注入。`/etc/hmr` 由 root 管理，服务只有穿越权限。`sites.json` 不含密钥，两代理可读，只有 root 可修改。`public/`、`admin/`、`tls/` 分属 root 和相应代理组，目录 `0710`，源凭据为普通文件 `0640`，不能跨组可读。启动器将所需文件复制进各自 `/run/hmr-*` 的临时目录，副本限制为 `0600`。开发脚本直接调用 `gateway.py` 的目录权限仍按[原手册](README.md)执行。禁止从 Java 全量环境启动代理。

### SMTP 与上线顺序

1. 准备服务商名称、SMTP 主机、端口、STARTTLS 支持情况、已验证发件地址及可收信的申诉邮箱。按服务商说明核对域名、SPF、DKIM、DMARC、退信、沙箱收件限制及发送额度。密码或专用授权码仅在服务器密钥系统或 Java 私有环境文件填写。无需通过聊天提供。
2. Java 中配置 `READER_SMTP_HOST`、`READER_SMTP_PORT`（默认 587）、`READER_SMTP_FROM`、`READER_SMTP_USER`、`READER_SMTP_PASSWORD`、`READER_APPEAL_CONTACT`、`READER_SECURE_COOKIE=true`，彻底移除 `READER_MAIL_DIR`。当前实现要求 STARTTLS 和证书主机名校验。若只有 465 隐式 TLS，先确认兼容方案。
3. 在隔离预发布环境运行 Java 和 Agent 独立预检，核对退出码及 `production` 标识。预检不发送邮件。安装经审核的单元到 `/etc/systemd/system`，不要覆盖既有服务。以下为目标机验证和试运行顺序，先限制访问来源，核准停机、迁移及发信范围。若已有实例或端口占用，先制定切换计划。

```sh
systemd-analyze verify /etc/systemd/system/hmr-*.service /etc/systemd/system/hmr-renew.timer
systemctl daemon-reload
systemctl start hmr-check@public.service
systemctl start hmr-agent.service hmr-java.service
systemctl start hmr-public.service
systemctl is-active hmr-agent.service hmr-java.service hmr-public.service
```

4. 复查启动日志、实际监听和 TLS 信任链。在获准的测试邮箱完成邀请、注册验证码、登录、密码找回、旧码失效、失败重试和退信演练。核对上传、解析和读取，确认公网不能获取管理资源、内部回调或直达内部端口。确认管理入口未启用。验证及人工批准后才为这三个服务设置开机启动、放通读者站点。公网 HTTPS 证书的自动续期由所选证书服务负责，更新证书与私钥后先做公网预检，再 `systemctl try-restart hmr-public.service` 并复查证书。私网定时器不处理公网证书。

## B. 设备证书签发与撤销

使用独立离线签发机和受限的加密存储。下例从仓库根目录运行，`python3.11` 指安装了 [cryptography](https://cryptography.io/en/latest/x509/tutorial/) 的专用解释器。所有路径均为示例，目录必须在仓库外，`/secure` 代表本地受保护的挂载点。签发机不需要服务器登录权限。

1. 在主力 Mac 和备用设备分别生成新的不可导出私钥和 PEM 证书请求。支持 P-256、P-384 或 RSA 2048 位以上。Mac 可参考 [Apple CSR 说明](https://support.apple.com/guide/keychain-access/kyca2793/mac)，采用具有不可导出保障的密钥存储或设备管理流程。单有 CSR 不能证明密钥不可导出。只传送 CSR，设备侧另行核实 DER 内容的 SHA-256，核对设备归属及 VPN 地址。CSR 中的名称、权限及扩展不会被采纳。

```sh
openssl req -in owner-mac.csr -outform DER | openssl dgst -sha256
```

2. 离线初始化一次。工具仅在终端隐藏输入口令，要求至少 16 字节。专用 CA 有效期 1825 天，签发的客户端证书有效期 180 天。使用不同设备代号、地址和新密钥。命令中的 `CSR_SHA256` 代表经独立渠道核对的 64 位十六进制值。每次签发后将口令与离线账本分开备份，验证备份可恢复。

```sh
python3.11 -B platform/edge/device_ca.py /secure/issuer init
python3.11 -B platform/edge/device_ca.py /secure/issuer issue owner-mac 100.80.0.21 /secure/owner-mac.csr "$CSR_SHA256"
python3.11 -B platform/edge/device_ca.py /secure/issuer export /secure/release-001
python3.11 -B platform/edge/device_ca.py /secure/issuer status owner-mac
```

3. `issuer.db` 保存口令加密的 CA 私钥、证书历史与撤销时间。仅在签发工具退出后备份整个签发目录，禁止上传到服务器。导出到不存在的新目录。`clients/` 下按代号分发各自证书，导入生成请求的原设备，与原私钥配对。导出文件不含私钥。核对 `devices.json` 的每对地址和序列号，再由审批方独立完成 `tailnet.json`。审批截止时间应早于证书、任期和设备授权的最早到期时间。
4. 每台换证都要生成新私钥和 CSR。通过 `status` 查询未撤销的旧序列号，已过期也能查询。`renew` 在一个事务中撤销旧证并登记新证，失败会回滚。`revoke` 只接受指定代号和当前序列号。以下两项按场景任选，不能对同一旧序列号连续使用。

```sh
python3.11 -B platform/edge/device_ca.py /secure/issuer renew owner-mac "$OLD_SERIAL" 100.80.0.21 /secure/new.csr "$NEW_CSR_SHA256"
python3.11 -B platform/edge/device_ca.py /secure/issuer revoke owner-mac "$OLD_SERIAL"
```

5. **离线操作不会更新运行中的服务器**。设备丢失时先按[撤销流程](TAILSCALE.md)禁用网络、断开连接、关闭私网代理、撤销管理会话与必要席位。重新导出、复核审批和线上授权，更新服务器全套文件后预检并重启。不得恢复旧清单或旧撤销列表。最后一台撤销后导出为空，私网保持关闭。账本丢失或无法确认最新撤销记录时，封闭入口并重新建立可信 CA 和设备登记。

## C. 启用独立私网

1. 按[Tailscale 手册](TAILSCALE.md)建立专用网络，开启人员多因素、设备审批和受限授权。改用[带吊销检查的站点配置](sites.managed.example.json)，保留 A 节已经验证的公网地址与域名。私网用实际 `.ts.net` 主机名和节点 IPv4。两个进程都使用同版程序，旧版不识别新字段。审批人员按 `tailnet.py render` 和 `check` 复核控制台规则，不能把样例地址直接用于实际网络。
2. 将最新导出的 `device-ca.crt`、`device-crl.pem`、`device-certs.pem`、`devices.json` 与复核后的 `tailnet.json`、`tailnet-policy.json` 放入 `/etc/hmr/admin`。先停私网进程再成套切换。禁止上传 `issuer.db`、客户端私钥和离线口令。Apache 使用[客户端证书撤销列表](https://httpd.apache.org/docs/2.4/mod/mod_ssl.html#sslcarevocationcheck)。**撤销列表最长有效 30 天**，每次到期至少提前一周离线重新导出并安装，建议每 21 天执行。到期未更新会关闭私网。不要靠回拨时钟恢复。
3. 初次申请私网 HTTPS 证书前核实证书透明度披露并批准申请。`/etc/hmr/tls` 必须为 root 和 `hmr-admin` 组所有，权限 `0710`。确认 `tailscale status --json` 对服务用户可用，`tailscale0` 已启动且名称、地址匹配，CLI 支持 [cert --min-validity](https://tailscale.com/docs/reference/tailscale-cli)。由部署人员在目标机执行以下预检。首条命令会向 Tailscale 申请真实证书，仅在申请已获批准后执行。

```sh
/opt/hmr/venv/bin/python -B /opt/hmr/edge/operations.py renew
systemctl start hmr-check@admin.service
```

4. Java 启用独立私网域名和凭据，沿用管理密钥。先对隔离的预发布环境验证独立登录，确认已有有效绑定的管理账号。若首次初始化需绑定，按[初始化与恢复](../README.md#初始化交接与恢复)单独审批受控写入窗口。正式环境初始保持管理写入关闭。两个代理开关不替代 Java 预检。网络负责人确认边界后才由 root 创建 `/etc/hmr/admin.enabled`，再启动 `hmr-admin.service` 和 `hmr-renew.timer`。仅在验收后为二者设置开机启动。删除标志不会终止已经运行的服务，停用时必须显式停止。
5. 私网代理约每 10 秒复查一次节点和本机接口，命令超时也触发停止。systemd 故障后每 30 秒重试，只有检查恢复才会重新监听。该机制不能独立证明互联网路由、设备审批和防火墙状态。监控单元失败、反复重启和日志 `HMR_RENEWAL_DUE`，接入独立告警。设备、审批、CA 和私网 HTTPS 提前 30 天提示，撤销列表提前 7 天提示。更新本地运行快照须重启私网服务。
6. 每日定时器只处理私网 HTTPS。剩余不超过 21 天时申请新证，校验密钥、域名和有效期，验证通过再原子切换 `current` 并尝试重启正在运行的私网服务。`try-restart` 返回成功后，仍须检查进程持续运行且浏览器实际收到新证书。新证失败保留旧版本，已过期旧证允许重新申请。激活失败保留待重试标记。旧版本目录含私钥，复核新证生效后按密钥保留制度清理，勿公开挂载。

## D. 现场放行记录

[七项网络验收](README.md#现场验收记录)逐一实测，每次记录版本、时间、观察点和脱敏证据编号。以下均为现场待验，不能用本地回归替代。

| 观察点 | 通过条件 |
| --- | --- |
| 公网与普通私网 | 管理 TCP 端口不可达，Java、Agent、MySQL 等不能直连。控制台原生策略测试通过 |
| 主力 Mac | 核对 TLS 信任链，登录、动态码、角色操作、切换热点、退出成功 |
| 备用设备 | 持独立密钥完成登录。撤销主力后，旧设备不能重连。备用设备能退出全部管理会话并重新登录 |
| 故障演练 | 预发布环境验证节点离线、错地址、停服务、系统重启、证书轮换及恢复。私网不可用时读者仍可登录阅读 |
| 负责人复核 | 建议网络与应用负责人分别复核策略和账户恢复。正式 SMTP 首批测试、备份恢复、告警和回退均有记录 |

**紧急恢复**　用独立云控制台封闭管理网络，停止 `hmr-admin.service` 和 `hmr-renew.timer`，确认没有正在执行的续期任务，撤下启用标志并停用自动启动。按 A 节恢复公网配置和关闭两个 Java 管理开关，保留密钥、业务数据和审计，预检并重启。核对原登录失效、公网可用。此轮无新增业务数据库迁移。恢复旧程序不会自动撤销线上策略、证书或已提交操作。
