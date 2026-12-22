# Spring Boot 账号与资料库

这是多用户平台第一阶段的基础实现。服务使用 Spring Boot 4.0.10、Java 21+、Spring Security、Spring Session JDBC、Flyway 与 MySQL InnoDB。资料库和阅读器由同一套 React 前端构建，由服务在同域提供。

## 已实现的操作

读者登录和创建账号后自动登录均要求主动勾选[用户服务协议与隐私政策](../frontend/src/home/ReaderAgreements.jsx)。点击协议可分别阅读，返回时保留表单。请将 `READER_OPERATOR_NAME` 配置为可公开的运营主体名称，未设置时显示站点域名。匿名读者的 CSRF 响应会公开该名称和 `READER_APPEAL_CONTACT`，请使用对外联系邮箱。私网管理登录独立，已有登录会话不受影响。

页面和服务端需配套升级，旧登录页面须刷新。服务端逐次验证表单中的当前协议版本，不新增长期同意记录。上线前请运营与法务核对主体、联系方式、外部服务接收方与授权、存储地、保留期限和留证要求。撤回时恢复上一版 JAR 与页面，旧接口会忽略多余的表单字段。不涉及数据库迁移。标签保存在本次浏览器会话中，按账号分开，旧版页面会忽略它们。

受邀邮箱验证注册、密码登录、改密与找回、退出、申请和撤销注销。注册在一个事务中创建账号与独立资料库。密码使用带随机盐的 PBKDF2 哈希，Spring Security 处理认证和会话轮换，写接口启用 CSRF 校验。

首页的 helpMeRead 字母会跟随鼠标响应。登录或注册成功后，纸页变成当前账号选用的读者证并飞向右上角的账户入口，随后继续打开资料库、文档或搜索。自动款式与个人资料一样按累计阅读时长确定。开启系统的“减少动态效果”或暂时无法读取款式时，直接继续操作。

设备会话持久化到 MySQL，支持同一账号多设备登录、查看设备、撤销指定会话和退出其他所有设备。后两项要求当前密码，保留发起操作的登录。首页和资料库共享设备面板。设备接口使用会话 ID 的哈希标识，页面 Cookie 设置 HttpOnly 与 SameSite=Lax。

资料库支持创建、置顶、重命名和删除文件夹，上传 PDF、UTF-8 Markdown、DOCX，按名称查找、按文件夹筛选、分页、下载、重命名、移动、删除。文档和文件夹操作都从当前登录账号推导资料库范围。文档修改与删除携带 revision 检测并发冲突。文件下载保留上传原字节，上传会核对基础文件格式并计算 SHA-256。

资料库和阅读器共用一键星标。收藏页按收藏时间倒序排列文档图标，可搜索文件名和正文。文件夹独立管理，同一篇文档可加入多个文件夹。删除文件夹保留文档与星标，删除文档会级联移除其分类和星标。

首次升级到 V22、V23 前先停止旧版应用写入。迁移将原有归属导入 `folder_documents`，把收藏文件夹转入 `folders`，保留 ID、置顶时间、空夹和所有星标。同名时给转入的文件夹追加「（收藏）」「（收藏2）」等后缀。未归类的星标不生成虚拟文件夹。旧收藏夹表与旧星标分类字段保留供核对，新页面不读写这套分类。旧版收藏夹接口下线，已打开的旧页面需刷新。迁移后请核对文档数、星标数、文件夹总数及两类归属总数，禁止新旧服务同时写入。

宽度不超过 700px 时，资料库用三个标签切换全部文档、文件夹和收藏。左上角菜单与桌面侧栏提供统一的文件夹入口和学习记录，具体文件夹在文件夹页展示。横滑切换会避开屏幕左右边缘各 28px。首页保留最近读过的至多 8 份文档和置顶的普通文件夹。

学习记录按当前账号的文档分组，跨版本计数。一级列表显示文档与总条数，搜索后附加匹配条数。进入文档时继承搜索词，二级列表只检索该文档，返回时恢复一级列表的搜索词。页面和服务须配套更新，已打开的旧页面应刷新。无需迁移数据。

- 我的笔记按阅读器的合并规则计数连续高光，注释逐条计数。可检索注释与标记原文。
- AI 对话按提问逐条检索提问及回答正文。只返回用户提问与回答命中提示。分支继承的同一问答仅计一次。打开列表不会请求模型。
- 我的待办检索待办文字和原文摘录，优先列出未完成的条目。高光、注释和会话链接保留原文版本，待办链接指向文档内的对应条目。

点击资料库中的文档所在行即可打开阅读器，支持 PDF、Markdown、DOCX。划词解释、带选区提问、当前文档问答、摘录与回答引用均通过 Java 的账号权限校验。解析快照、段落、选区、问答、引用与 Markdown 内容版本存入 MySQL，刷新或在同账号其他会话中打开后可恢复。

右侧阅读助手分为 TODO、Q&A、锚点三个独立折叠栏目。TODO 按文档保存，支持添加、完成与删除，访问时校验账号归属，修改通过 revision 检测并发冲突。Q&A 合并划词讲解和提问记录，锚点显示保存的原文选区。浏览器记住各栏展开状态，新生成的记录会展开对应栏目。

划词后可点「添加待办」，保存问题及其不可变解析快照、UTF-16 原文范围与原文摘录。Java 在一个事务中校验选区并创建 TODO，不向锚点栏重复写入记录。点击待办通过独立 source 接口重新校验账号、文档、快照和范围，沿用引用的高亮及 Markdown 版本映射规则。「设置锚点」用于单独保存原文位置。

划选原文会附到侧栏输入框，读者可在发送前移除。点「问这段」打开助手，点「解释」直接发送。TODO 的「问助手」会把问题和已验证的选区一起发到同一对话，完成状态仍由读者手动更新。回答及引用保存到 Q&A。选区与高亮持续使用服务端快照。对话显示最近八轮问答，历史回答可在 Q&A 打开。Java 会从当前已授权的文档版本和分支加载近期问答与滚动摘要，窗口有空位时再匹配早期相关问答。打开该版本的历史问答并追问时，`history_through` 限定可见的会话范围。兼容显式提交最多五条历史回答 ID。

