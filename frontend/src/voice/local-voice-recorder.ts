const TARGET_RATE = 16_000;
const MAX_SECONDS = 60;

export interface LocalVoiceCapture {
  stop(): Promise<string>;
  cancel(): Promise<void>;
}

export async function startLocalVoiceCapture(onSpeechEnd?: () => void): Promise<LocalVoiceCapture> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("This app cannot access the microphone. Open BatonAI as a macOS app and allow Microphone access.");
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  const context = new AudioContext();
  const source = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(4096, 1, 1);
  const silentOutput = context.createGain();
  silentOutput.gain.value = 0;
  const chunks: Float32Array[] = [];
  let speechStarted = false;
  let silenceTriggered = false;
  let lastSpeechAt = 0;
  let sampleCount = 0;
  let lastSpeechSample = 0;
  const maxSamples = context.sampleRate * MAX_SECONDS;

  processor.onaudioprocess = event => {
    if (silenceTriggered) return;
    const samples = new Float32Array(event.inputBuffer.getChannelData(0));
    let squareSum = 0;
    for (const sample of samples) squareSum += sample * sample;
    const rms = Math.sqrt(squareSum / samples.length);
    const now = performance.now();
    if (rms > 0.015) { speechStarted = true; lastSpeechAt = now; }
    const remaining = maxSamples - sampleCount;
    const chunk = samples.length > remaining ? samples.slice(0, remaining) : samples;
    chunks.push(chunk);
    sampleCount += chunk.length;
    if (!speechStarted) {
      while (chunks.length > 1 && sampleCount - chunks[0].length >= context.sampleRate * 0.25) sampleCount -= chunks.shift()!.length;
    } else if (rms > 0.015) lastSpeechSample = sampleCount;
    if (speechStarted && (now - lastSpeechAt >= 800 || sampleCount >= maxSamples)) {
      silenceTriggered = true;
      window.setTimeout(() => onSpeechEnd?.(), 0);
    }
  };
  source.connect(processor);
  processor.connect(silentOutput);
  silentOutput.connect(context.destination);
  await context.resume();

  let stopped = false;
  const cleanup = async () => {
    if (stopped) return;
    stopped = true;
    processor.onaudioprocess = null;
    source.disconnect(); processor.disconnect(); silentOutput.disconnect();
    stream.getTracks().forEach(track => track.stop());
    await context.close();
  };

  return {
    async stop() {
      await cleanup();
      if (!speechStarted || !sampleCount) throw new Error("No speech was captured. Check the selected microphone and try again.");
      const trimmedCount = Math.min(sampleCount, lastSpeechSample + Math.round(context.sampleRate * 0.2));
      return encodeWav16k(resample(chunks, sampleCount, context.sampleRate, trimmedCount));
    },
    cancel: cleanup
  };
}

function resample(chunks: Float32Array[], sampleCount: number, sourceRate: number, trimmedCount = sampleCount): Int16Array {
  const source = new Float32Array(sampleCount);
  let offset = 0;
  for (const chunk of chunks) { source.set(chunk, offset); offset += chunk.length; }
  const targetCount = Math.round(trimmedCount * TARGET_RATE / sourceRate);
  const result = new Int16Array(targetCount);
  const step = sourceRate / TARGET_RATE;
  for (let i = 0; i < targetCount; i++) {
    const position = i * step;
    const left = Math.min(Math.floor(position), source.length - 1);
    const right = Math.min(left + 1, source.length - 1);
    const fraction = position - left;
    const value = Math.max(-1, Math.min(1, source[left] * (1 - fraction) + source[right] * fraction));
    result[i] = value < 0 ? value * 32768 : value * 32767;
  }
  return result;
}

function encodeWav16k(samples: Int16Array): string {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, value: string) => { for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i); };
  ascii(0, "RIFF"); view.setUint32(4, bytes.length - 8, true); ascii(8, "WAVE");
  ascii(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, TARGET_RATE, true); view.setUint32(28, TARGET_RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); ascii(36, "data"); view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i], true);
  let binary = "";
  const bytesPerChunk = 0x8000;
  for (let i = 0; i < bytes.length; i += bytesPerChunk) binary += String.fromCharCode(...bytes.subarray(i, i + bytesPerChunk));
  return btoa(binary);
}
