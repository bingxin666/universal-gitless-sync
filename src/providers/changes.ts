import { MAX_BATCH_FILES, MAX_FILE_BYTES, MAX_REQUEST_BYTES, SyncError } from "../model";
import type { RemoteChange, RemoteSnapshot } from "../model";
import { assertRelativePath, joinRepoPath } from "./support";

/**
 * Turns engine changes into the two operations every provider understands:
 * "write these bytes" and "this path must be gone".
 *
 * Path convention: when the adapter is bound with a non-empty `prefix`,
 * `RemoteSnapshot.entries` keys and `RemoteChange.path` are BOTH relative to
 * that directory, and the prefix is appended exactly once here on the way out.
 * With an empty prefix (how src/repository.ts binds it, leaving the vault
 * mapping to the engine) paths are already full repository paths and pass
 * through unchanged.
 *
 * Unsupported entries are rejected here rather than being mistaken for
 * deletions, and a declared remote `before` entry must still match the pinned
 * snapshot, which is the last cheap check before a write is built.
 */

export interface PlannedWrite {
  readonly path: string;
  readonly bytes: Uint8Array;
  /** True when the pinned snapshot already had this path (an update, not a create). */
  readonly exists: boolean;
}

export interface PlannedDelete {
  readonly path: string;
}

export interface PlannedChangeSet {
  readonly writes: readonly PlannedWrite[];
  readonly deletes: readonly PlannedDelete[];
  readonly totalBytes: number;
}

/**
 * Raw-byte budget for one batch. Both providers carry file contents as base64
 * (a 4/3 expansion) inside a JSON envelope, so the raw budget is derived from
 * the request limit rather than assuming it.
 */
export const MAX_PLAN_BYTES = Math.floor((MAX_REQUEST_BYTES * 3) / 4) - 64 * 1024;

export function planChanges(
  snapshot: RemoteSnapshot,
  changes: readonly RemoteChange[],
  prefix: string,
): PlannedChangeSet {
  if (!Array.isArray(changes)) throw new SyncError("local", "变更列表无效。");
  if (changes.length === 0) throw new SyncError("local", "没有需要发布的变更。");
  if (changes.length > MAX_BATCH_FILES) {
    throw new SyncError("limit", `单批变更不能超过 ${MAX_BATCH_FILES} 项。`);
  }

  const seen = new Set<string>();
  const writes: PlannedWrite[] = [];
  const deletes: PlannedDelete[] = [];
  let totalBytes = 0;

  for (const change of changes) {
    const path = assertRelativePath(change.path, "变更路径");
    if (seen.has(path)) throw new SyncError("local", "同一批变更包含重复路径。");
    seen.add(path);

    const remote = snapshot.entries.get(joinRepoPath(prefix, path));
    const before = change.before;
    if (before !== undefined) {
      if (before.path !== path) throw new SyncError("local", "变更的前置条目与路径不一致。");
      if (before.kind !== "file") {
        // Rewriting a symlink, submodule or executable entry would silently
        // change its git mode, so the engine must skip it instead.
        throw new SyncError("local", "不支持改写符号链接、子模块或特殊模式的对象。");
      }
      if (remote === undefined || remote.oid !== before.oid) {
        throw new SyncError("conflict", "远端条目已变化，请重新同步。");
      }
    }

    const bytes = change.bytes;
    if (bytes === undefined) {
      if (remote === undefined || remote.kind !== "file") {
        throw new SyncError("conflict", "远端条目不存在或已变化，请重新同步。");
      }
      deletes.push({ path });
      continue;
    }

    if (!(bytes instanceof Uint8Array)) throw new SyncError("local", "文件内容必须是字节数组。");
    if (bytes.length > MAX_FILE_BYTES) throw new SyncError("limit", "文件超过同步大小上限。");
    if (remote !== undefined && remote.kind !== "file") {
      throw new SyncError("local", "目标路径已存在不可改写的远端对象。");
    }
    totalBytes += bytes.length;
    writes.push({ path, bytes, exists: remote !== undefined });
  }

  if (totalBytes > MAX_PLAN_BYTES) throw new SyncError("limit", "单批内容超过大小上限。");
  return { writes, deletes, totalBytes };
}
