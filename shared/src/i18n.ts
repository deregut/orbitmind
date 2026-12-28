// Key-based i18n catalog. English ("en") is the only bundle shipped today,
// but the registry is built for more: adding a language means adding its
// bundle (and display label) to LOCALES below — no component changes, since
// every UI string flows through t(). The persisted settings.locale value is
// resolved against the registry with resolveLocale(), which falls back to
// English for unknown or unshipped codes, so stored values stay valid as
// languages are added.

/** A locale code (e.g. "en", later "zh-Hant"). Open string on purpose: the
 *  registry, not this type, decides which codes are actually available. */
export type Locale = string;

export const DEFAULT_LOCALE: Locale = "en";

export interface LocaleBundle {
  [key: string]: string;
}

const en: LocaleBundle = {
  // Common
  "app.name": "OrbitMind",
  "app.tagline": "Self-hosted AI agent workspace",
  "common.save": "Save",
  "common.cancel": "Cancel",
  "common.delete": "Delete",
  "common.edit": "Edit",
  "common.create": "Create",
  "common.close": "Close",
  "common.confirm": "Confirm",
  "common.loading": "Loading…",
  "common.search": "Search",
  "common.none": "None",
  "common.all": "All",
  "common.yes": "Yes",
  "common.no": "No",
  "common.back": "Back",
  "common.forward": "Forward",
  "common.copy": "Copy",
  "common.copied": "Copied!",
  "common.download": "Download",
  "common.error": "Something went wrong.",
  "common.retry": "Retry",
  "common.optional": "optional",
  "common.required": "required",
  "common.off": "Off",
  "common.on": "On",
  "common.disabled": "Disabled",
  "common.default": "default",
  "common.signOut": "Sign out",
  "common.version": "v {version}",
  "common.add": "Add",
  "common.approve": "Approve",
  "common.deny": "Deny",

  // Auth
  "auth.signIn": "Sign in",
  "auth.password": "Owner password",
  "auth.setupTitle": "Set up OrbitMind",
  "auth.setupBody": "Create the owner password to get started.",
  "auth.incorrect": "Incorrect password.",
  "auth.confirmPassword": "Confirm password",
  "auth.passwordsMismatch": "Passwords do not match.",
  "auth.require": "Password is required.",

  // Nav
  "nav.chat": "Chat",
  "nav.projects": "Projects",
  "nav.files": "Files",
  "nav.knowledge": "Knowledge base",
  "nav.memory": "Memory",
  "nav.skills": "Skills",
  "nav.mcp": "MCP",
  "nav.console": "Console",
  "nav.schedules": "Schedules",
  "nav.usage": "Usage",
  "nav.settings": "Settings",
  "nav.admin": "Management",

  // Chat
  "chat.new": "New conversation",
  "chat.placeholder": "Message OrbitMind…",
  "chat.send": "Send",
  "chat.stop": "Stop",
  "chat.regenerate": "Regenerate",
  "chat.exportMarkdown": "Export Markdown",
  "chat.exportJson": "Export JSON",
  "chat.branch": "Branch",
  "chat.edit": "Edit message",
  "chat.copy": "Copy message",
  "chat.reasoning": "Reasoning",
  "chat.toolCall": "Tool call",
  "chat.messages": "Messages",
  "chat.conversations": "Conversations",
  "chat.conversation": "Conversation",
  "chat.titleEdit": "Edit title",
  "chat.emptyState": "Start a conversation",
  "chat.model": "Model",
  "chat.project": "Project",
  "chat.permissionMode": "Permission mode",
  "chat.streaming": "Streaming",
  "chat.approvalHint": "Waiting for approval? Answer it in Console → Approvals.",
  "auth.passwordTooShort": "Password must be at least 10 characters.",
  "vault.domainsRequired": "Bind the secret to at least one domain.",

  // Projects
  "project.new": "New project",
  "project.name": "Name",
  "project.instructions": "Instructions (system prompt)",
  "project.defaultModel": "Default model",
  "project.defaultPermission": "Default permission mode",
  "project.filesRoot": "File space",
  "project.files": "Files",
  "project.folder": "This project's folder in the workspace (created automatically)",
  "project.none": "No project selected",
  "project.noInstructions": "no instructions",
  "project.permissionAuto": "Auto",
  "project.permissionAsk": "Ask",
  "project.permissionDeny": "Read-only",

  // Files
  "files.upload": "Upload",
  "files.uploading": "Uploading…",
  "files.versions": "Versions",
  "files.restore": "Restore",
  "files.versionHistory": "Version history",
  "files.deleteConfirm": "Move this file to the trash? It is deleted for good after {days} days.",
  "files.deleteNowConfirm": "Delete this file now? This cannot be undone.",
  "files.trash": "Trash",
  "files.backToFiles": "Files",
  "files.restoreFromTrash": "Restore",
  "files.deleteForever": "Delete now",
  "files.emptyTrash": "Empty trash",
  "files.emptyTrashConfirm": "Delete everything in the trash now? This cannot be undone.",
  "files.trashEmpty": "The trash is empty.",
  "files.purgeOn": "deleted for good on {date}",
  "files.storageS3": "Stored in object storage ({endpoint})",
  "files.storageLocal": "Stored on the server's disk (WORKSPACE_ROOT)",
  "files.storageFailed": "Object storage is configured but not working ({error}); files are kept on the server's disk until it is fixed and the server restarts.",
  "settings.files": "Files",
  "settings.trashDays": "Keep deleted files in the trash (days, 0 = delete at once)",
  "files.tools": "{n} tools",
  "files.empty": "No files yet.",

  // Knowledge base
  "kb.title": "Knowledge base",
  "kb.upload": "Upload documents",
  "kb.hybrid": "Hybrid search (pgvector + tsvector, RRF)",
  "kb.rerank": "Reranker",
  "kb.chunks": "chunks",

  // Memory
  "memory.title": "Memory",
  "memory.scope": "Scope",
  "memory.topK": "Top-K recall",
  "memory.autoExtract": "Auto-extract after each conversation",
  "memory.autoSummarize": "Auto-summarize long conversations",
  "memory.save": "Save memory",
  "memory.scopeGlobal": "global",
  "memory.scopeProject": "project",
  "memory.scopeConversation": "conversation",

  // Skills
  "skills.title": "Skills",
  "skills.load": "Load skill",
  "skills.create": "Create skill",
  "skills.description": "Description",
  "skills.files": "Files",
  "skills.modePaste": "Paste SKILL.md",
  "skills.modeUrl": "From URL",
  "skills.pastePlaceholder": "---\nname: my-skill\ndescription: What it does and when to use it\n---\n\n# My skill\n…",
  "skills.pasteHint": "Name and description are read from the frontmatter (or the first # heading and paragraph).",
  "skills.urlHint": "A raw Markdown URL, or a GitHub file / folder link (a folder imports its SKILL.md).",
  "skills.added": "Added skill {name}.",
  "skills.updated": "Updated skill {name}.",
  "skills.confirmDelete": "Delete skill {name}?",

  // MCP
  "mcp.title": "MCP servers",
  "mcp.add": "Add server",
  "mcp.transport": "Transport",
  "mcp.url": "URL",
  "mcp.oauth": "OAuth",
  "mcp.enabled": "Enabled",
  "mcp.connect": "Connect",
  "mcp.transportHttp": "Streamable HTTP",
  "mcp.transportSse": "SSE (legacy)",
  "mcp.enabledOn": "on",
  "mcp.enabledOff": "off",
  "mcp.namePlaceholder": "name",

  // Console
  "console.title": "Console",
  "console.agents": "Agents",
  "console.newAgent": "New agent",
  "console.tasks": "Tasks",
  "console.dispatch": "Dispatch task",
  "console.groupChats": "Group chats",
  "console.approvals": "Approvals",
  "console.priority": "Priority",
  "console.dependsOn": "Depends on",
  "console.mode": "Mode",
  "console.roundRobin": "Round-robin",
  "console.moderator": "Moderator",
  "console.mention": "@mention",
  "console.selectAgent": "agent…",
  "console.titlePlaceholder": "title",
  "console.promptPlaceholder": "prompt",
  "console.namePlaceholder": "name",
  "console.projectIdPlaceholder": "project id",
  "console.modelPlaceholder": "model",
  "console.priorityLow": "low",
  "console.priorityNormal": "normal",
  "console.priorityHigh": "high",
  "console.enabledOn": "on",
  "console.enabledOff": "off",
  "console.approve": "Approve",
  "console.deny": "Deny",

  // Schedules
  "schedule.pickAgent": "Agent to run (required for the schedule to do anything)",
  "schedule.title": "Schedules",
  "schedule.new": "New schedule",
  "schedule.type": "Type",
  "schedule.spec": "Spec",
  "schedule.timezone": "Time zone",
  "schedule.enabled": "Enabled",
  "schedule.lastRun": "Last run",
  "schedule.nextRun": "Next run",
  "schedule.typeOnce": "once (ISO date-time)",
  "schedule.typeInterval": "interval (e.g. 300, 30m, 2h, 1d; min 60s)",
  "schedule.typeDaily": "daily (HH:MM)",
  "schedule.typeWeekly": "weekly (DOW HH:MM, 0=Sun, e.g. 1 09:00)",
  "schedule.typeCron": "cron",
  "schedule.last": "last",
  "schedule.enabledOn": "on",
  "schedule.enabledOff": "off",
  "schedule.namePlaceholder": "name",
  "schedule.specPlaceholder": "spec (see type)",
  "schedule.timezonePlaceholder": "timezone (IANA)",

  // Usage
  "usage.title": "Usage",
  "usage.cost": "Cost",
  "usage.tokens": "Tokens",
  "usage.daily": "Daily",
  "usage.monthly": "Monthly",
  "usage.byDate": "By date",
  "usage.byModel": "By model",
  "usage.byConversation": "By conversation",
  "usage.byProject": "By project",
  "usage.spendCap": "Spend cap",
  "usage.warning": "You have reached 80% of your spend cap.",
  "usage.limitReached": "Spend cap reached.",

  // Settings / vault
  "settings.title": "Settings",
  "settings.models": "Models",
  "settings.provider": "Provider",
  "settings.baseUrl": "Base URL",
  "settings.defaultModel": "Default model",
  "settings.defaultModelPlaceholder": "default model (e.g. gpt-4o)",
  "settings.keyRef": "Secret key",
  "settings.vault": "Secrets vault",
  "settings.vaultAdd": "Add secret",
  "settings.vaultName": "Secret name",
  "settings.vaultValue": "value",
  "settings.vaultAllowed": "Allowed domains",
  "settings.encKey": "Encryption key",
  "settings.owner": "Owner",
  "settings.changePassword": "Change password",
  "settings.memory": "Memory settings",
  "settings.kb": "Knowledge base settings",
  "settings.permissions": "Permissions",

  // Management panel
  "admin.title": "Management",
  "admin.status": "Status",
  "admin.statusOk": "All systems operational",
  "admin.statusDbUnreachable": "DB unreachable",
  "admin.usage": "Usage / cost",
  "admin.backup": "Backup",
  "admin.restore": "Restore",
  "admin.backupNow": "Back up now",
  "admin.restoreNow": "Restore",
  "admin.backupDone": "Backup created.",
  "admin.restoreDone": "Restore complete.",
  "admin.restoreConfirm": "Restore will overwrite current data. Continue?",
  "admin.backupMissing": "Backup created, but {n} file bodies could not be copied (missing). Restoring it will not bring those files back.",
  "admin.restoreMissing": "Restore complete, but {n} file bodies were missing from the backup and were not restored. Reload the page to see the restored data.",
  "admin.auditLog": "Audit log",

  // Backend errors
  "error.unauthorized": "You are not signed in.",
  "error.forbidden": "Not allowed.",
  "error.notFound": "Not found.",
  "error.validation": "Invalid input.",
  "error.invalidKey": "Invalid secret key reference.",
  "error.modelNotConfigured": "No model configured for this provider.",
  "error.spendCap": "Spend cap has been reached.",
  "error.askCancelled": "Wait cancelled by user.",

  // Added features
  "settings.upToDate": "Up to date",
  "settings.updateAvailable": "v{v} available",
  "settings.updateUnknown": "Update check unavailable",
  "settings.checkUpdates": "Check now",
  "console.a2aExpose": "Expose via A2A",
  "console.a2aNewToken": "New A2A token",
  "console.a2aStop": "Stop A2A",
  "console.a2aStopConfirm": "Stop exposing this agent? Other agents using its token will lose access.",
  "console.a2aTokenOnce": "{name} is exposed over A2A. Copy the token now, it will not be shown again",
  "files.preview": "Preview",
  "files.downloadZip": "Download all (.zip)",
  "settings.serviceProvider": "Provider",
  "mcp.tokenPaste": "Access token (optional — leave empty to sign in with OAuth)",
  "mcp.oauthSignIn": "Sign in",
  "mcp.oauthReauth": "Re-auth",
  "mcp.oauthDisconnect": "Sign out",
  "mcp.oauthOn": "OAuth ✓",
  "mcp.oauthOff": "OAuth: signed out",
  "mcp.oauthDone": "Signed in to {name}.",
  "mcp.oauthFailed": "OAuth sign-in failed",
  "mcp.oauthClientTitle": "OAuth client",
  "mcp.oauthClientHint": "This server does not support automatic client registration. Register an OAuth app with it using the redirect URL {url}, then enter its client ID (and secret, if it has one).",
  "mcp.oauthClientId": "Client ID",
  "mcp.oauthClientSecret": "Client secret (optional)",
  "console.tokenPaste": "API key / token (optional)",
  "chat.defaultModel": "Default model",
  "settings.fetchModels": "Fetch models",
  "settings.addModelManually": "Add a model by name and press Enter",
  "settings.providerName": "Name",
  "settings.providerModels": "Enabled models",
  "settings.keySaved": "Saved, type to replace",
  "settings.customHeadersLabel": "Headers (JSON)",
  "provider.duckduckgo": "DuckDuckGo (no key)",
  "provider.searxng": "SearXNG (self-hosted)",
  "provider.tavily": "Tavily",
  "provider.serper": "Serper (Google)",
  "provider.google": "Google Custom Search",
  "provider.exa": "Exa",
  "provider.jina": "Jina",
  "provider.custom": "Custom HTTP",
  "provider.auto": "Auto (use chat provider's embedding model)",
  "provider.hash": "Local hash (offline, low quality)",
  "provider.openai": "OpenAI-compatible",
  "provider.gemini": "Gemini",
  "provider.cohere": "Cohere",
  "provider.voyage": "Voyage AI",
  "provider.none": "Off",
  "provider.cross-encoder": "Cross-encoder / TEI (self-hosted)",
  "files.workspace": "workspace",
  "files.storage": "object storage",
  "files.etagMissing": "The bucket's CORS must expose the ETag header for multipart uploads.",
  "chat.deleteConfirm": "Delete this conversation?",
  "chat.modelPlaceholder": "Model (provider:model)",
  "chat.sendEdited": "Save & send",
  "chat.thinking": "Thinking…",
  "chat.toolInput": "Input",
  "chat.toolOutput": "Output",
  "console.addRemote": "Add remote agent (A2A)",
  "console.allTools": "all tools",
  "console.remote": "Remote agents",
  "console.remoteHint": "Agents reachable over the A2A protocol. Agents call them with the a2a_call tool.",
  "console.systemPrompt": "System prompt (optional)",
  "console.toolsHint": "Allowed tools (none selected = all tools)",
  "group.deleteConfirm": "Delete this group chat?",
  "group.empty": "Pick or create a group chat.",
  "group.mode.debate": "Debate",
  "group.mode.moderator": "Moderator",
  "group.mode.round-robin": "Round-robin",
  "group.name": "Group name",
  "group.new": "New group chat",
  "group.noAgents": "Create agents in Console first.",
  "group.pickAgents": "Participants (the first one moderates / concludes)",
  "group.placeholder": "Message the group… use @Name to address one agent",
  "interaction.answerPlaceholder": "Type your answer",
  "interaction.approve": "Approve {tool}?",
  "interaction.pythonRunning": "Running Python in this browser…",
  "interaction.send": "Send",
  "kb.indexing": "indexing",
  "mcp.newToken": "New token",
  "mcp.newToolbox": "New toolbox",
  "mcp.tokenOnce": "Copy this token now — it will not be shown again",
  "mcp.tokenRef": "Access token secret name (optional)",
  "mcp.toolboxHint": "Expose a chosen set of OrbitMind tools to external MCP clients with a bearer token. Gated tools still wait for approval.",
  "mcp.toolboxes": "MCP server toolboxes",
  "nav.groups": "Group chats",
  "project.deleteConfirm": "Delete this project? Its folder and every file in it are deleted too (in object storage as well). This cannot be undone.",
  "project.filesRootPh": "File space folder (optional, e.g. projects/acme)",
  "project.newChat": "New chat",
  "settings.addProvider": "Add provider",
  "settings.autoExtract": "Auto-extract memories",
  "settings.autoSummarize": "Summarize long chats",
  "settings.baseUrlOptional": "Base URL",
  "settings.baseUrlPh": "Base URL (e.g. https://host/v1)",
  "settings.chunkOverlap": "Chunk overlap",
  "settings.chunkSize": "Chunk size",
  "settings.customBody": "Body template (JSON), e.g. {\"input\": {{texts}}, \"model\": {{model}}}",
  "settings.customHeaders": "Headers (JSON), e.g. {\"Authorization\": \"Bearer {{key}}\"}",
  "settings.customHint": "Custom HTTP: placeholders",
  "settings.customResultPath": "Result path, e.g. data[*].embedding",
  "settings.dimensions": "Dimensions (optional)",
  "settings.embedding": "Embedding",
  "settings.embeddingHint": "After changing the embedding provider or model, re-embed so old documents stay searchable.",
  "settings.embeddingModelPh": "Embedding model (for \"auto\" embedding)",
  "settings.enabled": "Enabled",
  "settings.engineId": "Search engine ID (cx)",
  "settings.general": "General",
  "settings.image": "Image generation",
  "settings.imageSize": "Size (e.g. 1024x1024)",
  "settings.invalidJson": "Invalid JSON",
  "settings.keyRefPh": "API key",
  "settings.label": "Label",
  "settings.modelPh": "Model",
  // Permission modes: one wording for every picker (Settings, project, agent, chat).
  "perm.mode.inherit": "Inherit",
  "perm.mode.inherit.desc": "Use the next level's setting (conversation → agent → project → Settings).",
  "perm.mode.ask": "Ask",
  "perm.mode.ask.desc": "Reading and search run freely; writing files, running code, network requests, deletes and MCP tools wait for your approval.",
  "perm.mode.auto": "Auto",
  "perm.mode.auto.desc": "Reading and writing run freely; dangerous tools (web_fetch, http_request, deleting files or memories) still wait for your approval.",
  "perm.mode.root": "Root (unattended)",
  "perm.mode.root.desc": "Every tool runs without asking, including dangerous and MCP tools, and the agent never waits for a person. For unattended tasks. SSRF protection, secret domain binding and the spend cap still apply.",
  "perm.mode.deny": "Read-only",
  "perm.mode.deny.desc": "Only reading and search; anything that writes, deletes, runs code or calls the network is refused.",
  "perm.rootConfirm": "Root mode lets the agent run every tool, including deletes and network requests, without asking you. Turn it on?",
  "settings.agentLimits": "Agent limits",
  "settings.maxSteps": "Steps per chat turn",
  "settings.taskMaxSteps": "Steps per task run",
  "settings.subagentMaxSteps": "Steps per subagent",
  "settings.maxOutputTokens": "Output tokens per model call",
  "settings.contextChars": "History trim (characters)",
  "settings.historyMessages": "History messages per turn",
  "settings.llmRetries": "Retries on rate limit / server errors",
  "settings.continueOnDisconnect": "Keep running when the browser disconnects",
  "settings.agentLimitsHint": "A step is one model call. Past the context budget, older tool output is trimmed; older history is summarized.",
  "gen.title": "Model parameters",
  "gen.inherit": "inherit",
  "gen.providerDefault": "provider default",
  "gen.temperature": "Temperature",
  "gen.topP": "Top P",
  "gen.reasoningEffort": "Reasoning effort",
  "gen.thinkingBudget": "Thinking budget (tokens)",
  "gen.effort.minimal": "Minimal",
  "gen.effort.low": "Low",
  "gen.effort.medium": "Medium",
  "gen.effort.high": "High",
  "gen.hint": "Empty = use the next level (conversation → agent → project → Settings), then the provider default. Reasoning effort: OpenAI o-series / GPT-5 and compatible APIs, Gemini 3. Thinking budget: Claude extended thinking (≥ 1024, replaces temperature) and Gemini 2.5. Parameters a model does not take are not sent.",
  "settings.rules": "Rules for every agent",
  "settings.rulesPh": "Standing instructions added to every agent's system prompt, e.g. \"Reply in Traditional Chinese\" or \"Read a file before editing it\".",
  "settings.compactAt": "Compact context at (% of window)",
  "settings.contextCharsAuto": "0 = from the model's context window",
  "settings.contextWindow": "Default context window (tokens)",
  "settings.contextWindowPh": "per model, see below",
  "settings.modelContext": "Context window per model (tokens)",
  "settings.modelContextHint": "Filled from the provider's model list when it reports one (Fetch models); otherwise a guess from the model name. Type a number to override.",
  "settings.extractScope": "Save extracted memories to",
  "settings.extractScope.auto": "The project (chats in a project), else global",
  "settings.extractScope.global": "Global",
  "settings.extractScope.project": "The project only (skip chats outside projects)",
  "chat.compacted": "Context compacted",
  "chat.compactedDetail": "{before} → {after} tokens",
  "chat.turnUsage": "{steps} steps · {input} in · {output} out",
  "chat.contextUse": "context {used} / {window}",
  "chat.remoteRun": "Running on another server instance. Updates every few seconds.",
  "chat.params": "Parameters",
  "chat.continue": "Continue",
  "chat.continuePrompt": "continue",
  "chat.stoppedMaxSteps": "Stopped at the step limit.",
  "chat.stoppedError": "The run stopped with an error.",
  "chat.runningInBackground": "Still running in the background…",
  "console.maxSteps": "Max steps (empty = Settings default)",
  "console.permission": "Permission for this agent's runs",
  "settings.priceIn": "Input $ / 1M tokens",
  "settings.priceOut": "Output $ / 1M tokens",
  "settings.providerId": "ID (e.g. openai)",
  "settings.reembed": "Re-embed knowledge base & memories",
  "settings.reembedConfirm": "Re-embed every document chunk and memory with the current settings?",
  "settings.rerank": "Rerank",
  "settings.saved": "Saved.",
  "settings.search": "Web search",
  "settings.spendCapHint": "0 = no limit. Costs use each provider's pricing.",
  "settings.test": "Test",
  "settings.typeAuto": "API format: auto",
  "settings.warningPct": "Warn at %",
  "settings.language": "Language",
  "settings.languageHint": "Only English is available for now; more languages can be added later. Saved with Settings.",
  "settings.pricingHint": "Optional. Leave empty or 0 for unpriced: usage then counts tokens only, and the spend cap cannot price this provider.",
  "settings.currentPassword": "Current password",
  "settings.newPassword": "New password",
  "settings.passwordChanged": "Password changed. Other sessions have been signed out.",
  "settings.changePasswordHint": "At least 10 characters. Changing it signs out every other session.",
  "settings.kbGlobal": "Include global documents",
  "settings.kbGlobalHint": "On: search covers global documents plus the current project's. Off: inside a project only that project's documents are searched.",
};

