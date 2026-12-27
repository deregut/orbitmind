import { describe, it, expect, beforeAll } from "vitest";
import { isBlockedAddress, assertSafeUrl } from "../src/ssrf";
import { hostMatches, redactSecrets } from "../src/vault";
import { resolveInWorkspace } from "../src/tools/files";
import { mkdtemp, mkdir, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadEnvConfig } from "../src/config";

describe("SSRF address classification", () => {
  const blocked = [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1",
    "::1", "::", "fe80::1", "fd12::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::a9fe:a9fe", "2002:7f00:1::",
  ];
  const allowed = ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888"];
  it.each(blocked)("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));
  it.each(allowed)("allows %s", (ip) => expect(isBlockedAddress(ip)).toBe(false));

  it("rejects private literals, odd schemes and embedded credentials", async () => {
    delete process.env.ALLOW_PRIVATE_NETWORK;
    await expect(assertSafeUrl("http://127.0.0.1/")).rejects.toThrow(/Blocked/);
    await expect(assertSafeUrl("http://[::ffff:127.0.0.1]/")).rejects.toThrow(/Blocked/);
    await expect(assertSafeUrl("http://localhost:3000/")).rejects.toThrow(/Blocked/);
    await expect(assertSafeUrl("file:///etc/passwd")).rejects.toThrow(/protocol/);
    await expect(assertSafeUrl("http://user:pw@example.com/")).rejects.toThrow(/Credentials/);
  });
});

describe("vault domain binding", () => {
  it("matches exact host and subdomains only", () => {
    expect(hostMatches("api.github.com", ["github.com"])).toBe(true);
    expect(hostMatches("github.com", ["https://github.com/"])).toBe(true);
    expect(hostMatches("evilgithub.com", ["github.com"])).toBe(false);
    expect(hostMatches("github.com.evil.io", ["github.com"])).toBe(false);
    expect(hostMatches("anything.com", [])).toBe(false);
  });
  it("redacts injected values from responses", () => {
    expect(redactSecrets("token=abcd1234 ok", ["abcd1234"])).toBe("token=[REDACTED] ok");
  });
});

describe("workspace path confinement", () => {
  let root = "";
  beforeAll(async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "om-"));
    root = path.join(base, "workspace");
    await mkdir(root);
    await mkdir(path.join(base, "workspace-evil"));
    await symlink(path.join(base, "workspace-evil"), path.join(root, "link"));
    process.env.WORKSPACE_ROOT = root;
  });
  it("allows normal paths", async () => {
    await expect(resolveInWorkspace("a/b.txt")).resolves.toBe(path.join(root, "a/b.txt"));
  });
  it("blocks traversal, sibling-prefix dirs, symlink escapes and the version store", async () => {
    await expect(resolveInWorkspace("../x")).rejects.toThrow(/escapes/);
    await expect(resolveInWorkspace("../workspace-evil/x")).rejects.toThrow(/escapes/);
    await expect(resolveInWorkspace("link/x")).rejects.toThrow(/escapes/);
    await expect(resolveInWorkspace("/etc/passwd")).rejects.toThrow(/escapes/);
    await expect(resolveInWorkspace(".versions/a.v1")).rejects.toThrow(/reserved/);
  });
});

describe("environment validation", () => {
  it("rejects empty or short secrets", () => {
    expect(() => loadEnvConfig({ DATABASE_URL: "x", SESSION_SECRET: "", ENCRYPTION_KEY: "" } as never)).toThrow(/SESSION_SECRET/);
    expect(() => loadEnvConfig({ DATABASE_URL: "x", SESSION_SECRET: "a".repeat(32), ENCRYPTION_KEY: "short" } as never)).toThrow(/ENCRYPTION_KEY/);
  });
  it("accepts strong secrets", () => {
    const c = loadEnvConfig({ DATABASE_URL: "x", SESSION_SECRET: "a".repeat(32), ENCRYPTION_KEY: "b".repeat(64), WEB_ORIGIN: "https://a.com/, https://b.com" } as never);
    expect(c.webOrigins).toEqual(["https://a.com", "https://b.com"]);
  });
});
