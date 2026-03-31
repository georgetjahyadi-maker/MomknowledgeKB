export interface TextChunk {
  content: string;
  chunkIndex: number;
  sectionHeading?: string;
}

const CHUNK_SIZE_WORDS = 400;
const OVERLAP_WORDS = 80;

function splitIntoWords(text: string): string[] {
  return text.split(/\s+/).filter((w) => w.length > 0);
}

function detectSectionHeading(words: string[], index: number): string | undefined {
  const context = words.slice(Math.max(0, index - 5), index + 20).join(" ");
  const headingMatch = context.match(/^([A-Z][^.!?\n]{10,80})\s/);
  return headingMatch ? headingMatch[1].trim() : undefined;
}

export function chunkText(text: string): TextChunk[] {
  const words = splitIntoWords(text);
  if (words.length === 0) return [];

  const chunks: TextChunk[] = [];
  let position = 0;
  let chunkIndex = 0;
  let currentHeading: string | undefined;

  while (position < words.length) {
    const end = Math.min(position + CHUNK_SIZE_WORDS, words.length);
    const chunkWords = words.slice(position, end);

    const newHeading = detectSectionHeading(words, position);
    if (newHeading) currentHeading = newHeading;

    const content = chunkWords.join(" ").trim();
    if (content.length > 50) {
      chunks.push({
        content,
        chunkIndex,
        sectionHeading: currentHeading,
      });
      chunkIndex++;
    }

    if (end >= words.length) break;
    position += CHUNK_SIZE_WORDS - OVERLAP_WORDS;
  }

  return chunks;
}
