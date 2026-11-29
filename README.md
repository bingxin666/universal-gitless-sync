# Universal Gitless Sync

OAuth-only vault sync for Obsidian. It supports **GitHub.com and compatible GitLab instances** without installing Git, creating a local `.git` directory, or sending your notes through a hosted relay.

> **开发预览版**：GitHub 和 GitLab 都能在目标分支没有变化时合批直推，不需要 PAT、Client Secret 或手动 MR。GitLab 读写用户升级后需重新授权、确认同步范围；旧基线和未确认写入会保留。先用专用私有仓库和测试 Vault。GitLab.com 移动端直推不支持；桌面已跑通本地 Git 协议测试，真实私有 GitLab 写入仍待验收。

> **Preview release.** Start with a test vault and dedicated private repository, and back up both ends. The plugin never asks for a PAT, password, or client secret. Live private-repository writes and mobile Obsidian have not been end-to-end validated.

| Provider | Sign-in | Downloads | Uploads |
|---|---|---|---|
| GitHub.com | Device Flow with the bundled GitHub App Client ID (overridable) | Fixed branch snapshot | One conditional commit, rejected if the target head changed |
| GitLab.com / compatible self-managed (17.9+, Device Grant enabled) | Device Flow — **bring your own Client ID** for that instance | Fixed branch snapshot | One conditional fast-forward to the target branch via Git over HTTPS; no staging branch or MR. See the desktop and mobile requirements below. |

**连接器文档 / Connector docs:** [目录](<docs/README.md>) · [GitHub.com](<docs/github.md>) · [GitLab](<docs/gitlab.md>) · [共享同步引擎](<docs/sync-engine.md>)。

## Install a local build

Requires **Obsidian 1.11.5+**. Building from source uses **Node.js 22+**. Neither the desktop nor mobile plugin requires the Git command-line client.

```sh
npm ci
npm run build
```

