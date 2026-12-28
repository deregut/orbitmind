import { useEffect, useState, type ReactNode } from "react";
import { api } from "../lib/client";
import { parsePrice } from "../lib/pricing";
import { t, applyLocale, availableLocales, resolveLocale } from "../lib/i18n";
import { Button } from "../components/ui/button";
import { Card, CardHeader } from "../components/ui/card";
import { Input, Textarea } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { PermissionSelect } from "../components/PermissionSelect";
import { GenerationFields } from "../components/GenerationFields";
import { AGENT_DEFAULTS, guessContextWindow, type AgentLimits } from "@orbitmind/shared";

interface ProviderConfig {
  id: string;
  label: string;
  baseUrl?: string;
  models?: string[];
  defaultModel?: string;
  keyRef?: string;
  hasKey?: boolean;
  /** New key typed in the form; sent once, never returned. */
  apiKey?: string;
  /** USD per 1M tokens; absent (or both 0) = unpriced. */
  pricing?: { input: number; output: number };
  /** Default context window for this provider's models (tokens). */
  contextWindow?: number;
  /** Context window per model id (tokens); wins over contextWindow. */
  modelContext?: Record<string, number>;
  enabled: boolean;
  [k: string]: unknown;
}

const slug = (name: string, taken: string[]) => {
  const base = name.toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "") || "provider";
  let id = base, n = 2;
  while (taken.includes(id)) id = `${base}-${n++}`;
  return id;
};
const modelsOf = (p: ProviderConfig) => p.models?.length ? p.models : p.defaultModel ? [p.defaultModel] : [];
interface CustomHttp { method?: "GET" | "POST"; url: string; headers?: Record<string, string>; body?: string; resultPath: string; fields?: Record<string, string> }
interface ServiceCfg { provider: string; baseUrl?: string; model?: string; keyRef?: string; apiKey?: string; hasKey?: boolean; engineId?: string; dimensions?: number; size?: string; custom?: CustomHttp }
interface Settings {
  models: ProviderConfig[];
  defaultModel: string;
  permissionMode?: string;
  kb?: { enabled: boolean; global: boolean; topK: number; chunkSize?: number; chunkOverlap?: number };
  memory?: { enabled: boolean; topK: number; autoExtract: boolean; autoSummarize: boolean; extractScope?: "auto" | "global" | "project" };
  spendCap?: { daily: number; monthly: number; warningPct?: number };
  agent?: AgentLimits;
  files?: { trashDays?: number };
  locale?: string;
  search?: ServiceCfg;
  embedding?: ServiceCfg;
  rerank?: ServiceCfg;
  image?: ServiceCfg;
}

const SEARCH = ["duckduckgo", "searxng", "tavily", "serper", "google", "exa", "jina", "custom"];
const EMBED = ["auto", "hash", "openai", "gemini", "cohere", "voyage", "jina", "custom"];
/** What the server uses when Base URL is left empty (shown as the placeholder). */
const DEFAULT_BASE: Record<string, Record<string, string>> = {
  search: { searxng: "https://searx.example.com", tavily: "https://api.tavily.com", serper: "https://google.serper.dev", google: "https://www.googleapis.com", exa: "https://api.exa.ai", jina: "https://s.jina.ai" },
  embedding: { openai: "https://api.openai.com/v1", gemini: "https://generativelanguage.googleapis.com/v1beta", cohere: "https://api.cohere.com", voyage: "https://api.voyageai.com", jina: "https://api.jina.ai" },
  rerank: { jina: "https://api.jina.ai", cohere: "https://api.cohere.com", voyage: "https://api.voyageai.com", "cross-encoder": "http://localhost:8080" },
  image: { openai: "https://api.openai.com/v1" },
};
const RERANK = ["none", "jina", "cohere", "voyage", "cross-encoder", "custom"];
const IMAGE = ["none", "openai", "custom"];

const PLACEHOLDERS: Record<string, string> = {
  search: "{{query}} {{count}} {{key}}",
  embedding: "{{texts}} {{model}} {{key}} {{purpose}} {{dimensions}}",
  rerank: "{{query}} {{documents}} {{model}} {{key}} {{top_k}}",
  image: "{{prompt}} {{size}} {{model}} {{key}}",
};
const FIELD_HINT: Record<string, string> = {
  search: '{"title":"title","url":"url","snippet":"snippet"}',
  rerank: '{"index":"index","score":"score"}',
};

