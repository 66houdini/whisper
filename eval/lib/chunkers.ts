import type { RetrievalChunk, Word } from "../../src/core/chunking";

function toChunk(index: number, words: readonly Word[], tokensPerWord: number): RetrievalChunk {
  return {
    index,
    text: words.map((w) => w.word).join(" "),
    startSec: words[0]!.start,
    endSec: words[words.length - 1]!.end,
    tokenCount: Math.ceil(words.length * tokensPerWord),
  };
}

function greedy(words: readonly Word[], fits: (current: readonly Word[], next: Word) => boolean, tokensPerWord: number): RetrievalChunk[] {
  const chunks: RetrievalChunk[] = [];
  let current: Word[] = [];
  for (const w of words) {
    if (current.length > 0 && !fits(current, w)) {
      chunks.push(toChunk(chunks.length, current, tokensPerWord));
      current = [];
    }
    current.push(w);
  }
  if (current.length > 0) chunks.push(toChunk(chunks.length, current, tokensPerWord));
  return chunks;
}

/** Ablation variant "tokens": fixed windows of at most maxTokens estimated tokens, ignoring sentences. */
export function chunkFixedTokens(words: readonly Word[], maxTokens = 300, tokensPerWord = 1.4): RetrievalChunk[] {
  return greedy(words, (cur) => Math.ceil((cur.length + 1) * tokensPerWord) <= maxTokens, tokensPerWord);
}

/** Ablation variant "time": consecutive windows spanning at most windowSec from first word start to last word end. */
export function chunkTimeWindows(words: readonly Word[], windowSec = 60, tokensPerWord = 1.4): RetrievalChunk[] {
  return greedy(words, (cur, next) => next.end - cur[0]!.start <= windowSec, tokensPerWord);
}
