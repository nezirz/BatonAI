export interface VoiceDraft {
  phase: "command" | "confirm" | "revise";
  text: string;
  heard: string;
}

export const emptyVoiceDraft = (): VoiceDraft => ({ phase: "command", text: "", heard: "" });

function controlPhrase(text: string): string {
  return text.toLowerCase().replace(/[.!?,;:]+$/g, "").replace(/\s+/g, " ").trim();
}

export function receiveVoiceTranscript(draft: VoiceDraft, transcript: string): { draft: VoiceDraft; command?: string } {
  const text = transcript.trim();
  const phrase = controlPhrase(text);
  if (!phrase) return { draft };
  if (phrase === "cancel" || phrase === "repeat") return { draft: emptyVoiceDraft() };
  if (phrase === "yes" || phrase === "continue") {
    return draft.phase === "confirm" && draft.text.trim()
      ? { draft: emptyVoiceDraft(), command: draft.text.trim() }
      : { draft };
  }
  if (phrase === "no") return draft.text ? { draft: { ...draft, phase: "revise" } } : { draft };
  const replacement = text.replace(/^(?:no[,.:]?\s+)?i meant\s*[:,]?\s*/i, "").trim();
  return { draft: { phase: "confirm", text: replacement || text, heard: text } };
}

export function voiceDraftPrompt(draft: VoiceDraft): string {
  if (draft.phase === "revise") return 'What should I change? Say the full command again, or say "repeat".';
  if (draft.phase === "confirm") return 'Run this command? Say "yes" or "continue". Say "no" to correct, "repeat" to start over, or "cancel" to discard.';
  return "Say a command. Nothing runs until you confirm it.";
}
