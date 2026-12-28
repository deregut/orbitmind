import { describe, it, expect } from "vitest";
import { hostOfTarget, hostMatches } from "../src/vault";
import { a2aEndpointDecision } from "../src/a2a";
import { loginThrottleKey } from "../src/auth";
import { memoryVisibleTo } from "../src/memory";
import { intersectAllowedTools, toolAllowedBy, formatSkillsList } from "../src/agent";
import { SKILLS_RULE } from "../src/skills";
import { effectiveKbConfig } from "../src/kb";
import { providerTargetUrl } from "../src/llm/config";
import { estimateInputTokens } from "../src/providers/http";

describe("vault target host extraction (domain binding)", () => {
  it("extracts the host from URLs and bare hosts", () => {
    expect(hostOfTarget("https://api.example.com:8443/v1/chat")).toBe("api.example.com");
    expect(hostOfTarget("http://localhost:11434")).toBe("localhost");
    expect(hostOfTarget("api.example.com")).toBe("api.example.com");
    expect(hostOfTarget("api.example.com:8080/path")).toBe("api.example.com");
  });

  it("fails closed on empty or templated targets", () => {
    expect(hostOfTarget("")).toBe("");
    expect(hostOfTarget(undefined)).toBe("");
    expect(hostOfTarget(null)).toBe("");
    // A key must never be resolved for a host that still contains a
    // template placeholder (it would be substituted into the hostname).
    expect(hostOfTarget("https://{{key}}.example.com/x")).toBe("");
    expect(hostOfTarget("https://example.com/?k={{key}}")).toBe("example.com");
  });

  it("only matches the bound domain and its subdomains", () => {
    expect(hostMatches(hostOfTarget("https://api.openai.com/v1"), ["openai.com"])).toBe(true);
    expect(hostMatches(hostOfTarget("https://evil.example.net/"), ["openai.com"])).toBe(false);
    expect(hostMatches(hostOfTarget("https://openai.com.evil.net/"), ["openai.com"])).toBe(false);
  });
});

describe("provider default target (key binding when baseUrl is empty)", () => {
  it("uses the configured baseUrl when present", () => {
    expect(providerTargetUrl({ id: "x", type: "openai", baseUrl: "https://proxy.local/v1" }))
      .toBe("https://proxy.local/v1");
  });

  it("falls back to the provider-type default host", () => {
    expect(providerTargetUrl({ id: "a", type: "anthropic" })).toBe("https://api.anthropic.com");
    expect(providerTargetUrl({ id: "g", type: "gemini" })).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(providerTargetUrl({ id: "o", type: "openai", baseUrl: "  " })).toBe("https://api.openai.com/v1");
    // Type guessed from the id when not set explicitly.
    expect(providerTargetUrl({ id: "anthropic" })).toBe("https://api.anthropic.com");
  });
});

describe("A2A endpoint key decision", () => {
  it("sends the key only to a same-origin endpoint", () => {
    expect(a2aEndpointDecision("https://agent.example.com/a2a", "https://agent.example.com/rpc"))
      .toEqual({ endpoint: "https://agent.example.com/rpc", sameOrigin: true, sendKey: true });
    // Relative endpoints resolve against the registered URL.
    expect(a2aEndpointDecision("https://agent.example.com/a2a", "/rpc").sendKey).toBe(true);
    // Same host, different port or scheme is a different origin: no key.
    expect(a2aEndpointDecision("https://agent.example.com/a2a", "https://agent.example.com:8443/rpc").sendKey).toBe(false);
    expect(a2aEndpointDecision("https://agent.example.com/a2a", "http://agent.example.com/rpc").sendKey).toBe(false);
  });

  it("never sends the key cross-origin (card-controlled endpoint)", () => {
    const d = a2aEndpointDecision("https://agent.example.com/a2a", "http://169.254.169.254/latest/meta-data");
    expect(d.sameOrigin).toBe(false);
    expect(d.sendKey).toBe(false);
    expect(a2aEndpointDecision("http://192.168.1.10:9000/a2a", "https://elsewhere.example.com/rpc").sendKey).toBe(false);
  });

  it("rejects non-http endpoints", () => {
    expect(() => a2aEndpointDecision("https://agent.example.com", "file:///etc/passwd")).toThrow(/http/);
  });
});

