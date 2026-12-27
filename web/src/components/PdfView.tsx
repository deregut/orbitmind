import { useEffect, useRef, useState } from "react";

/** Renders every page of a PDF to canvases with pdf.js (works on any browser,
 *  including mobile ones without a built-in PDF viewer). */
export function PdfView({ url }: { url: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState("Loading…");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const pdf = await pdfjs.getDocument({ data: new Uint8Array(await res.arrayBuffer()) }).promise;
        const root = box.current;
        if (!root || cancelled) return;
        root.innerHTML = "";
        const width = root.clientWidth || 800;
        const ratio = window.devicePixelRatio || 1;
        for (let n = 1; n <= pdf.numPages && !cancelled; n++) {
          const page = await pdf.getPage(n);
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: (width / base.width) * ratio });
          const canvas = document.createElement("canvas");
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          canvas.style.width = "100%";
          canvas.className = "block mb-3 rounded bg-white shadow";
          canvas.setAttribute("data-page", String(n));
          root.appendChild(canvas);
          await page.render({ canvasContext: canvas.getContext("2d")!, viewport }).promise;
        }
        if (!cancelled) setStatus("");
      } catch (e) {
        if (!cancelled) setStatus(`Could not open this PDF: ${(e as Error).message}`);
      }
    })();
    return () => { cancelled = true; };
  }, [url]);

  return (
    <div>
      {status && <p className="text-sm text-slate-400 mb-2">{status}</p>}
      <div ref={box} />
    </div>
  );
}
