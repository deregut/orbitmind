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

function s3Configured(): boolean {
  return !!(process.env.S3_ENDPOINT && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY);
}

/** Result of the startup check; null until it ran (serverless entry points
 *  that never run it trust the variables). */
let probe: { ok: boolean; error?: string; at: string } | null = null;

/**
 * Whether files live in object storage: the S3_* variables are set and the
 * bucket answered the startup check. Otherwise everything stays in
 * WORKSPACE_ROOT (/workspace).
 */
export function hasObjectStorage(): boolean {
  return s3Configured() && probe?.ok !== false;
}

export function objectStorageStatus(): { configured: boolean; active: boolean; error?: string; checkedAt?: string } {
  return { configured: s3Configured(), active: hasObjectStorage(), error: probe?.ok === false ? probe.error : undefined, checkedAt: probe?.at };
}

/** Write, read back and delete a small object. A failure is logged and
 *  files fall back to the workspace volume until the next restart. */
export async function probeObjectStorage(): Promise<void> {
  if (!s3Configured()) { probe = null; return; }
  const key = `.orbitmind-probe/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const body = `orbitmind ${new Date().toISOString()}`;
  try {
    probe = { ok: true, at: new Date().toISOString() };
    await putObject(key, body, "text/plain");
    const back = new TextDecoder().decode(await getObject(key));
    if (back !== body) throw new Error("read back different content");
    await deleteObject(key);
    console.log(`[storage] object storage OK (${process.env.S3_ENDPOINT}, bucket ${process.env.S3_BUCKET ?? "orbitmind"}); files are stored there`);
  } catch (e) {
    probe = { ok: false, error: (e as Error).message, at: new Date().toISOString() };
    console.error(`[storage] S3_* is set but the bucket check failed (${(e as Error).message}); files stay in WORKSPACE_ROOT until this is fixed and the server restarts`);
  }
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

/** Whether an object exists (404 → false). */
export async function headObject(key: string): Promise<boolean> {
  if (!hasObjectStorage()) return fsp.stat(localObjectPath(key)).then(() => true, () => false);
  const res = await newAwsClient().fetch(objectUrl(key), { method: "HEAD" });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`S3 HEAD failed: ${res.status}`);
  return true;
}

/** Keys under a prefix (ListObjectsV2, all pages, at most `max`).
 *  Without S3 the same listing is walked from .orbitmind-objects, so
 *  callers (e.g. backup pruning) behave identically on a workspace volume. */
export async function listObjects(prefix: string, max = 10_000): Promise<string[]> {
  if (!hasObjectStorage()) {
    const segments = prefix.split("/").filter((seg) => seg !== "");
    if (segments.some((seg) => seg === "." || seg === "..") || /[\x00-\x1f\\]/.test(prefix)) {
      throw new Error("Invalid object key prefix");
    }
    const root = process.env.WORKSPACE_ROOT ?? "/workspace";
    const base = nodePath.join(nodePath.resolve(root), LOCAL_OBJECTS_DIR, ...segments);
    const keys: string[] = [];
    async function walk(dir: string, rel: string): Promise<void> {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return; // prefix directory does not exist yet
      }
      for (const e of entries) {
        if (keys.length >= max) return;
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(nodePath.join(dir, e.name), childRel);
        else if (e.isFile()) keys.push(childRel);
      }
    }
    await walk(base, segments.join("/"));
    return keys.sort().slice(0, max);
  }
  const cfg = getStorageConfig();
  const client = newAwsClient();
  const keys: string[] = [];
  let token: string | null = null;
  do {
    const url = new URL(`${cfg.endpoint.replace(/\/$/, "")}/${encodeURIComponent(cfg.bucket)}`);
    url.searchParams.set("list-type", "2");
    url.searchParams.set("prefix", prefix);
    if (token) url.searchParams.set("continuation-token", token);
    const res = await client.fetch(url.toString(), { method: "GET" });
    if (!res.ok) throw new Error(`S3 LIST failed: ${res.status}`);
    const xml = await res.text();
    for (const m of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) keys.push(decodeXml(m[1]!));
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? decodeXml(xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)?.[1] ?? "") || null : null;
  } while (token && keys.length < max);
  return keys.slice(0, max);
}
function decodeXml(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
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