describe("login throttle key", () => {
  it("ignores forwarded headers unless the proxy is trusted", () => {
    expect(loginThrottleKey({
      trustProxy: false,
      forwardedFor: "1.2.3.4",
      realIp: "5.6.7.8",
      remoteAddress: "10.0.0.9",
    })).toBe("10.0.0.9");
    // Rotating X-Forwarded-For cannot dodge the bucket.
    expect(loginThrottleKey({ trustProxy: false, forwardedFor: "9.9.9.9", remoteAddress: "10.0.0.9" }))
      .toBe("10.0.0.9");
  });

  it("falls back to a shared local bucket without a remote address", () => {
    expect(loginThrottleKey({ trustProxy: false, forwardedFor: "1.2.3.4" })).toBe("local");
    expect(loginThrottleKey({ trustProxy: false })).toBe("local");
  });

  it("honours forwarded headers only with TRUST_PROXY", () => {
    expect(loginThrottleKey({ trustProxy: true, forwardedFor: "1.2.3.4, 10.0.0.1", remoteAddress: "10.0.0.9" }))
      .toBe("1.2.3.4");
    expect(loginThrottleKey({ trustProxy: true, realIp: "5.6.7.8", remoteAddress: "10.0.0.9" })).toBe("5.6.7.8");
    expect(loginThrottleKey({ trustProxy: true, remoteAddress: "10.0.0.9" })).toBe("10.0.0.9");
  });
});

describe("login throttle key on Pxxl", () => {
  const peer = "10.42.0.7";
  it("uses X-Pxxl-Client-IP when the request comes from Pxxl's proxy", () => {
    expect(loginThrottleKey({ trustProxy: false, remoteAddress: peer, pxxlProxyPeer: peer, pxxlClientIp: "203.0.113.5" }))
      .toBe("203.0.113.5");
    // IPv4-mapped peer address still matches.
    expect(loginThrottleKey({ trustProxy: false, remoteAddress: `::ffff:${peer}`, pxxlProxyPeer: peer, pxxlClientIp: "203.0.113.5" }))
      .toBe("203.0.113.5");
  });

  it("ignores X-Pxxl-Client-IP from anyone but the proxy", () => {
    expect(loginThrottleKey({ trustProxy: false, remoteAddress: "198.51.100.9", pxxlProxyPeer: peer, pxxlClientIp: "203.0.113.5" }))
      .toBe("198.51.100.9");
    // Not on Pxxl (no PXXL_PROXY_PEER): the header means nothing.
    expect(loginThrottleKey({ trustProxy: false, remoteAddress: peer, pxxlClientIp: "203.0.113.5" })).toBe(peer);
  });

  it("falls back to the usual rules when the header is missing", () => {
    expect(loginThrottleKey({ trustProxy: false, remoteAddress: peer, pxxlProxyPeer: peer })).toBe(peer);
    expect(loginThrottleKey({ trustProxy: true, forwardedFor: "1.2.3.4", remoteAddress: peer, pxxlProxyPeer: peer })).toBe("1.2.3.4");
  });
});

describe("memory visibility (update/delete scope)", () => {
  const ctx = { projectId: "p1", conversationId: "c1" };

  it("global memories are visible everywhere", () => {
    expect(memoryVisibleTo({ scope: "global" }, ctx)).toBe(true);
    expect(memoryVisibleTo({ scope: "global" }, {})).toBe(true);
  });

  it("project memories only inside their project", () => {
    expect(memoryVisibleTo({ scope: "project", projectId: "p1" }, ctx)).toBe(true);
    expect(memoryVisibleTo({ scope: "project", projectId: "p2" }, ctx)).toBe(false);
    expect(memoryVisibleTo({ scope: "project", projectId: "p1" }, { conversationId: "c1" })).toBe(false);
    expect(memoryVisibleTo({ scope: "project", projectId: null }, ctx)).toBe(false);
  });

  it("conversation memories only inside their conversation", () => {
    expect(memoryVisibleTo({ scope: "conversation", conversationId: "c1" }, ctx)).toBe(true);
    expect(memoryVisibleTo({ scope: "conversation", conversationId: "c2" }, ctx)).toBe(false);
    expect(memoryVisibleTo({ scope: "conversation", conversationId: "c1" }, { projectId: "p1" })).toBe(false);
  });

  it("unknown scopes are never visible", () => {
    expect(memoryVisibleTo({ scope: "weird", projectId: "p1" }, ctx)).toBe(false);
  });
});

