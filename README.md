# Universal Gitless Sync

OAuth-only vault sync for Obsidian desktop and mobile. The first version supports **GitHub.com and GitLab** (including compatible self-managed GitLab). It does not install Git, expose a local `.git` directory, or relay notes through a plugin service.

> **开发预览版**：首版仅支持 GitHub.com 和 GitLab，使用 OAuth 设备授权，不需要 PAT。请先用专用私有仓库和测试 Vault；GitLab 上传只创建待审分支，需要在 GitLab 手动合并。自托管建议 GitLab 17.9+。目前没有随插件预置 OAuth 应用，也没有在手机实机上验证完整流程。

> **Preview release.** Start with a disposable vault and a dedicated private repository. Back up both ends. Automated tests use test doubles; mobile sign-in and real private-repository writes still need end-to-end acceptance. Use an OAuth application you control; the plugin never asks for a PAT, password, or client secret.

| Provider | Sign-in | Downloads | Uploads |
|---|---|---|---|
| GitHub.com | GitHub App Device Flow | Fixed branch snapshot | One conditional commit, rejected if the target head changed |
| GitLab.com / self-managed (17.9+, enabled Device Grant) | Public OAuth application Device Flow | Fixed branch snapshot | A new `ugs-sync/…` review branch, then **you** open and merge an MR in GitLab. Ordinary uploads never write directly to the target branch. |

## Install a local build

Requires **Obsidian 1.11.5+** and **Node.js 22+** for building (not for running the mobile plugin).

```sh
npm ci
npm run check
```

