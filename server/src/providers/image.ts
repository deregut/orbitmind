import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ImageConfig } from "@orbitmind/shared";
import { callCustom, keyFor, providerFetch, trimSlash } from "./http";
import { getDb } from "../db/client";
import { files as filesTable } from "../db/schema";
import { resolveInWorkspace, toRel } from "../tools/files";
import { putObject } from "../storage";
import { safeFetch } from "../ssrf";

export interface GeneratedImage {
  fileId: string;
  name: string;
  /** Same-origin URL the chat can display (requires the owner session). */
  url: string;
  mime: string;
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function storageConfigured(): boolean {
  return !!(process.env.S3_ENDPOINT && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY);
}

function sniffMime(buf: Uint8Array): string {
  if (buf[0] === 0x89 && buf[1] === 0x50) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57) return "image/webp";
  if (buf[0] === 0x47 && buf[1] === 0x49) return "image/gif";
  return "image/png";
}

async function bytesFromResult(value: unknown): Promise<Uint8Array> {
  if (typeof value !== "string" || !value) throw new Error("Image provider returned no image");
  if (/^https?:\/\//i.test(value)) {
    const res = await safeFetch(value, { maxBytes: MAX_IMAGE_BYTES });
    if (res.status >= 400) throw new Error(`Downloading the generated image failed (${res.status})`);
    if (res.truncated) throw new Error("Generated image is too large");
    return res.bytes;
  }
  const b64 = value.replace(/^data:[^;]+;base64,/, "");
  const buf = Buffer.from(b64, "base64");
  if (!buf.length) throw new Error("Image provider returned invalid base64");
  if (buf.length > MAX_IMAGE_BYTES) throw new Error("Generated image is too large");
  return new Uint8Array(buf);
}

export async function generateImage(
  cfg: ImageConfig | undefined,
  prompt: string,
  opts: { size?: string; projectId?: string | null } = {},
): Promise<GeneratedImage> {
  if (!cfg || cfg.provider === "none") {
    throw new Error("No image provider is configured. Set one in Settings → Image generation.");
  }
  const key = await keyFor(cfg.keyRef);
  const size = opts.size || cfg.size || "1024x1024";
  let raw: unknown;
  if (cfg.provider === "openai") {
    const base = cfg.baseUrl ? trimSlash(cfg.baseUrl) : "https://api.openai.com/v1";
    const j = (await providerFetch("Image generation", `${base}/images/generations`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model: cfg.model || undefined, prompt, size, n: 1 }),
      timeoutMs: 180_000,
    })) as { data?: Array<{ b64_json?: string; url?: string }> };
    raw = j.data?.[0]?.b64_json ?? j.data?.[0]?.url;
  } else if (cfg.provider === "custom") {
    if (!cfg.custom) throw new Error("Custom image provider is not configured");
    raw = await callCustom("Custom image", cfg.custom, { prompt, size, model: cfg.model ?? "", key });
    if (Array.isArray(raw)) raw = raw[0];
  } else {
    throw new Error(`Unknown image provider: ${cfg.provider}`);
  }

  const bytes = await bytesFromResult(raw);
  const mime = sniffMime(bytes);
  const ext = mime.split("/")[1]!.replace("jpeg", "jpg");
  const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}`;
  const db = getDb();

  if (storageConfigured()) {
    const storageKey = `files/images/${stamp}.${ext}`;
    await putObject(storageKey, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }), mime);
    const [row] = await db.insert(filesTable).values({
      projectId: opts.projectId ?? null, name: `images/${stamp}.${ext}`, mime, size: bytes.length,
      storageKey, source: "object",
    }).returning({ id: filesTable.id, name: filesTable.name });
    return { fileId: row!.id, name: row!.name, url: `/api/files/${row!.id}/raw`, mime };
  }

  const abs = await resolveInWorkspace(`images/${stamp}.${ext}`);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, bytes);
  const rel = toRel(abs);
  const [row] = await db.insert(filesTable).values({
    projectId: opts.projectId ?? null, name: rel, mime, size: bytes.length, storageKey: rel, source: "local",
  }).returning({ id: filesTable.id });
  return { fileId: row!.id, name: rel, url: `/api/files/${row!.id}/raw`, mime };
}
