import type { ChatMessage } from "./types.js";

export interface TextContextBudget {
  contextWindow?: number;
  /** Fraction reserved for model output, tool schemas, and provider framing. */
  inputFraction?: number;
  /** Approximate tokens per character for a conservative cross-provider estimate. */
  charactersPerToken?: number;
}

export interface CompactedTextContext {
  messages: ChatMessage[];
  estimatedInputTokens: number;
  omittedCharacters: number;
  contextWindow: number;
}

const OMITTED_TEXT_NOTE = "[Earlier text was shortened to fit this model's context window. Full text remains in local task history.]";
const DEFAULT_CONTEXT_WINDOW = 16_000;

/** Applies a conservative approximate text budget while preserving message/tool-call structure. */
export function compactTextContext(messages: ChatMessage[], budget: TextContextBudget = {}): CompactedTextContext {
  const contextWindow = budget.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const inputFraction = budget.inputFraction ?? 0.68;
  const charactersPerToken = budget.charactersPerToken ?? 4;
  if (!Number.isFinite(contextWindow) || contextWindow < 1) throw new Error("contextWindow must be a positive number");
  if (!Number.isFinite(inputFraction) || inputFraction <= 0 || inputFraction > 1) throw new Error("inputFraction must be between 0 and 1");
  if (!Number.isFinite(charactersPerToken) || charactersPerToken <= 0) throw new Error("charactersPerToken must be positive");

  const maxCharacters = Math.max(1, Math.floor(contextWindow * inputFraction * charactersPerToken));
  let omittedCharacters = 0;
  let insertedOmissionNote = false;
  const compacted = messages.map(message => ({ ...message }));
  let remainingCharacters = Math.max(0, maxCharacters - compacted.filter(message => message.role === "system").reduce((sum, message) => sum + message.content.length, 0));

  // Keep recent conversation intact first. Older content is shortened before newer content.
  for (let index = compacted.length - 1; index >= 0; index--) {
    const message = compacted[index]!;
    if (message.role === "system") continue;
    const content = message.content;
    if (content.length <= remainingCharacters) {
      remainingCharacters -= content.length;
      continue;
    }
    const note = insertedOmissionNote ? "" : OMITTED_TEXT_NOTE;
    const prefixLength = note.length + (note ? 1 : 0);
    const retainedCharacters = Math.max(0, remainingCharacters - prefixLength);
    const omitted = content.length - retainedCharacters;
    omittedCharacters += omitted;
    message.content = `${note}${retainedCharacters > 0 ? `\n${content.slice(-retainedCharacters)}` : ""}`;
    if (note) insertedOmissionNote = true;
    remainingCharacters = Math.max(0, remainingCharacters - message.content.length);
  }

  const estimatedInputTokens = Math.ceil(compacted.reduce((sum, message) => sum + message.content.length, 0) / charactersPerToken);
  return { messages: compacted, estimatedInputTokens, omittedCharacters, contextWindow };
}
