import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import {
  authServerMetadataUrls, buildAuthorizeUrl, canonicalResource, discover, exchangeCode,
  parseBearerChallenge, pkcePair, refreshTokens, registerClient, type FetchFn,
} from "../src/mcp/oauth";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("MCP OAuth helpers", () => {
  it("parses the Bearer challenge", () => {
    const h = 'Bearer error="invalid_token", error_description="Missing Authorization header", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", scope="a b"';
    const c = parseBearerChallenge(h);
    expect(c.resource_metadata).toBe("https://mcp.example.com/.well-known/oauth-protected-resource/mcp");
    expect(c.scope).toBe("a b");
    expect(parseBearerChallenge(null)).toEqual({});
  });

  it("canonicalizes the resource URL", () => {
    expect(canonicalResource("HTTPS://MCP.Example.com/mcp/")).toBe("https://mcp.example.com/mcp");
    expect(canonicalResource("https://mcp.example.com/")).toBe("https://mcp.example.com");
    expect(canonicalResource("https://mcp.example.com/mcp#x")).toBe("https://mcp.example.com/mcp");
  });

  it("orders authorization server metadata URLs per RFC 8414", () => {
    expect(authServerMetadataUrls("https://a.example.com")).toEqual([
      "https://a.example.com/.well-known/oauth-authorization-server",
      "https://a.example.com/.well-known/openid-configuration",
    ]);
    expect(authServerMetadataUrls("https://a.example.com/tenant1")[0])
      .toBe("https://a.example.com/.well-known/oauth-authorization-server/tenant1");
  });

  it("makes a valid S256 PKCE pair", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(crypto.createHash("sha256").update(verifier).digest("base64url")).toBe(challenge);
  });

  it("discovers through the 401 challenge and protected resource metadata", async () => {
    const seen: string[] = [];
    const f: FetchFn = async (url) => {
      seen.push(url);
      if (url === "https://mcp.example.com/mcp") {
        return json(401, { error: "invalid_token" }, {
          "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
        });
      }
      if (url === "https://mcp.example.com/.well-known/oauth-protected-resource/mcp") {
        return json(200, { resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"], scopes_supported: ["r", "w"] });
      }
      if (url === "https://auth.example.com/.well-known/oauth-authorization-server") {
        return json(200, {
          issuer: "https://auth.example.com", authorization_endpoint: "https://auth.example.com/authorize",
          token_endpoint: "https://auth.example.com/token", registration_endpoint: "https://auth.example.com/register",
          code_challenge_methods_supported: ["S256"],
        });
      }
      return json(404, {});
    };
    const d = await discover("https://mcp.example.com/mcp", f);
    expect(d.resource).toBe("https://mcp.example.com/mcp");
    expect(d.scope).toBe("r w");
    expect(d.authServer.token_endpoint).toBe("https://auth.example.com/token");
    expect(seen[0]).toBe("https://mcp.example.com/mcp");
  });

  it("falls back to default endpoints when no metadata is published", async () => {
    const f: FetchFn = async () => json(404, {});
    const d = await discover("https://legacy.example.com/mcp", f);
    expect(d.authServer.authorization_endpoint).toBe("https://legacy.example.com/authorize");
    expect(d.authServer.token_endpoint).toBe("https://legacy.example.com/token");
  });

  it("rejects an authorization server without S256", async () => {
    const f: FetchFn = async (url) => url.endsWith("/.well-known/oauth-authorization-server")
      ? json(200, { authorization_endpoint: "https://x/a", token_endpoint: "https://x/t", code_challenge_methods_supported: ["plain"] })
      : json(404, {});
    await expect(discover("https://x.example.com/mcp", f)).rejects.toThrow(/S256/);
  });

  it("registers a public client and builds the authorize URL", async () => {
    let sent: Record<string, unknown> = {};
    const f: FetchFn = async (_url, init) => { sent = JSON.parse(String(init?.body)); return json(201, { client_id: "abc" }); };
    const reg = await registerClient({
      authorization_endpoint: "https://a/authorize", token_endpoint: "https://a/token", registration_endpoint: "https://a/register",
    }, "https://app.example.com/api/mcp/oauth/callback", f);
    expect(reg).toEqual({ clientId: "abc", clientSecret: undefined });
    expect(sent.token_endpoint_auth_method).toBe("none");
    expect(sent.redirect_uris).toEqual(["https://app.example.com/api/mcp/oauth/callback"]);

    const url = new URL(buildAuthorizeUrl({
      authorizationEndpoint: "https://a/authorize", clientId: "abc", redirectUri: "https://app/cb",
      challenge: "ch", state: "st", resource: "https://mcp.example.com/mcp", scope: "r w",
    }));
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("resource")).toBe("https://mcp.example.com/mcp");
    expect(url.searchParams.get("scope")).toBe("r w");
  });

  it("explains a missing registration endpoint", async () => {
    await expect(registerClient({ authorization_endpoint: "https://a/x", token_endpoint: "https://a/t" }, "https://cb"))
      .rejects.toThrow(/dynamic client registration/);
  });

  it("exchanges the code and refreshes with form posts", async () => {
    const forms: URLSearchParams[] = [];
    const f: FetchFn = async (_url, init) => {
      forms.push(new URLSearchParams(String(init?.body)));
      return json(200, { access_token: "at", refresh_token: "rt2", expires_in: 3600 });
    };
    const t = await exchangeCode({
      tokenEndpoint: "https://a/token", code: "c", redirectUri: "https://cb", clientId: "id",
      verifier: "v", resource: "https://mcp/mcp",
    }, f);
    expect(t.accessToken).toBe("at");
    expect(t.expiresAt! - Date.now()).toBeGreaterThan(3500_000);
    expect(forms[0]!.get("grant_type")).toBe("authorization_code");
    expect(forms[0]!.get("code_verifier")).toBe("v");
    expect(forms[0]!.has("client_secret")).toBe(false);

    await refreshTokens({ tokenEndpoint: "https://a/token", refreshToken: "rt", clientId: "id", clientSecret: "s", resource: "https://mcp/mcp" }, f);
    expect(forms[1]!.get("grant_type")).toBe("refresh_token");
    expect(forms[1]!.get("client_secret")).toBe("s");
  });

  it("surfaces OAuth error responses", async () => {
    const f: FetchFn = async () => json(400, { error: "invalid_grant", error_description: "expired" });
    await expect(refreshTokens({ tokenEndpoint: "https://a/t", refreshToken: "x", clientId: "c", resource: "r" }, f))
      .rejects.toThrow(/invalid_grant: expired/);
  });
});
