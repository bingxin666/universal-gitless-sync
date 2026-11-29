# 连接器文档

这里说明 Universal Gitless Sync 的两个连接器如何授权、读取、提交和恢复。插件直接连接选定平台，不要求安装 Git、不在 Vault 内建 `.git`、不经同步中转服务。登录只用 OAuth 设备授权，不接受 PAT、密码、Client Secret 或 GitHub App 私钥。

| 文档 | 从哪里读 | 怎么写 | 用户从哪里拿到 Client ID |
| --- | --- | --- | --- |
| [GitHub.com](<github.md>) | GitHub REST：分支 → 提交 → 树 → 文件对象 | GraphQL `createCommitOnBranch(expectedHeadOid)`，由 GitHub 构造提交 | 当前手动填 GitHub App 的公开 Client ID；发行者注册自己的 App 后可预填 |
| [GitLab.com / 自托管 GitLab](<gitlab.md>) | GitLab REST：项目 → 分支 → 固定提交的目录树及文件对象 | 插件构造 Git commit，经 Smart HTTP 条件快进 | **自备 Client ID**：填目标实例上的公开 Application ID；团队可统一注册，成员分别授权 |

- [共享同步引擎](<sync-engine.md>)：目录映射、本地基线、停更合批、冲突及断线恢复。这里也区分了 OAuth 授权、仓库权限和首次同步确认。
- [GitLab：启用 Device Flow 后可不可以直接登录？](<gitlab.md#启用-device-flow-后可不可以直接登录>) Device Flow 可以省去回调处理和客户端密钥，不能省去已注册的客户端身份。插件不预填任何 GitLab Client ID；没有现成应用就要先注册。

开始使用前，先用测试 Vault 和专用私有仓库。连接器的功能、限制和实测范围分开说明；本地 Git 协议测试不等于已验收 GitLab 私有仓库或移动端。

[返回项目 README](../README.md) · [早期设计调研](../gitless-sync-research.md)
