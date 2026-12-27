/**
 * App version (root package.json, injected at build) and an update check
 * against the latest GitHub Release of the repo named in package.json's
 * "repository" field. The check is cached for 6 hours.
 */
declare const __APP_VERSION__: string | undefined;
declare const __APP_REPO__: string | undefined;

export const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";
export const APP_REPO = typeof __APP_REPO__ === "string" ? __APP_REPO__ : "";

const TTL = 6 * 60 * 60 * 1000;
let cache: { at: number; latest: string | null; url: string | null; error?: string } | null = null;

function parse(v: string): number[] {
  return v.replace(/^v/i, "").split(/[.-]/).slice(0, 3).map((n) => parseInt(n, 10) || 0);
}
export function isNewer(a: string, b: string): boolean {
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

export async function versionInfo(force = false) {
  if (APP_REPO && (force || !cache || Date.now() - cache.at > TTL)) {
    try {
      const res = await fetch(`https://api.github.com/repos/${APP_REPO}/releases/latest`, {
        headers: { accept: "application/vnd.github+json", "user-agent": "OrbitMind" },
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 404) cache = { at: Date.now(), latest: null, url: null, error: "No release published yet" };
      else if (!res.ok) throw new Error(`GitHub ${res.status}`);
      else {
        const j = (await res.json()) as { tag_name?: string; html_url?: string };
        cache = { at: Date.now(), latest: (j.tag_name ?? "").replace(/^v/i, "") || null, url: j.html_url ?? null };
      }
    } catch (e) {
      cache = { at: Date.now(), latest: null, url: null, error: (e as Error).message };
    }
  }
  const latest = cache?.latest ?? null;
  return {
    version: APP_VERSION,
    repo: APP_REPO || null,
    latest,
    releaseUrl: cache?.url ?? null,
    upToDate: latest ? !isNewer(latest, APP_VERSION) : null,
    error: APP_REPO ? cache?.error ?? null : "No repository configured",
  };
}
