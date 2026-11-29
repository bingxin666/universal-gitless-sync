# GitHub.com 连接器

[连接器目录](<README.md>) · [共享同步引擎](<sync-engine.md>)

这个连接器只支持 `github.com`，不支持 GitHub Enterprise Server 自托管地址。它用 GitHub App 的 **用户访问令牌**读写，不是用 App 私钥签发安装令牌。

## 配置与授权

1. [注册 GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)，开启 **Device Flow**，建议保留用户令牌到期设置。设备授权本身不需要回调服务或 Webhook。如果你是插件发行者，希望其他账号也能安装此 App，选择 **Any account**。
2. 在 App 的仓库权限里设置 **Contents: Read-only**（仅下载）或 **Contents: Read and write**（上传）。把 App 安装到目标账号或组织，尽量只选用于同步的仓库。**安装 App** 决定它能碰哪些仓库；**用户授权**决定它以谁的身份操作。能够访问的范围是 App 安装权限与用户权限的交集。组织要求批准时，先完成批准。
3. 在插件填 `owner/repo`、目标分支（例如 `main`）、目录（默认 `vault`）及 App 的公开 **Client ID**，不是数字 **App ID**。选择访问模式，点「保存并授权」，在 GitHub 页面输入设备码并授权，最后确认同步预览。

**发行者可以预填什么？** 只需预填自己 GitHub App 的公开 Client ID；不需要把 Client Secret、App 私钥、用户令牌或 PAT 发给用户。用户仍要安装 App 并登录授权。**当前版本仍需手动填 ID**；若用有写权限的同一个 App 选择插件「只读」，插件会禁止上传，但不会把该令牌的 App 权限降成只读。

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