V24 为账号学习偏好增加称呼和版本号。显式自述产生的更新经助手校验后与问答一起保存。当前账号的学习偏好跨文档生效，原始问答和摘要仍有文档版本和分支边界。详见[长期学习偏好](../AGENT_CONTEXT.md#长期学习偏好)。

Markdown 提供「阅读 / 编辑 / 边阅读边编辑」切换栏。实时预览在浏览器中渲染草稿，保存时继续由服务端生成正式快照，切回阅读后进行划词问答。宽屏为左右两栏，窄屏为上下两栏，快捷键保存会保持当前编辑模式。

阅读进度按账号和文档存入 MySQL `reading_positions`，绑定解析快照、原文条目和 UTF-16 偏移，PDF 还支持纯页内位置。打开文档时恢复一次，恢复过程、空闲页面和侧栏布局变化不会主动保存顶部。滚动停止 850ms 后同步，连续滚动每三秒补存，离开页面使用携带 CSRF 的 keepalive 请求补存。失败队列仅存数字位置，按账号和文档隔离到浏览器；重新打开时只有其基础 revision 与云端一致才恢复，避免旧缓存覆盖其他设备的位置。

服务端校验账号、文档及位置范围。写请求携带 revision、页面客户端 UUID 和递增 sequence：相同请求幂等，同一页面的前进补存可合并，其他设备必须基于当前 revision 写入。冲突时读取新序号，不移动当前页面，也不自动重放过期位置，下一次主动阅读再同步。旧版本引用不覆盖最新版进度。用户滚动、目录或引用导航发生后，延迟返回的进度恢复不会覆盖用户操作。

进度读取在后台进行，超时不会阻止阅读和划词。文档在其他设备更新后，旧页面会暂停补存并提示从资料库打开最新版。失败队列在用户返回已同步位置时取消，避免重试过期地点。响应的 currentVersion 标记请求的快照是否仍为当前版本。

资料库列表返回 `readingPercent`、`lastReadAt` 和 `readingVersionId`，在一条查询中关联当前账号的阅读记录，不返回全文或原文坐标。百分比按保存位置所在的页/段及其内部比例估算，不表示累计读完的内容；未开始为 null。`reading_activity` 将上次阅读时间和恢复坐标分开保存：客户端在当前版本阅读视图就绪后提交一次访问记录，成功的进度补存也更新阅读时间，重复补存和历史版本查看不更新时间。GET 列表保持只读并禁止缓存，`view=recent` 由数据库按阅读时间排序后分页，支持文件夹和名称过滤。访问记录及进度都随文档/账号删除回收。

`reader_preferences` 按账号存储主题、字号和阅读宽度，随账号删除回收。默认值为 system / 17 / standard，主题允许 system、light、dark，字号允许 15、17、19、21，宽度允许 compact、standard、wide。PATCH 只包含实际修改项，携带 accountId、revision、页面 clientId 和单调递增 sequence；同页较新补存可前进，重复请求幂等，跨设备的过期 revision 返回 409，前端读取新状态后仅合并本页仍未同步的显式修改。accountId 必须匹配登录用户，避免账号切换后旧页面写入另一账号。

阅读器后台读取设置，网络失败不会阻止正文加载。平台不使用旧版未分账号的 localStorage 设置；本地原型继续使用设备设置。设置变更原地重排，不替换原文节点，并保存/恢复可见字符；正在划词时延后应用返回的云端设置。设置布局不会另写阅读进度。移动端菜单固定在屏幕内并可滚动，选择控件使用至少 16px 字号。重新进入页面或返回可见标签时读取最新账号设置，系统主题按当前设备生效。失败修改保留在当前页内存中，可恢复连接后或手动重试；离开页面使用 keepalive 补存。

上传完成后，Java 在同一事务中登记版本和 MySQL 解析任务。后台工作进程将文件发送给内部解析服务，固定版本的 PDF.js、Marked、Mammoth 生成文本、版面与安全的文档结构。Java 核对文件哈希、解析器和位置边界，构建段落与 ngram 全文索引，在一个事务中发布快照并标记 ready。

发布时同步构建 `reader_sections` 和 `reader_paragraph_items`，保存标题层级、段落范围及 `body_start16` 到文本层条目的映射。Markdown/Word 从安全渲染树恢复标题；PDF 从书签取章节，没有书签时按页组织。`structure_version` 支持旧快照后台回填，原有 parse/paragraph/anchor ID 不变。段落数量和正文字符统计保存在快照元数据中，避免每次提问扫描所有段落来判断预算。

问答初始请求发送问题、选区、有限的近期问答、会话摘要、文档统计及 `context_id`。当前解析版本的文件名和最多六个章节标题节选也会提供给 Agent 作路由提示，旧版缺少这两项时仍能提问。累计至少三轮更早的未压缩问答时，Agent 会分批合并进滚动摘要。摘要和问答一起保存，压缩暂时失败时继续使用旧摘要及近期对话，原问答仍可从 Q&A 查阅。Java 保存一个 300 秒的随机能力凭证，绑定用户 UUID、发起会话、安全版本、文档和解析快照，结束即撤销；Agent 使用配置的 `READER_JAVA_URL`（默认 http://127.0.0.1:8080）及内部令牌回调原文工具。工具提供 list_sections、search_document、read_passages，以及仅供短文初始化使用的 read_short_document。回调固定路径 `/api/internal/reader-tools` 独立校验内部 Bearer 令牌，普通登录会话不能授权；只有这一条内部路径免除 CSRF，用户写接口保持原有 CSRF。

工具读取前后、流式输出和答案或个人偏好提交前复核会话及账户状态。等待模型时每秒检查撤销，尝试取消上游调用，已发出的材料无法收回。工具每次重新校验文档权限，不接受跨文档目标，段落和章节 ID 必须属于绑定快照。单次问答最多 18 次工具读取，约 36,000 字符的累计返回预算并留有结构开销硬上限；DeepSeek 最多两轮自主补查，每轮至多三个工具。初始上下文和原文工具返回都不包含渲染树。`reader_answers.tool_trace` 记录工具名、返回量及段落 ID，不保存能力凭证或内部令牌。提交前再次检查文档归属，引用片段必须来自本次实际读取结果，再定位和验证原文范围。

资料库 `q` 同时匹配名称和当前版本正文，返回 `bodyHits`（每文档最多三项，含片段、实际匹配文字、章节、页码/段落、parse_id、paragraph_id、version_id）。批量查询避免逐文档往返。索引无可用字面候选时回退到个人资料库内的字面匹配，支持 AI、is 等短词。点击命中通过 search-hit 接口重新授权并生成精确范围，支持跨文本节点的 UTF-16 高亮。链接固定命中版本，编辑后新列表不再命中过时正文，旧链接仍能定位历史原文；不会被自动进度恢复覆盖。

电脑、手机和平板读取同一份服务端快照。PDF 的文字层直接使用服务端 text content，页面图像继续由 PDF.js 渲染。Markdown 和 DOCX 根据服务端保存的元素树与文本节点 ID 重建正文。客户端逐条核对渲染文字和快照，划词与引用始终使用该版本的 UTF-16 范围。

解析任务保存在 MySQL，具有 queued、running、ready、failed 状态。单次执行持有 300 秒租约和独立凭证，工作进程中断后可重新领取，旧执行者的结果通过租约校验失效。临时连接错误最多自动尝试三次，两次尝试间隔 10 秒。资料库显示处理状态，失败后可点“重试解析”。

迁移会为已有版本补建服务端快照。旧解析记录、问答和引用继续保留，原文本条目完全一致时，为旧快照补充对应渲染数据。同版本的引用可定位到统一快照，存在布局差异时保留历史记录并明确报告迁移冲突。

Python FastAPI 服务位于 `agent/`。默认运行 LangGraph 主图和按需调用的文档工具子图，通过 LangChain 调用 DeepSeek。首次复核发现证据不足时，可在原有授权范围内补查一次再修正。引擎开关及验证命令见[问答执行与回退](../AGENT_CONTEXT.md#问答执行与回退)。阅读助手默认把最近五轮问答的摘录交给模型，按需补充更早的相关信息、原文或公开资料。模型可以在同一问题中同时选择回顾会话、阅读原文和检索公开资料。复合问题和模型标记需复核的回答会增加一次模型复核，修正后的回答也要复核。原文检索与网页搜索可以并行。网页搜索使用同一 DeepSeek 密钥和用于公开查询的检索词。代码讲解用 Markdown 标题、执行步骤和行内代码组织。Java 在同一事务中校验回答引用并保存，网页链接与原文回跳分别显示。[DeepSeek Search API](https://api-docs.deepseek.com/guides/search/index.html)

阅读界面的「解释」和「问这里」都使用 `/ask`。助手可以围绕选区补充原文没讲的原理、例子和可能原因。缺少可核对的引文时，允许保存独立解释和用户选区，无需创建虚假的引用记录。来源约束和重试策略详见[助手上下文说明](../AGENT_CONTEXT.md#原文和补充解释)。在项目根目录运行 `.platform/agent-venv/bin/python -m unittest discover -s platform/tests -p 'assistant_*.py'`，离线验证两个入口的资料选择、引用和失败恢复。

当前文件使用服务端本地目录，适合开发与单实例验证。C 阶段提供账户额度，S3 存储尚待接入。

## V25 身份升级

1. 升级前先保存编辑，备份数据库和文件目录，核对账号、读者号、资料库与版本归属。停止旧实例和解析任务领取，前后端一起升级。Flyway 需要修改表及创建触发器的权限。
2. [V25](src/main/resources/db/migration/V25__session_identity.sql) 保留原用户 UUID、密码、读者号及资料库，初始状态为 active。旧的邮箱登录会话全部失效，需要刷新旧页并重新登录。邮箱仅用于登录和联系方式。账户冻结、停用、进入删除状态、邮箱或密码哈希变更时，数据库递增安全版本并清除会话。解冻后重新登录。A 阶段未提供变更状态的管理入口。
3. 已接收的文档在退出后继续解析。非活跃账户暂停领取，旧版本任务不能发布。恢复后按原任务租约重试，已运行的任务可能需要等待 300 秒租约到期。
4. 发生归属异常立即停写、阻断受影响读取并核对 UUID。优先在保留 V25 校验的版本修复。若要恢复升级前备份，先在隔离环境对齐文件及数据库、清除旧会话并核对新增数据。禁止让旧邮箱授权实例与新实例并行写入。只换回旧包不能恢复已撤销会话。

## B 阶段账户安全

平台默认采用指定邮箱邀请。显式设置 `READER_SELF_SIGNUP=true` 并重启 Java 后，读者从首页「登录 → 注册账号」输入邮箱，验证六位码后设置称呼和密码，成功后自动登录。已有邀请链接仍可用。两种流程都服从注册总开关。设回 `false` 并重启后，尚未提交的自助注册会被拒绝，已有账号仍能登录。首页与资料库的账户菜单可进入「账户与安全」，查看最近 30 天的活动、退出指定设备或其他全部登录、修改密码、查看存储用量和申请注销。设备按登录会话区分，不采集精确位置。已验证邮箱换绑仍在后续阶段。

### 本机邀请与收信

执行下文的本机启动命令后，在项目根目录使用受信任的本机终端操作。脚本需要该实例的 MySQL 凭据。普通读者不能发放邀请，超级管理员也可在管理模式下邀请。命令会提示输入受邀邮箱，避免地址出现在命令历史中。

```sh
python3 platform/invite.py send
python3 platform/invite.py status
python3 platform/invite.py revoke
```

再次 send 会撤回旧邀请，生成 7 天有效的新邀请。开发脚本默认将邮件投递到仅当前系统用户可读的 `.platform/mail/`，每封邮件一个文本文件，前两行分别为地址和用途。仅用合成测试地址。打开邀请链接，核对脱敏邮箱，请求验证码，从最新的 join 邮件中取码，验证后设置称呼和密码。邀请链接不能授予管理权限。临时申请不占读者号。正式提交在同一事务中消费邀请、生成账户和资料库，响应丢失时先尝试登录。

本地收件箱只供回环开发环境使用，不能证明外部邮箱归属。目录中有有效期内可用的凭证，不可共享、公开挂载、打入分发包或纳入普通日志。开发结束后妥善清理测试邮件。真实发信需关闭本地投递，配置下方 SMTP 参数及 HTTPS，先用专用测试域验证送达、退信与重试。

### 升级与恢复

1. 停止旧实例和写入，提醒保存草稿，备份数据库与原件，核对读者号、UUID、资料库和版本计数。[V26](src/main/resources/db/migration/V26__account_recovery.sql) 清除旧登录会话，将历史邮箱标为未验证。[V27](src/main/resources/db/migration/V27__email_ownership.sql) 防止地址变更沿用旧验证，并记录冻结、解冻和停用。迁移需建表和触发器权限，数据库连接保持 UTC。
2. 老用户用原密码登录，仍可阅读、下载、改密和申请注销。新增上传和 AI 问答需先验证邮箱。原邮箱错误可在补验中纠正，要求原密码与新地址验证码，不能合并已有账户。成功后重新登录。未验证且忘记原密码时不允许仅凭收件权领取资料。
3. 新密码须为 8～14 位，仅限英文字母和数字，两种均须出现。允许粘贴，超长粘贴会提示重新输入。旧密码仍可登录。检查常见模式和少量本地弱口令，尚无完整泄露密码库。登录失败限每个邮箱 5 次每分钟、15 次每 15 分钟，成功清零。发码每邮箱间隔 60 秒、每小时最多 5 次。验证码 10 分钟、最多错 5 次。找回链接 15 分钟且只用一次，打开邮件不会消费凭证。发信与通知持久排队，失败后按退避间隔重试至到期。仅保存在数据库的记录不足以推导验证码或邮件签名。代理部署前需核对限流使用的实际来源。
4. 会话闲置 14 天、服务端绝对上限 30 天。取消保持登录后浏览器只保存会话 Cookie。改密和撤销设备均需当前密码。改密轮换当前会话，其他设备退出，前端刷新 CSRF。重置和验证邮箱后全部重新登录。冻结后不能通过重置解除限制。
5. 「用量与数据」提交注销后全部会话失效，7 天内用原密码登录只进入受限页面，明确撤销才恢复。冻结暂停剩余时长。到期先登记清单和独立删除标记，逐个清理文件，完成后清除资料库与账户。文件失败保留清单，每分钟重试。检查告警和积压，不能提前释放邮箱。开始清理后无法撤销。
6. 备份恢复必须先停流量、停发信，挂载 **独立保存的最新删除标记目录**，清除恢复库中的旧会话及待发凭证，核对备份时间之后的冻结、密码与邮箱变更，必要时暂停相关账户。V29 按下方 [D1 离线流程](#离线恢复流程)核对和重放，禁止直接启动旧快照。缺少最新标记或撤权记录时禁止对外开放恢复库。只回退到仍执行这些校验的兼容版本。已发邮件和已清理原件无法通过撤回代码收回或恢复。


## C 阶段管理员权限

多用户平台升级至 [V28](src/main/resources/db/migration/V28__management.sql) 后，所有现有账户仍是普通读者。单机版不使用此功能。以下页面步骤适用于本机开发和测试。生产模式按[双入口边界](#公网与私网请求边界)分流，工作人员在私网根地址登录。本机登录首页或资料库，打开「账户 → 账户与安全」。只有受邀、有资格或处于恢复流程的工作人员能看到「管理模式」。

### 初始化、交接与恢复

1. 先备份数据库、文件和独立注销标记。停旧实例和旧任务，协调部署 Java、静态资源和操作命令。核对 V28 的 Flyway 记录及原有用户、文档、版本计数。不要与 V27 并行服务，旧版不检查第二因素、管理资格和额度。
2. 本机开发由 dev.py 在私有配置里生成独立管理密钥。部署时显式配置下表的密钥、申诉联系方式、HTTPS、可靠时间源和真实 SMTP。服务、备份、密钥与部署权限分别保管。管理数据库操作命令只支持本机 MySQL，连接方式同 invite.py。在受控终端执行，关闭终端录制，避免将一次性绑定凭证写入日志。
3. 用普通读者邀请创建已验证账户。按完整邮箱在受控数据库中精确核对 UUID、读者号和本人身份。参数为 UUID，不能使用显示的五位读者号。在项目根目录执行下列命令。首个注册用户没有特殊权限。

```sh
python3 platform/admin.py bootstrap "$USER_UUID"
```

初始化仅一次。离线交付命令输出的凭证，一天内使用。本人在「管理模式」输入密码和部署凭证，手动将密钥添加到验证器，选择基于时间、SHA-1、6 位、30 秒。离线单独保存一次性恢复码，在同一浏览器 15 分钟内回填恢复码并验证动态码。完成后使用密码和下一枚动态码进入。管理模式仅在当前会话生效，闲置 15 分钟或持续 2 小时结束。敏感操作要求 5 分钟内验证。离开公用设备前主动「退出管理模式」和退出账户，关闭弹窗仍能在本次会话中继续管理。

- 超管通过查找读者邀请客服或安全管理员，指定理由和 1 至 90 天的任期，起算时间为邀请发出时。接收者在 24 小时内登录同一账户，确认角色并绑定验证器。可通过同一查找入口撤回邀请和资格。被冻结、待注销或邮箱未验证者不能获邀。管理员注销前须交接撤权，改密和重置都要动态码。普通阅读登录仍使用密码。
- 丢失验证器时，本人以密码和未用恢复码进入重新绑定流程，原验证器、旧恢复码、管理会话及发出的未接受邀请失效。若响应丢失或无法完成绑定，请联系部署负责人。普通管理角色可由超管撤回并复核后重邀。
- 线上不能授予、撤销或处置超管。D2.5 保留一次性初始化。后续部署侧操作使用双人签名申请，旧版直接传入两个 UUID 的命令已停用。

**准备名册。** 执行端和复核端需具备支持 `ssh-keygen -Y sign`、`-Y verify` 的 OpenSSH。执行端将 `READER_ADMIN_REVIEWERS` 设为受保护的 JSON 文件绝对路径。使用 UTF-8 对象，键为复核人的规范小写 UUID，值为对应 SSH Ed25519 公钥整行。每人一把独立签名密钥。名册至少两人，不能有重复键或共用公钥，不接受符号链接或组、其他用户可写的文件。由独立负责人核实身份、维护名册、目录和执行环境，及时撤销失效公钥。不得把复核私钥交给执行人。直接控制数据库、脚本或名册的人仍有改变授权的能力，需在部署层分权。

**申请。** 服务可停止，MySQL 和审计须可用，恢复库必须处于 `ready`。在受控目录为每次操作选择新文件名。将 `ACTION` 设为 `successor`、`revoke` 或 `recover`，将 `USER_UUID` 设为本次目标。申请有效期 15 分钟。核对申请中的部署标识、处理编号、动作、目标、席位阶段和到期时间。

```sh
umask 077
python3 platform/admin.py prepare "$ACTION" "$USER_UUID" > "$REQUEST"
```

**复核。** 两人分别取得同一份申请原件，核验身份和交接记录后各自在独立设备运行下列命令。每人使用自己的私钥和输出路径，仅交回签名文件。目标本人不得签署。撤销超管时，申请中的 `standby` 也不得签署。申请不能重新排版，任何修改都须重新申请和签署。

```sh
ssh-keygen -Y sign -f "$REVIEW_KEY" -n helpmeread-admin-v1 < "$REQUEST" > "$SIGNATURE"
```

**执行。** 受控终端核验两份签名，提交后保管处理编号。输出中的部署绑定凭证只交付本人。若响应中断，按申请内的 `receipt` 查询，不要重发。状态查询只返回部署侧结果，不能取回凭证。无记录时人工核对实际席位和审计。

```sh
python3 platform/admin.py apply "$REQUEST" "$REVIEWER_1" "$SIG_1" "$REVIEWER_2" "$SIG_2"
python3 platform/admin.py status "$RECEIPT"
```

1. **交接**　先为正常、已验证、没有现存席位的读者办理 `successor`。本人独立完成绑定、进入管理模式和备用恢复演练，再为原超管单独办理 `revoke`。若有多名可用超管，申请按内部标识排序列出首位可用接班人。核实 `standby`、`standbySeat` 和绑定时间。人数、席位或绑定变化时须重新复核。尚未独立进入、恢复中或过期的超管不能接班。不能直接撤销最后一位可用超管。
2. **应急恢复**　本人丢失管理验证器且无备用恢复码时，核验身份后为原超管席位办理 `recover`。旧因素、管理会话和本人发出的未接受管理邀请失效。保留普通阅读和原密码，不解除冻结。部署凭证一天内只能启动一次绑定，原页面 15 分钟内完成。凭证未收到、原页面丢失或超时须重新双签恢复。原席位已被清除时使用 `successor`。唯一超管失陷时先停管理流量、隔离执行环境并关闭所有实例的管理入口。恢复后在受控环境启用管理和写入，确认新绑定能独立进入再恢复流量。
3. **发布和回退**　沿用 V30。同步更新 Java 服务、`admin.py`、`admin_review.py` 和 `invite.py`，撤下旧版命令。若验签或交接异常，停止部署操作，核对名册、时间、数据库、日志和席位，保留签署原件。回退时继续封存旧命令，使用保留双签和一次性绑定检查的兼容版本。已撤销的凭据和会话不会自行恢复，不能用旧快照恢复管理员资格。

### 权限和审计

管理操作统一通过 POST `/api/v1/admin/action`，同样检查 CSRF、页面账户和会话。服务器依据当前角色、目标状态、时限和本次查询的确认信息决定是否执行。当前针对小规模内测，管理指令串行复核。角色能力详见[产品方案](../ACCOUNT_SECURITY.md#72-第一版固定角色)。

**确认和超时核对**　D2.3 确认页先显示操作编号。业务写入通过 `Idempotency-Key` 发送小写 UUID，代理须保留该请求头。同一编号和相同请求只生效一次。超时后点「核对结果」或在「操作结果」输入原编号。接口使用 `action=result` 和 `requestId` 查询，仅返回本人本任期可见的结果。收到「结果待确认」时稍后再查，并核对目标和审计，请勿重复提交。旧客户端没有传编号时沿用旧规则，只能依靠目标和审计核查。

**升级与恢复**　备份后停旧实例，配套部署服务和静态资源，核对 [V30 迁移](src/main/resources/db/migration/V30__admin_requests.sql)及旧事件，刷新旧页面并重新查询目标。避免混跑 V29。异常时先在所有实例设置 `READER_ADMIN_WRITES=false` 并重启，保留结果查询、退出和紧急撤权。需要回退时保留 V30 迁移和结果表，使用仍兼容 V30 的版本，验证管理写入暂停、历史结果可查、重复请求没有新增业务记录。已执行的处置和已发邮件不会自动撤回。恢复备份后还须核对快照之后的管理操作。

- 客服用读者号、完整邮箱或安全事件编号精确定位普通账户，查看脱敏状态、用量，按任务编号查看解析结果，仅能向原已验证邮箱发送找回邮件。
- 安全管理员还可查看安全活动、强制退出全部登录、冻结或停用、恢复和更新事件。读者以正确密码尝试登录受限账户时看到处理编号和申诉方式。解除限制不会恢复旧登录。误冻需先解冻，再将事件标为误报。标记事件本身不会改变账户状态。
- 超管还可发放及撤回读者邀请、暂停注册、暂停解析任务领取、按编号重试内部解析、调整额度和查询只读审计。暂停领取时新文档仍能排队，已领取任务可完成。无代登录、浏览他人资料、直接改密、变更收件人和代问 AI 的管理接口。
- 操作审计可按 UTC 日期、操作者、目标、编号、操作和结果筛选，最多显示最新 50 条。安全管理员只看安全子集，部署侧记录仅超管可查。查询已知操作结果的审计中包含原处理编号。

### 管理告警与故障处置

服务日志及 `platform/admin.py` 的标准错误输出 `ADMIN_ALERT` 和单行 JSON。采集部署命令时只收标准错误，标准输出可能含一次性部署凭证。额外配置 `READER_ADMIN_ALERT_DIR` 可让两个入口写出独立文件。请为各运行账户预先准备私有绝对目录，权限 0700，末级目录不能是符号链接。使用受控的本地磁盘，放在应用静态目录、用户文件、邮件及普通备份之外。程序以 0600 权限写临时文件，同目录原子改名为 `<处理编号>.json`。部署侧执行结果未确认时单独写入 `<处理编号>.unconfirmed.json`，不得覆盖已确认的结果。只采集完成的 JSON 文件，按处理编号、事件类型和结果合并重复记录。

| 事件 | 处置 |
| --- | --- |
| `high_risk`、`deployment` | 核对线上写入、验证器绑定或恢复及部署侧变更。按 `outcome` 判断实际结果。复核异常任命和交接 |
| `audit_unavailable` | 优先处理。`committed` 表示紧急限制已提交，核对席位、管理会话和处理编号，在独立事件记录中补记。`rolled_back` 表示已回滚，`denied` 表示拒绝，`unconfirmed` 需先核实实际状态 |
| `operation_unavailable`、`request_conflict` | 检查原处理结果、目标及审计，避免重复执行。相同操作编号的不同请求不得复用 |
| `repeated_denial` | 每位操作者的管理凭据、写入和受保护资源拒绝分组计数，每组 5 分钟窗口第 5 次触发。复核操作者身份及近期拒绝原因 |
| `counter_unavailable`、`ADMIN_ALERT_SINK_FAILED`、`ADMIN_ALERT_ENCODING_FAILED` | 检查共享计数表、目录权限、空间和日志采集。恢复后用隔离账户验证新事件，核对故障期间的遗漏。未配置独立目录时仅输出日志 |

审计故障时，普通授权和业务变更回滚，敏感查询和重新进入管理模式也可能失败。仅持有仍有效确认的在线撤权、当前设备和全部管理设备退出可在审计语句失败时继续。兼容原有 `Emergency management restriction` 日志。部署命令仍要求审计与操作同时提交。若无法及时撤权，先停止管理流量，将所有实例的 `READER_ADMIN_ENABLED` 与 `READER_ADMIN_WRITES` 同时设为 `false`，预检通过后重启，核实管理会话清空。恢复审计并核对席位及待接受邀请后再开放。

本轮沿用 V30。配套更新服务、`admin.py` 和 `invite.py`，旧页面的席位确认可能需要重新查询。本机可撤销目录配置后重启退回日志输出。生产启动要求独立告警目录，运行中发生故障仍保留日志输出。若需回退程序，保留现有审计和告警文件，恢复兼容 V30 的服务与部署脚本，复查管理入口、写入开关及会话。已提交的处理不会撤销。程序没有自动补发、文件轮转或防篡改归档。正式使用前由负责人安排外部采集、保留期、容量监控和告警接收演练。

### 额度与停止开关

表内默认值供本机使用。生产须遵循[生产模式与预检](#生产模式与预检)，启用管理却缺少管理密钥时启动会被拒绝。

| 变量 | 行为 |
| --- | --- |
| READER_ADMIN_KEY | 与邮件签名密钥不同的 32 字节随机密钥，64 位十六进制，用于加密验证器。缺失时关闭管理模式。多实例一致，不能直接替换，否则需恢复绑定 |
| READER_ADMIN_ENABLED | 默认 true。全部实例设置 false 并重启会清除管理会话，保留角色、验证器、审计和普通阅读 |
| READER_ADMIN_WRITES | 默认 true。false 暂停管理变更与新绑定，保留查询、退出与紧急撤权 |
| READER_APPEAL_CONTACT | 最长 120 字符，默认请联系邀请人复核。外部内测前填入独立可用的站外申诉渠道 |
| READER_STORAGE_MB | 默认每人 1024，每单位 1048576 字节。计算原件和历史版本，不含解析索引、备份和未完成清理 |
| READER_AI_DAILY | 默认 0，拒绝新问答、解释和自动标题。显式配置正整数后按每人每日成功操作计次，UTC 零点刷新。0 也覆盖临时额度 |
| READER_AI_SITE_ATTEMPTS | 可选的全站 AI 操作尝试上限，0 表示不另设上限。1 至 1000000 按首次计数起的 24 小时固定窗口执行。问答、解释、自动标题共享，调用后失败仍计入。一次操作可能调用模型多次，另在服务商侧控制预算 |
| READER_SELF_SIGNUP | 默认 false。true 开放邮箱自助注册。验证码 10 分钟有效，错 5 次失效。每邮箱共用 60 秒冷却与每小时 5 次限制，自助申请另限每来源每小时 12 次、全站每小时 60 次及每 24 小时 200 次。窗口从首次计数开始，部分被拒请求也计入 |
| READER_AI_ESTIMATE_FEN | 默认 0，显示未配置单价。正整数为每次成功操作的估算费用，单位为人民币分，不等于服务商账单 |

临时调整仅限普通账户，最长 30 天，上限为默认额度两倍。存储达到 80% 时账户中心提醒，满额后仍可阅读、下载和删除。在上传和保存版本事务内按资料库加锁检查。自动标题与问答各算一次，预留失败不调用模型，提交失败释放预留，异常退出遗留预留一小时后定期清理。单次问答可能触发多次模型或搜索调用，失败请求也可能产生外部费用。启用付费服务前另外配置服务商硬预算和实际成本监控。

上传和 AI 接口支持 UUID 形式的 `Idempotency-Key`，重放同一已提交编号返回 409。上传去重随文档保留，AI 编号保留约 31 天。Markdown 版本保存通过基准版本防重。重新选择文件或重新提问会生成新编号，网络超时先查资料库或问答历史。

恢复数据库备份前停流量，关闭管理模式、发信和外部 AI，按 B 阶段要求核对最新注销标记、冻结、密码与邮箱变更。额外核对撤权、第二因素、已消费恢复码、邀请、临时额度与审计。清除恢复快照中的会话，不能确认凭证状态时先撤销或重新绑定。只回退至仍执行 V28 权限校验的兼容版本。已发邮件、已撤销登录和已消耗的外部服务不能通过代码回退恢复。

## D1 数据安全与恢复

适用于多用户 Java 平台的 [V29](src/main/resources/db/migration/V29__durable_deletion.sql)。单机 SQLite 版不经过这些接口。上传、编辑、移除、文件夹、收藏、待办、阅读记录及设置等用户写入，在事务提交前重新锁定并校验发起设备、账号状态和安全版本。若撤销先提交，旧请求会回滚并返回 401。已提交的内容和已发出的外部请求无法撤回。后台解析继续按原有账号状态、版本及任务租约判断。

### 删除和存储巡检

- 删除成功后文档立即从资料库消失。每份文档及其全部版本的对象键与删除任务同事务提交。提交后写独立账本，后台约每 3 秒处理一批。账本写入失败时保留数据库记录，先修复挂载。物理清理仅处理已写账本且没有其他引用的对象，失败从 5 秒开始退避，上限 1 小时，第 3 次起记录错误。重复删除已不存在的文档返回 404。数据库释放的逻辑额度与磁盘实际占用可能短暂不同。
- 账户注销仍有七天撤销期。不可逆清理开始时登记独立标记和清单，失败后每分钟重试。历史备份仍要执行保留期和到期销毁策略。独立账本应在不同故障域持久保存，限制写权限并保留不可改的历史副本。当前版本不会自动裁剪。
- 监控未写账本数、最老等待时间、重试次数、磁盘可用空间及报警。优先处理账本积压。数据库已提交但账本未写完时，不能把旧备份当作可直接上线的恢复点。仅在停写的隔离副本运行下方 audit。它校验当前及历史版本的文件大小和 SHA-256，报告引用、待清理、无引用和损坏数量。异常返回非零，不自动删除。检查上传临时文件、历史版本、在途清理及其他引用，保留证据并隔离可疑残留，经复核再处置。

```sql
SELECT COUNT(*) AS pending, MIN(created_at) AS oldest FROM deletion_records WHERE NOT published;
SELECT COUNT(*) AS queued, MAX(attempts) AS retries, MIN(retry_at) AS next_try FROM file_cleanup;
SELECT COUNT(*) AS accounts, MAX(attempts) AS retries FROM account_deletions WHERE started_at IS NOT NULL;
```

### 升级和备份

1. 停流量并停所有旧实例、发信和后台任务。先备份数据库、原件、原注销账本、密钥与安全变更记录，分开保管。确认使用原有挂载。升级前如已有老账户，文件目录和 V26 起使用的账本目录都必须存在。首次升级前无法仅凭旧版空目录识别错误挂载，需要人工与独立存档比对。不要临时新建空目录绕过检查。
2. 在隔离副本试运行升级。V29 首次启动绑定数据库、文件目录和独立账本中的 .hmr-id，接收旧版空内容的 UUID.deleted 标记。若旧账本与仍在用的账户冲突，先离线核对。后续启动会检查目录身份和删除记录。不要混跑 V28 或复制一份身份文件到空目录。核对原读者、文件和版本，检查清理积压，先留一份完整 V29 备份。
3. 例行备份先暂停写入并等待账本同步，停所有实例，备份同一时点数据库和原件，包含隐藏文件。独立保存最新账本与 checkpoint 输出。后续删除会改变摘要，需要持续更新独立存档和可信校验值。备份、账本和摘要一起回滚无法被本地程序识别。若缺少可信的最新校验值或安全变更记录，保持隔离。摘要校验不能替代访问控制和异地保护。

### 本机从 V24 或 V25 直接跨版升级

V26 才引入账户注销账本。已有读者的本机开发库如果一次从 V24 或 V25 迁移到 V29 及以上，数据库可能已完成迁移，但首次绑定因从未创建过账本而停在 `upgrade`。先核对启动日志中的升级起始版本、迁移记录、原文件目录、停机备份和历史配置。曾运行过 V26 至 V28、曾存在账本、使用了其他存储路径或来源不明时，按上节核对并找回原账本。不要手工创建空目录、复制身份文件或改写恢复状态。

确认是首次跨版升级后，先在隔离副本演练。仅保留本地 MySQL 运行，关闭应用、Agent 和写入端。从平台目录使用当前 JAR，显式设置 `READER_MODE=development`、指向 `127.0.0.1` 上 `reader_platform` 库的 `READER_DB_URL`、`READER_DB_USER`、`READER_DB_PASSWORD`、指向原件目录的 `READER_STORAGE` 和与其同级的 `READER_DELETION_LEDGER`（目录名须为 `deletion-ledger`）。凭据仅从本地私有配置注入。

```sh
jar=target/reader-platform-0.1.0.jar
java -jar "$jar" recovery init-pre-v26
java -jar "$jar" recovery audit
java -jar "$jar" recovery checkpoint
```

首次初始化要求原件目录尚未绑定、账本路径不存在、V26 到 V29 迁移连续且无明显时间间隔、读者号分配总数和账号数相同、全部账号正常且尚未验证邮箱，无邮件、账号事件、注销或清理记录。时间检查只能辅助核对。程序先审计所有文件版本，再使用正常绑定流程写两处身份文件并进入 `ready`。检查失败时保留现场并核查差异。成功后独立保存校验值、账本、数据库和原件备份。回退代码时保留已绑定的目录和数据库，只使用兼容当前版本及账本校验的服务。不能将旧空账本覆盖到已运行的实例。

构建后从项目根目录执行 `python3 -B platform/tests/pre_ledger_upgrade.py`，用临时 MySQL 验证升级、旧密码登录和下载，以及不安全状态的拦截。新装和已绑定的实例仍走原启动流程。

### 离线恢复流程

**只在隔离的恢复副本操作。** 禁止直接启动普通应用验证旧备份。服务无法自动识别删除记录没有变化、其他权限却已过期的旧快照。停掉所有连接该副本的应用及作业，阻止入口和外联。V29 之前的备份需在隔离环境先核对旧账本与安全状态并升级。下面命令都在 platform 目录运行，显式配置 READER_DB_URL（含 UTC 参数）、READER_DB_USER（默认 reader）、READER_DB_PASSWORD、READER_STORAGE、READER_DELETION_LEDGER。离线命令不会启动网页、执行迁移、发信或运行清理任务。

```sh
# 在受信源库停机且账本已同步时生成，保存到独立受控位置
jar=target/reader-platform-0.1.0.jar
java -jar "$jar" recovery checkpoint
java -jar "$jar" recovery audit
```

1. 将备份还原到专用空库和文件目录，挂载最新独立账本副本。建议将下列语句作为导入 V29 备份的最后一步，阻止误启动。只对恢复副本执行。

```sql
UPDATE recovery_state SET phase='hold',checkpoint_hash=NULL WHERE singleton=1;
```

2. 将 READER_RECOVERY_CHECKPOINT 设为可信最新摘要的 64 位十六进制值。不要使用从待核验副本自行计算的摘要。运行 prepare，检查退出码。进入 hold 后即使校验失败也不会自动解锁，排除挂载错误后可重试。成功时进入 review，正常应用依然不能启动。旧会话、管理模式、席位、临时额度及未消费的邮件凭据全部失效，注册和解析暂停。历史文档删除直接从恢复库移除元数据并重建清理任务，已注销账号进入待清理状态。没有完成标记的待注销账户先冻结，防止覆盖快照之后的撤销。

```sh
java -jar "$jar" recovery prepare
java -jar "$jar" recovery audit
```

3. 按 UUID 对照快照之后的冻结、撤销注销、改密、邮箱变更、席位、额度和审计。无法确认的账户保持冻结。对已撤销注销的样例，务必先核对并解除旧注销申请再恢复账号，单独解冻可能让旧倒计时继续。核对读者号序列和缺失的新增数据。复核人确认后执行批准。工具检查摘要、文件完整性、残留及危险凭据，无法代替人工判断。恢复期间触发器生成的通知会撤销，另行安排必要的用户告知。

```sh
READER_RECOVERY_REVIEWED=yes java -jar "$jar" recovery approve
```

4. 确认退出码为零且 phase 为 ready。先在隔离环境启动，保持发信出口、外部 AI 及公开访问关闭。受控核实已注销账户和原件确实清理、旧登录失效、相邻账户可重新登录和下载，复查队列和日志。按 C 阶段离线交接流程重新发放席位，已初始化的库用 successor，重新绑定验证器。核对安全状态后逐步恢复注册、解析、通知和流量。

**异常恢复**　发现误删、账本不符或撤销后仍能写入，停止流量及全部后台实例，保留隔离副本。优先修复后使用兼容 V29 的版本重新演练。不要改回 ready 强行放行，也不要直接降级至 V28。撤回程序不会还原清理过的原件、旧会话或被撤销的凭据，重新准备需从保留的原始备份另建副本。

## 本机启动

需要 Java 21+、Maven、Python 3.11+、uv、Node.js 22.16+、npm 和已安装的 MySQL 8.0+。在项目根目录执行以下命令。

```sh
python3 platform/dev.py start
```

打开 [首页](http://127.0.0.1:8080/) 即可试读。点击右上角“登录”或打开[资料库](http://127.0.0.1:8080/library.html)，在登录窗口选择“接受邀请”。本机邀请和读取邮件的方法见上节。首次启动自动创建独立的开发 MySQL 数据目录，生成随机数据库与内部服务凭证，安装 Agent 的独立虚拟环境和 parser 的锁定依赖，解包 PDF 字体资源，构建 JAR 并启动服务。MySQL 监听 127.0.0.1:3307，Spring Boot 监听 127.0.0.1:8080，内部 Agent 监听 127.0.0.1:8101。

上传文档后点击文档所在行，阅读器地址采用 `/read/{documentId}?version={versionId}`。未登录访问阅读地址会回到登录页，登录后返回原文档。返回资料库可使用阅读工具栏的“资料库”按钮，也可在阅读器中拖入文件上传到当前账号。

Markdown 保存会创建独立版本并登记后台任务，阅读器等待该版本的快照发布后显示效果。未改段落可唯一定位时，旧引用映射到新版。原文被改写时打开历史版本，并提供“返回最新版”。其他设备已保存新版本时返回冲突，编辑区继续保留当前草稿。

开发模式下，Agent 从 `DEEPSEEK_API_KEY` 或原有 `.reader/deepseek.key` 读取模型密钥。开发脚本为两个调用方向分别生成凭据。首次从旧版升级先执行 `python3 platform/dev.py stop` 再执行 `python3 platform/dev.py start`。脚本只补齐私有 development.json 中缺少的项。发现仍有旧进程时拒绝改写凭据。手动运行的 development 和 test 环境未提供回调凭据时仍兼容旧单令牌配置。

问答、划词解释和自动标题的诊断日志默认写入 `.platform/ai-traces/`。在项目根目录运行 `python3 -m agent.trace_report`，按 `X-Trace-Id` 关联 Java 与 Agent 的记录。配置、保留时间和排查示例见[问答请求追踪](../AGENT_CONTEXT.md#问答请求追踪)。

开发数据库、账号、文件与 Agent 虚拟环境保存在项目根目录 `.platform/`，凭证文件仅当前用户可读写。日志分别位于 `.platform/app.log`、`.platform/mysql.log` 与 `.platform/agent.log`。

```sh
python3 platform/dev.py status
python3 platform/dev.py stop
```

再次 start 会沿用开发数据，并在源码更新后重新构建。已有本地阅读器使用原来的启动方式和 8765 端口。

## 生产模式与预检

Alibaba Cloud Linux 3.2104 的读者站点、SMTP 准备、设备证书、服务自启动与私网接管见[分阶段上线手册](edge/LAUNCH.md)。未建立 Tailscale 时使用[仅公网配置](edge/sites.public.example.json)并显式关闭两个管理开关。

未设 `READER_MODE` 时默认为 `development`，可显式使用 `test` 运行隔离测试。两种模式均使用 127.0.0.1 站点，可用模拟收件箱。`platform/dev.py start` 只支持这两种模式。生产使用打包的 JAR，进程环境显式设为 `READER_MODE=production`。请勿通过代理公开开发服务。升级时先核对模式，旧的非回环监听、外部站点与开发模式组合将拒绝启动。

在 platform 目录完成下节构建后，用正式服务的运行账户、挂载、工作目录和同一套配置运行以下命令。密钥由部署环境注入，不放入命令行。先核实模式，避免把本机检查结果当作生产通过。

```sh
test "$READER_MODE" = production && java -jar target/reader-platform-0.1.0.jar preflight
```

成功返回 0 并显示 `PREFLIGHT OK production`。配置检查失败返回 2，按变量名和原因逐项修正。任何非零状态都应停止发布。预检只解析配置和核对目录，不会建目录、连接数据库、执行迁移、启动网页或后台任务。正式启动去掉 `preflight`，会在创建业务组件前[重新校验](src/main/java/com/helpmeread/platform/DeploymentChecks.java)。`recovery` 保留独立离线入口。

| 生产检查项 | 要求 |
| --- | --- |
| 站点与会话 | Java 监听 127.0.0.1，使用同机 HTTPS 代理。`READER_PUBLIC_URL` 使用固定 HTTPS 域名来源，可带端口，不含路径、尾斜线、凭据、查询或片段。`READER_SECURE_COOKIE=true` |
| 代理认证 | 公网必填 `READER_PROXY_TOKEN`。管理启用时另填 `READER_ADMIN_URL` 和 `READER_ADMIN_PROXY_TOKEN`。两枚令牌分别随机生成 32 字节，编码为 64 位十六进制，各自只注入对应代理和 Java。不能复用另一入口、内部服务、邮件、管理、数据库或 SMTP 凭据 |
| 数据库 | 显式注入 `READER_DB_URL`、`READER_DB_USER`、`READER_DB_PASSWORD`。沿用邀请和交接工具支持的 127.0.0.1 MySQL，指定端口、独立库名和下表两个 UTC 参数，凭据单独注入。共享配置须与离线命令读取的环境变量一致 |
| 文件和告警 | 预先挂载 `READER_STORAGE`、`READER_DELETION_LEDGER` 和 `READER_ADMIN_ALERT_DIR`。使用可读写、可进入、互不嵌套的独立绝对目录，末级禁止符号链接，告警目录权限 0700。诊断默认开启，须另设独立的 `READER_AI_TRACE_DIR`，或显式设 `READER_AI_TRACE=false` |
| 邮件与申诉 | 移除 `READER_MAIL_DIR`，留空也会被拒绝。配置 SMTP 主机、账号、密码、单个发件邮箱和有效端口，端口默认 587。`READER_APPEAL_CONTACT` 使用可在站外联系的单个邮箱，最多 120 字符 |
| 管理与密钥 | `READER_ADMIN_ENABLED` 和 `READER_ADMIN_WRITES` 分别明确填 true 或 false。关闭管理时同时关闭管理写入。始终提供邮件密钥，启用管理时提供管理密钥，各为独立随机 32 字节的 64 位十六进制编码 |
| 解析与费用 | 显式注入 `READER_AGENT_URL`、`READER_AGENT_TOKEN` 和 `READER_CALLBACK_TOKEN`，使用 127.0.0.1 的独立端口及[双向独立凭据](#内部服务与凭据轮换)。`READER_AI_DAILY` 明确填 0 至 10000，0 关闭新问答，文件解析仍需 Agent。存储额度为 1 至 1000000 MB，单价估算为非负整数 |

预检不会验证域名归属、证书、代理配置、SMTP 投递、Agent 互通、密钥随机性、告警采集或实际磁盘写入。启动时仍须完成数据库连接、迁移和挂载身份检查。正式开放前用合成账户逐项演练。失败时保持入口关闭，恢复上一套已验证配置及原挂载再预检，不要降级为开发模式。切勿对不确定的旧版 JAR 运行 `preflight`，旧版可能忽略参数直接启动。

### 公网与私网请求边界

D3.6.1 共用一个仅监听回环地址的 Java 服务。两个入口由同机的独立代理分别终止 HTTPS。启用管理时两个域名都要显式注入环境变量，不能靠端口或大小写区分。邀请及找回链接继续指向公网。生产开关、域名和凭据须与实际注入值一致。

| 入口 | 代理和 Java 允许的范围 |
| --- | --- |
| 公网 `READER_PUBLIC_URL` | 首页、资料库、阅读器及资源，注册找回、个人账户、文档、文件夹、学习及资料库接口。拒绝管理页面、管理资格与操作，包括已经登录的超管 |
| 私网 `READER_ADMIN_URL` | 同样要求固定 HTTPS 域名来源。只开放 `GET /`、`GET /console/console.js`、`GET /console/console.css`、表中四个认证接口、`GET /api/v1/admin/membership` 和 `POST /api/v1/admin/action`。普通读者无法完成私网登录。管理动作仍核对账户、席位、动态码、权限和写入开关 |
| 两端各自提供 | `GET /api/v1/auth/csrf`、`GET /api/v1/auth/session`、`POST /api/v1/auth/login`、`POST /api/v1/auth/logout`。浏览器在各自入口登录并取得 CSRF，不转发另一端的 Cookie |

公网代理禁止路由到私网虚拟主机和管理路径。私网代理只绑定受控私网接口，限制获准设备和人员，按上表逐项放行方法与路径。两侧均禁止转发内部工具路径。公网不得注册私网监听或通过默认站点转接。客户端自报地址和入口名称均不授予管理权限。Java 只认证同机代理，无法证明代理实际绑定在哪张网卡。上线前须分别从公网、未授权私网设备和已授权设备实测可达性。

`READER_ADMIN_ENABLED=true` 即使暂停管理写入也必须配置私网域名及令牌。两个开关均为 `false` 时可同时省略这两项，保留时仍须完整有效且私网请求会被拒绝。已有验证器的账户改密仍需要原 `READER_ADMIN_KEY`。独立管理页面已提供，正式网络准入验收完成前建议先关闭管理。

切换时先停入口，成套更新代理、服务和前端，预检后分别验证。路径或方法被 Java 入口过滤器拒绝时返回 403 `ENTRY_FORBIDDEN`。跨入口套用会话返回 403 `ENTRY_SESSION`，登录状态轮询返回 401。旧登录只在公网沿用。若配置异常，关闭私网代理，设 `READER_ADMIN_ENABLED=false` 和 `READER_ADMIN_WRITES=false`，移除两项私网配置，预检并重启。核实公网仍可阅读且管理请求继续被拒绝。不要将旧单入口服务接入开放流量。

### 私网接入与网络隔离验收

D3.6.4 提供[两套 Apache 进程的启动与验收手册](edge/README.md)。两个系统账号分别运行[代理启动器](edge/gateway.py)，共用非敏感的[站点配置](edge/sites.example.json)，各自只接收本端代理凭据。管理入口先由 VPN 和主机防火墙限制人员与设备，再校验设备证书和登记地址，最后由应用验证登录、动态码与权限。本机开发不经过这两个进程。

上线前逐项填写[现场验收记录](edge/README.md#现场验收记录)。公网和未获准设备必须无法建立到管理端口的 TCP 连接。代理拒绝可直接返回 TLS 错误或 HTTP 403，只有到达 Java 后的拒绝才适用上节的业务错误码。设备撤销须断开旧连接、停私网进程后更新清单，并另行结束相关管理登录。

D3.6.5.1 为项目专用的 Tailscale 网络提供[接入手册](edge/TAILSCALE.md)与[完整策略示例](edge/tailnet-policy.example.json)。通过 `admin.network` 显式选用 `tailscale`，两个代理先检查监听地址，私网再比对审批记录、证书登记及策略副本。未到期设备的地址仅获准访问管理 TCP 端口。到期后的新请求由 Apache 拒绝。线上规则变更、断开设备和撤销管理会话仍须分别处理。

### 独立管理工作台

生产工作人员在受控设备直接打开 `READER_ADMIN_URL` 的根路径。先输入邮箱和密码，再按提示完成邀请绑定、验证器恢复或动态码验证。工作台按角色显示可用操作。登录与读者站点分开，退出管理模式会结束当前私网登录。切换标签、网络异常或超时后先重新核对身份和权限。结果不明的操作按原编号查询，避免重复提交。邀请通知只说明应使用私网入口，地址通过受控渠道提供。

- 私网代理严格按上表放行三个页面资源和六个 API。不要将整个 `/console/` 目录、读者静态目录、内部回调或未知地址转发到默认首页。保留原 Host、来源及会话校验要求。不做共享缓存、跨站脚本注入或错误页替换。
- [前端构建](../frontend/build.mjs)默认生成读者资源。Maven 打包时另传 `--platform`，单独生成 `target/generated-ui/private-ui` 与 `local-ui`。Java 仅按已认证入口选择固定文件。私网管理包与本机兼容包不放在 `web/` 或 Spring 公共静态目录。禁止把 JAR 解包目录或整个构建输出映射为静态站点。
- 上线先关闭入口，整体更新应用和代理，清理旧首页、资料库与账户样式缓存。使用合成账户复测私网登录、验证、退出以及公网资源拒绝。沿用 V31。异常时关闭私网代理和两个管理开关，预检并重启，保持公网使用拆分后的读者资源。保留审计和已提交的操作。回退到没有工作台的版本时继续关闭私网，不恢复含管理组件的公网缓存。

### 私网登录与会话期限

D3.6.2 使用同一账户的邮箱和密码，两个入口分别登录。公网和本机沿用 `HMR_SESSION` 及原保持登录选项。本机仍从「账户与安全」进入管理模式。生产私网只使用 `__Host-HMR_ADMIN_SESSION`，设置 Secure、HttpOnly、SameSite=Strict 和 Path=/，不设 Domain，不接受保持登录。浏览器关闭并非可靠的撤权方式，离开前应主动退出。代理须原样传递 Cookie 和 Set-Cookie。

1. 在私网来源取 CSRF，再向该来源的 `POST /api/v1/auth/login` 提交原有邮箱和密码表单。只接受正常、邮箱已验证、持有效席位或有效邀请的账户。密码错误和无资格均返回 401。两端的登录限流分开计数，重新尝试前重新取 CSRF。
2. 登录成功后重新获取 CSRF 和账户标识。先查 `GET /api/v1/admin/membership`。待绑定或恢复时沿用原来的绑定、确认流程。通过 `POST /api/v1/admin/action` 的 `enter` 提交当前密码和动态码后才能办理管理业务。写入仍需同源、CSRF 和账户标识。登录状态 204 只说明当前登录有效，管理权限以服务端逐次核验为准。
3. 首次待验证窗口为 15 分钟。开始绑定后按绑定时限计时。完成验证后闲置 15 分钟到期，自私网密码登录起最长 2 小时，任期较早到期时以任期为准。敏感写入仍需最近 5 分钟验证。轮询、查询资格和取 CSRF 不延长管理期限。失效后清空页面敏感内容，重新登录并核对操作结果。
4. 私网退出管理模式同时结束当前私网登录，退出全部管理设备也撤销其他待验证登录。保留公网阅读。账户级撤销设备、改密、冻结仍可终止相应私网会话。

**升级与恢复**　先关私网入口、备份并停止旧实例。用同一版本执行预检和启动，核对 [V31](src/main/resources/db/migration/V31__admin_logins.sql) 新增的 `admin_logins` 表，不混跑 V30。若私网域名残留旧 `HMR_SESSION` 导致 `ENTRY_SESSION`，只清除私网站点的旧 Cookie 后重新登录。故障时关闭私网代理和两个管理开关，预检并重启兼容 V31 的版本，确认原管理登录失效、公网仍可使用。无需删除表或回滚读者数据。重新启用需要重新登录。

### HTTPS 与可信代理

首轮仅支持同机单跳。公网入口由代理终止 TLS，校验证书、站点和端口，拒绝未知 Host。随附模板不设明文入口。若另设公网明文入口，只把安全导航重定向至固定 HTTPS 站点，拒绝明文写请求。代理从 127.0.0.1 连接回环 Java 端口，禁止直接对外暴露 Java、Agent 或 `/api/internal/`。暂不接入额外的负载均衡或 CDN。多跳部署需要另行确定可信链路。

**代理出站规则**　清除或覆盖客户端提供的 `Forwarded`、`X-Real-IP`、`X-Reader-Proxy-Token` 及常用 `X-Forwarded-*`，按下表生成唯一值。其他 `X-Forwarded-*` 一律由 Java 在会话处理前拒绝。禁止将代理凭据写入访问日志、响应或浏览器代码。不启用 Spring 或 Tomcat 的自动转发头解析，保留 `server.forward-headers-strategy=none`。

| 发往 Java 的标头 | 值从哪里取得 |
| --- | --- |
| `Host` | 固定为本入口 `READER_PUBLIC_URL` 或 `READER_ADMIN_URL` 对应的域名和端口，443 可省略。代理须先核对外部 Host |
| `X-Forwarded-Proto` | 仅真实 HTTPS 连接填写 `https` |
| `X-Forwarded-For` | 代理直接连接的客户端 IP，不带端口、区域标识或地址列表。禁止追加客户端自报的值 |
| `X-Reader-Proxy-Token` | 各代理只注入本入口的 `READER_PROXY_TOKEN` 或 `READER_ADMIN_PROXY_TOKEN`，禁止依据请求头切换凭据 |
| 浏览器与业务标头 | 原样保留 Origin、Referer、Sec-Fetch-Site、Cookie、CSRF、账户绑定和管理操作编号。不要补造同源信息，保留响应的 Set-Cookie 和安全策略 |

[请求检查](src/main/java/com/helpmeread/platform/RequestBoundary.java)先核对同机来源、代理凭据、协议、站点和单个 IP，再将规范化的地址用于来源限流。所有写请求和 API 读取都会核对携带的来源信息。生产写请求必须有同源 Origin，仍需 CSRF 令牌。不同协议、域名或端口，包含同站不同子域，均不能写入。普通外站链接仍可导航到首页和阅读页，登录跳转只使用站内相对地址。应用拒绝的请求返回 403，`PROXY`、`HOST` 或 `REQUEST_ORIGIN` 提示核对转发、站点或来源，`CSRF` 仍表示令牌校验失败。

本机开发和测试直接访问回环端口，允许无来源头的本机工具，拒绝转发头。Agent 回调在各模式下均直连本机 `/api/internal/reader-tools`，使用独立 Bearer 和短期原文凭证，不能经代理或携带浏览器 Cookie、Origin、Sec-Fetch-Site。

**浏览器与回退**　通过认证的生产 HTTPS 响应设置一天 HSTS，未启用子域继承或预加载。浏览器限制跨源引用、窗口访问、表单提交、脚本和设备权限。图表沙箱加载的两个公开脚本保留跨源资源策略例外，独立 Worker 沿用自身 CSP。API 默认禁止缓存。换版时先关闭外部入口，配套更新代理、应用及密钥，预检后用合成账户复测登录、退出、管理操作、阅读和内部回调。异常时保持入口关闭，恢复前一套已验证的 HTTPS 配置与兼容服务。HSTS 会在浏览器中持续到期，回退时仍需有效证书和 HTTPS。

## 使用已有 MySQL

创建专用数据库和应用用户，授予该数据库的表结构迁移与数据读写权限。字符集设置为 utf8mb4。构建环境需要 Node.js 22.16+ 和 npm。Maven 在打包前运行 `frontend/build.mjs`，首次构建安装锁定的 npm 依赖。构建后通过环境变量指定连接信息，凭证从本机私有环境文件或部署平台注入。

```sh
cd platform
mvn -B -ntp package -DskipTests
java -jar target/reader-platform-0.1.0.jar
```

| 环境变量 | 用途 |
| --- | --- |
| READER_MODE | 默认 development，隔离测试可用 test，正式部署指定 production |
| READER_DB_URL | JDBC 连接地址，默认 jdbc:mysql://127.0.0.1:3307/reader_platform?connectionTimeZone=UTC&forceConnectionTimeZoneToSession=true；自定义地址也应保留这两个时区参数 |
| READER_DB_USER | 数据库用户，默认 reader |
| READER_DB_PASSWORD | 数据库密码，必填 |
| READER_SECURITY_KEY | 必填，独立的 32 字节随机密钥，编码为 64 位十六进制。实例共享，开发脚本生成。轮换将使尚未消费的邮件凭证失效 |
| READER_PUBLIC_URL | 固定站点来源，默认 http://127.0.0.1:8080，不含末尾斜线。真实发信要求 HTTPS 和 Secure Cookie |
| READER_MAIL_DIR | 仅限 127.0.0.1 开发环境的私有模拟收件箱，不能与 SMTP 并用 |
| READER_SMTP_HOST / READER_SMTP_PORT | 未设置本地收件箱时配置。默认端口 587，强制 STARTTLS 并校验证书主机名 |
| READER_SMTP_FROM / READER_SMTP_USER / READER_SMTP_PASSWORD | SMTP 发件地址、账号和凭据，使用密钥管理系统注入 |
| READER_DELETION_LEDGER | 独立的删除账本。默认在文件目录旁的 deletion-ledger，保存部署身份、文档和账户 UUID 及文件对象键。至少覆盖最长备份周期，恢复时须显式指定 |
| READER_STORAGE | 文件保存目录，建议配置绝对路径 |
| READER_PORT | 服务端口，默认 8080 |
| READER_BIND_ADDRESS | 监听地址，默认 127.0.0.1 |
| READER_SECURE_COOKIE | HTTPS 部署时设置为 true |
| READER_AGENT_URL | 内部 Agent 地址，默认 http://127.0.0.1:8101 |
| READER_AGENT_TOKEN | Java 调用 Agent，用于解析、问答、流式问答、标题及生产健康检查 |
| READER_CALLBACK_TOKEN | Agent 调用 Java 的原文工具，生产必填，还需当前问答的短期原文授权 |
| READER_JAVA_URL | Agent 直连 Java 的回环来源，生产显式配置，例如 http://127.0.0.1:8080 |

对外部署需要 HTTPS、持久化数据库和文件目录，启动多个实例时须先接入共享对象存储。Flyway 在启动阶段执行数据库迁移，Spring Session 表也由迁移脚本创建。

### 内部服务与凭据轮换

**部署边界**　Java 与 Agent 在同机使用独立系统账户、私有配置和最小文件权限。仅凭回环地址无法隔离同机进程。两端分别设置 `READER_MODE=production`，只把各自需要的凭据注入运行环境。两个方向分别生成至少 32 个可见 ASCII 字符的随机令牌，建议各用 32 字节随机数的十六进制编码。两端都需要这两枚当前值。禁止复用代理、数据库、邮件、管理或模型凭据。不要把实际值放入脚本、启动参数、日志、截图或浏览器。

- Java 持有平台配置，不接收 `DEEPSEEK_API_KEY`。Agent 无需数据库、邮件、代理、管理、复核私钥、删除账本、用户文件目录或开发凭据文件的访问权。生产 Agent 只从环境读取模型密钥，若只用解析可不提供。检查进程权限、同机文件访问和出站网络仍由部署方负责。
- 两端配置同一个 `READER_AGENT_URL=http://127.0.0.1:8101`。Agent 另设 `READER_JAVA_URL` 为 Java 实际回环来源。内置启动器仅提供 HTTP，另行提供本机 TLS 时才可在 Java 端使用 HTTPS Agent 地址。服务间直连不经过外部代理，不跟随重定向。切勿向公网映射 Agent、健康检查或原文工具。
- Agent 设置 `READER_AI_TRACE=false`，或准备专用绝对目录并配置 `READER_AI_TRACE_DIR`。安装 `agent/requirements.txt` 后，从项目根目录用 Agent 专用 Python 运行以下命令。更换端口时同步更新 Java、Agent 和两条命令。

```sh
python -m agent.service_security preflight --port 8101
python -m agent.service_security serve --port 8101
```

先单独执行预检。只有退出码为 0、显示 `AGENT PREFLIGHT OK production` 且 Java 预检也通过才启动。预检分别核对各自配置，无法证明两端取到的值一致。生产 `GET /health` 需正向 Bearer。Agent 在读取请求正文前检查回环连接、Host 和单个凭据，拒绝浏览器及转发标头。返回 401 时核对调用方向、密钥版本和期限，403 时核对直连路径，422 时检查请求格式。原文工具即使认证成功仍会对无效的文档授权返回 404。

**计划轮换**　一次处理一个方向。发送端只使用当前值，认证失败时不切换旧值重发。上一枚凭据及其截止时间只配在接收端。两项必须成对配置，截止时间是未来 24 小时内的 Unix 秒，按实际切换所需时间尽量缩短。

| 方向 | 先更新的接收端 | 接收端临时变量 | 后更新的发送端 |
| --- | --- | --- | --- |
| Java → Agent | Agent | `READER_AGENT_TOKEN_PREVIOUS` 和 `READER_AGENT_TOKEN_PREVIOUS_UNTIL` | Java |
| Agent → Java | Java | `READER_CALLBACK_TOKEN_PREVIOUS` 和 `READER_CALLBACK_TOKEN_PREVIOUS_UNTIL` | Agent |

1. 核对两端时钟，暂停新任务并等在途任务结束。先将接收端当前值换新，原值移到上一枚，填好截止时间。预检并重启接收端，确认旧发送端仍能访问。
2. 切换发送端当前值，预检并重启。用合成文档检查解析、真实工具回调、流式结束与设备撤销，核对只有预期调用生效。单实例重启会中断未结束的流和内存中的原文授权。
3. 确认切换后立即移除接收端两项临时变量并重启。到期时运行中的接收端会自动拒绝旧值，过期配置未清除会阻止下次启动。验证旧值返回 401，新值仍可使用。若切换失败且旧值安全、仍在期限内，可先恢复发送端原值再配套恢复接收端。怀疑泄露时跳过兼容期，停用相关入口并同步替换两端，禁止恢复泄露值。

**首次升级**　旧版只有一枚双向凭据，不能直接套用轮换步骤。先停旧服务，部署匹配版本并注入两枚独立新值。验证后再开放入口。无数据库迁移，回退仍须保留双向隔离。以上轮换仅适用于内部调用，不能用于替换验证器加密密钥、邮件签名密钥或代理凭据。

Agent 部署需要包含同一版本的 `parser/`、`web/` 与共享解析模块，执行 `npm ci --prefix parser`。将 `web/vendor/resources.zip` 解包到资源目录，通过 READER_PDF_ASSETS 指定其绝对路径。解析请求发送原始文件字节，Java 与 Agent 可以使用各自的文件目录。

每个文件由独立 Node.js 子进程处理，默认 JS 堆限制 512 MB，执行时间上限 90 秒。解析进程使用受限环境变量，文档中的脚本与外部资源加载关闭。当前处理范围为单文件 50 MB、5,000 页、200,000 个文本条目和 8,000,000 个 UTF-16 单元，超出范围会显示可重试的失败状态。扫描 PDF 可显示页面，AI 和划词需要文字层。

## 接口约定

先 GET `/api/v1/auth/csrf`，保存响应 Cookie。响应中的 headerName 和 token 用于所有写请求。登录成功后重新获取 CSRF token，后续请求继续携带会话 Cookie。

用首次 GET `/api/v1/me` 的 id 绑定当前页面。已登录的 CSRF 响应也提供 accountId，刷新令牌不能替换页面原绑定值。平台对已登录的业务写请求强制校验 `X-Reader-Account`，同一页面的读取也携带这个值。服务端只以认证会话中的 UUID 决定授权。缺少必要标头或身份不匹配返回 409 ACCOUNT_CHANGED，禁止按新账号重试。403 CSRF 与 403 FORBIDDEN 分别表示请求校验失败和权限不足。仅开放上文的管理操作入口，其他管理路径默认拒绝。

退出或登录会通知同浏览器标签页。恢复页面、切回窗口、重连和可见期间每 20 秒核对登录，检查本身不续期。换号或无法核实身份会遮蔽旧页，并中止上传和请求。编辑草稿仅留在当前标签页，恢复原账号且文档版本一致后可继续。关闭页面会丢失尚未保存的编辑。

| 方法与路径 | 操作 |
| --- | --- |
| POST /api/v1/auth/invite、/auth/code | 提交 token，分别核对受邀邮箱与发码，发码返回 id |
| POST /api/v1/auth/code | 自助注册时只提交 email，返回 id 和本次专属 token。访客的读者入口 CSRF 响应以 selfSignup=true 标识启用，重发后替换两项 |
| POST /api/v1/auth/prove | 提交 token、id、code，返回限时 proof |
| POST /api/v1/auth/register | 提交 token、proof、displayName、password，邮箱由服务端已验证的发码记录决定 |
| POST /api/v1/auth/forgot、/auth/reset | 前者提交 email，后者提交 token 和新 password |
| POST /api/v1/auth/cancel-deletion | 提交 email、password，撤销等待期中的注销 |
| POST /api/v1/me/email/code、/me/email/confirm | 前者提交 email、password，后者提交 id、code、password |
| POST /api/v1/me/password | 提交 password、next，成功后重新获取 CSRF |
| GET /api/v1/me/security | 最近 30 天安全事件和本人文档、版本用量、AI 剩余计算所需数据及当前管理资格 |
| POST /api/v1/auth/login | 读者端表单编码的 email、password、remember、agreement=v1，缺少或错误版本返回 400。等待注销且密码正确时返回 409 DELETING 及截止时间 |
| POST /api/v1/auth/logout | 退出当前会话 |
| GET /api/v1/me | 当前用户 |
| DELETE /api/v1/me | 提交 password，开始 7 天等待，返回回执及实际截止时间 |
| GET /api/v1/me/devices | 当前账号的设备会话 |
| GET /api/v1/me/reading-settings | 当前账号阅读设置、accountId、revision、更新时间及最后客户端序号；尚未设置返回默认值和 revision=0 |
| PATCH /api/v1/me/reading-settings | accountId、revision、clientId、sequence，以及实际修改的 theme、fontSize、width 字段 |
| GET /api/v1/auth/session | 携带页面绑定标头，匹配返回 204，失效或不匹配返回 401 |
| DELETE /api/v1/me/devices/{id} | 提交 password，撤销本人指定的其他会话。退出当前登录使用 logout |
| DELETE /api/v1/me/devices | 提交 password，保留当前会话，返回 revoked 数量 |
| GET /api/v1/libraries | 当前账号的资料库 |
| GET、POST /api/v1/folders | 文件夹列表、创建，创建提交 name，可选 documentId 同时加入该文档 |
| GET /api/v1/folders/previews | 返回文档数和最多 3 份预览 |
| PATCH /api/v1/folders/{id} | 提交 name 重命名 |
| PUT /api/v1/folders/{id}/star | 提交 starred 切换置顶 |
| PUT /api/v1/folders/{id}/documents | 提交 documentIds 数组，一次 1 至 100 项，重复加入不产生副本 |
| DELETE /api/v1/folders/{id}/documents/{document} | 仅解除这一个归属 |
| DELETE /api/v1/folders/{id} | 默认只删除空文件夹，显式传 keepDocuments=true 可删除非空夹，原文保留 |
| GET、PUT、DELETE /api/v1/documents/{id}/favorite | 查询、收藏、取消收藏，返回 saved |
| GET /api/v1/learning/{view} | view 为 notes、chats 或 todos。缺省返回文档列表和 total、matched，指定 documentId 时返回该文档的记录。q 在所选范围按字面匹配，offset 在过滤后生效，每页最多 100 行，响应禁止缓存 |
| GET /api/v1/documents | 参数 folderId、q、offset、limit（1 至 100）、view（all/recent/favorites），返回 folderIds，q 匹配文件名和当前正文，带 bodyHits |
| POST /api/v1/documents | multipart，包含 file 和可选 folderId，单文件最多 50 MB |
| GET /api/v1/documents/{id} | 文档元数据 |
| PATCH /api/v1/documents/{id} | JSON 包含 name、folderId、revision，folderId 仅更新旧版主归属，其他归属不受影响 |
| DELETE /api/v1/documents/{id}?revision=N | 删除指定修改版本的文档 |
| GET /api/v1/documents/{id}/file | 验证权限后下载原文件 |
| GET、POST /api/v1/documents/{id}/todos | 文档待办列表与新增，新增提交 text，可选 source 包含 parse_id、sha256、parts |
| GET /api/v1/documents/{id}/todos/{todo}/source?parse=N | 待办原文位置，可指定当前解析快照；返回可高亮范围或待打开的历史版本 |
| PATCH /api/v1/documents/{id}/todos/{todo} | 提交 completed、revision，更新完成状态 |
| DELETE /api/v1/documents/{id}/todos/{todo}?revision=N | 删除当前修改版本的待办 |
| GET /read/{id} | 已认证且有权限的文档阅读页面 |
| GET /api/v1/documents/{id}/reader/file | 参数 version 或 sha256，访问该文档的指定版本 |
| GET /api/v1/documents/{id}/reader/snapshot | version 指定文件版本，可选 parse 指定历史快照。ready 返回正文与渲染结构，排队和执行中返回 202，失败返回 422 |
| GET /api/v1/documents/{id}/reader/progress?parse=N | 当前账号的阅读进度，可映射到当前已授权解析快照；首次返回 revision=0、position=null |
| GET /api/v1/documents/{id}/reader/sections?parse=N | 当前已授权快照的章节索引，offset/limit 分页，limit 最大 80 |
| GET /api/v1/documents/{id}/reader/search-hit | parse、paragraph、q，及可选 targetParse；校验命中并返回带原文条目的精确坐标 |
| POST /api/v1/documents/{id}/reader/progress | JSON 包含 position、revision、clientId、sequence；位置含 parse_id、page_no、item_no、offset16、page_fraction、viewport_ratio |
| POST /api/v1/documents/{id}/reader/progress/visit | JSON 包含 parseId；记录当前版本阅读访问，不写入或改变恢复位置 |
| POST /api/v1/documents/{id}/reader/parse-retry?version=N | 校验账号归属后重试失败或租约过期的任务 |
| POST /api/v1/documents/{id}/reader/save | multipart 包含 file、baseVersion，原子保存 Markdown 版本与解析任务 |
| POST /api/v1/documents/{id}/reader/citations | 保存选区摘录 |
| POST /api/v1/documents/{id}/reader/explain | 划词解释 |
| POST /api/v1/documents/{id}/reader/ask | 支持 parts 或 selection_anchor_id 的当前文档问答 |
| GET /api/v1/documents/{id}/reader/citations/{answer}/{source} | 验证回答、快照与文档归属后返回引用范围，parse 参数指定当前快照 |

资料不存在或属于其他账号时返回 404。未经认证返回 401，CSRF 校验失败返回 403，重名或版本冲突返回 409。账号注销需要当前密码，注销后撤销其所有会话。

## 验证

在下述独立测试实例设置 `READER_MODE=test`、`READER_TEST_URL`、临时邮箱和数据库环境，启动本机解析服务。运行 `node platform/tests/reader_tabs.cjs` 检查最近文档重试、草稿保护、标签切换与换号隔离。启用自助注册时另运行 `node platform/tests/self_signup.cjs` 检查协议弹窗和登录，`python3 -B platform/tests/integration.py` 包含缺失及过期协议版本的拒绝用例。

- D3.6.5.2 至 D3.6.5.4 使用 Python 3.11+ 的独立环境和 `platform/edge/requirements.txt`，并准备下方 D3.6.4 的 Apache 环境。运行 `python -B platform/tests/edge_operations.py` 验证离线签发、续签、撤销、回环双向 TLS、运行预检、故障关闭与续期替身。另按 D3.6.1 备全新一次性库及 Java 环境，运行 `python -B platform/tests/edge_operations.py --platform`，验证备用设备动态码登录和旧会话失效后销毁专用库。现场仍须验证真实网络、系统启动和发信。
- D3.6.5.1 从根目录运行 `python3 -B platform/tests/tailnet_policy.py`，仅使用 Python 标准库和合成输入。覆盖策略范围、审批、地址、撤销和文件比对。再运行下方 D3.6.4 两项测试验证私网预检和请求到期。原生策略测试及真实设备隔离另按[接入手册](edge/TAILSCALE.md)验收。
- D3.6.4 用非特权账号从根目录执行 `python3 -B platform/tests/network_boundary.py`，需要[代理运行环境](edge/README.md#分开配置与启动)和支持 `-addext` 的 OpenSSL。可用 `TEST_HTTPD`、`TEST_HTTPD_MODULES` 指定程序和模块绝对路径。测试自动生成隔离证书，实际监听仅限回环。另按下方 D3.6.1 准备全新独占空库和 Java 配置，运行 `python3 -B platform/tests/network_boundary.py --platform` 验证真实代理到 Java 的登录和设备撤销，结束后销毁专用库。两项均不能替代现场网络验收。
- D3.6.3 从根目录执行 `python3 -B platform/tests/console_assets.py` 检查 `READER_TEST_JAR` 或默认打包产物。用下方 D3.6.1 的独立空库环境运行 `python3 -B platform/tests/console_browser.py`，需要支持 `-addext` 的 OpenSSL、可加载 Playwright 的 Node.js 及 Chromium。脚本临时建立仅供测试的双域 HTTPS 代理，使用合成账户，不需要实际域名和私网密钥。结束后销毁专用测试库。另跑请求边界和本机管理浏览器回归。
- D3.6.1 和 D3.6.2 另备空白、独占、可销毁的回环 `hmrstage*` 库。设置 `READER_DB_URL`、reader 用户的 `READER_DB_PASSWORD`、已构建的 `READER_TEST_JAR` 绝对路径及空闲端口的 `READER_TEST_URL=http://127.0.0.1:端口`。从根目录运行 `python3 -B platform/tests/entry_boundary.py`。脚本分阶段启停 Java，使用临时邮箱和合成账户绑定验证器，再切换生产模式验证双入口、超时、改密和管理开关重启。可选设 `READER_TEST_PREVIOUS_JAR` 指向可信的 V30 测试构建以验证升级。库中保留测试数据，结束后销毁专用测试库。下述 D3.2 生产用例开启管理时两端同步设置 `READER_ADMIN_URL=https://admin.example.invalid:9443` 及独立临时 `READER_ADMIN_PROXY_TOKEN`。另用新库分别测试关闭管理时保留和省略整对配置。
- D3.3 从项目根目录运行 `.platform/agent-venv/bin/python -B platform/tests/internal_services.py`，使用临时凭据、回环服务和模型替身。Java 配置测试沿用 D3.1。D3.2 的隔离实例和测试进程增加 `READER_CALLBACK_TOKEN`。验证旧回调到期时，在 Java 启动前注入上一枚及截止时间，测试进程同样配置并设 `READER_TEST_ROTATION=1`，启动后立即运行请求回归，测试开始时剩余期限应在 1 至 60 秒内。另以独立双向凭据运行 A 阶段账户安全和文档搜索，Agent 进程单独配环境。请勿传入正式密钥或生产数据库。
- D3.2 使用独占的空白 `hmrstage*` 库和合成凭据，先按下方 A 阶段本机环境运行 `python3 -B platform/tests/request_boundary.py`。另起全新生产模式测试实例，`READER_PUBLIC_URL` 设为 `https://example.invalid` 或带测试端口，`READER_TEST_URL` 指向 Java 的 HTTP 回环端口。只使用临时代理令牌、独立目录和无投递能力的本机 SMTP 配置。测试进程与服务共用该实例的配置，再运行同一脚本。脚本模拟代理标头、核对限流计数，不接触公网。另在 TLS 终止端实测证书、外部 Host 拒绝、转发标头重建和浏览器流程。文档搜索回归需要为解析进程准备 PDF 资源，设置 `READER_TEST_PARSER` 和 `READER_AGENT_TOKEN` 后运行 `python3 -B platform/tests/document_search.py`。
- D3.1 在项目根目录运行 `python3 -B platform/tests/deployment_checks.py`。默认读取 platform/target 中的构建产物，也可设置 `READER_TEST_JAR` 指向本次构建的 JAR 绝对路径。使用临时目录、合成配置与未运行服务的回环地址，检查退出码、脱敏、配置覆盖及预检无文件副作用。另用一次性空库确认预检与错误启动都不建表，正确启动后检查会话 Cookie，停服后运行 `recovery audit`。
- [D1 写入及删除](tests/data_safety.py) 在独占的临时 hmrstaged1 前缀库、本机邮箱及应用上执行 `python3 -B platform/tests/data_safety.py`。沿用 A 阶段环境。显式设置临时 READER_STORAGE 和 READER_DELETION_LEDGER，在一次性文件目录的父目录创建空标志 d1-disposable。测试会暂时更改样例目录权限、创建测试触发器、撤销合成会话。不要与其他测试并行。
- [D1 恢复](tests/restore_drill.py) 使用两个可丢弃的空白 hmrstaged1 前缀库。沿用相同的 reader 凭据，将 READER_DB_URL 指向第一个库，READER_TEST_RESTORE_SCHEMA 指定第二个库。准备 mysqldump、已构建的 READER_TEST_JAR 绝对路径、本机解析服务 READER_TEST_PARSER、未占用的回环 READER_TEST_URL、独立测试密钥及管理密钥。不设置真实 SMTP 和模型密钥。执行 `python3 -B platform/tests/restore_drill.py`，脚本自行启停应用，验证后销毁专用测试库。以上脚本从仓库根目录运行。

安全测试请单独准备本机临时库、上传目录、随机内部令牌和解析服务。不要使用日常开发数据库或真实模型密钥。

- 在独立实例设置 `READER_TEST_URL` 后运行 `node platform/tests/account_switch.cjs`。可用 `READER_TEST_WIDTH=390` 复测窄屏，`READER_SCREENSHOT_DIR` 可选。
- `python3 -B platform/tests/account_security.py` 仅供本机单实例和单解析工作进程使用。Java 和测试共用 `READER_DB_URL`（127.0.0.1 上的 hmrstage 前缀临时库）、reader 用户、`READER_DB_PASSWORD`、`READER_AGENT_TOKEN`。将 `READER_AGENT_URL` 指向测试脚本待监听的空闲回环端口，`READER_TEST_PARSER` 指向另一端口的本机解析服务，`READER_TEST_URL` 指向 Java 服务。脚本使用 mysql 客户端变更样例账户状态，用替身控制问答及解析时序。完成后销毁临时实例。

- `python3 -B platform/tests/account_recovery.py` 和 `node platform/tests/account_recovery.cjs` 验证 B 阶段。与上述隔离实例共用数据库、邮件目录、签名密钥和测试 URL。测试仅对样例调整冷却时间与截止时间，不能指向日常数据。使用 playwright 和 Chromium，必要时设置 READER_TEST_CHROME。密集重复跑多套注册测试会触发真实限流，请按返回时间分批复测。
- C 阶段在上述独立实例另设 `READER_ADMIN_KEY`、`READER_AI_DAILY=10`、默认存储额度，采用 A 阶段的独立解析服务和 Agent 替身端口。先在空白库运行 `python3 -B platform/tests/management.py`，才能覆盖唯一超管保护。脚本创建合成管理员、临时切换全库注册和解析开关，短时注入审计故障。不要与其他用例并行。A 阶段问答回归也须明确配置正数测试额度。执行 `node platform/tests/management.cjs` 验证桌面和窄屏，另设 `READER_TEST_ENGINE=webkit` 验证 WebKit。测试仅限一次性环境，不能用于实际交接。
- D2 沿用 C 阶段专用环境，串行运行 `python3 -B platform/tests/management_sessions.py` 和 `python3 -B platform/tests/management_requests.py`。后者会切换注册开关、修改合成账户期限、短时创建故障触发器。浏览器脚本会让一次已提交请求等待 12 秒超时，再刷新并核对原编号。
- D2.4 在单独的 C 阶段测试实例运行 `python3 -B platform/tests/management_audit.py`。服务和测试进程都要将 `READER_ADMIN_ALERT_DIR` 指向同一新建的 0700 空目录。可将 `READER_TEST_APP_LOG` 指向该实例的日志，验证降级输出。测试短时改变专用目录权限并注入审计和计数器故障，禁止使用日常目录或共享库。密集运行注册登录用例触发限流时分批运行，保持限流配置。
- D2.5 在全新、独占的 C 阶段测试实例执行 `python3 -B platform/tests/management_handover.py`。管理回归需要本机 `ssh-keygen`，测试进程生成临时复核人和签名密钥。使用合成账户推进样例任期和凭证有效期。不要注入正式名册、真实私钥或日常告警目录。
- 共用测试辅助脚本通过本机邀请命令和文件收件箱注册合成账户。普通测试调用注销接口仅进入等待期，结束后应整体销毁一次性测试环境。不可依赖即时删除来清库。

服务启动后执行真实 MySQL 集成检查。

```sh
python3 platform/tests/integration.py
python3 platform/tests/integration.py --restart
```

`--restart` 会重启该开发脚本管理的服务，验证会话、资料库和文件持久化。测试覆盖 CSRF、登录失败、重复注册、文件校验、多账号访问隔离、跨设备共享、并发修改冲突、会话撤销、退出与注销。

`node platform/tests/favorites.cjs` 验证一键星标、文件夹独立管理、幂等和越权保护。`python3 platform/tests/home_preview.py` 检查预览、批量加入的事务回滚和权限。

安装 Playwright 与其 Chromium 后，可以运行 `node platform/tests/browser.cjs` 检查正常页面入口。浏览器检查覆盖注册、三种文件上传、原字节下载、同账号两个浏览器会话、手机尺寸布局、退出和注销。Safari 与 iPhone、iPad 真机验证安排在客户端适配阶段。

`python3 platform/tests/learning_records.py` 验证连续高光、注释搜索、版本合并、分页和跨账号隔离。

`node platform/tests/mobile_navigation.cjs` 使用两个临时账号，检查封面预览、标签切换、文件夹与列表位置恢复、学习记录分级检索、返回与重试、助手草稿、高光与待办回跳和账号隔离。Chromium 通过触摸事件验证横滑和拖动，设置 `READER_TEST_BROWSER=webkit` 时改用点按。可用 `READER_TEST_URL` 指向隔离测试服务，设置 `READER_SCREENSHOT_DIR` 保存样例截图。测试无需模型密钥。

`node platform/tests/reader.cjs` 验证资料库阅读入口、引用刷新恢复、手机尺寸回跳、同内容的账号隔离、伪造 ID 拦截、Markdown 版本与历史引用、PDF 跨页和 Word 跨段选区。添加 `--ai` 会使用已配置的真实 DeepSeek，验证 TODO 问助手、手动完成、对话追问与上下文权限，以及选区提问、monitor 第 5.1 节释义、划词解释、全文问答和回答引用恢复。

添加 `--restart` 会重启开发服务，并核对恢复登录后仍能从 MySQL 快照重建原文高亮。

阅读器测试会禁止浏览器端的 Markdown、Word 转换和 PDF 文本提取，并在首次打开前确认上传已触发服务端解析。电脑、手机和平板尺寸的浏览器核对相同 parse_id、文本条目与引用高亮。设置 `READER_TEST_BROWSER=webkit` 可使用已安装的 Playwright WebKit。

`python3 platform/tests/server_parsing.py --restart` 使用本机开发库验证自动索引、UTF-16 边界、过期租约恢复、幂等发布、旧快照兼容、解析失败重试、空 Markdown 和权限。该脚本仅操作其创建的测试账号与文档。

`node platform/tests/reader_ui.cjs` 验证三栏折叠、TODO 保存、阅读编辑切换、草稿预览、保存和旧锚点回跳，以及手机与平板布局。加 `--ai` 可验证真实讲解和提问进入 Q&A，并从记录恢复引用。设置 `READER_TEST_BROWSER=webkit` 可检查 WebKit 布局。账号集成检查还覆盖 TODO 的账号隔离、跨会话读取和修改冲突。

`node platform/tests/reader_motion.cjs` 验证短时折叠、快速反向操作、中途开启“减少动态效果”、选区进入同一对话、可移除附件、分步回答、待办修改失败恢复，以及原文节点保持与划词高亮。设置 `READER_TEST_BROWSER=webkit` 可在 WebKit 重复检查。动效作用于界面容器和控件，不对正文做位移缩放，使用浏览器原生动画，无需额外动画依赖。

`node platform/tests/reader_views.cjs` 验证目录及助手侧栏开关时保持当前文字位置、快速反向操作、阅读与编辑的滚动和光标恢复、预览滚动恢复、保存 Markdown 后定位原段落、手机布局、减少动态效果，以及 PDF 缩放后的文字位置和跨页引用。视图书签与持久化引用锚点独立，正文节点不因开合侧栏或切换模式而重建。

`python3 platform/tests/reading_progress.py` 检查进度权限、CSRF、UTF-16 边界、重复补存、并发设备冲突、旧序号拦截、Markdown 版本映射和 PDF 页内位置；加 `--restart` 检查重启服务后恢复。`node platform/tests/reader_progress.cjs` 通过独立设备会话验证刷新、重新打开、手机平板接续、旧页面防覆盖、离开补存、网络失败重试、引用导航优先级、旧版本暂停同步及 PDF 不同屏幕下恢复同一字符。设置 `READER_TEST_BROWSER=webkit` 可使用 WebKit。

`python3 platform/tests/library_reading.py` 检查资料库进度和实际时间、最近阅读排序/分页/过滤、访问不覆盖位置、历史版本、级联删除及账号隔离。`node platform/tests/library_reading.cjs` 检查三个设备会话上的展示、接续阅读、返回刷新、短文阅读记录、搜索和原文锚点，支持 `READER_TEST_BROWSER=webkit` 及 `READER_SCREENSHOT_DIR`。

`python3 platform/tests/reader_settings.py` 检查设置合法值、权限、账号绑定、幂等补存和并发字段合并，`--restart` 验证服务重启后的恢复。`node platform/tests/reader_settings.cjs` 检查三个设备会话的自动保存/恢复、字号及宽度变化保留原文位置、延迟设置不打断划词、离开补存、失败重试、PDF/Word 和引用回跳，支持 WebKit 和截图目录环境变量。

`python3 platform/tests/document_search.py --ai` 检查章节、正文片段、UTF-16跨节点定位、短词回退、版本/账号隔离，并用真实 DeepSeek 验证长文 monitor 第 5.1 节查找、补读及引用。`node platform/tests/library_search.cjs` 验证搜索入口、手机平板布局、跳转优先于进度恢复、PDF/Word 高亮、历史链接和片段 HTML 安全，支持 `READER_TEST_BROWSER=webkit` 与截图目录。