describe("subagent tool whitelist inheritance", () => {
  it("unrestricted when neither side restricts", () => {
    expect(intersectAllowedTools([], undefined)).toBeNull();
    expect(intersectAllowedTools(undefined, undefined)).toBeNull();
    expect(toolAllowedBy("file_write", null)).toBe(true);
  });

  it("inherited restriction applies when the agent has none", () => {
    expect(intersectAllowedTools([], ["file_read"])).toEqual(["file_read"]);
    expect(intersectAllowedTools([], [])).toEqual([]);
    expect(toolAllowedBy("file_write", [])).toBe(false);
  });

  it("intersects the agent whitelist with the parent's", () => {
    const r = intersectAllowedTools(["file_read", "file_write", "web_search"], ["file_read", "web_search"]);
    expect(r).toEqual(["file_read", "web_search"]);
    expect(toolAllowedBy("file_write", r)).toBe(false);
  });

  it("the mcp wildcard intersects with specific MCP tools", () => {
    expect(intersectAllowedTools(["mcp"], ["mcp_docs_search", "file_read"])).toEqual(["mcp_docs_search"]);
    expect(intersectAllowedTools(["mcp_docs_search"], ["mcp"])).toEqual(["mcp_docs_search"]);
    expect(toolAllowedBy("mcp_anything", ["mcp"])).toBe(true);
    expect(toolAllowedBy("file_read", ["mcp"])).toBe(false);
  });
});

describe("skill discovery list", () => {
  it("lists name and description", () => {
    const out = formatSkillsList([
      { name: "pdf", description: "Work with PDFs" },
      { name: "bare" },
    ]);
    expect(out).toContain("- pdf: Work with PDFs");
    expect(out).toContain("- bare");
    expect(out).toContain("skill_load");
    // The rule sits directly above the list it governs.
    expect(out.indexOf(SKILLS_RULE)).toBeLessThan(out.indexOf("- pdf"));
  });

  it("caps count and characters", () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ name: `skill-${i}`, description: "x".repeat(300) }));
    const out = formatSkillsList(many);
    expect(out.length - SKILLS_RULE.length).toBeLessThan(4600);
    expect(out).toContain("more)");
    expect(formatSkillsList([])).toBe("");
  });
});

describe("KB config resolution", () => {
  it("settings global=false means project-only", () => {
    expect(effectiveKbConfig({ enabled: true, global: false, topK: 6 }, null, 6))
      .toEqual({ enabled: true, includeGlobal: false, topK: 6 });
  });

  it("project kbConfig overrides enabled/global/topK field by field", () => {
    expect(effectiveKbConfig(
      { enabled: true, global: true, topK: 6 },
      { enabled: false, global: false, topK: 3 },
      10,
    )).toEqual({ enabled: false, includeGlobal: false, topK: 3 });
    // Partial project config keeps the other settings values.
    expect(effectiveKbConfig({ enabled: true, global: false, topK: 6 }, { topK: 12 }, 6))
      .toEqual({ enabled: true, includeGlobal: false, topK: 12 });
  });

  it("defaults to enabled, global included, requested topK", () => {
    expect(effectiveKbConfig(undefined, undefined, 8))
      .toEqual({ enabled: true, includeGlobal: true, topK: 8 });
  });
});

describe("provider usage token estimate", () => {
  it("estimates chars/4, at least one token for non-empty input", () => {
    expect(estimateInputTokens([])).toBe(0);
    expect(estimateInputTokens([""])).toBe(0);
    expect(estimateInputTokens(["abcd"])).toBe(1);
    expect(estimateInputTokens(["a".repeat(41)])).toBe(11);
    expect(estimateInputTokens(["abcd", "efgh"])).toBe(2);
  });
});
