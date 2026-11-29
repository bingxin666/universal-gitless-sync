# GitHub.com 连接器

[连接器目录](<README.md>) · [共享同步引擎](<sync-engine.md>)

这个连接器只支持 `github.com`，不支持 GitHub Enterprise Server 自托管地址。它用 GitHub App 的 **用户访问令牌**读写，不是用 App 私钥签发安装令牌。

**普通用户无需注册 App。** 插件已预填 [Universal Gitless Sync GitHub App](https://github.com/apps/universal-gitless-sync) 的公开 Client ID。安装 App 到自己的私有同步仓库，然后在 Obsidian 中授权即可。如果想用自己的 App，才需要按下方步骤注册并覆盖默认 ID。

## 可选：注册自己的 GitHub App

打开 [New GitHub App](https://github.com/settings/apps/new)（不是 OAuth Apps），按下表创建供插件用户安装的 App。若只想自行测试，可以把安装范围改为 **Only on this account**。

| 字段 | 建议值 |
| --- | --- |
| GitHub App name | `Universal Gitless Sync`。如果名称已占用，用 `Universal Gitless Sync by Bingxin`。 |
| Description | `OAuth-only Obsidian vault sync with a selected private GitHub repository. No Git install or hosted relay required.` |
| Homepage URL | `https://github.com/bingxin666/universal-gitless-sync`。这是插件源码主页，不是笔记同步仓库。 |
| Enable Device Flow | **勾选**。保留 **Expire user authorization tokens**；若在 Optional Features 设置，保持 **User-to-server token expiration** 为 Opt-in。 |
| Callback URL / Setup URL | 都留空。不勾选 **Request user authorization (OAuth) during installation** 或 **Redirect on update**；在插件中单独启动设备授权。 |
| Webhook / Subscribe to events | 取消勾选 **Active**，不订阅事件，不需要 Webhook URL 或密钥。 |
| Repository permissions | **Contents: Read and write**；**Metadata** 保持默认 **Read-only**。其余仓库权限、组织权限和账号权限不启用。 |
| Where can this GitHub App be installed? | **Any account**，这样别人能把 App 装到自己的账号或组织。安装时仍可只给指定仓库授权。 |

创建后，在 App 设置的 **Display information → Upload a logo** 上传 [App Logo](<assets/github-app-logo.png>)（200 × 200 PNG），点击 **Set new avatar**；**Badge background color** 可用 `#100346`。然后在 App 设置复制公开的 **Client ID**（不是数字 **App ID**）。此设备授权方案不需要生成 Client Secret 或私钥。

## 安装与授权

1. [安装 Universal Gitless Sync GitHub App](https://github.com/apps/universal-gitless-sync/installations/new)，选 **Only select repositories**，只勾选一个专用的**私有 Vault 仓库**。如果用自己的 App，在它的 **Install App** 页面安装。公开的插件源码仓库只用作主页，不是上传笔记的目标。
2. **安装 App** 决定它可访问哪些仓库；**用户 OAuth 授权**决定它以谁的身份操作。有效权限是 App 安装范围与用户权限的交集。组织要求批准时，请先完成批准。
3. 在插件选 GitHub.com，填 `owner/repo`、目标分支（例如 `main`）及目录（默认 `vault`），保留预填 Client ID。使用自建 App 时才覆盖它；清空字段会恢复内置默认值。选择访问模式，点「保存并授权」，在 GitHub 页面输入设备码并授权，最后确认同步预览。

**只读模式**会禁止插件上传，但不会削减这个 App 的令牌权限。若希望平台本身也只授予读权限，请使用自己的 **Contents: Read-only** GitHub App。

授权请求通过固定的 `github.com/login/device/code` 和 `github.com/login/oauth/access_token`。Device Flow 的启动、令牌轮询和刷新不发送 Client Secret；仓库访问只走 `api.github.com`，用 `Authorization: Bearer`。流程和存储见 [共享同步引擎](sync-engine.md#授权与本地状态)。

## 下载：先固定提交，再读文件

1. 读取 `GET /repos/{owner}/{repo}` 获取仓库身份与可见性；再通过 Git refs API 读取目标分支的提交 ID（下文称 `H`）。
2. 按 `H` 读取 commit，取出该提交的根 tree ID；按 tree ID 读取目录。递归结果标记为截断时，改用有界的逐子树遍历；仍无法证明完整则停止，不把缺项当成删除。
3. 对要下载的文件按 blob ID 读字节，核对哈希和可用的大小信息。树与文件读取不会在半途中切换到新的分支尖端。

## 上传：让 GitHub 比较分支版本并提交

1. 仅读写授权且目标仓库为私有时，按预览或前台调度挑出的一批变化生成 `fileChanges`（新增和修改带 Base64 字节，删除仅在手动确认后产生）。提交信息含批次事务标记。
2. 写入本地事务日志后，调用 `POST /graphql` 的 `createCommitOnBranch`，同时提交目标分支与 `expectedHeadOid: H`。**GitHub 在服务端检查分支是否仍指向 `H`**；如已被其他客户端推进，不会覆盖对方，也不自动建 PR 或强推。
3. 收到提交 ID 后，插件读取该提交的固定快照，核对这批文件确实增加、修改或删除后，再推进本地基线。

**如果响应丢失：** GitHub 给成功创建的提交分配 ID，插件发送前并不掌握该 ID。插件只检查目标分支近期的一页提交（最多 50 条），用事务标记和父提交 `H` 找候选；再按候选 ID 复查提交、文件效果及其是否在当前分支历史内。找不到肯定证据时保留日志，不重发。

**空仓是例外：** 确认仓库真的为空、分支匹配且用户同意后，Contents API 只创建固定的 `.universal-gitless-sync`，不上传笔记或覆盖现有文件。它不是 `expectedHeadOid` 上传路径；细节见 [共享同步引擎](sync-engine.md#初始化与恢复)。

## 常见卡点

| 现象 | 先检查 |
| --- | --- |
| 设备授权无法启动 | GitHub App 已开启 Device Flow；填的是公开 Client ID；确认浏览器同意页显示预期的 App |
| 授权成功但仓库不可读 / 找不到 | App 是否已安装并包含这个仓库；用户是否有访问权；仓库名是否已更改 |
| 能下载但不能上传 | 插件是否为读写模式、仓库是否私有、App 的 Contents 权限及安装是否已批准、目标分支规则是否允许此提交 |
| 分支已变化 | 重新预览；若同一文件本地和远端都改了，先手动比较两份内容 |
| 已发送但结果未知 | 重新预览让插件认领原提交；不要清日志再盲发 |

**代码入口：** [GitHub 适配器:171–205](<../src/providers/github.ts#L171-L205>)、[条件写入与恢复:441–535](<../src/providers/github.ts#L441-L535>)、[授权端点](<../src/auth/provider.ts>)、[传输](<../src/transport.ts>)。

**平台资料：** [GitHub App Device Flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token) · [GitHub App 令牌刷新](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens) · [`createCommitOnBranch`](https://docs.github.com/en/graphql/reference/commits#createcommitonbranch)
