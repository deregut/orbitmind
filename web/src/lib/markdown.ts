/* Lazy-loaded Markdown rendering: Markdown → sanitized HTML with syntax
 * highlighting, KaTeX math, and Mermaid diagrams. The heavy engine is a
 * separate chunk loaded on first use.
 */

export interface MarkdownOptions {
  highlight?: boolean;
  math?: boolean;
  mermaid?: boolean;
}

type Engine = typeof import("./markdown-engine");
let engine: Promise<Engine> | null = null;
const load = () => (engine ??= import("./markdown-engine"));

export async function renderMarkdown(md: string, opts?: MarkdownOptions): Promise<string> {
  return (await load()).renderMarkdown(md ?? "", opts);
}

export async function renderMermaidIn(root: HTMLElement): Promise<void> {
  return (await load()).renderMermaidIn(root);
}
