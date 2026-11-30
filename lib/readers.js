// Free, in-browser readers. Nothing is uploaded to any server: the PDF and
// text-recognition libraries load from a public CDN and run on your own device.
import { pdfItemsToLines } from './billParser';
import { enlargeForReading } from './imageTools';

const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js';
const PDFJS_WORKER = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
const TESSERACT = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';

const loaded = {};
export function loadScript(src) {
  if (loaded[src]) return loaded[src];
  loaded[src] = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { delete loaded[src]; reject(new Error('Could not load the reader. Check your internet connection and try again.')); };
    document.head.appendChild(s);
  });
  return loaded[src];
}

export async function readPdfText(file) {
  await loadScript(PDFJS);
  const lib = window.pdfjsLib;
  lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await lib.getDocument({ data }).promise;
  let text = '';
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    text += pdfItemsToLines(content.items) + '\n';
  }
  return text;
}

export async function readImageText(file, onProgress) {
  await loadScript(TESSERACT);
  const big = await enlargeForReading(file);
  const result = await window.Tesseract.recognize(big, 'eng', {
    logger: (m) => {
      if (onProgress && m.status === 'recognizing text') onProgress(Math.round((m.progress || 0) * 100));
    },
  });
  return result.data.text;
}