export function SettingsPage() {
  const [s, setS] = useState<Settings | null>(null);
  const [status, setStatus] = useState("");
  const [tests, setTests] = useState<Record<string, string>>({});

  useEffect(() => {
    api.get<Settings>("/api/settings").then((v) => setS({
      ...v,
      models: v?.models ?? [],
      kb: v?.kb ?? { enabled: true, global: true, topK: 6 },
      memory: v?.memory ?? { enabled: true, topK: 6, autoExtract: false, autoSummarize: true },
      spendCap: v?.spendCap ?? { daily: 0, monthly: 0, warningPct: 80 },
      search: v?.search ?? { provider: "duckduckgo" },
      embedding: v?.embedding ?? { provider: "auto" },
      rerank: v?.rerank ?? { provider: "none" },
      image: v?.image ?? { provider: "none" },
    })).catch((e) => setStatus((e as Error).message));
  }, []);

  const [ver, setVer] = useState<{ version: string; latest: string | null; releaseUrl: string | null; upToDate: boolean | null; error: string | null } | null>(null);
  const checkVersion = (refresh = false) =>
    api.get<NonNullable<typeof ver>>(`/api/version${refresh ? "?refresh=1" : ""}`).then(setVer).catch(() => {});
  useEffect(() => { checkVersion(); }, []);

  if (!s) return <div className="p-6 text-slate-500">{status || t("common.loading")}</div>;

  const up = (patch: Partial<Settings>) => setS({ ...s, ...patch });
  const setModel = (i: number, patch: Partial<ProviderConfig>) => up({
    models: s.models.map((p, j) => {
      if (j !== i) return p;
      const next = { ...p, ...patch };
      // New providers get an id from their name; saved ones keep theirs so model references stay valid.
      if (!p.hasKey && patch.label !== undefined && (!p.id || p.id === slug(p.label, []))) {
        next.id = slug(patch.label, s.models.filter((_, k) => k !== i).map((x) => x.id));
      }
      return next;
    }),
  });

  const clean = (c?: ServiceCfg) => c && Object.fromEntries(Object.entries(c).filter(([, v]) => v !== "" && v !== undefined && !(typeof v === "number" && Number.isNaN(v))));
  const save = async () => {
    setStatus("");
    try {
      await api.put("/api/settings", {
        models: s.models.map((p) => ({
          ...p,
          baseUrl: p.baseUrl || undefined,
          keyRef: p.keyRef || undefined,
          apiKey: p.apiKey || undefined,
          // Both rates 0/empty means unpriced: store no pricing at all.
          pricing: p.pricing && (parsePrice(p.pricing.input) > 0 || parsePrice(p.pricing.output) > 0)
            ? { input: parsePrice(p.pricing.input), output: parsePrice(p.pricing.output) }
            : undefined,
          models: modelsOf(p),
        })),
        defaultModel: s.defaultModel,
        permissionMode: s.permissionMode ?? "ask",
        kb: s.kb,
        memory: s.memory,
        spendCap: s.spendCap,
        agent: s.agent ?? {},
        files: s.files,
        // Preserve the stored locale verbatim: the selector displays the
        // resolved fallback for an unknown/unshipped code, but saving
        // must not rewrite it to that fallback (the stored value is the
        // only record of the owner's choice until its bundle ships).
        // Only an explicit selector change replaces it.
        locale: s.locale,
        search: clean(s.search),
        embedding: clean(s.embedding),
        rerank: clean(s.rerank),
        image: clean(s.image),
      });
      const fresh = await api.get<Settings>("/api/settings");
      setS((cur) => (cur ? { ...cur, models: fresh.models, search: fresh.search, embedding: fresh.embedding, rerank: fresh.rerank, image: fresh.image } : cur));
      setStatus(t("settings.saved"));
    } catch (e) {
      setStatus((e as Error).message);
    }
  };

  const test = async (kind: "search" | "embedding" | "rerank") => {
    setTests((x) => ({ ...x, [kind]: t("common.loading") }));
    await save();
    const r = await api.post<Record<string, unknown>>("/api/providers/test", { kind }).catch((e) => ({ ok: false, error: (e as Error).message }));
    setTests((x) => ({ ...x, [kind]: r.ok ? `✓ ${JSON.stringify(r).slice(0, 300)}` : `✕ ${String(r.error)}` }));
  };

  const reembed = async () => {
    if (!window.confirm(t("settings.reembedConfirm"))) return;
    setTests((x) => ({ ...x, reembed: t("common.loading") }));
    await save();
    const r = await api.post<{ chunks: number; memories: number }>("/api/kb/reembed").catch((e) => ({ error: (e as Error).message }));
    setTests((x) => ({ ...x, reembed: "error" in r ? `✕ ${r.error}` : `✓ ${r.chunks} / ${r.memories}` }));
  };

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div className="sticky top-0 z-20 -mx-6 -mt-6 px-6 pt-6 pb-3 bg-ink-950/95 backdrop-blur border-b border-ink-800 flex items-center justify-between">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold">{t("settings.title")}</h1>
          {ver && (
            <div className="text-xs text-slate-400 flex flex-wrap items-center gap-x-2">
              <span>OrbitMind v{ver.version}</span>
              {ver.upToDate === true && <span className="text-green-400">· {t("settings.upToDate")}</span>}
              {ver.upToDate === false && ver.latest && (
                <a className="text-amber-300 underline" href={ver.releaseUrl ?? "#"} target="_blank" rel="noreferrer">· {t("settings.updateAvailable", { v: ver.latest })}</a>
              )}
              {ver.upToDate === null && <span>· {t("settings.updateUnknown")}{ver.error ? ` (${ver.error})` : ""}</span>}
              <button className="underline hover:text-slate-200" onClick={() => checkVersion(true)}>{t("settings.checkUpdates")}</button>
            </div>
          )}
        </div>
        <div className="flex items-center gap-3">
          {status && <span className="text-sm text-slate-400">{status}</span>}
          <Button variant="accent" onClick={save}>{t("common.save")}</Button>
        </div>
      </div>

      <Card>
        <CardHeader>{t("settings.general")}</CardHeader>
        <div className="grid md:grid-cols-2 gap-3">
          <Field label={t("settings.permissions")}>
            <PermissionSelect inherit={false} value={s.permissionMode ?? "ask"}
              onChange={(v) => { if (v !== "root" || window.confirm(t("perm.rootConfirm"))) up({ permissionMode: v }); }} />
          </Field>
          <Field label={t("settings.language")}>
            <Select className="w-full" value={resolveLocale(s.locale)}
              onChange={(e) => { up({ locale: e.target.value }); applyLocale(e.target.value); }}>
              {availableLocales().map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
            </Select>
          </Field>
        </div>
        <p className="mt-2 text-xs text-slate-500">{t("settings.languageHint")}</p>
      </Card>

      <Card>
        <CardHeader>{t("settings.agentLimits")}</CardHeader>
        <div className="grid md:grid-cols-3 gap-3">
          {([
            ["maxSteps", 1, 1000], ["taskMaxSteps", 1, 1000], ["subagentMaxSteps", 1, 200],
            ["maxOutputTokens", 256, 200000], ["contextChars", 0, 8000000], ["historyMessages", 10, 2000],
            ["llmRetries", 0, 10],
          ] as const).map(([k, min, max]) => (
            <Field key={k} label={t(`settings.${k}`)}>
              <Input type="number" min={min} max={max} placeholder={k === "contextChars" ? t("settings.contextCharsAuto") : String(AGENT_DEFAULTS[k])}
                value={s.agent?.[k] ?? ""}
                onChange={(e) => {
                  const n = e.target.value === "" ? undefined : Math.max(min, Math.min(max, Math.floor(Number(e.target.value))));
                  up({ agent: { ...(s.agent ?? {}), [k]: Number.isFinite(n) ? n : undefined } });
                }} />
            </Field>
          ))}
          <Field label={t("settings.compactAt")}>
            <Input type="number" min={50} max={98} placeholder={String(Math.round(AGENT_DEFAULTS.compactAt * 100))}
              value={s.agent?.compactAt !== undefined ? Math.round(s.agent.compactAt * 100) : ""}
              onChange={(e) => {
                const n = e.target.value === "" ? undefined : Math.max(50, Math.min(98, Number(e.target.value))) / 100;
                up({ agent: { ...(s.agent ?? {}), compactAt: Number.isFinite(n) ? n : undefined } });
              }} />
          </Field>
          <label className="flex items-center gap-2 text-sm md:col-span-3">
            <input type="checkbox" checked={s.agent?.continueOnDisconnect ?? AGENT_DEFAULTS.continueOnDisconnect}
              onChange={(e) => up({ agent: { ...(s.agent ?? {}), continueOnDisconnect: e.target.checked } })} />
            {t("settings.continueOnDisconnect")}
          </label>
        </div>
        <p className="mt-2 text-xs text-slate-500">{t("settings.agentLimitsHint")}</p>
        <div className="mt-4 space-y-2">
          <div className="text-sm text-slate-300">{t("settings.rules")}</div>
          <Textarea rows={4} placeholder={t("settings.rulesPh")} value={s.agent?.rules ?? ""}
            onChange={(e) => up({ agent: { ...(s.agent ?? {}), rules: e.target.value } })} />
        </div>
        <div className="mt-4 space-y-2">
          <div className="text-sm text-slate-300">{t("gen.title")}</div>
          <GenerationFields value={s.agent?.generation} inheritHint={t("gen.providerDefault")}
            onChange={(generation) => up({ agent: { ...(s.agent ?? {}), generation } })} />
        </div>
      </Card>

      <Card>
        <CardHeader>{t("settings.models")}</CardHeader>
        <div className="space-y-3">
          {s.models.map((p, i) => (
            <div key={i} className="border border-ink-700 rounded-lg p-3 space-y-2">
              <div className="grid md:grid-cols-2 gap-2">
                <Field label={t("settings.providerName")}>
                  <Input placeholder="OpenAI" value={p.label} onChange={(e) => setModel(i, { label: e.target.value })} />
                </Field>
                <Field label="Base URL">
                  <Input placeholder="https://api.openai.com/v1" value={p.baseUrl ?? ""} onChange={(e) => setModel(i, { baseUrl: e.target.value })} />
                </Field>
                <Field label="API key">
                  <Input type="password" autoComplete="off" placeholder={p.hasKey ? t("settings.keySaved") : "sk-..."} value={p.apiKey ?? ""} onChange={(e) => setModel(i, { apiKey: e.target.value })} />
                </Field>

              </div>
              <ModelPicker provider={p} enabled={modelsOf(p)} onChange={(models) => setModel(i, { models, defaultModel: undefined })}
                onContexts={(found) => setModel(i, { modelContext: { ...found, ...(p.modelContext ?? {}) } })} />
              <ModelContextFields provider={p} models={modelsOf(p)} onChange={(modelContext) => setModel(i, { modelContext })} />
              <div className="grid md:grid-cols-3 gap-2">
                <Field label={t("settings.contextWindow")}>
                  <Input type="number" min={1024} placeholder={t("settings.contextWindowPh")} value={(p.contextWindow as number | undefined) ?? ""}
                    onChange={(e) => setModel(i, { contextWindow: e.target.value === "" ? undefined : Math.max(1024, Math.floor(Number(e.target.value)) || 1024) })} />
                </Field>
                <Field label={t("settings.priceIn")}>
                  <Input type="number" min={0} step="any" placeholder="0" value={p.pricing?.input ?? ""}
                    onChange={(e) => setModel(i, { pricing: { input: parsePrice(e.target.value), output: p.pricing?.output ?? 0 } })} />
                </Field>
                <Field label={t("settings.priceOut")}>
                  <Input type="number" min={0} step="any" placeholder="0" value={p.pricing?.output ?? ""}
                    onChange={(e) => setModel(i, { pricing: { input: p.pricing?.input ?? 0, output: parsePrice(e.target.value) } })} />
                </Field>
              </div>
              <p className="text-xs text-slate-500">{t("settings.pricingHint")}</p>
              <div className="flex items-center gap-3">
                <label className="flex items-center gap-1 text-xs text-slate-400">
                  <input type="checkbox" checked={p.enabled} onChange={(e) => setModel(i, { enabled: e.target.checked })} /> {t("settings.enabled")}
                </label>
                <div className="flex-1" />
                <Button variant="danger" size="sm" onClick={() => up({ models: s.models.filter((_, j) => j !== i) })}>{t("common.delete")}</Button>
              </div>
            </div>
          ))}
          <Button variant="outline" size="sm" onClick={() => up({ models: [...s.models, { id: "", label: "", enabled: true, models: [] }] })}>
            + {t("settings.addProvider")}
          </Button>
          <Field label={t("settings.defaultModel")}>
            <Select className="w-full" value={s.defaultModel} onChange={(e) => up({ defaultModel: e.target.value })}>
              <option value="">—</option>
              {s.models.flatMap((p) => modelsOf(p).map((m) => <option key={`${p.id}:${m}`} value={`${p.id}:${m}`}>{p.label || p.id} · {m}</option>))}
            </Select>
          </Field>
        </div>
      </Card>

      <ServiceCard kind="search" title={t("settings.search")} options={SEARCH} value={s.search!} onChange={(v) => up({ search: v })}
        onTest={() => test("search")} testResult={tests.search}
        extra={(v, set) => v.provider === "google" && <Input placeholder={t("settings.engineId")} value={v.engineId ?? ""} onChange={(e) => set({ engineId: e.target.value })} />}
        needs={{ baseUrl: v => ["searxng", "tavily", "serper", "google", "exa", "jina"].includes(v), key: v => v !== "duckduckgo" }} />

      <ServiceCard kind="embedding" title={t("settings.embedding")} options={EMBED} value={s.embedding!} onChange={(v) => up({ embedding: v })}
        onTest={() => test("embedding")} testResult={tests.embedding}
        hint={t("settings.embeddingHint")}
        extra={(v, set) => !["auto"].includes(v.provider) && (
          <Input type="number" min={0} placeholder={t("settings.dimensions")} value={v.dimensions ?? ""} onChange={(e) => set({ dimensions: e.target.value ? Number(e.target.value) : undefined })} />
        )}
        needs={{ baseUrl: v => !["auto", "hash", "custom"].includes(v), key: v => !["auto", "hash"].includes(v), model: v => !["auto", "hash"].includes(v) }}
        footer={<div className="flex items-center gap-2"><Button size="sm" variant="outline" onClick={reembed}>{t("settings.reembed")}</Button><span className="text-xs text-slate-400 break-all">{tests.reembed}</span></div>} />

      <ServiceCard kind="rerank" title={t("settings.rerank")} options={RERANK} value={s.rerank!} onChange={(v) => up({ rerank: v })}
        onTest={() => test("rerank")} testResult={tests.rerank}
        needs={{ baseUrl: v => v !== "none" && v !== "custom", key: v => v !== "none", model: v => ["jina", "cohere", "voyage"].includes(v) }} />

      <ServiceCard kind="image" title={t("settings.image")} options={IMAGE} value={s.image!} onChange={(v) => up({ image: v })}
        extra={(v, set) => v.provider !== "none" && <Input placeholder={t("settings.imageSize")} value={v.size ?? ""} onChange={(e) => set({ size: e.target.value })} />}
        needs={{ baseUrl: v => v === "openai", key: v => v !== "none", model: v => v !== "none" }} />

      <Card>
        <CardHeader>{t("settings.kb")}</CardHeader>
        <div className="grid md:grid-cols-4 gap-3 items-end">
          <Check label={t("settings.enabled")} checked={s.kb!.enabled} onChange={(v) => up({ kb: { ...s.kb!, enabled: v } })} />
          <Check label={t("settings.kbGlobal")} checked={s.kb!.global} onChange={(v) => up({ kb: { ...s.kb!, global: v } })} />
          <Field label="Top K"><Input type="number" min={1} max={50} value={s.kb!.topK} onChange={(e) => up({ kb: { ...s.kb!, topK: Number(e.target.value) || 6 } })} /></Field>
          <Field label={t("settings.chunkSize")}><Input type="number" min={100} max={8000} value={s.kb!.chunkSize ?? 800} onChange={(e) => up({ kb: { ...s.kb!, chunkSize: Number(e.target.value) || 800 } })} /></Field>
          <Field label={t("settings.chunkOverlap")}><Input type="number" min={0} max={2000} value={s.kb!.chunkOverlap ?? 120} onChange={(e) => up({ kb: { ...s.kb!, chunkOverlap: Number(e.target.value) || 0 } })} /></Field>
        </div>
        <p className="mt-2 text-xs text-slate-500">{t("settings.kbGlobalHint")}</p>
      </Card>

      <Card>
        <CardHeader>{t("settings.memory")}</CardHeader>
        <div className="grid md:grid-cols-4 gap-3 items-end">
          <Check label={t("settings.enabled")} checked={s.memory!.enabled} onChange={(v) => up({ memory: { ...s.memory!, enabled: v } })} />
          <Field label="Top K"><Input type="number" min={1} max={50} value={s.memory!.topK} onChange={(e) => up({ memory: { ...s.memory!, topK: Number(e.target.value) || 6 } })} /></Field>
          <Check label={t("settings.autoExtract")} checked={s.memory!.autoExtract} onChange={(v) => up({ memory: { ...s.memory!, autoExtract: v } })} />
          <Check label={t("settings.autoSummarize")} checked={s.memory!.autoSummarize} onChange={(v) => up({ memory: { ...s.memory!, autoSummarize: v } })} />
          <Field label={t("settings.extractScope")}>
            <Select className="w-full" value={s.memory!.extractScope ?? "auto"} onChange={(e) => up({ memory: { ...s.memory!, extractScope: e.target.value as "auto" | "global" | "project" } })}>
              {(["auto", "global", "project"] as const).map((x) => <option key={x} value={x}>{t(`settings.extractScope.${x}`)}</option>)}
            </Select>
          </Field>
        </div>
      </Card>

      <Card>
        <CardHeader>{t("settings.files")}</CardHeader>
        <div className="grid md:grid-cols-3 gap-3">
          <Field label={t("settings.trashDays")}>
            <Input type="number" min={0} max={365} value={s.files?.trashDays ?? 7}
              onChange={(e) => up({ files: { trashDays: Math.max(0, Math.min(365, Number(e.target.value) || 0)) } })} />
          </Field>
        </div>
      </Card>

      <Card>
        <CardHeader>{t("usage.spendCap")}</CardHeader>
        <div className="grid md:grid-cols-3 gap-3">
          <Field label={t("usage.daily")}><Input type="number" min={0} step="0.01" value={s.spendCap!.daily} onChange={(e) => up({ spendCap: { ...s.spendCap!, daily: Number(e.target.value) || 0 } })} /></Field>
          <Field label={t("usage.monthly")}><Input type="number" min={0} step="0.01" value={s.spendCap!.monthly} onChange={(e) => up({ spendCap: { ...s.spendCap!, monthly: Number(e.target.value) || 0 } })} /></Field>
          <Field label={t("settings.warningPct")}><Input type="number" min={1} max={100} value={s.spendCap!.warningPct ?? 80} onChange={(e) => up({ spendCap: { ...s.spendCap!, warningPct: Number(e.target.value) || 80 } })} /></Field>
        </div>
        <p className="mt-2 text-xs text-slate-500">{t("settings.spendCapHint")}</p>
      </Card>

      <ChangePasswordCard />
    </div>
  );
}

