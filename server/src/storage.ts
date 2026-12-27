import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { AwsClient } from "aws4fetch";

/**
 * Neon Object Storage (S3-compatible) client using SigV4 (aws4fetch).
 * Endpoint/credentials come from env. Used for presigned direct uploads,
 * multipart uploads, and backup blobs.
 */

export interface StorageConfig {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

/** Whether S3-compatible object storage is configured. Without it, uploads go to the workspace volume. */
export function hasObjectStorage(): boolean {
  return !!(process.env.S3_ENDPOINT && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY);
}

export function getStorageConfig(): StorageConfig {
  const endpoint = process.env.S3_ENDPOINT;
  const region = process.env.S3_REGION ?? "auto";
  const accessKeyId = process.env.S3_ACCESS_KEY_ID;
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;
  const bucket = process.env.S3_BUCKET ?? "orbitmind";
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error("S3_* environment variables are required for object storage");
  }
  return { endpoint, region, accessKeyId, secretAccessKey, bucket };
}

export function newAwsClient(): AwsClient {
  const cfg = getStorageConfig();
  return new AwsClient({
    service: "s3",
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
  });
}

/** Validate an object key: relative, no traversal, no control chars. */
export function assertObjectKey(key: string): string {
  if (typeof key !== "string" || !key || key.length > 512 || key.startsWith("/") ||
      key.split("/").some((seg) => seg === "" || seg === "." || seg === "..") || /[\x00-\x1f\\]/.test(key)) {
    throw new Error("Invalid object key");
  }
  return key;
}

/** Path-style object URL. Each key segment is encoded separately so "/"
 *  stays a path separator (S3 SigV4 canonicalizes the path that way). */
export function objectUrl(key: string): string {
  const cfg = getStorageConfig();
  const path = assertObjectKey(key).split("/").map(encodeURIComponent).join("/");
  return `${cfg.endpoint.replace(/\/$/, "")}/${encodeURIComponent(cfg.bucket)}/${path}`;
}

/**
 * Without S3, server-side objects (backups, generated images) live on the
 * workspace volume under a reserved directory the agent's file tools refuse.
 */
export const LOCAL_OBJECTS_DIR = ".orbitmind-objects";
function localObjectPath(key: string): string {
  const root = process.env.WORKSPACE_ROOT ?? "/workspace";
  return nodePath.join(nodePath.resolve(root), LOCAL_OBJECTS_DIR, ...assertObjectKey(key).split("/"));
}

/** PUT object (server-side, used for backups and small writes). */
export async function putObject(key: string, body: BodyInit, contentType = "application/octet-stream"): Promise<void> {
  if (!hasObjectStorage()) {
    const p = localObjectPath(key);
    await fsp.mkdir(nodePath.dirname(p), { recursive: true });
    await fsp.writeFile(p, new Uint8Array(await new Response(body).arrayBuffer()));
    return;
  }
  const client = newAwsClient();
  const url = objectUrl(key);
  const res = await client.fetch(url, {
    method: "PUT",
    headers: { "content-type": contentType },
    body,
  });
  if (!res.ok) throw new Error(`S3 PUT failed: ${res.status}`);
}

export async function getObject(key: string): Promise<ArrayBuffer> {
  if (!hasObjectStorage()) {
    const b = await fsp.readFile(localObjectPath(key));
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  }
  const client = newAwsClient();
  const url = objectUrl(key);
  const res = await client.fetch(url, { method: "GET" });
  if (!res.ok) throw new Error(`S3 GET failed: ${res.status}`);
  return res.arrayBuffer();
}

export async function deleteObject(key: string): Promise<void> {
  if (!hasObjectStorage()) { await fsp.rm(localObjectPath(key), { force: true }); return; }
  const client = newAwsClient();
  const res = await client.fetch(objectUrl(key), { method: "DELETE" });
  if (!res.ok) throw new Error(`S3 DELETE failed: ${res.status}`);
}

/** Presigned URL for direct browser upload (PUT). */
export async function presignPut(key: string, contentType: string, expiresSec = 3600): Promise<string> {
  const client = newAwsClient();
  const cfg = getStorageConfig();
  const url = new URL(objectUrl(key));
  url.searchParams.set("X-Amz-Expires", String(expiresSec));
  const signed = await client.sign(url, {
    method: "PUT",
    aws: { signQuery: true },
    headers: { "content-type": contentType },
  });
  return signed.url;
}

export async function presignGet(key: string, expiresSec = 3600): Promise<string> {
  const client = newAwsClient();
  const url = new URL(objectUrl(key));
  url.searchParams.set("X-Amz-Expires", String(expiresSec));
  const signed = await client.sign(url, {
    method: "GET",
    aws: { signQuery: true },
  });
  return signed.url;
}

/**
 * Multipart upload: initiate, presign each part, complete. Returns presigned
 * part URLs the browser uses directly.
 */
export async function beginMultipartUpload(key: string, partCount: number, contentType: string) {
  if (!Number.isInteger(partCount) || partCount < 1 || partCount > 10_000) throw new Error("partCount must be 1-10000");
  const client = newAwsClient();
  const url = new URL(objectUrl(key));
  url.searchParams.set("uploads", "");
  const res = await client.fetch(url, {
    method: "POST",
    headers: { "content-type": contentType },
  });
  if (!res.ok) throw new Error(`S3 multipart initiate failed: ${res.status}`);
  const xml = await res.text();
  const uploadId = xml.match(/<UploadId>([^<]+)<\/UploadId>/)?.[1];
  if (!uploadId) throw new Error("No UploadId in S3 response");

  const partUrls: string[] = [];
  for (let i = 1; i <= partCount; i++) {
    const partUrl = new URL(objectUrl(key));
    partUrl.searchParams.set("partNumber", String(i));
    partUrl.searchParams.set("uploadId", uploadId!);
    partUrl.searchParams.set("X-Amz-Expires", "3600");
    const signed = await client.sign(partUrl, {
      method: "PUT",
      aws: { signQuery: true },
    });
    partUrls.push(signed.url);
  }
  return { uploadId, partUrls, completeUrl: await presignComplete(key, uploadId) };
}

async function presignComplete(key: string, uploadId: string): Promise<string> {
  const client = newAwsClient();
  const url = new URL(objectUrl(key));
  url.searchParams.set("uploadId", uploadId);
  url.searchParams.set("X-Amz-Expires", "3600");
  const signed = await client.sign(url, { method: "POST", aws: { signQuery: true } });
  return signed.url;
}

/** Finish a multipart upload server-side (the browser reports each part's ETag). */
export async function completeMultipartUpload(key: string, uploadId: string, parts: Array<{ partNumber: number; etag: string }>): Promise<void> {
  const client = newAwsClient();
  const url = new URL(objectUrl(key));
  url.searchParams.set("uploadId", uploadId);
  const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const body = `<CompleteMultipartUpload>${[...parts].sort((a, b) => a.partNumber - b.partNumber)
    .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${esc(p.etag)}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
  const res = await client.fetch(url, { method: "POST", headers: { "content-type": "application/xml" }, body });
  const text = await res.text();
  if (!res.ok || /<Error>/.test(text)) throw new Error(`S3 multipart complete failed: ${res.status} ${text.slice(0, 200)}`);
}

export async function abortMultipartUpload(key: string, uploadId: string): Promise<void> {
  const client = newAwsClient();
  const url = new URL(objectUrl(key));
  url.searchParams.set("uploadId", uploadId);
  await client.fetch(url, { method: "DELETE" });
}
