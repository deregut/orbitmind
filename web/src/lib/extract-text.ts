/* Browser-side text extraction for the knowledge base: plain text formats,
 * HTML, PDF (pdf.js) and DOCX (mammoth). Heavy parsers load on demand. */

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|ya?ml|log|ini|toml|rst|tex|js|ts|tsx|jsx|py|go|rs|java|c|cpp|h|cs|rb|php|sh|sql|css)$/i;

export const ACCEPT = ".txt,.md,.markdown,.csv,.tsv,.json,.jsonl,.xml,.yaml,.yml,.log,.html,.htm,.pdf,.docx,.ini,.toml,.rst,.tex,.js,.ts,.py,.go,.rs,.java,.c,.cpp,.sql,.css,.sh";

export async function extractText(file: File, onProgress?: (msg: string) => void): Promise<string> {
  const name = file.name.toLowerCase();
  if (name.endsWith(".pdf") || file.type === "application/pdf") return extractPdf(file, onProgress);
  if (name.endsWith(".docx") || file.type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    const mammoth = await import("mammoth");
    const { value } = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
    return value;
  }
  if (/\.html?$/.test(name) || file.type === "text/html") {
    const doc = new DOMParser().parseFromString(await file.text(), "text/html");
    doc.querySelectorAll("script,style,noscript").forEach((n) => n.remove());
    return doc.body.textContent ?? "";
  }
  if (TEXT_EXT.test(name) || file.type.startsWith("text/") || file.type === "application/json") return file.text();
  throw new Error(`Unsupported file type: ${file.name}`);
}

async function extractPdf(file: File, onProgress?: (msg: string) => void): Promise<string> {
  const pdfjs = await import("pdfjs-dist");
  const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const pages: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    onProgress?.(`PDF ${i}/${pdf.numPages}`);
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    let line = "";
    const lines: string[] = [];
    for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
      line += item.str ?? "";
      if (item.hasEOL) { lines.push(line); line = ""; }
    }
    if (line) lines.push(line);
    pages.push(lines.join("\n"));
  }
  const text = pages.join("\n\n").trim();
  if (!text) throw new Error("This PDF has no text layer (scanned image). OCR is not supported.");
  return text;
}
