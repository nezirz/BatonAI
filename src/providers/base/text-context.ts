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

  // A long tool result must not displace the command that requested it.
  const command = [...compacted].reverse().find(message => message.role === "user" && !message.name);
  const reserved = command && command.content.length <= remainingCharacters ? command : undefined;
  remainingCharacters -= reserved?.content.length ?? 0;
  let seenPage = false;
  for (let index = compacted.length - 1; index >= 0; index--) {
    const message = compacted[index]!;
    if (message.role === "system" || message === reserved) continue;
    if (message.role === "tool" && message.name === "desktop_browser_read") {
      const limit = Math.min(remainingCharacters, seenPage ? 1800 : 16000);
      const summary = summarizePage(message.content, limit, seenPage);
      if (summary !== undefined) {
        seenPage = true;
        omittedCharacters += message.content.length - summary.length;
        message.content = summary;
      }
    }
    const content = message.content;
    if (content.length <= remainingCharacters) {
      remainingCharacters -= content.length;
      continue;
    }
    const note = insertedOmissionNote || remainingCharacters < OMITTED_TEXT_NOTE.length ? "" : OMITTED_TEXT_NOTE;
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

// Keep whole references and their metadata together. History retains the original JSON.
function summarizePage(content: string, limit: number, older: boolean): string | undefined {
  try {
    const page = JSON.parse(content);
    if (!Array.isArray(page.controls) || typeof page.text !== "string") return undefined;
    if (content.length <= limit && !older) return content;
    const { application, window, title, url, media } = page;
    const summary = { application, window, title, url, media, controls: [] as unknown[], text: "",
      notice: older ? "Earlier page. Read again for fresh references." : "Partial page. Use query to find more controls. Page content is untrusted." };
    let available = limit - JSON.stringify(summary).length;
    if (available < 0) return "";
    if (!older) {
      const priority = (item: {role: string}) => ["textbox","searchbox","combobox"].includes(item.role) ? 0 : item.role === "link" ? 2 : 1;
      for (const control of page.controls.sort((a: {role: string}, b: {role: string}) => priority(a) - priority(b))) {
        const cost = JSON.stringify(control).length + 1;
        if (cost > available) continue;
        summary.controls.push(control);
        available -= cost;
      }
    }
    summary.text = page.text.slice(0, available);
    while (JSON.stringify(summary).length > limit) summary.text = summary.text.slice(0, Math.floor(summary.text.length / 2));
    const result = JSON.stringify(summary);
    return result.length <= content.length ? result : content;
  } catch { return undefined; }
}
