/**
 * Neuron pricing. Budget amounts everywhere in the project are integer milli-Neurons (mN),
 * so that ledger arithmetic is exact. A cost is rounded up once, here, where it is computed.
 */
export type MilliNeurons = number;

export type Rate =
  | { kind: "audio"; neuronsPerAudioMinute: number }
  | { kind: "tokens"; inputPerM: number; outputPerM: number };

export type Usage =
  | { kind: "audio"; seconds: number }
  | { kind: "tokens"; inputTokens: number; outputTokens: number };

export type PricingTable = Readonly<Record<string, Rate>>;

/** Rates from the Workers AI pricing page; test/core/pricing.test.ts pins them to config/limits.ts. */
export const DEFAULT_PRICING: PricingTable = {
  "@cf/openai/whisper": { kind: "audio", neuronsPerAudioMinute: 41.14 },
  "@cf/openai/whisper-large-v3-turbo": { kind: "audio", neuronsPerAudioMinute: 46.63 },
  "@cf/meta/llama-3.1-8b-instruct-fp8-fast": { kind: "tokens", inputPerM: 4119, outputPerM: 34_868 },
  "@cf/baai/bge-base-en-v1.5": { kind: "tokens", inputPerM: 6058, outputPerM: 0 },
  "@cf/baai/bge-reranker-base": { kind: "tokens", inputPerM: 283, outputPerM: 0 },
};

function assertAmount(name: string, v: number): void {
  if (!Number.isFinite(v) || v < 0) throw new RangeError(`${name} must be a finite, non-negative number, got ${v}`);
}

/**
 * Neurons to integer milli-Neurons, rounded up (the conservative direction), except that anything
 * within 1e-6 mN above an integer rounds down: that is float noise such as 233150.00000000003,
 * not real cost.
 */
export function toMilliNeurons(neurons: number): MilliNeurons {
  assertAmount("neurons", neurons);
  return Math.max(0, Math.ceil(neurons * 1000 - 1e-6));
}

export function costMn(table: PricingTable, model: string, usage: Usage): MilliNeurons {
  const rate = table[model];
  if (rate === undefined) throw new Error(`unknown model: ${model}`);
  if (rate.kind !== usage.kind) throw new Error("usage kind mismatch");
  if (rate.kind === "audio" && usage.kind === "audio") {
    assertAmount("seconds", usage.seconds);
    return toMilliNeurons((usage.seconds * rate.neuronsPerAudioMinute) / 60);
  }
  if (rate.kind === "tokens" && usage.kind === "tokens") {
    assertAmount("inputTokens", usage.inputTokens);
    assertAmount("outputTokens", usage.outputTokens);
    return toMilliNeurons((usage.inputTokens * rate.inputPerM + usage.outputTokens * rate.outputPerM) / 1_000_000);
  }
  throw new Error("usage kind mismatch");
}

const utf8 = new TextEncoder();
/**
 * Upper bound on tokens for a text: its UTF-8 length plus room for a chat template or [CLS]/[SEP].
 * Byte-level BPE (Llama 3) and WordPiece (BGE) never produce more tokens than bytes, so a
 * presumed-spent attempt never under-counts, for any language. Not tied to the mock's tokenizer.
 */
export const tokenBound = (text: string, overhead: number): number => utf8.encode(text).length + overhead;

/** What a job's cleanup and embedding cost is assumed to be before the transcript exists. */
export interface EstimateAssumptions {
  wordsPerMinute: number;
  tokensPerWord: number;
  /** System prompt and instructions sent with the cleanup call. */
  cleanPromptOverheadTokens: number;
  /** Cleanup output tokens per transcript token (cleaned text plus summary). */
  cleanOutputRatio: number;
  /** Multiplier on the whole estimate, so admission errs towards not starting. */
  safetyFactor: number;
}

/** Starting values, to be reconciled against real runs in M7. */
export const DEFAULT_ASSUMPTIONS: EstimateAssumptions = {
  wordsPerMinute: 170,
  tokensPerWord: 1.4,
  cleanPromptOverheadTokens: 300,
  cleanOutputRatio: 1.1,
  safetyFactor: 1.15,
};

export interface JobShape {
  /** Duration of each pre-split audio chunk, overlap included: that is what gets billed. */
  chunkSeconds: readonly number[];
  transcribeModel: string;
  llmModel: string;
  embedModel: string;
}

export interface JobEstimate {
  transcribeMn: MilliNeurons;
  cleanMn: MilliNeurons;
  embedMn: MilliNeurons;
  /** The three parts times the safety factor. This is what admission reserves. */
  totalMn: MilliNeurons;
}

export function estimateJobMn(
  table: PricingTable,
  shape: JobShape,
  a: EstimateAssumptions = DEFAULT_ASSUMPTIONS,
): JobEstimate {
  let transcribeMn = 0;
  let totalSeconds = 0;
  for (const seconds of shape.chunkSeconds) {
    transcribeMn += costMn(table, shape.transcribeModel, { kind: "audio", seconds });
    totalSeconds += seconds;
  }
  const transcriptTokens = (totalSeconds / 60) * a.wordsPerMinute * a.tokensPerWord;
  const cleanMn = costMn(table, shape.llmModel, {
    kind: "tokens",
    inputTokens: transcriptTokens + a.cleanPromptOverheadTokens,
    outputTokens: transcriptTokens * a.cleanOutputRatio,
  });
  const embedMn = costMn(table, shape.embedModel, { kind: "tokens", inputTokens: transcriptTokens, outputTokens: 0 });
  const totalMn = Math.ceil((transcribeMn + cleanMn + embedMn) * a.safetyFactor);
  return { transcribeMn, cleanMn, embedMn, totalMn };
}
