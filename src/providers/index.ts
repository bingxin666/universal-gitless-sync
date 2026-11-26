import { SyncError } from "../model";
import type { Connection, RemoteRepository, Transport } from "../model";
import { createGithubRepository } from "./github";
import { createGitlabRepository } from "./gitlab";

/**
 * Provider factory. The engine owns credentials, settings and the sync loop;
 * this module only turns a validated Connection into a repository adapter.
 */
export function createRepository(
  connection: Connection,
  transport: Transport,
  getAccessToken: () => Promise<string>,
): RemoteRepository {
  if (typeof getAccessToken !== "function") throw new SyncError("local", "缺少令牌提供者。");
  if (typeof transport !== "object" || transport === null || typeof transport.send !== "function") {
    throw new SyncError("local", "缺少网络传输实现。");
  }
  switch (connection?.provider) {
    case "github":
      return createGithubRepository(connection, transport, getAccessToken);
    case "gitlab":
      return createGitlabRepository(connection, transport, getAccessToken);
    default:
      throw new SyncError("config", "只支持 GitHub.com 与 GitLab。");
  }
}

export { createGithubRepository, GITHUB_API_VERSION } from "./github";
export { createGitlabRepository, GITLAB_STAGING_PREFIX, gitlabStagingBranchName, parseNextPageFromLink } from "./gitlab";
export { normalizeConnection } from "./config";
export type { ProviderConfig } from "./config";
export { planChanges, MAX_PLAN_BYTES } from "./changes";
export type { PlannedChangeSet, PlannedDelete, PlannedWrite } from "./changes";
export {
  assertRelativePath,
  decodeBase64,
  encodeBase64,
  gitBlobOid,
  hasExactTransactionTrailer,
  isObjectId,
  isSha1Hex,
  readBase64Envelope,
  sha1Hex,
  transactionTrailer,
  verifyBlobBytes,
} from "./support";
