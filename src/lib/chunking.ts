export type TextChunk = { ordinal: number; text: string; start: number; end: number };

export const CHUNK_SIZE = 1200;
export const CHUNK_OVERLAP = 200;

/** Splits text into overlapping chunks, preferring paragraph, sentence, then word boundaries. */
export function chunkText(text: string, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP): TextChunk[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  if (normalized.length <= size) return [{ ordinal: 0, text: normalized, start: 0, end: normalized.length }];
  const chunks: TextChunk[] = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(normalized.length, start + size);
    if (end < normalized.length) {
      const window = normalized.slice(start, end);
      const minimum = Math.floor(size * 0.5);
      const boundary = [window.lastIndexOf("\n\n"), window.lastIndexOf(". "), window.lastIndexOf("\n"), window.lastIndexOf(" ")].find((index) => index >= minimum);
      if (boundary !== undefined) end = start + boundary + 1;
    }
    const piece = normalized.slice(start, end).trim();
    if (piece) chunks.push({ ordinal: chunks.length, text: piece, start, end });
    if (end >= normalized.length) break;
    start = Math.max(end - overlap, start + 1);
    while (start < end && /\S/.test(normalized[start - 1] ?? " ")) start++;
  }
  return chunks;
}