/** Owner password change (POST /api/auth/password). Independent of the
 *  Settings Save button; the server re-issues this session's cookie and
 *  invalidates every other session. */
function ChangePasswordCard() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  const submit = async () => {
    setError(""); setDone(false);
    if (!current) return setError(t("auth.require"));
    if (next.length < 10) return setError(t("auth.passwordTooShort"));
    if (next !== confirm) return setError(t("auth.passwordsMismatch"));
    setBusy(true);
    try {
      await api.post("/api/auth/password", { current, next });
      setCurrent(""); setNext(""); setConfirm("");
      setDone(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>{t("settings.changePassword")}</CardHeader>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <div className="grid md:grid-cols-3 gap-3">
          <Field label={t("settings.currentPassword")}>
            <Input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          </Field>
          <Field label={t("settings.newPassword")}>
            <Input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
          </Field>
          <Field label={t("auth.confirmPassword")}>
            <Input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          </Field>
        </div>
        <p className="text-xs text-slate-500">{t("settings.changePasswordHint")}</p>
        {error && <p className="text-sm text-red-400">{error}</p>}
        {done && <p className="text-sm text-green-400">{t("settings.passwordChanged")}</p>}
        <Button variant="accent" type="submit" loading={busy} disabled={!current || !next || !confirm}>
          {t("settings.changePassword")}
        </Button>
      </form>
    </Card>
  );
}

/** Fetches the provider's model list and lets the owner tick which ones to enable. */
function ModelPicker({ provider, enabled, onChange, onContexts }: { provider: ProviderConfig; enabled: string[]; onChange: (models: string[]) => void; onContexts: (found: Record<string, number>) => void }) {
  const [available, setAvailable] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [manual, setManual] = useState("");

  const fetchModels = async () => {
    setBusy(true); setError("");
    type R = { ok: boolean; models?: string[]; contexts?: Record<string, number>; error?: string };
    const r = await api.post<R>("/api/providers/models", {
      id: provider.id || undefined, baseUrl: provider.baseUrl || undefined, apiKey: provider.apiKey || undefined,
    }).catch((e) => ({ ok: false, error: (e as Error).message } as R));
    setBusy(false);
    if (r.ok) {
      setAvailable(r.models ?? []);
      // Remember every reported window; saving keeps only the enabled models'.
      if (r.contexts && Object.keys(r.contexts).length) {
        onContexts(r.contexts);
      }
    } else setError(r.error ?? "Failed");
  };

  const all = [...new Set([...enabled, ...available])];
  const shown = all.filter((m) => m.toLowerCase().includes(filter.toLowerCase()));
  const toggle = (m: string, on: boolean) => onChange(on ? [...enabled, m] : enabled.filter((x) => x !== m));

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <span className="text-xs text-slate-400">{t("settings.providerModels")} ({enabled.length})</span>
        <Button size="sm" variant="outline" onClick={fetchModels} disabled={busy}>{busy ? t("common.loading") : t("settings.fetchModels")}</Button>
        {all.length > 8 && <Input className="h-8 max-w-[200px]" placeholder={t("common.search")} value={filter} onChange={(e) => setFilter(e.target.value)} />}
      </div>
      {error && <p className="text-xs text-red-400 break-all">{error}</p>}
      {all.length > 0 && (
        <div className="max-h-56 overflow-y-auto grid sm:grid-cols-2 gap-x-4 gap-y-1 border border-ink-700 rounded-lg p-2">
          {shown.map((m) => (
            <label key={m} className="flex items-center gap-2 text-sm min-w-0">
              <input type="checkbox" checked={enabled.includes(m)} onChange={(e) => toggle(m, e.target.checked)} />
              <span className="truncate font-mono text-xs">{m}</span>
            </label>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <Input className="h-8" placeholder={t("settings.addModelManually")} value={manual} onChange={(e) => setManual(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && manual.trim()) { toggle(manual.trim(), true); setManual(""); } }} />
      </div>
    </div>
  );
}

/** One context-window field per enabled model. Empty means "use the
 *  provider default, else the guess from the model name". */
function ModelContextFields({ provider, models, onChange }: { provider: ProviderConfig; models: string[]; onChange: (v: Record<string, number> | undefined) => void }) {
  if (!models.length) return null;
  const own = provider.modelContext ?? {};
  const set = (m: string, raw: string) => {
    const next = { ...own };
    const n = Math.floor(Number(raw));
    if (raw === "" || !Number.isFinite(n) || n <= 0) delete next[m]; else next[m] = Math.max(1024, n);
    onChange(Object.keys(next).length ? next : undefined);
  };
  return (
    <div className="space-y-1">
      <div className="text-xs text-slate-400">{t("settings.modelContext")}</div>
      <div className="max-h-56 overflow-y-auto grid sm:grid-cols-2 gap-x-4 gap-y-1 border border-ink-700 rounded-lg p-2">
        {models.map((m) => {
          const fallback = (provider.contextWindow as number | undefined) || guessContextWindow(m);
          return (
            <label key={m} className="flex items-center gap-2 min-w-0">
              <span className="truncate font-mono text-xs flex-1" title={m}>{m}</span>
              <Input className="h-7 w-32 text-xs" type="number" min={1024} placeholder={fallback.toLocaleString()}
                value={own[m] ?? ""} onChange={(e) => set(m, e.target.value)} />
            </label>
          );
        })}
      </div>
      <p className="text-xs text-slate-500">{t("settings.modelContextHint")}</p>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block"><div className="text-xs text-slate-400 mb-1">{label}</div>{children}</label>;
}
function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return <label className="flex items-center gap-2 text-sm h-9"><input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />{label}</label>;
}

function ServiceCard({ kind, title, options, value, onChange, onTest, testResult, extra, needs, hint, footer }: {
  kind: string;
  title: string;
  options: string[];
  value: ServiceCfg;
  onChange: (v: ServiceCfg) => void;
  onTest?: () => void;
  testResult?: string;
  extra?: (v: ServiceCfg, set: (p: Partial<ServiceCfg>) => void) => ReactNode;
  needs: { baseUrl?: (p: string) => boolean; key?: (p: string) => boolean; model?: (p: string) => boolean };
  hint?: string;
  footer?: ReactNode;
}) {
  const set = (p: Partial<ServiceCfg>) => onChange({ ...value, ...p });
  const custom = value.provider === "custom";
  const c: CustomHttp = value.custom ?? { method: "POST", url: "", resultPath: "" };
  const setC = (p: Partial<CustomHttp>) => set({ custom: { ...c, ...p } });
  const [headersText, setHeadersText] = useState(JSON.stringify(c.headers ?? {}, null, 0));
  const [fieldsText, setFieldsText] = useState(c.fields ? JSON.stringify(c.fields) : "");
  const [jsonErr, setJsonErr] = useState("");
  const parse = (txt: string, apply: (v: Record<string, string> | undefined) => void) => {
    if (!txt.trim()) { apply(undefined); setJsonErr(""); return; }
    try { apply(JSON.parse(txt)); setJsonErr(""); } catch { setJsonErr(t("settings.invalidJson")); }
  };

  return (
    <Card>
      <CardHeader>{title}</CardHeader>
      <div className="space-y-2">
        <div className="grid md:grid-cols-2 gap-2">
          <Field label={t("settings.serviceProvider")}>
            <Select className="w-full" value={value.provider} onChange={(e) => set({ provider: e.target.value })}>
              {options.map((o) => <option key={o} value={o}>{t(`provider.${o}`) === `provider.${o}` ? o : t(`provider.${o}`)}</option>)}
            </Select>
          </Field>
          {!custom && needs.baseUrl?.(value.provider) && (
            <Field label={t("settings.baseUrlOptional")}>
              <Input placeholder={DEFAULT_BASE[kind]?.[value.provider] ?? "https://"} value={value.baseUrl ?? ""} onChange={(e) => set({ baseUrl: e.target.value })} />
            </Field>
          )}
          {!custom && needs.model?.(value.provider) && (
            <Field label={t("settings.modelPh")}><Input value={value.model ?? ""} onChange={(e) => set({ model: e.target.value })} /></Field>
          )}
          {needs.key?.(value.provider) && (
            <Field label={t("settings.keyRefPh")}>
              <Input type="password" autoComplete="off" placeholder={value.hasKey ? t("settings.keySaved") : ""} value={value.apiKey ?? ""} onChange={(e) => set({ apiKey: e.target.value })} />
            </Field>
          )}
          {extra?.(value, set)}
          {custom && <Input placeholder={t("settings.modelPh")} value={value.model ?? ""} onChange={(e) => set({ model: e.target.value })} />}
        </div>
        {custom && (
          <div className="border border-ink-700 rounded-lg p-3 space-y-2">
            <div className="text-xs text-slate-400">{t("settings.customHint")} <code className="text-accent-300">{PLACEHOLDERS[kind]}</code></div>
            <div className="flex gap-2">
              <Select value={c.method ?? "POST"} onChange={(e) => setC({ method: e.target.value as "GET" | "POST" })}><option>POST</option><option>GET</option></Select>
              <Input placeholder="https://api.example.com/v1/endpoint?q={{query}}" value={c.url} onChange={(e) => setC({ url: e.target.value })} />
            </div>
            <Field label={t("settings.customHeadersLabel")}><Input placeholder={t("settings.customHeaders")} value={headersText} onChange={(e) => { setHeadersText(e.target.value); parse(e.target.value, (v) => setC({ headers: v })); }} /></Field>
            {(c.method ?? "POST") === "POST" && (
              <Textarea rows={3} placeholder={t("settings.customBody")} value={c.body ?? ""} onChange={(e) => setC({ body: e.target.value })} className="font-mono text-xs" />
            )}
            <div className="grid grid-cols-2 gap-2">
              <Input placeholder={t("settings.customResultPath")} value={c.resultPath} onChange={(e) => setC({ resultPath: e.target.value })} />
              {FIELD_HINT[kind] && <Input placeholder={FIELD_HINT[kind]} value={fieldsText} onChange={(e) => { setFieldsText(e.target.value); parse(e.target.value, (v) => setC({ fields: v })); }} />}
            </div>
            {jsonErr && <div className="text-xs text-red-400">{jsonErr}</div>}
          </div>
        )}
        {hint && <p className="text-xs text-slate-500">{hint}</p>}
        {(onTest || footer) && (
          <div className="flex flex-wrap items-center gap-3 pt-1">
            {onTest && <Button size="sm" variant="outline" onClick={onTest}>{t("settings.test")}</Button>}
            {testResult && <span className="text-xs text-slate-400 break-all">{testResult}</span>}
            {footer}
          </div>
        )}
      </div>
    </Card>
  );
}
