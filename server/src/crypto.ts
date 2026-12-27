import crypto from "node:crypto";

/**
 * Vault crypto: AES-256-GCM with a master key derived from ENCRYPTION_KEY.
 * iv is prepended to the ciphertext (base64). Returns base64(ciphertext).
 */
export function getMasterKey(): Buffer {
  const key = process.env.ENCRYPTION_KEY;
  if (!key) throw new Error("ENCRYPTION_KEY is not set");
  // Derive a 32-byte key from the env secret (supports both raw 32-byte
  // hex strings and arbitrary passphrases).
  if (/^[0-9a-f]{64}$/i.test(key)) {
    return Buffer.from(key, "hex");
  }
  return crypto.createHash("sha256").update(key).digest();
}

export function encryptSecret(plaintext: string): { ciphertext: string; iv: string } {
  const key = getMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([enc, tag]);
  return { ciphertext: payload.toString("base64"), iv: iv.toString("base64") };
}

export function decryptSecret(ciphertext: string, ivB64: string): string {
  const key = getMasterKey();
  const iv = Buffer.from(ivB64, "base64");
  const payload = Buffer.from(ciphertext, "base64");
  const enc = payload.subarray(0, payload.length - 16);
  const tag = payload.subarray(payload.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}
