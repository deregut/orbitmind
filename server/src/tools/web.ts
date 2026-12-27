import { safeFetch } from "../ssrf";

const UA = "OrbitMind/0.1 (+self-hosted agent)";

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}
const strip = (s: string) => decodeEntities(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

/** DuckDuckGo HTML results, parsed per result block so titles and snippets
 *  can't drift out of alignment when a result has no snippet. */
export async function webSearchDuckDuckGo(query: string, maxResults = 5): Promise<Array<{ title: string; url: string; snippet: string }>> {
  {
    const url = new URL("https://html.duckduckgo.com/html/");
    url.searchParams.set("q", query);
    const res = await safeFetch(url.href, { headers: { "user-agent": UA }, maxBytes: 2_000_000 });
    if (res.status >= 400) throw new Error(`search ${res.status}`);
    // DuckDuckGo answers bot checks with 202 + an "anomaly" page; datacenter
    // IPs hit this often. Say so instead of pretending there were no results.
    if (res.status === 202 || /anomaly-modal|anomaly\.js|challenge-form/.test(res.text)) {
      throw new Error("DuckDuckGo blocked this server with a bot check. Pick a search provider in Settings → Web search (SearXNG, Tavily, Serper…).");
    }
    const blocks = res.text.split(/<div[^>]+class="[^"]*\bresult\b[^"]*"/).slice(1);
    const results: Array<{ title: string; url: string; snippet: string }> = [];
    for (const block of blocks) {
      if (results.length >= maxResults) break;
      const link = block.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
      if (!link) continue;
      let href = decodeEntities(link[1]!);
      if (href.startsWith("//")) href = "https:" + href;
      const uddg = href.match(/[?&]uddg=([^&]+)/);
      if (uddg) href = decodeURIComponent(uddg[1]!);
      if (!/^https?:\/\//.test(href)) continue; // ads / internal links
      const snippet = block.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/);
      results.push({ title: strip(link[2]!), url: href, snippet: snippet ? strip(snippet[1]!) : "" });
    }
    return results;
  }
}

/** Configured web search (DuckDuckGo unless Settings → Search says otherwise). */
export async function webSearch(query: string, maxResults = 5): Promise<string> {
  try {
    const { loadSettings } = await import("../llm/config");
    const { searchWeb, formatResults } = await import("../providers/search");
    const settings = await loadSettings().catch(() => null);
    return formatResults(await searchWeb(settings?.search, query, maxResults));
  } catch (e) {
    return `Search failed: ${(e as Error).message}`;
  }
}

export async function webFetch(url: string, maxChars = 8000): Promise<string> {
  const res = await safeFetch(url, { headers: { "user-agent": UA }, maxBytes: 3_000_000 });
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
  const text = res.text;
  const title = strip(text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  const body = decodeEntities(
    text
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
  const limit = Math.max(500, Math.min(maxChars, 50_000));
  const clipped = body.length > limit ? body.slice(0, limit) + "…" : body;
  // Final URL after redirects, so the model cites the page it actually read.
  return `# ${title}\nSource: ${res.url}\n\n${clipped}`;
}
