// Permission gating for dangerous tools. Single source of truth shared by
// server (enforcement) and web (UI hints).
//
// Model: instead of one global mode (auto/ask/deny), a **policy** is a list
// of ordered rules. Each rule matches either an exact tool name or a risk
// class, and assigns a decision: allow / ask / deny. A default decision is
// the fallback. Rules are evaluated in order, first match wins. This lets a
// user, project or conversation fine-tune per-tool behavior (e.g. "web_fetch
// always asks", "code_run denies unless approved", "file_write allowed").

export type ToolRisk = "safe" | "read" | "write" | "dangerous";

export const TOOL_RISKS: Record<string, ToolRisk> = {
  web_search: "read",
  web_fetch: "dangerous", // SSRF-sensitive
  file_list: "read",
  file_read: "read",
  file_search: "read",
  file_write: "write",
  file_edit: "write",
  file_delete: "dangerous",
  kb_search: "read",
  memory_search: "read",
  memory_save: "write",
  memory_update: "write",
  memory_delete: "dangerous",
  skill_load: "read",
  skill_write: "write",
  code_run: "write", // runs code
  http_request: "dangerous", // may hit external network
  image_generate: "write",
  subagent: "safe",
  todo: "safe",
  ask_user: "safe",
  mcp_call: "write",
  a2a_call: "write",
};

/** Decision for a tool invocation. */
export type ToolDecision = "allow" | "ask" | "deny";

/** A rule in a permission policy. Either `tool` or `risk` is set. */
export interface PermissionRule {
  tool?: string;
  risk?: ToolRisk;
  decision: ToolDecision;
}

/**
 * Serializable permission policy. `default` is the fallback decision when no
 * rule matches (used for tools whose name/risk is not otherwise covered).
 */
export interface PermissionPolicy {
  default: ToolDecision;
  rules: PermissionRule[];
  /** Nobody is watching: never block on a person (ask_user answers itself,
   *  "ask" decisions are not possible). Set by the root mode. */
  unattended?: boolean;
}

/** True when a run under this policy must never wait for a human. */
export function isUnattended(policy: PermissionPolicy | null | undefined): boolean {
  return !!policy?.unattended;
}

// For backward compatibility with older saved settings and code, keep the old
// three-mode notion as a shorthand that expands to a policy.
export type PermissionMode = "root" | "auto" | "ask" | "deny";

/** A stored mode, or "inherit" (= take the next level's policy). */
export type PermissionSetting = PermissionMode | "inherit";

/** Every selectable mode, in the order the UI lists them. Each has i18n keys
 *  `perm.mode.<id>` (label) and `perm.mode.<id>.desc` (what it really does),
 *  so the settings, project, agent and chat pickers all say the same thing. */
export const PERMISSION_MODES: PermissionMode[] = ["ask", "auto", "root", "deny"];
export const PERMISSION_SETTINGS: PermissionSetting[] = ["inherit", ...PERMISSION_MODES];

export function isPermissionMode(v: unknown): v is PermissionMode {
  return v === "root" || v === "auto" || v === "ask" || v === "deny";
}

/** Sensible default policy: auto-approve safe + read, ask on write, deny dangerous. */
export const DEFAULT_POLICY: PermissionPolicy = {
  default: "ask",
  rules: [
    { risk: "safe", decision: "allow" },
    { risk: "read", decision: "allow" },
    { risk: "write", decision: "ask" },
    { risk: "dangerous", decision: "deny" },
  ],
};

/** Expand a legacy mode into a policy. */
export function policyFromMode(mode: PermissionMode): PermissionPolicy {
  switch (mode) {
    case "root":
      // Unattended: every tool, MCP and unknown ones included, runs without
      // asking, and nothing ever waits for a person. SSRF protection, secret
      // domain binding and the spend cap still apply.
      return { default: "allow", unattended: true, rules: [] };
    case "auto":
      return {
        default: "ask",
        rules: [
          { risk: "safe", decision: "allow" },
          { risk: "read", decision: "allow" },
          { risk: "write", decision: "allow" },
          { risk: "dangerous", decision: "ask" },
        ],
      };
    case "ask":
      return {
        default: "ask",
        rules: [
          { risk: "safe", decision: "allow" },
          { risk: "read", decision: "allow" },
          { risk: "write", decision: "ask" },
          { risk: "dangerous", decision: "ask" },
        ],
      };
    case "deny":
      // Read-only: reading and searching work, anything that writes, deletes,
      // runs code or reaches the network is refused.
      return {
        default: "deny",
        rules: [
          { risk: "safe", decision: "allow" },
          { risk: "read", decision: "allow" },
        ],
      };
    default:
      return policyFromMode("ask");
  }
}

/** Evaluate a policy for a specific tool. First matching rule wins. */
export function evaluatePolicy(
  policy: PermissionPolicy,
  toolName: string,
  risk: ToolRisk,
): ToolDecision {
  if (policy.unattended) {
    // Unattended runs can't ask anyone: an "ask" would only stall the task
    // until it times out, so treat it as allow; explicit denies still hold.
    for (const rule of policy.rules ?? []) {
      if (rule.tool !== undefined && rule.tool !== toolName) continue;
      if (rule.risk !== undefined && rule.risk !== risk) continue;
      return rule.decision === "deny" ? "deny" : "allow";
    }
    return policy.default === "deny" ? "deny" : "allow";
  }
  for (const rule of policy.rules ?? []) {
    if (rule.tool !== undefined && rule.tool !== toolName) continue;
    if (rule.risk !== undefined && rule.risk !== risk) continue;
    return rule.decision;
  }
  return policy.default ?? "ask";
}

/** Convenience: does this tool need human approval under the policy? */
export function toolRequiresApproval(
  policy: PermissionPolicy,
  toolName: string,
  risk: ToolRisk,
): boolean {
  return evaluatePolicy(policy, toolName, risk) === "ask";
}

/** Convenience: is this tool blocked outright? */
export function toolIsDenied(
  policy: PermissionPolicy,
  toolName: string,
  risk: ToolRisk,
): boolean {
  return evaluatePolicy(policy, toolName, risk) === "deny";
}
