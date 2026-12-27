/**
 * Markdown → sanitized HTML (lazy-loaded chunk).
 *
 *  - marked (GFM) for parsing
 *  - highlight.js for code blocks
 *  - KaTeX for $inline$ and $$block$$ math
 *  - mermaid code blocks become <div class="mermaid"> placeholders that are
 *    rendered after insertion by `renderMermaidIn` (securityLevel "strict")
 *  - DOMPurify sanitizes the final HTML: no scripts, no event handlers, and
 *    only http(s)/mailto/relative links. Model output is untrusted (it may
 *    echo prompt-injected web content), so this step is mandatory.
 */
import { Marked } from "marked";
import { markedHighlight } from "marked-highlight";
import markedKatex from "marked-katex-extension";
import hljs from "highlight.js/lib/common";
import DOMPurify from "dompurify";
import "katex/dist/katex.min.css";
import "highlight.js/styles/github-dark.css";

export interface MarkdownOptions {
  highlight?: boolean;
  math?: boolean;
  mermaid?: boolean;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function build(opts: MarkdownOptions): Marked {
  const m = new Marked({ gfm: true, breaks: false });
  if (opts.highlight !== false) {
    m.use(markedHighlight({
      emptyLangClass: "hljs",
      langPrefix: "hljs language-",
      highlight(code, lang) {
        if (lang === "mermaid") return escapeHtml(code);
        const language = hljs.getLanguage(lang) ? lang : "plaintext";
        return hljs.highlight(code, { language }).value;
      },
    }));
  }
  if (opts.math !== false) m.use(markedKatex({ throwOnError: false, nonStandard: true }));
  m.use({
    renderer: {
      code({ text, lang }) {
        const safeLang = (lang ?? "").match(/^[\w+-]{1,32}/)?.[0] ?? "";
        if (safeLang === "mermaid" && opts.mermaid !== false) {
          return `<div class="mermaid" data-src="${escapeHtml(encodeURIComponent(text))}"></div>`;
        }
        return false; // fall back to the default (highlighted) renderer
      },
    },
  });
  return m;
}

const cache = new Map<string, Marked>();
const SAFE_URL = /^(?:https?:|mailto:|#|\/(?!\/)|\.{0,2}\/)/i;

let hooksInstalled = false;
function installHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node instanceof Element) {
      for (const attr of ["href", "src", "xlink:href"]) {
        const v = node.getAttribute(attr);
        if (v !== null && !SAFE_URL.test(v.trim())) node.removeAttribute(attr);
      }
      if (node.tagName === "A") {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer nofollow");
      }
    }
  });
}

export async function renderMarkdown(md: string, opts: MarkdownOptions = {}): Promise<string> {
  installHooks();
  const key = JSON.stringify(opts);
  let m = cache.get(key);
  if (!m) { m = build(opts); cache.set(key, m); }
  const html = await m.parse(md ?? "");
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true, svg: true, mathMl: true },
    ADD_ATTR: ["data-src", "target"],
    FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "object", "embed"],
  });
}

let mermaidLoaded: Promise<typeof import("mermaid").default> | null = null;

/** Render mermaid placeholders inside `root` (call after inserting HTML). */
export async function renderMermaidIn(root: HTMLElement): Promise<void> {
  const nodes = [...root.querySelectorAll<HTMLElement>("div.mermaid[data-src]")];
  if (!nodes.length) return;
  mermaidLoaded ??= import("mermaid").then((mod) => {
    mod.default.initialize({ startOnLoad: false, securityLevel: "strict", theme: "dark" });
    return mod.default;
  });
  const mermaid = await mermaidLoaded;
  for (const [i, node] of nodes.entries()) {
    const src = decodeURIComponent(node.dataset.src ?? "");
    node.removeAttribute("data-src");
    try {
      const { svg } = await mermaid.render(`mmd-${Date.now()}-${i}`, src);
      node.innerHTML = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
    } catch {
      node.textContent = src;
      node.classList.add("mermaid-error");
    }
  }
}
