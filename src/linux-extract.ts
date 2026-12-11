// Linux stand-ins for the macOS extractors: Vision OCR -> poppler + tesseract, textutil -> own readers.
import {execFile} from 'node:child_process';
import {inflateRawSync} from 'node:zlib';
import {findBin, track} from './engine';

const LIMIT = 2 * 1024 * 1024;

function run(command: string, args: string[], input: Buffer, timeout: number, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = track(execFile(command, args, {encoding: 'buffer', maxBuffer: 40 * 1024 * 1024, timeout: Math.max(1, timeout), killSignal: 'SIGKILL', signal},
      (error, stdout) => error ? reject(new Error((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'Document text extractor is unavailable' : 'Document extraction failed or timed out')) : resolve(stdout)));
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin?.end(input);
  });
}

export type OcrResult = {version: 1; text: string; pages: {page: number; method: 'ocr' | 'embedded+ocr'}[]};

/** Same evidence shape as the macOS content probe. Returns null when tesseract is not installed. */
export async function ocrDocument(bytes: Buffer, ext: string, maxPages: number, timeout: number, signal?: AbortSignal): Promise<OcrResult | null> {
  const tesseract = findBin('tesseract');
  if (tesseract === 'tesseract') return null;
  const deadline = performance.now() + timeout;
  const left = () => { const ms = Math.floor(deadline - performance.now()); if (ms <= 0) throw new Error('OCR timed out'); return ms; };
  const recognize = async (image: Buffer) => (await run(tesseract, ['stdin', 'stdout'], image, left(), signal)).toString('utf8').trim();
  const pages: OcrResult['pages'] = [], parts: string[] = [];
  if (ext === 'pdf') {
    const info = (await run(findBin('pdfinfo'), ['-'], bytes, left(), signal)).toString('utf8');
    const count = Number(/^Pages:[ \t]*(\d+)/m.exec(info)?.[1]);
    if (!Number.isSafeInteger(count) || count < 1 || count > maxPages) throw new Error('PDF page count is unknown or above the OCR limit');
    for (let page = 1; page <= count; page++) {
      const range = ['-f', String(page), '-l', String(page)];
      const embedded = (await run(findBin('pdftotext'), ['-q', '-enc', 'UTF-8', ...range, '-', '-'], bytes, left(), signal)).toString('utf8').trim();
      const seen = await recognize(await run(findBin('pdftoppm'), ['-png', '-r', '200', '-singlefile', ...range, '-'], bytes, left(), signal));
      parts.push(embedded, seen);
      pages.push({page, method: embedded ? 'embedded+ocr' : 'ocr'});
    }
  } else {
    parts.push(await recognize(bytes));
    pages.push({page: 1, method: 'ocr'});
  }
  const text = parts.filter(Boolean).join('\n');
  if (Buffer.byteLength(text) > LIMIT) throw new Error('Recognized text exceeded 2 MiB');
  return {version: 1, text, pages};
}

/** Reads one member of a ZIP container (docx, odt) without external tools. */
export function zipMember(zip: Buffer, name: string): Buffer | null {
  let end = zip.length - 22;
  while (end >= 0 && end > zip.length - 66000 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50) return null;
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0 && at + 46 <= zip.length; i--) {
    if (zip.readUInt32LE(at) !== 0x02014b50) return null;
    const method = zip.readUInt16LE(at + 10), size = zip.readUInt32LE(at + 20), nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    if (zip.toString('utf8', at + 46, at + 46 + nameLength) === name) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + size);
      return method === 0 ? data : method === 8 ? inflateRawSync(data, {maxOutputLength: 16 * 1024 * 1024}) : null;
    }
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return null;
}

const ENTITIES: Record<string, string> = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};
const xmlText = (xml: string) => xml
  .replace(/<\/(?:w|text):(?:p|h)>|<(?:w:br|text:line-break)\/?>/g, '\n').replace(/<(?:w:tab|text:tab)\/?>/g, '\t').replace(/<[^>]*>/g, '')
  .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e: string) => e[0] === '#' ? String.fromCodePoint(Number(e[1] === 'x' ? '0' + e.slice(1) : e.slice(1))) : ENTITIES[e] ?? all);

/** docx/odt/wordml are read directly; rtf needs unrtf and legacy doc needs antiword. Null: no extractor. */
export async function officeText(bytes: Buffer, ext: string, timeout: number, signal?: AbortSignal): Promise<string | null> {
  if (ext === 'docx' || ext === 'odt') {
    const xml = zipMember(bytes, ext === 'docx' ? 'word/document.xml' : 'content.xml');
    if (!xml) throw new Error('Document has no readable text part');
    return xmlText(xml.toString('utf8'));
  }
  if (ext === 'wordml') return xmlText(bytes.toString('utf8'));
  const name = ext === 'rtf' ? 'unrtf' : 'antiword';
  const tool = findBin(name);
  if (tool === name) return null;
  const out = await run(tool, ext === 'rtf' ? ['--text', '--nopict'] : ['-'], bytes, timeout, signal);
  const text = out.toString('utf8');
  // unrtf prefixes a banner terminated by a dashed line.
  return ext === 'rtf' ? text.replace(/^[\s\S]*?\n-{5,}\n/, '') : text;
}
