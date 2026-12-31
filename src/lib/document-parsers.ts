import { parse as parseCsv } from "csv-parse/sync";
import path from "node:path";
import type { IngestedRecord } from "./connectors.ts";
import { ConnectorError, stripBom } from "./connector-limits.ts";

export const SUPPORTED_FILE_EXTENSIONS = [".json", ".csv", ".txt", ".md", ".pdf", ".docx", ".xlsx", ".pptx", ".html", ".htm", ".eml"] as const;

/** Image types read with OCR when `VYNMESH_OCR=1`; otherwise they are skipped like any unsupported file. */
export const OCR_IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp"] as const;
export function ocrEnabled() { return process.env.VYNMESH_OCR === "1" || process.env.VYNMESH_OCR === "true"; }

export function isSupportedFile(name: string) {
  const extension = path.extname(name).toLowerCase();
  return (SUPPORTED_FILE_EXTENSIONS as readonly string[]).includes(extension) || (ocrEnabled() && (OCR_IMAGE_EXTENSIONS as readonly string[]).includes(extension));
}

/** Turns a file into records. Large documents are split into pages/sections/slides so citations can point at a location. */
export async function parseFileBuffer(name: string, buffer: Buffer): Promise<IngestedRecord[]> {
  const extension = path.extname(name).toLowerCase();
  const base = path.basename(name);
  try {
    if (extension === ".json") return recordsFromJson(JSON.parse(stripBom(buffer.toString("utf8"))));
    if (extension === ".csv") return recordsFromJson(parseCsv(stripBom(buffer.toString("utf8")), { columns: true, skip_empty_lines: true, relax_column_count: true }));
    if (extension === ".pdf") return await parsePdf(base, buffer);
    if (extension === ".docx") return await parseDocx(base, buffer);
    if (extension === ".xlsx") return await parseXlsx(base, buffer);
    if (extension === ".pptx") return await parsePptx(base, buffer);
    if (extension === ".html" || extension === ".htm") return textRecord(base, base, htmlToText(buffer.toString("utf8")));
    if (extension === ".eml") return await parseEmail(base, buffer);
    if ((OCR_IMAGE_EXTENSIONS as readonly string[]).includes(extension)) return await parseImage(base, buffer);
    return textRecord(base, base, stripBom(buffer.toString("utf8")));
  } catch (error) {
    if (error instanceof ConnectorError) throw error;
    throw new ConnectorError(`Could not read ${base}: ${error instanceof Error ? error.message : "unreadable file"}.`, false);
  }
}

async function parsePdf(name: string, buffer: Buffer) {
  const { getDocumentProxy, extractText } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const { text } = await extractText(pdf, { mergePages: false });
  const pages = (Array.isArray(text) ? text : [text]).map((page, index) => ({ page: index + 1, content: page.trim() })).filter((page) => page.content);
  if (pages.length === 0) throw new ConnectorError(`${name} has no extractable text (scanned PDFs need OCR, which is not enabled).`, false);
  return pages.map((page) => unstructured(`${name}#page=${page.page}`, `${name} — page ${page.page}`, page.content));
}

type OcrEngine = (image: Buffer) => Promise<string>;
let ocrEngine: OcrEngine | undefined;
/** Test hook: replaces the tesseract.js engine. */
export function setOcrEngine(engine: OcrEngine | undefined) { ocrEngine = engine; }

async function tesseractOcr(image: Buffer) {
  const { createWorker } = await import("tesseract.js");
  // Language data is fetched from the tesseract.js CDN unless VYNMESH_OCR_LANG_PATH points at a local mirror (air-gapped installs).
  const worker = await createWorker(process.env.VYNMESH_OCR_LANGS || "eng", 1, { ...(process.env.VYNMESH_OCR_LANG_PATH ? { langPath: process.env.VYNMESH_OCR_LANG_PATH } : {}), cachePath: path.join(process.cwd(), "data", "ocr-cache") });
  try { return (await worker.recognize(image)).data.text; } finally { await worker.terminate(); }
}

async function parseImage(name: string, buffer: Buffer) {
  if (!ocrEnabled()) throw new ConnectorError(`${name} is an image; set VYNMESH_OCR=1 to read images with OCR.`, false);
  const text = (await (ocrEngine ?? tesseractOcr)(buffer)).replace(/[ \t]+\n/g, "\n").trim();
  if (!text) throw new ConnectorError(`OCR found no text in ${name}.`, false);
  return textRecord(name, `${name} (OCR)`, text);
}

