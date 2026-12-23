import type { ChatMessage } from "./types.js";

export interface ImageContextBudget {
  maxImageMessages?: number;
  maxEncodedCharacters?: number;
  maxDesktopScreenshots?: number;
}

export interface CompactedImageContext {
  messages: ChatMessage[];
  omittedImageMessages: number;
  omittedImages: number;
}

const OMITTED_IMAGE_NOTE = "[An earlier image was omitted from this model request to stay within the image context budget. The original remains in local task history.]";

/** Keeps the newest image-bearing messages that fit the bounded model request while retaining all text. */
export function compactImageContext(messages: ChatMessage[], budget: ImageContextBudget = {}): CompactedImageContext {
  const maxImageMessages = budget.maxImageMessages ?? 4;
  const maxEncodedCharacters = budget.maxEncodedCharacters ?? 5_800_000;
  const maxDesktopScreenshots = budget.maxDesktopScreenshots ?? 1;
  if (!Number.isInteger(maxDesktopScreenshots) || maxDesktopScreenshots < 0) throw new Error("maxDesktopScreenshots must be a non-negative integer");
  if (!Number.isInteger(maxImageMessages) || maxImageMessages < 0) throw new Error("maxImageMessages must be a non-negative integer");
  if (!Number.isInteger(maxEncodedCharacters) || maxEncodedCharacters < 0) throw new Error("maxEncodedCharacters must be a non-negative integer");

  const retained = new Set<number>();
  let retainedMessages = 0;
  let retainedCharacters = 0;
  let retainedDesktopScreenshots = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const images = messages[index]?.images;
    if (!images?.length || retainedMessages >= maxImageMessages) continue;
    const desktopScreenshot = messages[index]?.name === "desktop_screenshot";
    if (desktopScreenshot && retainedDesktopScreenshots >= maxDesktopScreenshots) continue;
    const imageCharacters = images.reduce((sum, image) => sum + image.data.length, 0);
    if (retainedCharacters + imageCharacters > maxEncodedCharacters) continue;
    retained.add(index);
    retainedMessages++;
    if (desktopScreenshot) retainedDesktopScreenshots++;
    retainedCharacters += imageCharacters;
  }

  let omittedImageMessages = 0;
  let omittedImages = 0;
  const compacted = messages.map((message, index) => {
    if (!message.images?.length || retained.has(index)) return message;
    omittedImageMessages++;
    omittedImages += message.images.length;
    return { ...message, content: message.content ? `${message.content}\n\n${OMITTED_IMAGE_NOTE}` : OMITTED_IMAGE_NOTE, images: undefined };
  });
  return { messages: compacted, omittedImageMessages, omittedImages };
}