Copy `main.js`, `manifest.json`, and `styles.css` to `<vault>/<Obsidian config folder>/plugins/universal-gitless-sync/` (normally `.obsidian/plugins/universal-gitless-sync/`). You can also get those three files from the **universal-gitless-sync** artifact of a successful [GitHub Actions run](https://github.com/bingxin666/universal-gitless-sync/actions). Reload Obsidian and enable **Universal Gitless Sync** in Community plugins. On mobile, copy the same three files using the OS file manager before enabling it. This source repository is not an Obsidian Community directory listing.

## Connect with OAuth

Create a dedicated private repository on the forge and enter its repository path and target branch (usually `main`), not a Git URL. The default sync prefix is `vault`, so unrelated root files such as a README stay out of the vault. Use an empty prefix only if the entire repository is meant to be managed.

**Completely empty repositories:** You do not need to add a README first. After OAuth, the plugin verifies that the configured repository has no branches, then asks you once to initialize it. The initial commit creates only the fixed hidden file `.universal-gitless-sync`; no note is uploaded until you apply the separate sync preview. The selected branch must match the forge's initial/default branch. A missing or incorrect branch in an already initialized repository is never auto-created. A public or read-only repository, an unverified empty state, or a branch rule rejecting the first commit requires initialization on the forge. If the response is lost, reopen the preview; it checks the branch before offering any action. The check and create-only write are separate requests: if another tool initializes the target branch in between, the forge can append the harmless marker without overwriting any existing content. The plugin does not accept a non-root response as a successful first commit. This separate bootstrap is not the conditional push used for ordinary GitLab uploads.

### GitHub.com

1. [Install the Universal Gitless Sync GitHub App](https://github.com/apps/universal-gitless-sync/installations/new) and choose **Only select repositories**. Select your private sync repository, not this public source repository. The session is limited by both the App installation and your own permissions. Complete any required organization approval first.
2. In the plugin, enter `owner/repo` and the target branch. The project App's public **Client ID** is prefilled; leave it as is unless you use your own App. Click **保存并授权** (Save and authorize), then enter the displayed code on GitHub and approve the request.
3. To use your own App instead, follow the [GitHub App registration guide](<docs/github.md>). Use its public Client ID (not the numeric App ID). Clear the field to restore the default. The plugin's read-only setting prevents uploads but does not narrow the bundled App's token permissions; use a custom App with **Contents: Read-only** if you need a platform-level read-only grant.

### GitLab

1. **Bring your own Client ID (GitLab.com and self-managed).** Use the public **Application ID** of a public OAuth application [registered on the exact GitLab instance](https://docs.gitlab.com/integration/oauth_provider/) for this plugin. Clear **Confidential** and allow the device grant if the instance exposes that option. There is no built-in ID or `glab` fallback, even in read-only mode. A team can share its application ID; each user authorizes with their own account. Allow **`api` and `write_repository`** for read/write or **`read_api`** for read-only. `api` is broad: use an account with limited project access where appropriate. See the [GitLab connector FAQ](<docs/gitlab.md#启用-device-flow-后可不可以直接登录>).
2. Enter the public **Application ID**, `group/subgroup/project`, the instance's HTTPS root (including any deployment subpath), and the target branch. Choose a private repository and a branch your account is [allowed to push to](https://docs.gitlab.com/user/project/repository/branches/protected/). GitLab still enforces branch protection, push rules and hooks; the plugin does not change them or fall back to a merge request. Prefer a dedicated sync branch if your main branch requires review.
3. Click **保存并授权** (Save and authorize), complete the device-code flow, then confirm the sync preview. GitLab read/write connections from older builds must do this again to grant `write_repository` and approve direct pushes. The upgrade preserves your existing baseline and pending transactions. Check your GitLab profile's **Commit email**: your display name and that configured email become part of Git history. Choose GitLab's private commit email if you do not want your personal address recorded.

**Desktop:** GitLab Smart HTTP uses a direct, certificate-verified HTTPS connection to the configured instance, with no redirects or proxy fallback. The server must support Git over HTTPS with [OAuth access tokens](https://docs.gitlab.com/api/oauth2/#access-git-over-https-with-access-token), SHA-1, protocol v0, shallow fetch and the `tree:0` filter. The plugin retrieves just the pinned commit and checks the full listing against its tree hash before preparing the next commit. It sends one update with the old OID; only an unchanged target branch can accept it.

**Mobile:** GitLab.com does not expose the needed CORS headers for its Git endpoints, so direct push is not supported there on mobile. Use desktop for uploads. A self-managed instance must allow the Obsidian WebView's origin on both Smart HTTP GET/POST routes (including preflights for `Authorization` and `Content-Type`), as well as on the API and OAuth token endpoints; reachability, a trusted HTTPS certificate and device testing are required. There is no credential-bearing CORS workaround. Read-only does not use Smart HTTP.

## Sync and recover

Confirm the first **Preview and sync** for the exact repository, branch and vault scope. That binds this device and enables foreground autosync by default. Upgrading from a manual-only build or changing the OAuth client/access mode also requires a preview confirmation; your baseline and any pending write are kept. At first connection, equal paths are registered, unambiguous new files can be transferred, and differing paths on both ends are conflicts.

- **Automatic:** Uploads wait until **60 seconds after the last observed edit or saved file change** in scope. Each change restarts the timer. Changes go in one commit per bounded batch, with no empty commits; large sets can take more than one batch. Remote checks run independently every **2 minutes** so you can receive other files while editing. Sync pauses when Obsidian is hidden or offline and catches up when it is visible and online again. There is no OS background service. If Obsidian misses a file event, use the ribbon to sync saved changes now.
- **Immediate:** Click the left ribbon icon **同步至 GitHub / GitLab** or run **Sync now**. After first confirmation, it skips the upload wait and runs one guarded batch without automatically deleting files. Unsaved editor buffers are never forced to save. You can keep this shortcut but switch off **前台自动同步** (Foreground autosync) in settings.
- **Preview:** Use **Preview and sync** or click the desktop sync status to see deferred or conflicting paths, or explicitly confirm eligible remote deletions. For a GitLab review left by an older build, finish or detach it in the preview before starting new uploads. Other safe downloads can continue while uploads wait.

- A conflict never picks a winner automatically. Compare your vault copy and the remote version and resolve them manually. Downloads skip open Markdown tabs and recheck the saved bytes inside Obsidian's guarded write. Uploads use a snapshot of saved file bytes: an edit made after the request starts remains local and is compared on the next run.
- It does not delete local files. A few remote deletes can be explicitly selected from the preview after a baseline exists; bulk or all-file deletion stays blocked. Renames are not first-class operations in this MVP.
- Markdown (`.md`), `.txt`, and ordinary image/PDF attachments are in scope. Hidden and application-config directories, repository metadata, workflows, unsupported Git object modes, and LFS pointers are excluded/blocked. Attachments can be added; existing attachments are not overwritten on pull. Existing text is only updated when safe byte-exact UTF-8 and Obsidian's guarded write are available.
- Limits: 5 MiB per file, up to 50 transfers per batch, and 5,000 managed files. Automatic uploads can scan the managed files once per batch; ordinary pull checks skip rehashing files unchanged remotely. No archive, submodules, Git LFS, or automatic merge. Don't run another automatic sync against the same vault.
- If a write timed out, reopen the preview. For GitLab, the plugin records the exact intended commit before sending and only marks it synced when that commit is on the target branch (or in its history) and its file changes match. Finding an object on its own is not enough. If the outcome cannot be proved, uploads stay blocked; the plugin does not blindly resend. You can detach a confirmed legacy GitLab review after handling it manually; that never deletes its branch.

## Privacy and network use

The plugin contacts `github.com` for device authorization and `api.github.com` for GitHub repository data; for GitLab it contacts only the HTTPS instance you configured (and opens its web UI on demand). Notes are uploaded only to a private repository after you approve its specific binding; after that, foreground autosync can send saved changes without a per-batch prompt. There is no telemetry or hosted sync relay. A Git repository stores plaintext history; private access is not end-to-end encryption, and deleting a file does not remove old revisions. OAuth tokens are stored in Obsidian SecretStorage; their protection at rest depends on the app and OS. Connection settings/sync state use local per-vault storage, not a synchronized vault file. If you disconnect, authorization is cleared locally; revoke the application on the provider to end server-side grants.

## Development

`npm run check` runs Vitest, strict TypeScript checks and the production build. Integration tests use a local Git executable to exercise `git http-backend` against temporary repositories, including a competing push and a lost response; they do not contact GitLab or use real credentials. Mobile Smart HTTP needs a WebView with `DecompressionStream`. See the [research notes](<gitless-sync-research.md>) for provider evidence and earlier design options.

[MIT license](<LICENSE>).
