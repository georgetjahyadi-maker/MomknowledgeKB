export interface TextChunk {
  content: string;
  chunkIndex: number;
  wordCount: number;
  sectionHeading?: string;
}

// Token-to-word conversion: English averages ~1.3 tokens per word (WordPiece tokenizer).
// Target: 400 tokens ÷ 1.3 ≈ 307 words → rounded to 300 for clean boundary preference.
// Overlap: 80 tokens ÷ 1.3 ≈ 62 words → rounded to 60 for paragraph-boundary alignment.
const TARGET_WORDS = 300;  // ≈ 390 tokens
const OVERLAP_WORDS = 60;  // ≈ 78 tokens
const MIN_CHUNK_WORDS = 20;

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function isHeading(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^#{1,6}\s+\S/.test(trimmed)) return true;
  if (trimmed.length > 4 && trimmed.length < 100 &&
      trimmed === trimmed.toUpperCase() && /[A-Z]/.test(trimmed) &&
      !/[.!?]$/.test(trimmed)) return true;
  if (/^\d+(\.\d+)*\.?\s+[A-Z]/.test(trimmed)) return true;
  return false;
}

function extractHeadingText(line: string): string {
  return line.replace(/^#{1,6}\s+/, "").trim();
}

function splitIntoParagraphs(text: string): Array<{ text: string; isHeading: boolean; heading: string }> {
  const blocks = text.split(/\n\n+/);
  const result: Array<{ text: string; isHeading: boolean; heading: string }> = [];

  for (const block of blocks) {
    const lines = block.split("\n");
    let currentLines: string[] = [];

    for (const line of lines) {
      if (isHeading(line)) {
        if (currentLines.length > 0) {
          const joined = currentLines.join("\n").trim();
          if (joined) {
            result.push({ text: joined, isHeading: false, heading: "" });
          }
          currentLines = [];
        }
        result.push({ text: line.trim(), isHeading: true, heading: extractHeadingText(line) });
      } else {
        currentLines.push(line);
      }
    }

    if (currentLines.length > 0) {
      const joined = currentLines.join("\n").trim();
      if (joined) {
        result.push({ text: joined, isHeading: false, heading: "" });
      }
    }
  }

  return result;
}

export function chunkText(text: string): TextChunk[] {
  const paragraphs = splitIntoParagraphs(text);
  if (paragraphs.length === 0) return [];

  const chunks: TextChunk[] = [];
  let currentParagraphs: Array<{ text: string; isHeading: boolean; heading: string }> = [];
  let currentWordCount = 0;
  let currentHeading: string | undefined;
  let chunkIndex = 0;

  function flushChunk(): void {
    const content = currentParagraphs.map((p) => p.text).join("\n\n").trim();
    if (countWords(content) >= MIN_CHUNK_WORDS) {
      chunks.push({
        content,
        chunkIndex,
        wordCount: currentWordCount,
        sectionHeading: currentHeading,
      });
      chunkIndex++;
    }
  }

  function computeOverlap(): Array<{ text: string; isHeading: boolean; heading: string }> {
    const overlapParas: Array<{ text: string; isHeading: boolean; heading: string }> = [];
    let overlapWords = 0;
    for (let i = currentParagraphs.length - 1; i >= 0; i--) {
      const pWords = countWords(currentParagraphs[i].text);
      if (overlapWords + pWords > OVERLAP_WORDS) break;
      overlapParas.unshift(currentParagraphs[i]);
      overlapWords += pWords;
    }
    return overlapParas;
  }

  for (const para of paragraphs) {
    if (para.isHeading) {
      currentHeading = para.heading;
      const paraWords = countWords(para.text);

      if (currentWordCount >= MIN_CHUNK_WORDS && currentWordCount + paraWords > TARGET_WORDS) {
        flushChunk();
        const overlap = computeOverlap();
        currentParagraphs = [...overlap, para];
        currentWordCount = overlap.reduce((s, p) => s + countWords(p.text), 0) + paraWords;
      } else {
        currentParagraphs.push(para);
        currentWordCount += paraWords;
      }
      continue;
    }

    const paraWords = countWords(para.text);

    if (paraWords > TARGET_WORDS) {
      if (currentWordCount >= MIN_CHUNK_WORDS) {
        flushChunk();
        currentParagraphs = [];
        currentWordCount = 0;
      }
      const words = para.text.split(/\s+/).filter(Boolean);
      let pos = 0;
      while (pos < words.length) {
        const slice = words.slice(pos, pos + TARGET_WORDS).join(" ");
        if (countWords(slice) >= MIN_CHUNK_WORDS) {
          chunks.push({ content: slice, chunkIndex, wordCount: countWords(slice), sectionHeading: currentHeading });
          chunkIndex++;
        }
        pos += TARGET_WORDS - OVERLAP_WORDS;
      }
      continue;
    }

    if (currentWordCount + paraWords > TARGET_WORDS && currentWordCount >= MIN_CHUNK_WORDS) {
      flushChunk();
      const overlap = computeOverlap();
      currentParagraphs = [...overlap, para];
      currentWordCount = overlap.reduce((s, p) => s + countWords(p.text), 0) + paraWords;
    } else {
      currentParagraphs.push(para);
      currentWordCount += paraWords;
    }
  }

  if (currentWordCount >= MIN_CHUNK_WORDS) {
    flushChunk();
  }

  return chunks;
}