interface LocaleEntry {
  /** Display name shown in the language selector (in that language). */
  label: string;
  bundle: LocaleBundle;
}

/** Language registry: locale code → label + string bundle. Add a language
 *  by adding one entry here (missing keys fall back to English in t()). */
const LOCALES: Record<Locale, LocaleEntry> = {
  en: { label: "English", bundle: en },
};

/** Locales the UI can offer right now, in registry order. */
export function availableLocales(): Array<{ code: Locale; label: string }> {
  return Object.entries(LOCALES).map(([code, entry]) => ({ code, label: entry.label }));
}

/** Map a stored/requested locale to one that actually has a bundle:
 *  exact match, then the base language ("en-US" → "en"), else English. */
export function resolveLocale(locale?: string | null): Locale {
  if (!locale) return DEFAULT_LOCALE;
  if (LOCALES[locale]) return locale;
  const base = locale.split(/[-_]/)[0]!.toLowerCase();
  if (LOCALES[base]) return base;
  return DEFAULT_LOCALE;
}

/** Register (or extend) a locale bundle at runtime, e.g. from a lazily
 *  loaded language pack. */
export function registerLocale(locale: Locale, bundle: LocaleBundle, label?: string): void {
  const existing = LOCALES[locale];
  LOCALES[locale] = {
    label: label ?? existing?.label ?? locale,
    bundle: { ...existing?.bundle, ...bundle },
  };
}

let currentLocale: Locale = DEFAULT_LOCALE;

/** Set the active locale; unknown codes resolve to English. Returns the
 *  locale actually in effect. */
export function setLocale(locale?: string | null): Locale {
  currentLocale = resolveLocale(locale);
  return currentLocale;
}

export function getLocale(): Locale {
  return currentLocale;
}

export function t(key: string, vars?: Record<string, string | number>): string {
  const bundle = LOCALES[currentLocale]?.bundle;
  let s = bundle?.[key] ?? LOCALES[DEFAULT_LOCALE]!.bundle[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      s = s.replace(new RegExp(`\\{${k}\\}`, "g"), String(v));
    }
  }
  return s;
}
