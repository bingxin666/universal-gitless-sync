# Universal Gitless Sync：Obsidian 跨平台同步调研

调研日期：2026-11-26（Asia/Shanghai）。范围：GitHub.com、GitLab.com / Self-Managed、Gitea、Forgejo；Obsidian 桌面、iOS / iPadOS、Android。本文只做设计与文献/公开源码核验，不含插件实现，不是实机兼容认证：没有在这些平台登录、写入测试仓库或运行手机 App。

> **实现更新（2026-11-28）**：下文保留原有 REST 待审方案的调研。当前插件的 GitLab 普通上传已改用 Git Smart HTTP 的旧 OID 条件直推；授权、平台要求和验收状态以 [README](<README.md>) 为准。

## 1. 推荐方案与范围

**首版走 HTTPS API，不安装 Git、不建本地 `.git`，不要求自建同步服务。用一套三方比较与恢复逻辑、四个仓库适配器和两种 OAuth 授权流程。不提供 PAT、静态凭据输入或自动生成密钥的入口：GitHub.com / 支持的 GitLab 用 Device Flow；Gitea / Forgejo 用公有客户端 Authorization Code + PKCE。移动端 HTTPS 回调页只交接一次性授权码，不参与同步。**

| 平台 | 首选读写路径 | 首版发布策略 |
|---|---|---|
| GitHub.com | REST 固定快照 + GraphQL `createCommitOnBranch(expectedHeadOid)` | 优先实现。真机与双客户端并发用例过关后，开放同一分支的前台自动双向同步。 |
| GitLab.com / Self-Managed | REST 树/文件 + Commits API `actions[]` | 支持固定快照读取、手动发布到待审分支并去 GitLab 合并。现有分支直写只有文件级保护，默认不开放自动写入。 |
| Gitea | REST 文件树 + 多文件提交；1.26 增加真实的目标分支前置条件，可用“临时分支提交 → 条件发布” | 1.26 系列优先验证条件发布；未通过前同样只读 / 手动审阅发布。早期版本即使有批量接口，也不能假定有分支级校验。 |
| Forgejo | REST 文件树 + 多文件提交 | 15 LTS、17 系列优先验证固定快照与待审分支。不能沿用 Gitea 的分支更新语义，默认不开放现有分支自动写入。 |

这里的“分支级前置条件”（CAS）是指：**客户端从提交 H 读到内容、生成变更；只有目标分支仍指向 H，服务端才接受发布。** 多文件合为一笔提交只解决“同批文件是否一并出现”；文件 SHA/最后修改提交只保护部分文件；两者都不是 CAS。“手动”与“同步前再查一次”本身不能消除两个请求间的竞态。若产品要求四个平台都能安全自动写同一分支，优先评估 Git Smart HTTP 的条件发布路径（见 §6.2），而不是把弱前置条件标作等价能力。

MVP：一 Vault 对一个专用私有仓库、已初始化的固定分支、可选固定目录（默认仓库根）；Markdown 与大小受控的普通二进制；初始化预览、手动同步、冲突保留、删除保护、离线恢复。**不做**多映射、配置/插件同步、后台常驻、LFS、子模块、符号链接、全量历史下载、历史重写、端到端加密、自建账号服务。建议 README 说明：仓库保存明文与历史版本，私有不等于端到端加密；有其他同步器或 iCloud 等也操作同份文件时，不同时启用自动双向同步。受保护分支、签名/审批/CI 策略照常生效，不改服务端保护规则。

### 参考项目及取舍

