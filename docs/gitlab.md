# GitLab 连接器

[连接器目录](<README.md>) · [共享同步引擎](<sync-engine.md>)

**GitLab 必须自备 Client ID。** 无论连接 GitLab.com 还是自托管实例，本插件都不预填 Client ID，也不复用 `glab` 或其他应用的身份。请填写目标实例上为本插件配置的公开 **Application ID**；如果团队已经注册了合适的应用，成员共用该 ID 并各自授权，不用重复注册。只读也需要 ID，不需要 PAT 或 Client Secret。

GitLab.com 与兼容的自托管实例使用相同的连接器。**能登录不等于能推送**：写入还取决于令牌权限、分支规则、Git 服务和运行平台。

## 启用 Device Flow 后可不可以直接登录？

**仅启用 Device Flow 不行；已有合适的应用 ID 时，用户不用自己再建应用。** [RFC 8628 §3.1](https://www.rfc-editor.org/rfc/rfc8628#section-3.1) 要求不使用客户端密钥认证的公有客户端提供 `client_id`。[GitLab 的设备授权接口](https://docs.gitlab.com/api/oauth2/#device-authorization-grant-flow) 在申请设备码和轮询令牌时都要识别该应用。[Client ID 是公开标识](https://www.rfc-editor.org/rfc/rfc6749#section-2.2)，不是 Client Secret，也不是一个能访问仓库的令牌。

| 场景 | 怎么做 | 最终用户要注册吗？ |
| --- | --- | --- |
| GitLab.com，插件不提供应用 ID | 用自己的或受信任的团队已在 `gitlab.com` 注册并允许本插件使用的公有应用 ID；没有现成的就需先注册 | 有 ID 就不用；否则不能在插件里直接登录 |
| 自托管 GitLab | 管理员在该实例注册一个实例级应用，或有权限的群组 Owner 注册适用的群组应用，把公开 **Application ID** 发给使用者 | 不用每人注册；各自在浏览器登录并授权，分别获得自己的令牌 |
| 只开了 Device Flow、没有应用 ID | 先注册或取得这台实例上的应用 ID；改用只读也仍然需要 ID | 不能跳过此步骤 |

第一次连接时，除了仓库路径还要填应用 ID。后续同一实例的团队成员可沿用统一配置的公开 ID，不共用用户令牌。

### 为什么 `glab` 在自托管上也能登录？

- **GitLab.com：** [`glab` 内置自己的 OAuth Client ID](https://docs.gitlab.com/cli/authentication/#oauth-gitlabcom)，所以用户不必填 ID。
- **自托管 / Dedicated：** [`glab` 支持用为该主机配置的应用 ID 走 Web 或 Device OAuth](https://docs.gitlab.com/cli/authentication/#oauth-gitlab-self-managed-gitlab-dedicated)。管理员可以注册一次，把公开 ID 预配到各客户端或发给用户，用户不必各自注册。**从 GitLab 19.6 起，服务端还会为 `glab` 等指定的官方工具预置应用**，与 GitLab.com 上对应工具使用相同的 Client ID。预置应用可以被管理员删除；删除后不会自动恢复。见 [GitLab 官方预置应用说明](https://docs.gitlab.com/integration/oauth_provider/#gitlab-provided-applications)。
- **服务端预置不等于 CLI 已自动选用。** 截至 2026-11-29，[发行版 `glab v1.131.0`](https://gitlab.com/gitlab-org/cli/-/blob/v1.131.0/internal/oauth2/config.go) 在自托管仍读取按主机配置的 `client_id`；[自动选用预置 ID 的 CLI 变更 !4337](https://gitlab.com/gitlab-org/cli/-/merge_requests/4337) 当时尚未合并。即使支持自动选用，请求仍带 `client_id`，用户仍需授权。

这是给官方工具预注册应用，不是给第三方提供通用身份。Universal Gitless Sync 不借用 `glab` 的 Client ID，也不复用它的登录；应使用目标实例上已为本插件配置的应用。GitHub App 的 ID 或仅在另一 GitLab 实例上注册的自定义 ID 不能代用。

GitLab 的 `/oauth/register` 也不是此用途的替代品：当前[官方动态注册实现](https://github.com/gitlabhq/gitlabhq/blob/master/app/controllers/oauth/dynamic_registrations_controller.rb)只为 MCP 注册 `mcp` / `mcp_orbit` 作用域，并返回授权码 + PKCE 配置，不会自动签发插件所需的 `api` / `read_api` / `write_repository` 授权。只换成 PKCE 同样不能消除注册要求。

## 在目标实例配置一次

1. 在[应用设置](https://docs.gitlab.com/integration/oauth_provider/)注册公有客户端：**不要勾选 Confidential**。个人可从「编辑个人资料 → Access → Applications」进入；群组或实例统一部署可从群组设置或自托管管理区进入。应用非机密不等于仓库公开。注册表单若要求 Redirect URI，填一个由你控制、实例接受的 HTTPS 地址；设备授权流程不会使用回调，不需要部署回调服务。设备授权自 GitLab 17.9 起正式可用；版本和实例策略仍要满足相关要求。
2. 只读应用允许 `read_api`。读写应用允许 `api` 和 `write_repository`，这是当前插件请求的组合：REST 走 API 权限，Git over HTTPS 使用仓库写权限。`api` 范围较宽：应用权限不会替代用户权限，但令牌也不是只对插件设置里的单个仓库有效。建议使用只有所需项目权限的账号；不需要上传时用只读。
3. 在插件填实例 HTTPS 根地址（例如 `https://git.example.org/gitlab`，不要加 `/api/v4`）、`group/subgroup/project`、目标分支、同步目录和**公开 Application ID**，再点「保存并授权」。登录时核对域名和应用名称。老版本读写连接需要重新授权并确认预览，现有基线与待核对日志会保留。

授权使用实例上的 `POST /oauth/authorize_device` 与 `POST /oauth/token`。前者用 Obsidian 原生请求，只发送公开的表单字段；后者用严格 CORS 请求轮询和刷新。插件设置只填公开的 Application ID，不填 Client Secret、账号密码、PAT 或令牌。短验证码只输在刚才核对过的 GitLab 验证页面，不要发给他人。

## 下载：固定 REST 快照

1. 先按命名空间路径查项目，获取数字项目 ID、可见性；按配置的分支拿到提交 ID `H`。后续仓库 REST 请求用数字项目 ID。
2. 按 `ref=H` 分页读取递归目录树。不跟随任意分页链接；缺页、游标矛盾、重复条目或超限时停止。按 blob ID 调 `GET /api/v4/projects/{id}/repository/blobs/{oid}/raw` 下载并核对内容。
3. 同步引擎只处理配置目录内受支持的文件。用于推送验证的完整树仍保留范围外文件和特殊对象。只读模式不走 Git Smart HTTP。

## 上传：一步条件快进，不建 MR

1. 确认项目身份和私有状态。通过 Smart HTTP `git-upload-pack` 只请求分支快照中的提交 `H`（`deepen 1`、`filter tree:0`）。校验该提交原始字节的 OID，再取出 root tree ID，验证整个 REST 目录树与其一致。
2. 在插件内构造新提交 `N`，唯一的父提交是 `H`，只应用本批文件变化，保留范围外路径和未受影响的 Git 对象（包括普通文件外的符号链接、可执行文件、子模块等）。提交的作者和提交者信息取自当前账号的显示名称和 **Commit email**；如果不想将常用邮箱写入 Git 历史，请在 GitLab 设置里用平台生成的私密提交邮箱。
3. 读取 `git-receive-pack` 公告，核对分支仍指向 `H`，然后把 `N` 的确切 OID 写入本机事务日志。POST 的 pack 前只有一条更新命令：`H N refs/heads/<目标分支>`。**GitLab 在更新 ref 时再次核对旧 OID**；即使公告后才发生并发更新，也会拒绝旧写入。不是“先查一次再无条件写”，不强推、不自动创建或删除分支、不自动创建 MR。
4. 从 `report-status` 核对该分支更新成功；再确认 `N` 在目标分支上或其历史内，并核对提交中的文件效果，才更新本地基线。网络中断时用日志中的同一个 `N` 核对，不会只因为对象存在就判成功，也不会盲目重发。旧版本留下的 `ugs-sync/…` 只用于恢复旧记录。

REST 请求使用 `Authorization: Bearer`；Smart HTTP 用同一 OAuth access token、用户名 `oauth2`，仅置于 Authorization 头中，不放进 URL。GitLab 的 [REST Commits API](https://docs.gitlab.com/api/commits/#create-a-commit) 的 `start_sha` 并不是已有目标分支的原子旧值检查，因此不作为普通上传备用方案。只有经显式确认的**私有空仓**走 REST 创建固定的初始化标记，不上传 Vault 内容。

## 可用性与排查

| 情况 | 怎么判断 |
| --- | --- |
| 设备码申请失败 / `invalid_client` | 核对实例地址和该实例上的公开 Application ID，确保应用未勾选 Confidential，实例支持 Device Flow；`invalid_scope` 时核对应用允许的作用域 |
| 桌面端登录成功但 Git 直推失败 | 直连只访问该仓库的 HTTPS Git 端点，校验证书、不跟随跳转、不经中转。实例要支持 SHA-1、Git 协议 v0、`shallow`、`filter tree:0` 和 `report-status`；REST 与令牌端点仍需能跨域访问 |
| 手机用 GitLab.com | 当前不支持直推：GitLab.com Git 端点未提供所需的 CORS 响应头。可改为只读连接，上传用桌面；手机完整流程尚未实机验收 |
| 手机用自托管 GitLab | 反代/实例必须对 Obsidian WebView 的来源放行 API、令牌端点与 Smart HTTP GET/POST 及相应预检（包括 `Authorization` 和 `Content-Type`）；还需可信 HTTPS 和支持 `DecompressionStream` 的 WebView。没有绕过 CORS 的代理或原生回退；请在实际设备上验证 |
| 分支规则拒绝 | 查看 [Allowed to push and merge](https://docs.gitlab.com/user/project/repository/branches/protected/) 和 push rules/hooks。插件不会改策略；有审批要求时可选择本来就允许直推的专用同步分支，或只读 |
| 推送结果未知 | 重新预览核对目标分支及待核对提交；不要重置基线、删日志或用另一个客户端盲发 |

**验收范围：** 本地用真实 `git http-backend` 验证了合批、并发拒绝和丢失响应后的恢复；没有用真实账号完成私有 GitLab 或移动端端到端验收。

**代码入口：** [GitLab 适配器:184–257](<../src/providers/gitlab.ts#L184-L257>)、[Smart HTTP 调用](<../src/providers/gitlab-http.ts>)、[基准提交校验](<../src/providers/git-base.ts>)、[对象打包](<../src/providers/git-objects.ts>)、[`receive-pack` 编解码](<../src/providers/git-receive-pack.ts>)、[桌面传输](<../src/desktop-git-http.ts>)。

**平台资料：** [配置 OAuth 应用](https://docs.gitlab.com/integration/oauth_provider/) · [OAuth 令牌用于 Git over HTTPS](https://docs.gitlab.com/api/oauth2/#access-git-over-https-with-access-token) · [Git Smart HTTP](https://git-scm.com/docs/gitprotocol-http#_smart_service_git_receive_pack)