async function parseDocx(name: string, buffer: Buffer) {
  const mammoth = await import("mammoth");
  const { value: html } = await mammoth.convertToHtml({ buffer });
  const sections: Array<{ heading: string; parts: string[] }> = [{ heading: "", parts: [] }];
  for (const match of html.matchAll(/<(h[1-6]|p|li|td|th)[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const text = htmlToText(match[2]);
    if (!text) continue;
    if (/^h[1-6]$/i.test(match[1])) sections.push({ heading: text, parts: [] });
    else sections[sections.length - 1].parts.push(text);
  }
  const records = sections.filter((section) => section.parts.length > 0 || section.heading).map((section, index) => unstructured(`${name}#section=${index + 1}`, section.heading ? `${name} — ${section.heading}` : name, [section.heading, ...section.parts].filter(Boolean).join("\n")));
  return records.length > 0 ? records : textRecord(name, name, htmlToText(html));
}

async function parseXlsx(name: string, buffer: Buffer) {
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const records: IngestedRecord[] = [];
  workbook.eachSheet((sheet) => {
    let headers: string[] = [];
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const values = (row.values as unknown[]).slice(1).map(cellText);
      if (headers.length === 0) { headers = values.map((value, index) => value || `column_${index + 1}`); return; }
      const object = Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""]));
      records.push(recordFromObject(object, `${name}#${sheet.name}!${rowNumber}`, `${sheet.name} row ${rowNumber}`, "structured"));
    });
  });
  return records;
}

async function parsePptx(name: string, buffer: Buffer) {
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(buffer);
  const slides = Object.keys(zip.files).filter((file) => /^ppt\/slides\/slide\d+\.xml$/.test(file)).sort((a, b) => slideNumber(a) - slideNumber(b));
  const records: IngestedRecord[] = [];
  for (const file of slides) {
    const xml = await zip.files[file].async("string");
    const text = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((match) => decodeEntities(match[1])).join(" ").replace(/\s+/g, " ").trim();
    if (text) records.push(unstructured(`${name}#slide=${slideNumber(file)}`, `${name} — slide ${slideNumber(file)}`, text));
  }
  return records;
}

async function parseEmail(name: string, buffer: Buffer) {
  const { simpleParser } = await import("mailparser");
  const mail = await simpleParser(buffer);
  const to = Array.isArray(mail.to) ? mail.to.map((item) => item.text).join(", ") : mail.to?.text ?? "";
  const header = [`From: ${mail.from?.text ?? ""}`, `To: ${to}`, `Date: ${mail.date?.toISOString() ?? ""}`, `Subject: ${mail.subject ?? ""}`, mail.attachments.length > 0 ? `Attachments: ${mail.attachments.map((item) => item.filename ?? "unnamed").join(", ")}` : ""].filter(Boolean).join("\n");
  const body = mail.text?.trim() || (typeof mail.html === "string" ? htmlToText(mail.html) : "");
  const entityKeys: Record<string, string> = mail.messageId ? { message_id: mail.messageId } : {};
  return [{ ...unstructured(name, mail.subject || name, `${header}\n\n${body}`), fields: ["from", "to", "date", "subject"], entityKeys }];
}

export function htmlToText(html: string) {
  return decodeEntities(html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n").replace(/<[^>]+>/g, " ")).replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

export function recordsFromJson(value: unknown): IngestedRecord[] {
  const rows = Array.isArray(value) ? value : [value];
  return rows.map((row, index) => recordFromObject(typeof row === "object" && row !== null ? row as Record<string, unknown> : { value: row }, `record/${index + 1}`, `Record ${index + 1}`, "semi-structured"));
}

export function recordFromObject(row: Record<string, unknown>, sourceLocator: string, title: string, domain: IngestedRecord["domain"]): IngestedRecord {
  return { sourceLocator, title, content: Object.entries(row).map(([key, value]) => `${key}: ${typeof value === "object" && value !== null ? JSON.stringify(value) : value}`).join(". "), fields: Object.keys(row), domain, entityKeys: pickEntityKeys(row) };
}

export function pickEntityKeys(row: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(row).filter(([key, value]) => /(^id$|_id$|key$)/i.test(key) && ["string", "number"].includes(typeof value)).map(([key, value]) => [key, String(value)]));
}

function textRecord(locator: string, title: string, content: string) { return content.trim() ? [unstructured(locator, title, content)] : []; }
function unstructured(sourceLocator: string, title: string, content: string): IngestedRecord { return { sourceLocator, title, content, fields: [], domain: "unstructured", entityKeys: {} }; }
function slideNumber(file: string) { return Number(/slide(\d+)\.xml$/.exec(file)?.[1] ?? 0); }
function decodeEntities(text: string) { return text.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))).replace(/&amp;/g, "&"); }
function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    const cell = value as { text?: string; result?: unknown; richText?: Array<{ text: string }>; hyperlink?: string };
    if (cell.richText) return cell.richText.map((part) => part.text).join("");
    if (cell.result !== undefined) return cellText(cell.result);
    if (cell.text !== undefined) return String(cell.text);
    return JSON.stringify(value);
  }
  return String(value);
}
