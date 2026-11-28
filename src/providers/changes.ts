import { MAX_BATCH_CONTENT_BYTES, MAX_BATCH_FILES, MAX_FILE_BYTES, SyncError } from "../model";
import type { RemoteChange, RemoteSnapshot } from "../model";
import { assertRelativePath } from "./support";

/**
 * Turns engine changes into the two operations every provider understands:
 * "write these bytes" and "this path must be gone".
 *
 * The adapter's snapshot keys and change paths are relative to its scope.
 * Each adapter adds its prefix when constructing the write. The plugin binds
 * adapters to the root and handles the vault-to-repository mapping in the engine.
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
 * Shared raw-byte budget for one batch. GitHub still needs space for base64
 * and JSON; the GitLab pack writer also checks its serialized size.
 */
export const MAX_PLAN_BYTES = MAX_BATCH_CONTENT_BYTES;

export function planChanges(
  snapshot: RemoteSnapshot,
  changes: readonly RemoteChange[],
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

    const remote = snapshot.entries.get(path);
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
