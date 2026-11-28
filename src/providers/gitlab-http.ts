import { MAX_REQUEST_BYTES, SyncError, header } from "../model";
import type { BeforePublish, HttpResponse, Transport } from "../model";
import { classifyStatus, unknownWrite } from "./http";
import { encodeBase64, encodeUtf8 } from "./support";
import { buildBaseRequest, MAX_BASE_PACK_RESPONSE_BYTES, readBaseTree, verifyUploadAdvertisement } from "./git-base";
import { buildReceiveRequest, parseReceiveAdvertisement, parseReceiveResult } from "./git-receive-pack";

type Service = "git-upload-pack" | "git-receive-pack";
const MAX_ADVERTISEMENT_BYTES = 2 * 1024 * 1024;
const MAX_RECEIVE_RESULT_BYTES = 64 * 1024;

/** Only the fixed repository's two Smart HTTP services; never a response-supplied URL. */
export class GitLabSmartHttp {
  constructor(private readonly root: string, private readonly transport: Transport,
    private readonly getAccessToken: () => Promise<string>) {}

  async verifyBase(ref: string, base: string): Promise<string> {
    const service = "git-upload-pack";
    const advertisement = await this.advertise(service);
    verifyUploadAdvertisement(advertisement, ref, base);
    const body = buildBaseRequest(base);
    const response = await this.post(service, body, MAX_BASE_PACK_RESPONSE_BYTES);
    return readBaseTree(response, base);
  }

  async push(ref: string, base: string, oid: string, pack: Uint8Array, beforeSend?: BeforePublish): Promise<void> {
    const service = "git-receive-pack";
    const body = buildReceiveRequest(ref, base, oid, pack);
    parseReceiveAdvertisement(await this.advertise(service), ref, base);
    const response = await this.post(service, body, MAX_RECEIVE_RESULT_BYTES, () => beforeSend?.(oid));
    parseReceiveResult(response, ref);
  }

  private async authorization(): Promise<string> {
    let token: string;
    try { token = await this.getAccessToken(); }
    catch (error) {
      if (error instanceof SyncError) throw error;
      throw new SyncError("auth", "无法取得 GitLab OAuth 授权，请重新授权。");
    }
    if (typeof token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(token)) {
      throw new SyncError("auth", "GitLab OAuth 授权无效，请重新授权。");
    }
    return `Basic ${encodeBase64(encodeUtf8(`oauth2:${token}`))}`;
  }

  private async advertise(service: Service): Promise<Uint8Array> {
    const accept = `application/x-${service}-advertisement`;
    const response = await this.transport.send({
      url: `${this.root}/info/refs?service=${service}`, method: "GET", limit: MAX_ADVERTISEMENT_BYTES,
      headers: { accept, authorization: await this.authorization() },
    });
    return serviceResponse(response, accept, MAX_ADVERTISEMENT_BYTES, false);
  }

  private async post(service: Service, body: Uint8Array, limit: number, beforeSend?: () => void | Promise<void>): Promise<Uint8Array> {
    if (body.byteLength > MAX_REQUEST_BYTES) throw new SyncError("limit", "Git 提交请求超过大小上限。");
    const accept = `application/x-${service}-result`;
    const headers = { accept, authorization: await this.authorization(), "content-type": `application/x-${service}-request` };
    if (beforeSend) await beforeSend();
    let response: HttpResponse;
    try {
      response = await this.transport.send({ url: `${this.root}/${service}`, method: "POST", headers, binaryBody: body, limit });
    } catch (error) {
      // After the boundary, a transport exception does not establish whether Git updated the ref.
      if (service === "git-receive-pack") throw unknownWrite("GitLab 直推结果未知，保留原提交编号核对，不会重发。");
      throw error;
    }
    return serviceResponse(response, accept, limit, service === "git-receive-pack");
  }
}

function serviceResponse(response: HttpResponse, contentType: string, limit: number, writing: boolean): Uint8Array {
  if (response.status === 401) throw new SyncError("auth", "GitLab 拒绝 Git OAuth 授权，请确认应用已开启 write_repository 并重新授权。");
  if (response.status === 403 && !header(response, "retry-after") && header(response, "x-ratelimit-remaining")?.trim() !== "0") {
    throw new SyncError("permission", "GitLab 不允许此 Git 操作。请检查目标分支和账号的直推权限。");
  }
  if (response.status !== 200) {
    if (writing && ![403, 404, 413, 429].includes(response.status)) throw unknownWrite();
    throw classifyStatus(response.status, response, writing ? "write" : "read");
  }
  if (response.bytes.byteLength > limit || header(response, "content-type")?.split(";")[0]?.trim().toLowerCase() !== contentType) {
    if (writing) throw unknownWrite("GitLab 未返回可确认的分支更新结果，已保留恢复记录。");
    throw new SyncError("protocol", "GitLab 未返回预期的 Git 协议响应。请检查实例的 Git-over-HTTPS 配置。");
  }
  return response.bytes;
}