Copy `main.js`, `manifest.json`, and `styles.css` to `<vault>/<Obsidian config folder>/plugins/universal-gitless-sync/` (normally `.obsidian/plugins/universal-gitless-sync/`). You can also get those three files from the **universal-gitless-sync** artifact of a successful [GitHub Actions run](https://github.com/bingxin666/universal-gitless-sync/actions). Reload Obsidian and enable **Universal Gitless Sync** in Community plugins. On mobile, copy the same three files using the OS file manager before enabling it. This source repository is not an Obsidian Community directory listing.

## Connect with OAuth

Create a dedicated private repository on the forge and enter its repository path and target branch (usually `main`), not a Git URL. The default sync prefix is `vault`, so unrelated root files such as a README stay out of the vault. Use an empty prefix only if the entire repository is meant to be managed.

**Completely empty repositories:** You do not need to add a README first. After OAuth, the plugin verifies that the configured repository has no branches, then asks you once to initialize it. The initial commit creates only the fixed hidden file `.universal-gitless-sync`; no note is uploaded until you apply the separate sync preview. The selected branch must match the forge's initial/default branch. A missing or incorrect branch in an already initialized repository is never auto-created. A public or read-only repository, an unverified empty state, or a branch rule rejecting the first commit requires initialization on the forge. If the response is lost, reopen the preview; it checks the branch before offering any action. The check and create-only write are separate requests: if another tool initializes the target branch in between, the forge can append the harmless marker without overwriting any existing content. The plugin does not accept a non-root response as a successful first commit. Ordinary GitLab uploads still use the review branch, not this initialization path.

### GitHub.com

1. [Register a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app). Enable **Device Flow** and user access-token expiration. You do not need a callback URL, webhook, or client secret for this flow.
2. Give the App repository **Contents: Read & write** for uploads (read-only for import) and install it on **only** the intended repository. The OAuth session has the intersection of the App's installation permissions and your account's access. If the owner requires approval, complete that first.
3. In plugin settings, enter the App's public **Client ID** (not its numeric App ID) and the `owner/repo` path. Choose the access mode. Click **保存并授权** (Save and authorize). In the browser, enter the shown code and approve, then return to Obsidian.

### GitLab

1. [Register an OAuth application](https://docs.gitlab.com/integration/oauth_provider/) on the exact GitLab instance. Make it public (**Confidential** unchecked) and allow the **device_code** grant if configurable. Enable `api` for upload or `read_api` for import; `write_repository` is for Git over HTTP, not REST commits. `api` is broad, so use a dedicated limited account if appropriate.
2. Enter the public **Application ID** in the plugin. Fill `group/subgroup/project`, the instance's HTTPS root (including its deployment subpath if applicable), and the target branch. Use a phone-reachable instance with a trusted certificate. The OAuth and API routes must not redirect to a different HTTP endpoint; self-managed proxies must permit cross-origin API and token requests from Obsidian.
3. Click **保存并授权**, follow the device-code link in your system browser, and return to Obsidian. The plugin does not request or accept the application's secret. After a staged upload, open **预览同步** (Preview and sync) for the MR link, then review and merge in GitLab. With autosync on, a subsequent remote check recognizes the merge and lets the next upload proceed.

## Sync and recover

Confirm the first **Preview and sync** for the exact repository, branch and vault scope. That binds this device and enables foreground autosync by default. Upgrading from a manual-only build or changing the OAuth client/access mode also requires a preview confirmation; your baseline and any pending write are kept. At first connection, equal paths are registered, unambiguous new files can be transferred, and differing paths on both ends are conflicts.

- **Automatic:** Uploads wait until **60 seconds after the last observed edit or saved file change** in scope. Each change restarts the timer. Changes go in one commit per bounded batch, with no empty commits; large sets can take more than one batch. Remote checks run independently every **2 minutes** so you can receive other files while editing. Sync pauses when Obsidian is hidden or offline and catches up when it is visible and online again. There is no OS background service. If Obsidian misses a file event, use the ribbon to sync saved changes now.
- **Immediate:** Click the left ribbon icon **同步至 GitHub / GitLab** or run **Sync now**. After first confirmation, it skips the upload wait and runs one guarded batch without automatically deleting files. Unsaved editor buffers are never forced to save. You can keep this shortcut but switch off **前台自动同步** (Foreground autosync) in settings.
- **Review:** Use **Preview and sync** or click the desktop sync status to see deferred or conflicting paths, explicitly confirm eligible remote deletions, or open the pending GitLab review. GitLab creates only one waiting review branch at a time; merging into the target branch stays a human action. Other safe downloads can continue while uploads wait.

- A conflict never picks a winner automatically. Compare your vault copy and the remote version and resolve them manually. Downloads skip open Markdown tabs and recheck the saved bytes inside Obsidian's guarded write. Uploads use a snapshot of saved file bytes: an edit made after the request starts remains local and is compared on the next run.
- It does not delete local files. A few remote deletes can be explicitly selected from the preview after a baseline exists; bulk or all-file deletion stays blocked. Renames are not first-class operations in this MVP.
- Markdown (`.md`), `.txt`, and ordinary image/PDF attachments are in scope. Hidden and application-config directories, repository metadata, workflows, unsupported Git object modes, and LFS pointers are excluded/blocked. Attachments can be added; existing attachments are not overwritten on pull. Existing text is only updated when safe byte-exact UTF-8 and Obsidian's guarded write are available.
- Limits: 5 MiB per file, up to 50 transfers per batch, and 5,000 managed files. Automatic uploads can scan the managed files once per batch; ordinary pull checks skip rehashing files unchanged remotely. No archive, submodules, Git LFS, or automatic merge. Don't run another automatic sync against the same vault.
- If a write timed out, reopen the preview: there is a device-local transaction record, and the plugin checks for a matching commit rather than resending. If positive evidence is unavailable, writes stay blocked. Do not erase the record to re-send blindly. A known GitLab review can be detached after it is handled manually; detaching never deletes the review branch.

## Privacy and network use

The plugin contacts `github.com` for device authorization and `api.github.com` for GitHub repository data; for GitLab it contacts only the HTTPS instance you configured (and opens its web UI on demand). Notes are uploaded only to a private repository after you approve its specific binding; after that, foreground autosync can send saved changes without a per-batch prompt. There is no telemetry or hosted sync relay. A Git repository stores plaintext history; private access is not end-to-end encryption, and deleting a file does not remove old revisions. OAuth tokens are stored in Obsidian SecretStorage; their protection at rest depends on the app and OS. Connection settings/sync state use local per-vault storage, not a synchronized vault file. If you disconnect, authorization is cleared locally; revoke the application on the provider to end server-side grants.

## Development

`npm run typecheck` checks strict TypeScript; `npm test` runs the Vitest suite; `npm run build` creates the browser-target bundle. Only Obsidian's public plugin API is required on mobile. The desktop file adapter additionally fails closed when it cannot validate local filesystem boundaries. See the [research notes](<gitless-sync-research.md>) for provider evidence and the wider project's (not implemented here) design ideas.

[MIT license](<LICENSE>).
