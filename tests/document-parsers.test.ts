import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { isSupportedFile, parseFileBuffer } from "../src/lib/document-parsers.ts";

async function docx(paragraphs: Array<{ text: string; heading?: boolean }>) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  const body = paragraphs.map((p) => `<w:p>${p.heading ? `<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>` : ""}<w:r><w:t>${p.text}</w:t></w:r></w:p>`).join("");
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

function minimalPdf(text: string) {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => { offsets.push(pdf.length); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, "latin1");
}

test("supported extensions include office, pdf, html and email formats", () => {
  for (const name of ["a.pdf", "b.DOCX", "c.xlsx", "d.pptx", "e.html", "f.eml", "g.csv"]) assert.ok(isSupportedFile(name), name);
  assert.ok(!isSupportedFile("h.exe"));
});

test("CSV with a BOM parses into structured rows with clean headers", async () => {
  const records = await parseFileBuffer("orders.csv", Buffer.from("\uFEFFid,customer\n1,Acme\n2,Beta\n"));
  assert.equal(records.length, 2);
  assert.ok(records[0].fields.includes("id"), "BOM must not leak into the first header");
  assert.match(records[1].content, /Beta/);
});

test("HTML is reduced to readable text without scripts or tags", async () => {
  const [record] = await parseFileBuffer("page.html", Buffer.from("<html><script>alert(1)</script><body><h1>Refund policy</h1><p>Refunds within 30&nbsp;days.</p></body></html>"));
  assert.match(record.content, /Refund policy/);
  assert.match(record.content, /30 days/);
  assert.doesNotMatch(record.content, /alert|<p>/);
});

test("DOCX is split into sections by heading", async () => {
  const records = await parseFileBuffer("handbook.docx", await docx([{ text: "Leave", heading: true }, { text: "Staff get 25 days of annual leave." }, { text: "Expenses", heading: true }, { text: "Submit receipts within 14 days." }]));
  assert.equal(records.length, 2);
  assert.equal(records[0].title, "handbook.docx — Leave");
  assert.match(records[1].content, /receipts within 14 days/);
  assert.equal(records[1].sourceLocator, "handbook.docx#section=2");
});

test("XLSX rows become structured records per sheet", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Invoices");
  sheet.addRow(["invoice_id", "amount"]);
  sheet.addRow(["INV-1", 120]);
  sheet.addRow(["INV-2", 80]);
  const records = await parseFileBuffer("finance.xlsx", Buffer.from(await workbook.xlsx.writeBuffer()));
  assert.equal(records.length, 2);
  assert.equal(records[0].sourceLocator, "finance.xlsx#Invoices!2");
  assert.match(records[1].content, /INV-2/);
});

test("PPTX slides are extracted in slide order", async () => {
  const zip = new JSZip();
  zip.file("ppt/slides/slide10.xml", "<p:sld><a:t>Tenth slide</a:t></p:sld>");
  zip.file("ppt/slides/slide2.xml", "<p:sld><a:t>Roadmap &amp; risks</a:t></p:sld>");
  const records = await parseFileBuffer("deck.pptx", await zip.generateAsync({ type: "nodebuffer" }));
  assert.deepEqual(records.map((record) => record.sourceLocator), ["deck.pptx#slide=2", "deck.pptx#slide=10"]);
  assert.equal(records[0].content, "Roadmap & risks");
});

test("PDF text is extracted per page", async () => {
  const records = await parseFileBuffer("memo.pdf", minimalPdf("Budget approved for Q3"));
  assert.equal(records.length, 1);
  assert.equal(records[0].sourceLocator, "memo.pdf#page=1");
  assert.match(records[0].content, /Budget approved for Q3/);
});

test("EML keeps headers, body and message id", async () => {
  const eml = "From: Ana <ana@example.com>\r\nTo: ops@example.com\r\nSubject: Outage report\r\nMessage-ID: <m1@example.com>\r\nDate: Tue, 1 Dec 2026 10:00:00 +0000\r\n\r\nThe payment gateway was down for 12 minutes.\r\n";
  const [record] = await parseFileBuffer("outage.eml", Buffer.from(eml));
  assert.equal(record.title, "Outage report");
  assert.match(record.content, /Subject: Outage report/);
  assert.match(record.content, /down for 12 minutes/);
  assert.equal(record.entityKeys.message_id, "<m1@example.com>");
});

test("malformed files raise a non-retryable connector error", async () => {
  await assert.rejects(parseFileBuffer("bad.json", Buffer.from("{nope")), (error: unknown) => error instanceof Error && /Could not read bad.json/.test(error.message) && (error as { retryable?: boolean }).retryable === false);
});

test("images are read with OCR only when enabled", async () => {
  const { setOcrEngine } = await import("../src/lib/document-parsers.ts");
  setOcrEngine(async () => "Invoice 42 total 300  \n");
  try {
    delete process.env.VYNMESH_OCR;
    assert.equal(isSupportedFile("scan.png"), false);
    await assert.rejects(parseFileBuffer("scan.png", Buffer.from([1])), /VYNMESH_OCR=1/);
    process.env.VYNMESH_OCR = "1";
    assert.equal(isSupportedFile("scan.PNG"), true);
    const [record] = await parseFileBuffer("scan.png", Buffer.from([1]));
    assert.equal(record.content, "Invoice 42 total 300");
    assert.equal(record.title, "scan.png (OCR)");
  } finally { delete process.env.VYNMESH_OCR; setOcrEngine(undefined); }
});
