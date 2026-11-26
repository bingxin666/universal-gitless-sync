import { createRepository } from "./providers";
import type { Connection, RemoteRepository, Transport } from "./model";

/** The engine owns the vault↔repository prefix. The adapter is bound to the whole repository. */
export function createSyncRepository(connection: Connection, transport: Transport,
  getAccessToken: () => Promise<string>): RemoteRepository {
  return createRepository({ ...connection, prefix: "" }, transport, getAccessToken);
}