用户提到的是 [Silvano Cerza 的 GitHub Gitless Sync](https://github.com/silvanocerza/github-gitless-sync/tree/2ebd201da91433fc84e75296dae9f8f3e4ff1139)，不是名称相近的 [Gitless Vault Sync](https://github.com/triptu/markdown-github-sync)。前者 [manifest](https://github.com/silvanocerza/github-gitless-sync/blob/2ebd201da91433fc84e75296dae9f8f3e4ff1139/manifest.json) 标注 `isDesktopOnly: false`、`minAppVersion: 1.7.7`；[客户端](https://github.com/silvanocerza/github-gitless-sync/blob/2ebd201da91433fc84e75296dae9f8f3e4ff1139/src/github/client.ts) 用 `requestUrl`、GitHub Git Database API 与 ZIP 下载，[README](https://github.com/silvanocerza/github-gitless-sync/blob/2ebd201da91433fc84e75296dae9f8f3e4ff1139/README.md) 提供手动/定时同步、桌面分栏/手机单栏冲突视图。可借鉴交互，但不要照搬把 PAT 放入 `saveData` 的做法、先读移动分支再取对象的做法、递归树不判 `truncated` 的做法；README 也已警告同步配置会暴露令牌。建议独立实现，不复制 [AGPL-3.0 上游代码](https://github.com/silvanocerza/github-gitless-sync/blob/2ebd201da91433fc84e75296dae9f8f3e4ff1139/LICENSE)，如计划复用，先独立确认许可证义务与目录 fork 规则。已有 [GitLab Gitless Sync](https://community.obsidian.md/plugins/gitlab-gitless-sync) 可作为产品参照，不把它自报的兼容性当本项目的测试结果。

## 2. 认证 Workflow

### 2.1 MVP：OAuth-only，每台设备单独授权

不让用户创建或粘贴长期凭据，不打包固定 `client_secret`，不把 GitHub Actions、GitLab CI 或网页登录 cookies 当成插件认证。**OAuth-only 并非零令牌**：平台仍签发短期 access token，并可能返回 refresh token，由插件保管；`client_id` 是公开的应用标识，不是访问凭据。

1. 在插件里选择平台，填写实例或仓库地址（自托管可含 HTTPS 端口与部署子路径）、分支和同步目录。已为该实例注册的应用可预配 `client_id`；自托管实例未预配置时，由实例管理员按策略预注册，或用户在允许的情况下到该实例 `Settings → Applications` 注册公有应用，只将 `client_id` 填入插件。注册按实例做一次；各设备仍独立授权。同一个公有 client ID 可在该实例的多台设备复用，不跨任意实例复用，也不借用 Git 客户端的内置应用。
2. 用户点“连接”后，用系统浏览器直接到目标 Git 平台登录、SSO/MFA、同意授权。插件不采集账户密码、不嵌入登录页。回到 Obsidian 后做只读检查：用实际仓库、分支和树端点，不为验证写测试提交，也不为读取头像去扩大 scope。展示实例、仓库、目标分支与已知权限；公开仓库默认不上传。权限、仓库身份变化或不明时暂停。
3. 授权完成后，插件用 `Authorization: Bearer …` 直连仓库 API。access/refresh token 与短时待授权状态只进本设备的 `app.secretStorage`；普通设置仅存引用和非敏感配置，不提供手动输入 token 的 UI。引用绑定实例、客户端与连接；改主机/账户需重授权，不试送旧 token。按 `expires_in` 刷新，每连接只允许一个 refresh 在途；收到轮换结果先保存再放行写入，刷新失效转“重新授权”并保留队列。解绑时停同步并清引用；没有可用撤销接口就指导去平台的“已授权应用”撤销。公开 d.ts 未提供 `deleteSecret`，不承诺解绑即删除底层存储；可引导在 Obsidian Keychain 设置清理。

| 平台 | 采用的流程 | 授权范围与上线约束 |
|---|---|---|
| GitHub.com | **GitHub App Device Flow** 获取 user access token；应用启用 Device Flow。 | App 只安装在选定仓库，按需要给 `Contents: Read and write`，不申请 `Workflows`；用户实际权限与 App 安装权限取交集。无需在插件里签发 installation token、保存 App 私钥或使用网页兑换所需 `client_secret`。[GitHub App Device Flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token) |
| GitLab | **公有客户端 Device Grant**。17.2 实验、17.3 默认启用、17.9 GA；建议以 ≥17.9 且应用允许该 grant 为支持门槛。必要时另验公有客户端 Code + PKCE。 | REST 双向用 `api`，范围较宽需明示；只读用 `read_api`。`write_repository` 只用于 Git-over-HTTP，不是 REST 写 scope。GitLab.com 与自托管各自注册或配置 client ID。[OAuth API](https://docs.gitlab.com/api/oauth2/) · [scope](https://docs.gitlab.com/integration/oauth_provider/#view-all-authorized-applications) · [实例注册约束](https://docs.gitlab.com/cli/authentication/#oauth-gitlab-self-managed-gitlab-dedicated) |
| Gitea | **公有客户端 Authorization Code + PKCE (`S256`)**，不走 Device Flow，不用 `client_secret`。移动端默认固定 HTTPS 回调。 | 以 1.23 起文档所述的粒度为下限，发布以当前受支持且实际核验的版本为准；只申请 `write:repository`（读取用 `read:repository`）。它限制操作类别、不是单仓权限；未知或无有效细粒度 scope 可能回退为更宽访问，插件不得自动扩大。需要单仓边界时用只加入目标仓库的非管理员账户。[OAuth provider](https://docs.gitea.com/development/oauth2-provider) · [API 用法](https://docs.gitea.com/development/api-usage#oauth2-provider) |
| Forgejo | **公有客户端 Authorization Code + PKCE (`S256`)**，所查 15 LTS / 17 没有 Device Flow。移动端走 HTTPS 回调。 | 所查版本的 OAuth **没有仓库级 scope**，获得的访问能力跟随用户账户，不会因为在插件中选择仓库就被限制。建议用仅加入同步私有仓库的非管理员账户，以账户成员权限缩小影响面，并在授权前明示范围；这不能改写令牌本身的权限模型。若要求服务端把 OAuth 令牌本身绑定到单一仓库，所查 Forgejo 版本不符合，不用应用内仓库选择冒充安全边界。[OAuth provider](https://forgejo.org/docs/v17.0/user/authentication/oauth2-provider/) · [API 用法](https://forgejo.org/docs/latest/user/api-usage/#oauth2-provider) |

### 2.2 GitHub / GitLab：Device Flow

- **Device Flow（有官方支持时优先）**：GitHub.com `POST https://github.com/login/device/code` → `POST /login/oauth/access_token`；GitLab 实例 `POST /oauth/authorize_device` → `POST /oauth/token`，以公有客户端按表单请求。弹窗明确显示站点、应用名、`user_code`、倒计时与“在浏览器验证”，只把验证码给用户，不把 `device_code` 放在 UI、剪贴板或日志。用 `grant_type=urn:ietf:params:oauth:grant-type:device_code`、`client_id`、`device_code` 轮询，遵守响应 `interval` / `expires_in`；`authorization_pending` 等待，`slow_down` 采服务端间隔或按 RFC 加 5 秒，拒绝/过期停止（GitHub 可能以 HTTP 200 返回 OAuth 错误）。手机切浏览器时可暂停轮询、回前台恢复；若进程丢失，首版重新发起或只在设备凭据存储中短期保存。GitHub App 要启用 Device Flow；若使用 GitHub App 兑换时的 `repository_id` 限定，不把它当唯一授权屏障（官方注明当 App/用户无权访问该库时可能忽略这个参数），仍要求只安装到选定仓库并核验目标。默认短期用户令牌约 8 小时、刷新令牌约 6 个月，以响应为准；该方式的 refresh 也不需 `client_secret`。[刷新规则](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens) · [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628#section-3.5)

### 2.3 Gitea / Forgejo：同一个 PKCE 登录实现，两家各自的权限策略

1. 在目标 Git 实例注册 OAuth 应用，取消勾选 **Confidential Client**。登记精确 HTTPS 回调，例如 `https://auth.example.org/callback/<instance-key>`；只配置可公开分发的 `client_id`。回调页可以由插件作者托管或用户自托管，不需要能主动访问内网 Git 实例，只需要用户设备上的浏览器和插件各自能连接所需地址。
2. Obsidian 为每个待授权事务生成随机 `state` 与 `code_verifier`，只用 `S256` 派生 `code_challenge`。绑定发起设备/Vault、规范化实例（issuer）、`client_id`、回调地址和截止时间。在系统浏览器打开该实例的 `/login/oauth/authorize`，带 `response_type=code`、`client_id`、`redirect_uri`、`state`、`code_challenge`、`code_challenge_method=S256` 和该平台允许的 scope。若用 GitLab PKCE，改用 `/oauth/authorize` 与 `/oauth/token`。
3. 登录后平台将浏览器送到 HTTPS 回调页。该页提供可点击的“返回 Obsidian”，通过 `obsidian://universal-gitless-sync-auth` 交接一次性 `code/state`（或错误）和预设回调标识，不转发 access token、refresh token、`code_verifier`、密码或笔记。只允许预定回跳目标，不执行用户指定的跳转；无第三方脚本、分析和资源，请求侧关闭查询日志/缓存，页面使用 `Cache-Control: no-store`、严格 CSP、`Referrer-Policy: no-referrer` 并清除地址栏敏感参数。**静态页也可能让托管层接触查询中的授权码**，不要承诺“任何第三方均看不到 code”，也不要把它做成有凭据的同步代理。
4. 插件检查回调属于本次未过期、未消费的事务；严格匹配 `state`、回调标识和最初的实例/Vault。多实例接入时按 [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700#section-4.4.2) 核对授权响应 `iss`（服务器支持时），不支持则按 issuer 分别注册不同的精确回调地址并校验回调匹配，不能让回调参数决定换令牌的主机。Obsidian 直接向先前绑定的 `/login/oauth/access_token` POST：`grant_type=authorization_code`、`code`、`client_id`、**原** `redirect_uri`、`code_verifier`；无 `client_secret`。测试冷启动、错 Vault、重复回跳、浏览器阻止自动回跳；不能完成时让用户手动点回跳按钮或重发授权，不切换到其他凭据入口。[RFC 8252](https://www.rfc-editor.org/rfc/rfc8252#section-7) · [RFC 7636](https://www.rfc-editor.org/rfc/rfc7636)

**不部署 HTTPS 页的边界**：Gitea 默认只接受 HTTP(S)；[v1.27.0 配置](https://github.com/go-gitea/gitea/blob/v1.27.0/custom/conf/app.example.ini) 已有管理端 `[oauth2] CUSTOM_SCHEMES`，若管理员允许 `obsidian` 并注册精确回调，可单独验收直接返回 Obsidian。Forgejo 17 所查 [注册表单](https://codeberg.org/forgejo/forgejo/src/tag/v17.0.2/services/forms/user_form.go) 与 URL 校验只允许 HTTP(S)，不依赖直接注册 `obsidian://`。两者的公有客户端可考虑桌面 loopback；Obsidian 移动插件没有可依赖的本机 HTTP 监听能力，不用桌面 loopback 当手机主路径。GitLab [Doorkeeper 配置](https://github.com/gitlabhq/gitlabhq/blob/master/config/initializers/doorkeeper.rb) 未默认禁止 `obsidian://`，如需 Code + PKCE 仍须按实例及真机验证。若实例不能注册公有 OAuth 应用，也没有预配的 client ID，或手机侧既不允许 HTTPS 回调页也不接受合格的直接回跳，该组合就不能做 OAuth 登录，明确标记为不支持。

## 3. Obsidian 桌面与手机适配

- **同一插件包**：`isDesktopOnly: false`，建议 `minAppVersion: 1.11.5` 并同步维护 `versions.json`。`App.secretStorage` 的公开 API 自 1.11.4 提供；1.11.5 **桌面**日志确认使用系统能力做落盘加密（Linux 依赖可用的 keyring），同期**移动端**日志没有承诺同样的落盘机制。官方指南称存储按 Vault 隔离于普通插件文件，但其他有权限的插件可引用同 Vault 的 secret；不宣称它等同 iOS Keychain/Android Keystore、跨设备同步或能防同进程插件。手机首次连接独立授权，旧版不回退明文。[类型声明](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts) · [存储指南](https://github.com/obsidianmd/obsidian-developer-docs/blob/main/en/Plugins/Guides/Store%20secrets.md) · [桌面 1.11.5](https://obsidian.md/changelog/2026-01-20-desktop-v1.11.5/) · [手机 1.11.5](https://obsidian.md/changelog/2026-01-20-mobile-v1.11.5/)
- **跨端运行时**：浏览器目标构建；不依赖 Electron、Node `fs/path/crypto/Buffer/child_process` 或原生 Git（检查间接依赖）。按 `Platform.isMobileApp/isIosApp/isAndroidApp` 做运行时分支，按窗口宽度选择 UI；桌面模拟只能验布局。优先 Web Crypto、`Uint8Array` / `ArrayBuffer`；PKCE 依赖的加密随机数/SHA-256 要特性检测、不能降级为弱随机或 `plain`。如后来使用 `appendBinary`，它是 1.12.3 才提供的 API，需另调版本门槛。[移动开发](https://docs.obsidian.md/Plugins/Getting%20started/Mobile%20development) · [Manifest](https://docs.obsidian.md/Reference/Manifest)
- **文件 IO**：可见文件优先 `Vault` 的读写/二进制 API。Markdown 更新时用 `Vault.process` 比对读取内容与预期，防止覆盖计算计划后用户又写的内容；打开且尚未安全落盘的文档、二进制替换、目录迁移遇不确定就暂停，给出提示。隐藏文件/内部日志用窄范围 `DataAdapter`，以 `Vault.configDir` 获取真实配置路径，不假定恒为 `.obsidian`。被批准的删除优先移到可恢复区或调用用户回收站机制（始终排除 `.trash` 和本插件恢复目录）；实际不可恢复删除另确认。不能假定跨设备 rename/replace 原子，也不把 mtime 当内容标识。注意 `Vault` 的 `create` 在首轮加载也可能对所有现有文件触发：初始化扫描与事件订阅在 `onLayoutReady` 交接，事件只标“脏”，再做复查，不把启动事件当上传指令。[Vault 指南](https://github.com/obsidianmd/obsidian-developer-docs/blob/main/en/Plugins/Vault.md) · [公开 API](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts)
- **网络与生命周期**：REST 优先 `requestUrl({ throw: false })`，避免 WebView CORS；但它是整包响应，没有公开流式、`AbortSignal` 或重定向开关。JS 超时/取消仅停止等待或后续调度，**不能认定请求停止**。在前台布局就绪、回到前台（`visibilitychange`）、网络恢复提示、文件保存后去抖和“立即同步”时触发；合并触发、单 Vault 单任务、可把回前台去抖初值设为 60 秒。切后台/锁屏不开始新批次；重新进入从持久化日志恢复，先核查上次写入。不要承诺关 App 后常驻同步、系统唤醒或“离开 App 时必定已同步”；系统原生后台任务不在社区插件公开 API 内。[Apple 后台执行](https://developer.apple.com/documentation/uikit/extending-your-app-s-background-execution-time) · [Android 后台限制](https://developer.android.com/about/versions/oreo/background)
- **手机交互**：用命令面板、ribbon 和设置页提供“立即同步 / 待上传 / 冲突 / 重连”，不过度依赖桌面状态栏。移动端单栏差异视图，保留“使用本地 / 使用远端 / 两份都留 / 手动合并”；桌面可双栏。显示“上次成功同步”和“剩余未上传数量”，弱网/大附件暂停可恢复；用户直点系统浏览器链接，不依赖异步 `window.open`，初连显示目标主机/权限/传输估算。
- **OAuth 回跳**：API 只注册 `obsidian://` 下独有的 action，不能给宿主增加自有 URL scheme。可将 `registerObsidianProtocolHandler` 放 `onload` 的第一个 `await` 前，处理函数等状态就绪后再验证。官方不保证自定义 action 跨 Vault 的分发或冷启动顺序；Safari/Chrome 可能要求用户点按钮。测试关闭 App、打开另一 Vault、切回、浏览器不放行、重复投递和事务过期；绑定校验失败绝不应用。若需要可恢复事务，仅短期存本设备且验证后清理；不保证插件关闭或所在 Vault 未加载时能回调。[Obsidian URI](https://obsidian.md/help/uri) · [协议处理器类型声明](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts)

## 4. 仓库 API：读快照、写提交、发布分支分别建模

### 4.1 统一接口，不统一保证

- **身份**：`RepoBinding` = 平台 + 规范化实例根（含部署子路径）+ 仓库稳定 ID（可取时）+ 完整分支名 + 可选仓库内目录。记录展示路径但不将它当唯一身份。GitLab 用 `GET /projects/{URL 编码的 namespace/project}` 解析数值项目 ID，之后用数值 ID；对重命名/迁移给出重新绑定确认。区分分支、commit、tree 与 blob ID，不把其中任一个冒充文件哈希，避免把所有 OID 硬写成 40 位（个别 API 本身另有 SHA-1 格式限制）。
- **适配器契约**：`inspect(binding)`、`getHead()`、`listTree(pinnedHead, cursor)`、`readBlob(entry, pinnedHead)`、`publish(changes, expectedHead, txnId)`；暂存/待审分支是独立的 `stage` 能力。最少返回 `head / tree / path / type / mode / blobId / size? / fileVersion? / complete` 和下一页游标。`publish` 明确报告 `published(head)`、`headMoved`、`reviewRequired`、`indeterminate` 等；文件级 API 不得假装接受 `expectedHead`。能力按实例、版本、仓库政策与凭据缓存，改账号/主机/分支或检测到版本变化即失效。能力探测使用只读元数据；`404` 不足以确认 API 不存在，Swagger 可禁用，版本也可能被反代或厂商定制。
- **读不变快照**：先解析分支到提交 H，再用 H 对应的树 OID 或用 `ref=H` 枚举、用 blob OID 读取文件。整次列表必须固定到同一提交；不得用分支名边分页边读取。只有确认完整的目录/子树才允许推导删除；一页失败、重复游标/路径、总数不一致、解析异常、截断无法解除、缺类型/大小时先停止危险变更，不把错误当空仓。已验证的不可变对象可按仓库与 OID 缓存；业务层用 SHA-256/内容比较处理本地，不能以普通 SHA-256 与 Git blob OID 直接比较。

### 4.2 GitHub.com：REST 读 + 有分支级前置条件的写

- **读**：`https://api.github.com`；`GET /repos/{owner}/{repo}/git/ref/heads/{branch}` 拿 commit OID → `GET .../git/commits/{oid}` 拿 `tree.sha` → `GET .../git/trees/{treeSha}?recursive=1` → `GET .../git/blobs/{blobSha}`（按媒体类型请求原始字节或解 base64）。递归树官方上限是 **100,000 项 / 7 MB 树响应**，不是单文件上传上限；`truncated=true` 时重走非递归子树（不传 `recursive`，不是传 `false`），非递归仍不完整则停止。Contents API 目录列举有 1,000 项限制，不作为主库存；Git Blobs 文档支持至 100 MB 的读取，不等同手机承诺。显式固定已通过测试的 `X-GitHub-Api-Version`；官方文档同时列 `2026-03-10` 与旧的 `2022-11-28`，新首发优先验证前者，不把 GitHub Enterprise Server 自动算作此版本范围。[树](https://docs.github.com/en/rest/git/trees#get-a-tree) · [blob](https://docs.github.com/en/rest/git/blobs#get-a-blob) · [Contents](https://docs.github.com/en/rest/repos/contents#get-repository-content) · [版本](https://docs.github.com/en/rest/about-the-rest-api/api-versions)
- **写**：首选 `POST https://api.github.com/graphql`，`createCommitOnBranch` 以 `expectedHeadOid: H` 条件生成一笔提交并推进分支；`additions` 含新增/修改的 base64，`deletions` 是原存在的路径，同一批内重命名可表达为新增+删除。返回 `commit.oid`；HTTP 200 也要看 GraphQL `errors` 和 mutation `data`。`clientMutationId` 可用于关联，**不是官方的幂等键**。自定义 Git mode / 特殊对象不走 MVP；在私有测试库验收 GitHub App Device Flow 用户 token 对选定仓库的读取、写入与拒绝矩阵。[GraphQL 提交](https://docs.github.com/en/graphql/reference/commits#createcommitonbranch) · [FileChanges](https://docs.github.com/en/graphql/reference/git#filechanges)
- **备选**：REST 创建 blob → `base_tree=H.tree` 创建差量树（删除是 `sha:null`）→ 父提交为 H → 发布。需要严格 CAS 时可用 GraphQL `updateRefs` 的 `beforeOid=H, afterOid=新提交, force=false` 条件发布。REST `PATCH /git/refs/heads/{branch}` 的 `force:false` 只保证快进、无 `expectedOld` 参数，不与精确 CAS 混称；若 GraphQL 不可用，默认不悄悄切到弱保证。空仓不能直接创建 ref。实现改为用 GraphQL 确认空仓和默认分支，经用户确认，用 Contents API 仅创建固定隐藏标记；只有首提交走这条路径，普通上传仍走条件提交。[空仓初始化](https://docs.github.com/en/rest/guides/using-the-rest-api-to-interact-with-your-git-database) · [Refs](https://docs.github.com/en/rest/git/refs) · [GraphQL `updateRefs`](https://docs.github.com/en/graphql/reference/git#updaterefs)

### 4.3 GitLab：一批一笔，有文件前置条件，无公开目标分支 CAS

- **读**：`{instanceBase}/api/v4` 下 `GET /projects/{id}/repository/branches/{branch}` 得 H → `GET .../repository/tree?ref={H}&recursive=true`，按目标版本使用 `Link` / `X-Next-Page` 或 `pagination=keyset` 的 `page_token`，不依赖总数。树文档把 `ref` 简写为分支/标签；官方 [TreeFinder 源码](https://github.com/gitlabhq/gitlabhq/blob/master/app/finders/repositories/tree_finder.rb) 先按 ref 解析 commit、再按 `commit.id` 查树，仍把完整 SHA 分页作为目标版本的合约用例。17.7 起不存在的树路径返回 `404`（以前可能 `200 []`），不要据此删除本地。内容优先用 `/repository/blobs/{blobSha}/raw`；GitLab 的 Repository Files JSON 可能将非 UTF-8 文本转码后再做 base64，不用于字节级同步。要 `last_commit_id` 时用以 H 固定的 `HEAD /repository/files/{filePath}?ref={H}`，或从文件元数据读相同字段。`blob_id`、`last_commit_id`、快照 H 是三样东西。GitLab 的 file path 和带层级的 project path 按 API 要求整体编码，避免代理提前解码或重复编码；说明可用项目数值 ID 规避命名空间编码问题。[Repositories](https://docs.gitlab.com/api/repositories/) · [Repository Files](https://docs.gitlab.com/api/repository_files/) · [Branches](https://docs.gitlab.com/api/branches/)
- **写**：`POST /projects/{id}/repository/commits`，`branch`、`commit_message`、`actions[]`（`create/update/delete/move`；内容按需 `encoding: base64`，`move` 用 `previous_path`）。`last_commit_id` 是已读路径的文件版本，仅用于需要的更新、移动、删除；不拿快照 H 或 blob SHA 填它，`create` 用 create 的路径语义，不用覆盖型操作。官方 18.7 起文档说明 Commits 大请求默认 >300 MB 拒绝、>20 MB 限 3 次/30 秒；blob JSON >10 MB 限 5 次/分钟，不能把这当所有实例承诺。[Commits](https://docs.gitlab.com/api/commits/#create-a-commit) · [GitLab REST 与分页](https://docs.gitlab.com/api/rest/)
- **关键源码核验**：不能用 `start_sha=H, force=false` 代替已有分支 CAS。[GitLab 18.11 `Commits::CreateService`](https://github.com/gitlabhq/gitlabhq/blob/v18.11.0/app/services/commits/create_service.rb) 把 `start_sha` 视为另一个起点；当目标已存在且不 force 会拒绝，[请求测试](https://github.com/gitlabhq/gitlabhq/blob/v18.11.0/spec/requests/api/commits_spec.rb) 也覆盖了该错误。`force:true` 是改写历史，不用；Gitaly 虽有内部 `expected_old_oid`，公开 REST 未暴露客户端指定它的契约（[Rails 客户端](https://github.com/gitlabhq/gitlabhq/blob/v18.11.0/lib/gitlab/gitaly_client/operation_service.rb) · [Gitaly](https://gitlab.com/gitlab-org/gitaly/-/blob/v18.11.0/internal/gitaly/service/operations/commit_files.go)）。[MultiService](https://github.com/gitlabhq/gitlabhq/blob/v18.11.0/app/services/files/multi_service.rb) 的文件级校验与最终提交不是客户端可控的同一前置条件；也不要把 MR 合并接口的 [`sha`](https://docs.gitlab.com/api/merge_requests/#merge-a-merge-request) 当目标分支 CAS，它绑定的是源分支。首版安全路径：以 H 用 `start_sha` 建一条新的唯一待审分支并提交，校验返回的父提交与变更，用户去 GitLab 检查、处理冲突和合并；未合并前清楚标为“待合并”，不算同步完成。


### 4.4 Gitea / Forgejo：共享请求形状，分别管理能力

- **读**：`{instanceBase}/api/v1/repos/{owner}/{repo}` 下 `GET /branches/{branch}` → `commit.id` 为 H → `GET /git/trees/{H}?recursive=true&page=N&per_page=M`。按真实返回 `page` 和 `truncated` 取完，必要时用 `total_count` 做交叉校验；响应 `sha` 可能是树 OID，不要求它等于 H。注意通用列表的参数用 `page/limit`，树用 `page/per_page`，树页大小在所查配置默认/上限 1,000，可由实例调整。`GET /git/blobs/{blobSha}` 读取；所查实现可能对超过配置的 blob 只返回元数据、无 `content`（默认 10 MiB）。如需读较大对象，应先限额，只有能用固定 `ref=H` 和树 OID 校验实际字节时才采用 raw，不把空 payload 当空文件。Forgejo 的 `GET /git/blobs?shas=...` 在 17 源码可见，可后续做短批量优化；不把此能力移植给 Gitea，按完整快照校验，并且不把批量文件接口当树库存。[Gitea tree](https://docs.gitea.com/api/1.22/operations/get-tree) · [配置](https://docs.gitea.com/administration/config-cheat-sheet#api-api) · [Forgejo tree](https://codeberg.org/forgejo/forgejo/src/tag/v15.0.0/routers/api/v1/repo/tree.go) · [Forgejo blob](https://codeberg.org/forgejo/forgejo/src/tag/v17.0.2/routers/api/v1/repo/blob.go) · [Forgejo 配置](https://forgejo.org/docs/latest/admin/config-cheat-sheet/)
- **多文件提交**：两者都有 `POST /repos/{owner}/{repo}/contents`，`branch`、`message`、`files[]`；通用 `operation=create/update/delete`，`content` 用 base64，修改/删除必须带该路径的原 **blob SHA**；不把 `last_commit_sha` 当请求前置条件。重命名首版统一转同一批的 create+delete，不依赖新版本的 `rename`/`upload` 枚举，也不使用无条件覆盖。服务端组装一棵树、创建一笔提交、更新一条引用；这个端点没有调用方指定的分支级 CAS。普通非强推会挡住不允许的历史回退，但不是“计划来自 H，提交也一定基于 H”。无论哪家，`force_push` / `force_overwrite_new_branch` 一律省略或显式禁用。同类冲突可能体现在 Gitea 422、Forgejo 409，反代/版本/钩子也可能产生其他状态，不能仅按一个状态码重试。[Gitea 变更 API](https://docs.gitea.com/api/operations/repo-change-files) · [Gitea v1.20.0 变更日志](https://github.com/go-gitea/gitea/blob/v1.20.0/CHANGELOG.md) · [Forgejo v1.20.1-0 源码](https://codeberg.org/forgejo/forgejo/src/tag/v1.20.1-0/routers/api/v1/repo/file.go)（有证据的版本，不声称是最早） · [Forgejo v17 写模型](https://codeberg.org/forgejo/forgejo/src/tag/v17.0.0/modules/structs/repo_file.go)
- **Gitea 1.26 起有另一个分支更新接口**：`PUT /repos/{owner}/{repo}/branches/{branch}`，`old_commit_id: H`、`new_commit_id: C`、`force:false`；不是早年 `PATCH` 改分支名，也不是 `POST /contents` 的隐藏参数。发布说明和 [1.26 服务端](https://github.com/go-gitea/gitea/blob/v1.26.0/services/repository/branch.go) 可证支持旧 OID 校验、快进限制，并下传带指定旧 OID 的 lease；业务层仍保证 **C 的直接父提交是 H**，绝不发强推。候选方案：先按 `old_ref_name=H` 新建唯一暂存分支 → 只在该分支提交 → 验证父提交、变更及仓库身份 → 条件发布到用户配置的目标分支。若 H 已变化，保留本地计划并重新比较，而不是把新 head 填进旧请求重放。验证目标版本对并发、权限、保护规则、通知/CI、重启后孤立暂存分支的行为；仅清理确认由插件建且仍指向预期结果的临时分支，无法安全条件清理就引导人工处理。[1.26.0 发布记录](https://github.com/go-gitea/gitea/blob/v1.26.0/CHANGELOG.md) · [创建分支](https://docs.gitea.com/api/1.26/operations/repo-create-branch) · [条件更新](https://docs.gitea.com/api/1.26/operations/repo-update-branch) · [较新 28.4 的路由](https://github.com/go-gitea/gitea/blob/v28.4.0/routers/api/v1/repo/branch.go)
- **Forgejo 15 LTS / 17 的 `PATCH /branches` 是重命名**，没有证据表明具有上述 Gitea `PUT` 的 `old_commit_id` 契约；不从 `api/v1` 或相似版本号推断互通。待审核模式：用 Branch API 从 `old_ref_name=H` 单独建唯一分支，再对这个分支批量提交，逐笔核对父 OID 与写入内容，用户到 Forgejo 创建/审阅 PR 并合并。不是向目标分支自动双向写入；Gitea 旧版同理，若实例不能从固定 OID 新建分支，则只读或走已验收的替代传输，不能从移动分支盲建。[Forgejo 15 分支源码](https://codeberg.org/forgejo/forgejo/src/tag/v15.0.0/routers/api/v1/repo/branch.go) · [17 分支源码](https://codeberg.org/forgejo/forgejo/src/tag/v17.0.2/routers/api/v1/repo/branch.go) · [发布周期](https://forgejo.org/docs/latest/admin/release-schedule/)

## 5. 同步引擎：三方比较、未知写入与恢复

**不变量**：任何时刻不能悄悄丢用户文件；不从不完整库存推导删除；没有目标分支写入证明就不标记同步成功；目标分支不强推。一次同步中的“本地多文件写入”并非数据库事务，靠持久化计划和恢复步骤，不宣称能跨端一并落盘。

### 5.1 首次绑定与计划

- 第一次没有共同基线。局部空 Vault → 预览远端导入；远端已初始化但同步目录无笔记 → 预览本地发布；两边均有内容 → 先预览路径/大小/差异，同字节建立基线、仅一侧存在视为新增候选、同路径不同内容视为冲突。**第一次、重新绑定、过滤器变化均不推导删除**。记录“移出管理范围”，不把它解释成删远端。README、仓库元数据和工具配置不应隐式上传/覆盖；用专用目录可避免根目录冲突。丢失数据库/换机按重新初始化处理，不拿别的设备日志当共同基线。
- `B` = 该路径最后一次确认同向/相同的内容或“已确认不存在”，带每路径基线 OID/摘要；`L` = 计划时的本地版本；`R` = 固定远端 H 的版本。未知、排除、未加载、读取失败和“确实不存在”一定用不同状态。首次靠明确用户选择，之后以内容摘要为准；mtime/size 只做候选缓存，真正写入/删除前复核，缓存周期重扫、记录排除原因。保存三方合并所需的基线对象引用或小文本基线缓存；基线不可取时走人工冲突，不能猜合并结果。

| 同路径状态（存在、内容及删除一起比较） | 动作 |
|---|---|
| `L = R` | 不写，确认一致并推进该路径基线。 |
| `L = B`、`R ≠ B` | 远端变化：预下载并验证字节，本地复核无新编辑再应用；删除按保护规则。 |
| `R = B`、`L ≠ B` | 本地变化：排入发布或待审；目标分支确认后才更新基线。 |
| `L ≠ B`、`R ≠ B` 且 `L ≠ R` | 真冲突，包括同名新增和一侧删除一侧修改；首版保留双方，不能以时间戳或“最后写者”决胜。 |

小、有效 UTF-8 Markdown 可后续在可靠基线基础上用三方行级 diff3 自动合并无重叠部分；重叠、二进制、编码不可保留、大小写/Unicode 折叠冲突、文件与目录同名、重命名与修改并发都进入人工处理。MVP 的重命名用同批删除/新增（可用唯一同内容线索给 UI 提示，不由启发式替用户决定）；刚好只改大小写的 rename 单独预览并真机验证，不能跨平台随意改名。冲突按路径记基线，未解决路径不推进；可独立处理的无冲突路径另批发布，依赖同一个 rename 的路径不能拆。允许用户保持原状、手动合并或保存两份；冲突副本默认放本地排除的恢复区，避免成为自动上传的新文件。

### 5.2 一次同步的持久化步骤

1. 单 Vault、单绑定会话执行（应用内合并所有触发；不把本地锁当全设备锁）。读取上次 journal → 获取 H 与完整树 → 生成清单 → 预览高风险变更。扫描或初始化期间记录待处理事件，不吞掉真实编辑。确认同一台设备环境、凭据、仓库、分支与过滤器未变。
2. 写入意图日志：随机 `txnId` / 批次 ID、预期 H、本地前置摘要、每路径操作与预期结果摘要、必要的原内容/备份定位，状态如 `planned → sent → remoteVerified → applying → complete`；并行再发一个写请求不算恢复。文件区应能保存版本化/校验过的日志和备份；每个 IO 前后都能重启重算，按新旧内容校验确认动作是否已完成。审阅模式另存 `staged/reviewPending`，不把临时分支 OID 当目标分支基线。
3. 写入或发布前复核本地是否又改，固定请求体；远端 CAS 不匹配则重新取 H、重算三方差异，有限次退避，不在旧计划上只改 `expectedHead`。记录服务端返回的提交和本次预计内容；必要时读服务端父提交、树与路径以核实。提交消息可带不含 Vault 名、设备名或敏感路径的随机事务标识，方便找回超时提交；不是服务端幂等保证，历史也可能看不到它。
4. **写入超时/断线/5xx = 结果未知**。写请求可能还在服务端执行；单次查询发现 head 没变不证明没写。优先查该批提交 OID、目标分支历史中的事务标记及**路径效果/父提交**；审阅模式也查预期暂存分支。无法判断时保留日志和本地待传队列，先不再发另一写入或推进基线，用户可以重连后再次核对；只允许在已证明旧写入未提交/不会再提交或可信的重放保护成立时重试。收到另一个提交的 head 也不直接切作本地基线：从固定提交验证，再处理它之后新增的远端变化。重新授权/手动取消不能消除在途请求。
5. 应用已验证的本地改动：先写恢复副本/临时字节，再按每路径检查旧摘要；同路径有新的本地编辑就留待下一轮。自写文件事件用路径+预期摘要识别（不要全局静默），移动端打开文档或释放进程时以日志为准。删除/重命名/新增都可恢复；只有两端效果已证实的路径才能推进基线。远端历史倒退、目标分支删除或仓库重新绑定时，暂停写并要求预览重新绑定，不自动重建主分支或批量还原。

### 5.3 不同步的内容、删除保护与性能边界

- 默认排除实际 `Vault.configDir`、`.git`、`.trash`、插件状态/日志/临时及恢复目录、凭据与敏感配置、已知 CI 配置（如 `.github/workflows/`、`.gitlab-ci.yml`、`.gitea/workflows/`、`.forgejo/workflows/`）。专用仓库默认不开自动化，不能把已知文件名的排除当作能发现所有自定义流水线或笔记中秘密。允许用户加过滤规则，不能靠自定义规则解除凭据、插件可执行文件或内部状态的硬排除。不执行远端内容，不同步插件脚本、Git 符号链接、子模块或 LFS 指针（提示不可同步）；遇到不支持但未纳管的对象保留原状。
- 本地和远端路径先拒绝非法/越界表示，规范化后再校验最终目标；只允许 Vault 内相对路径，并检查同步目录边界及保留目录。拒绝路径逃逸、非法文件名、大小写/Unicode 规范化碰撞及文件/目录冲突，不静默改名合并；检测到本地链接、挂载异常或不能确认写入边界时暂停。二进制保留原始字节，Markdown 合并才解码，CRLF / BOM 等不要通过重写悄悄改变。失联、权限错误、磁盘满、读取异常绝不算删除。初始建议：达到 10 项删除或达到已纳管文件的 20% 就暂停展示明细（阈值可调，删除全库无条件暂停）。
- 手机预算建议从**网络读并发 2、写并发 1；单文件原始 5 MiB；单批最多 50 项或约 8 MiB 序列化请求体**开始验证，皆为产品初值、不是平台上限。Base64 至少约 4/3 扩张，JS 还可能同时持有响应、字符串与解码后的字节；按字节和移动端峰值内存限制并发，不能把上限当可安全吞吐承诺。超限明确列出文件且不更新其基线；无效挂起释放前不调高并发。大计划切成可恢复的独立批；每批用新快照复核前置条件，每笔可见，不宣称全 Vault 原子提交。归档下载、重度 diff、批量 blob 留到真机压测后，归档需固定 H 且逐条验证路径、大小与摘要。

## 6. 传输、错误分类及严格发布的替代方案

### 6.1 HTTP 安全与重试

- 云端 GitHub 显式分开 `github.com` 登录域与 `api.github.com` 数据域；自托管使用用户确认的 HTTPS 实例，保留端口及部署子路径，OAuth 与 API 各有相应的目的地策略。禁止 URL 内嵌用户名、密码、token 或不必要的 query；不依赖远端链接拼装带凭据的新请求。固定 API 路由按平台规则各自编码；分页 `Link`/cursor 验证 scheme、origin、部署前缀与预期端点；禁止凭据跨信任边界或降级到 HTTP。内网/VPN 是支持场景但需用户明确配置，要求手机本身可达并正常验证 TLS；不关闭证书校验，不为访问私有仓库默认开启外部代理。
- **携带凭据的 API 请求不得跟随不安全跳转**：`requestUrl` 没有公开 `redirect` 开关，也不承诺桌面与手机的跨域 `Authorization` 处理一致。首版使用规范 API URL，禁用需 CDN 跳转的归档/下载链接；不能因此假设不会返回 3xx。用自控测试域和占位值验证同源/跨源 3xx、HTTP 降级与敏感请求体重放（特别是授权码和刷新请求体）；无法确认边界时禁用对应传输或改用能明确禁止跳转的方式（如实例支持 CORS 的 `fetch`，`redirect:'error'`）。不能只在请求结束后检查 URL。这不妨碍系统浏览器执行 §2.3 的预注册 OAuth 回调：一次性 code 只在回调交接中短暂出现，access/refresh token 不进 URL；日志、异常、遥测与同步文件不存 token、授权码或笔记。诊断只保留删减后的域、端点模板、状态码、请求 ID。

| 情况 | 客户端行为 |
|---|---|
| 401 或已确认 OAuth 令牌过期/撤销 | 暂停写入；有效 refresh token 只做一次协同刷新，失败要求重新授权，不丢本地队列。 |
| 403 / 404 | 区分限流、SSO/审批、token scope、无权限、受保护分支、归档/镜像、分支/目录不存在和代理错误；不能拿 404 当空库或判定功能必不存在。 |
| 409 / 422，或部分平台的 400 / 403 | 已证实 head 或文件前置条件失败 → 重拉、重比、展示冲突；普通校验与权限错误停，不盲重试。GraphQL 还需解析错误内容。 |
| 413、内容省略、未知 API 形状 | 降低批预算或标记跳过；若写响应不确定，先确认是否应用。不能让半截字节覆盖对象，不能把缺字段转成空文件。 |
| 429 / GitHub 限流相关 403 或 GraphQL 错误 | 尊重 `Retry-After`（秒或日期）、平台 reset 响应头；带抖动指数退避、限制重试次数，同一实例共用节流。使用中等分页/并发，不按固定配额硬编码。 |
| 网络/5xx | 只读请求可有限重试；写入一律进入 §5.2 的结果核对。取消前台渲染不能替代服务端状态核对。 |

[GitHub REST 限流](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) · [GitHub GraphQL 限流](https://docs.github.com/en/graphql/overview/rate-limits-and-node-limits-for-the-graphql-api) · [GitLab.com 限流](https://docs.gitlab.com/user/gitlab_com/rate_limits/) · [GitLab 实例限制](https://docs.gitlab.com/administration/instance_limits/) · Gitea/Forgejo 的容量、节流和反代行为实测，不承诺没有 429/503。

### 6.2 三条路线如何选择

| 路线 | 好处 | 代价 / 取舍 |
|---|---|---|
| REST/GraphQL 直连（首选） | 不装 Git，不下载全历史，最贴近参考插件；可按树与 blob 差量访问 | API/权限/并发保证按平台区分；弱前置条件平台首版走待审核而非自动发布。 |
| Git Smart HTTP HTTPS（四家严格直写的候选） | `receive-pack` 协议传 old/new OID；同一分支可以做与客户端 H 对齐的快进条件发布，且无须用户安装 Git | JS 或 WASM Git 会引入 pack、对象临时存储或小型本地 Git 对象库、移动端内存和凭据策略；条件是**真实传入 H 并解析每个 ref 的服务器结果**，不能只用 `force:false` 或假定现成库对外提供 expected-head 参数。iOS/WKWebView、弱网和大仓内存/超时未压测。若仅走 Git-over-HTTPS，GitLab `write_repository` 可覆盖 Git 写，混用 REST 后仍需相应 REST 权限。 |
| 额外自托管服务 / OAuth 中继 | 可做企业 app secret、部分原生 API 不可达时的协议网关 | HTTPS 回调页与同步网关是两件事。前者只在必要时交接授权码；后者会看到凭据/内容、增加运维和隐私负担，仍需上游真实 CAS，服务端排队挡不住外部 Git 写者。非首版。 |

不把安装 CLI Git 或单独开发 iOS/Android App 作为首版前置条件。若决定“四个后端都支持同一分支自动双向”是发布硬要求，先做 Git Smart HTTP 真机小范围验证；若协议栈还不能证明不会丢数据，明确降级为只读或待审，不发布虚假的无感双向兼容。[Git HTTP 协议](https://git-scm.com/docs/http-protocol#_smart_service_git_receive_pack) · [isomorphic-git push 参数](https://isomorphic-git.org/docs/en/push)

## 7. 项目顺序、发布门槛与剩余实证

| 顺序 | 工作与决定 | 完成判据（之后的实施阶段） |
|---|---|---|
| A：先验证一条端到端链路 | GitHub App Device Flow + 单库/单分支 + 手机手动同步；实现固定快照、预览、按路径基线、CAS、崩溃恢复与冲突保留。同时优先验证 HTTPS 回调页在 iOS/Android 的交接，避免等到接后端时才发现回跳不可用。 | GitHub 私有测试库的两设备并发与未知写入用例通过；iPhone/iPad、Android、桌面各做一次初连、手动同步和断线恢复；无须扩大 OAuth 权限。 |
| B：接其他后端及其首版 OAuth | GitLab.com / 自托管 Device Flow；Gitea 1.26 系列及当前候选系列和 Forgejo 15 LTS / 17 的 public PKCE；按模式公布“只读、待审核、严格自动写”。 | OAuth 验收与版本合约测试均通过，明确自托管应用注册条件；Gitea 发布竞态被拒才标严格自动写；Forgejo 显示实际 OAuth 权限且不默认使用管理员账户。最低服务端版本以通过测试为准。 |
| C：优化续期、回跳与大库性能 | 阶段 B 之前分别验登录、撤销、刷新、回跳与错误处理；后续再扩展回调选项、自动前台定时、大附件或批量读取。 | Device Flow 的轮询/续期与真机浏览器切换通过；PKCE 的冷启动错 Vault、重投、超时和 issuer 错配通过；记录最大内存/请求次数/成功率再决定产品配额。 |
| D：产品若要求四家同分支双向无感写 | 单独做 Smart HTTP / 具备旧 OID 的传输可行性验证。 | 四家都证实目标分支仅在 H 未变时推进；设备存储、内存和授权成本可接受。否则保留待审核模式并明确版本范围。 |

**验收清单（后续实施，不是实测结果）**

| 测试组 | 样例 | 不能违反的结论 |
|---|---|---|
| 认证与最小权限 | 私有仓库、OAuth 撤销/刷新失效、GitHub App 安装或组织 SSO、GitLab `api`/`read_api`、Gitea 仓库 scope、Forgejo 非管理员账户的实际权限；未注册实例、错 issuer/Vault、跨域跳转与 HTTPS 降级 | 不泄露凭据；不自动扩大权限；Forgejo 不冒充单仓级 OAuth 授权；回跳失败只重试 OAuth 或明确不支持。先用占位值验证跳转行为。 |
| 固定快照/路径 | GitHub `truncated=true`；GitLab 跨多页时 branch 变化、缺页/404；Gitea/Forgejo 服务端截小每页、只回 blob 元数据；包含中文、空格、`#`、`%`、多级仓库和斜杠分支名；0 字节与非 UTF-8 二进制文件 | 同次读取只对应一棵完整树；不能读完整不删除、不覆盖、不误建空文件；二进制摘要相同。 |
| 并发写 | A/B 同时处理同路径、不同路径、同名创建、移动/删除；第三方在预览后推进或改写历史；受保护分支；Gitea 在暂存完成与发布之间推进目标 | 无人被静默覆盖；真正 CAS 须拒绝陈旧 H（不同路径也一样）；待审不算成功，已有主分支不被覆盖。 |
| 弱网/中止 | 发请求前离线、服务端提交后丢响应、延迟到超时之后才执行、应用写到一半杀进程、`429`、`5xx`、磁盘满、源分支缺失 | 重启可恢复且不会盲目重复提交；待传笔记和恢复材料可找回；不把未知分支头当无远端变化。 |
| 手机与本地文件 | iOS/iPadOS Safari、主流 Android 浏览器、低内存设备与桌面；浏览器切回、锁屏、后台切换、打开笔记时异步下载/替换、iCloud 仅占位/权限异常、大小写/Unicode 碰撞 | 只在已验证前台运行；不覆盖新编辑，也不把不可访问项当已删除；原系统证书验证不被关闭。 |
| 首次/泄露防护 | 双边非空、重复安装或换机、换分支、过滤器修改、批量删除、可执行内容/符号链接、token 与配置目录排除 | 始终先预览，日志和同步内容不含插件凭据；未授权类型不下放执行；恢复路径不被再次同步。 |
| 发布合规 | Manifest/versions、依赖无 Node、README 的联网范围与明文历史披露、许可证/引用、无遥测与自更新 | 支持矩阵分类真实，Repo/服务与数据去向可见。遵守 [Obsidian 开发者政策](https://docs.obsidian.md/Developer+policies) 与 [目录提交要求](https://docs.obsidian.md/community-directory/submission-requirements-for-plugins)。 |

发布前仍要重点确认：Gitea 在目标版本和分支策略下的暂存 → 条件发布；GitLab/Forgejo 经自建代理后请求与固定 SHA 行为；`requestUrl` 跳转与隐私；低端手机内存预算、文件替换恢复与 OAuth 跨 Vault 回调。这些是实施验收项，不是这份调研已完成的实机测试。
