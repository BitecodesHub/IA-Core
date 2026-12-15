// Pure audio segmentation, WAV encoding, turn stitching, and interview-context
// prompt helpers for real-time continuous meeting listening. Zero Electron/DOM dependencies.

export const TARGET_SAMPLE_RATE = 16000

/**
 * Downsample or upsample mono PCM samples using linear interpolation.
 */
export function resampleMono(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (samples.length === 0 || !Number.isFinite(fromRate) || !Number.isFinite(toRate) || fromRate <= 0 || toRate <= 0) {
    return samples
  }
  if (fromRate === toRate) return samples
  const ratio = fromRate / toRate
  const outLength = Math.max(1, Math.round(samples.length / ratio))
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const a = samples[Math.min(idx, samples.length - 1)]
    const b = samples[Math.min(idx + 1, samples.length - 1)]
    out[i] = a + (b - a) * frac
  }
  return out
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ""
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

/**
 * Encode mono Float32 PCM samples into a 16 kHz 16-bit mono WAV base64 payload.
 */
export function encodeWavBase64(samples: Float32Array, sampleRate: number): string {
  const pcm = resampleMono(samples, sampleRate, TARGET_SAMPLE_RATE)
  const dataLength = pcm.length * 2
  const buffer = new ArrayBuffer(44 + dataLength)
  const view = new DataView(buffer)

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i))
  }

  writeAscii(0, "RIFF")
  view.setUint32(4, 36 + dataLength, true)
  writeAscii(8, "WAVE")
  writeAscii(12, "fmt ")
  view.setUint32(16, 16, true) // PCM header size
  view.setUint16(20, 1, true) // PCM format
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, TARGET_SAMPLE_RATE, true)
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true) // byte rate
  view.setUint16(32, 2, true) // block align
  view.setUint16(34, 16, true) // bits per sample
  writeAscii(36, "data")
  view.setUint32(40, dataLength, true)

  let offset = 44
  for (let i = 0; i < pcm.length; i++) {
    const clamped = Math.max(-1, Math.min(1, pcm[i]))
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true)
    offset += 2
  }

  return uint8ToBase64(new Uint8Array(buffer))
}

export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sum = 0
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]
    sum += v * v
  }
  return Math.sqrt(sum / samples.length)
}

function concatFloat32(frames: Float32Array[]): Float32Array {
  let total = 0
  for (const f of frames) total += f.length
  const out = new Float32Array(total)
  let offset = 0
  for (const f of frames) {
    out.set(f, offset)
    offset += f.length
  }
  return out
}

export interface SegmenterOptions {
  sampleRate?: number
  preRollMs?: number
  silenceFlushMs?: number
  minUtteranceMs?: number
  minActiveSpeechMs?: number
  softFlushMs?: number
  maxUtteranceMs?: number
  overlapMs?: number
  minSpeechRms?: number
}

/**
 * Streaming Voice Activity Detector tuned for realistic interview/meeting turns:
 * tolerates brief mid-sentence pauses (~1.4s) and keeps multi-clause questions
 * intact up to 14-22s before splitting, while preserving overlap on monologues.
 */
export class UtteranceSegmenter {
  private readonly sampleRate: number
  private readonly preRollMaxSamples: number
  private readonly silenceFlushSamples: number
  private readonly minUtteranceSamples: number
  private readonly minActiveSpeechSamples: number
  private readonly softFlushSamples: number
  private readonly maxUtteranceSamples: number
  private readonly overlapSamples: number
  private readonly minSpeechRms: number

  private preRoll: Float32Array[] = []
  private preRollSamples = 0
  private speechFrames: Float32Array[] = []
  private speechTotalSamples = 0
  private activeSpeechSamples = 0
  private silenceSamples = 0
  private speaking = false
  private noiseFloor = 0.004

  constructor(opts: SegmenterOptions = {}) {
    this.sampleRate = opts.sampleRate ?? TARGET_SAMPLE_RATE
    const msToSamples = (ms: number) => Math.round((this.sampleRate * ms) / 1000)
    this.preRollMaxSamples = msToSamples(opts.preRollMs ?? 450)
    this.silenceFlushSamples = msToSamples(opts.silenceFlushMs ?? 1400)
    this.minUtteranceSamples = msToSamples(opts.minUtteranceMs ?? 550)
    this.minActiveSpeechSamples = msToSamples(opts.minActiveSpeechMs ?? 240)
    this.softFlushSamples = msToSamples(opts.softFlushMs ?? 14000)
    this.maxUtteranceSamples = msToSamples(opts.maxUtteranceMs ?? 22000)
    this.overlapSamples = msToSamples(opts.overlapMs ?? 350)
    this.minSpeechRms = opts.minSpeechRms ?? 0.012
  }

  public isSpeaking(): boolean {
    return this.speaking
  }

  public reset(): void {
    this.preRoll = []
    this.preRollSamples = 0
    this.speechFrames = []
    this.speechTotalSamples = 0
    this.activeSpeechSamples = 0
    this.silenceSamples = 0
    this.speaking = false
    this.noiseFloor = 0.004
  }

  public push(input: Float32Array): Float32Array[] {
    if (input.length === 0) return []
    const frame = new Float32Array(input)
    const rms = computeRms(frame)
    const enterThreshold = Math.max(this.minSpeechRms, this.noiseFloor * 2.5)
    const stayThreshold = enterThreshold * 0.65
    const emitted: Float32Array[] = []

    if (!this.speaking) {
      if (rms < enterThreshold) {
        this.noiseFloor = this.noiseFloor * 0.92 + Math.min(rms, 0.05) * 0.08
      }
      this.pushPreRoll(frame)
      if (rms >= enterThreshold) {
        this.speaking = true
        this.speechFrames = [...this.preRoll]
        this.speechTotalSamples = this.preRollSamples
        this.preRoll = []
        this.preRollSamples = 0
        this.activeSpeechSamples = frame.length
        this.silenceSamples = 0
      }
      return emitted
    }

    this.speechFrames.push(frame)
    this.speechTotalSamples += frame.length
    if (rms >= stayThreshold) {
      this.activeSpeechSamples += frame.length
      this.silenceSamples = 0
    } else {
      this.silenceSamples += frame.length
    }

    const paused = this.silenceSamples >= this.silenceFlushSamples
    const softCut = this.speechTotalSamples >= this.softFlushSamples && rms < enterThreshold * 1.15
    const hardCut = this.speechTotalSamples >= this.maxUtteranceSamples

    if (paused) {
      if (
        this.activeSpeechSamples >= this.minActiveSpeechSamples &&
        this.speechTotalSamples >= this.minUtteranceSamples
      ) {
        emitted.push(concatFloat32(this.speechFrames))
      }
      this.speechFrames = []
      this.speechTotalSamples = 0
      this.activeSpeechSamples = 0
      this.silenceSamples = 0
      this.speaking = false
    } else if (softCut || hardCut) {
      const combined = concatFloat32(this.speechFrames)
      if (
        this.activeSpeechSamples >= this.minActiveSpeechSamples &&
        combined.length >= this.minUtteranceSamples
      ) {
        emitted.push(combined)
      }
      const tailLen = Math.min(this.overlapSamples, combined.length)
      const tail = tailLen > 0 ? combined.slice(combined.length - tailLen) : new Float32Array(0)
      if (rms >= stayThreshold && tail.length > 0) {
        this.speechFrames = [tail]
        this.speechTotalSamples = tail.length
        this.activeSpeechSamples = frame.length
        this.silenceSamples = 0
        this.speaking = true
      } else {
        this.speechFrames = []
        this.speechTotalSamples = 0
        this.activeSpeechSamples = 0
        this.silenceSamples = 0
        this.speaking = false
        if (tail.length > 0) this.pushPreRoll(tail)
      }
    }

    return emitted
  }

  public flush(): Float32Array | null {
    if (!this.speaking) {
      this.preRoll = []
      this.preRollSamples = 0
      return null
    }
    const valid =
      this.activeSpeechSamples >= this.minActiveSpeechSamples &&
      this.speechTotalSamples >= this.minUtteranceSamples
    const out = valid ? concatFloat32(this.speechFrames) : null
    this.speechFrames = []
    this.speechTotalSamples = 0
    this.activeSpeechSamples = 0
    this.silenceSamples = 0
    this.preRoll = []
    this.preRollSamples = 0
    this.speaking = false
    return out
  }

  private pushPreRoll(frame: Float32Array): void {
    this.preRoll.push(frame)
    this.preRollSamples += frame.length
    while (this.preRollSamples > this.preRollMaxSamples && this.preRoll.length > 1) {
      const dropped = this.preRoll.shift()!
      this.preRollSamples -= dropped.length
    }
  }
}

const NOISE_ARTIFACT_RE =
  /^(?:\[?(?:blank_audio|silence|inaudible|no speech|music|applause|laughter|coughing|noise)\]?|\((?:blank audio|silence|inaudible|music|applause|laughter|noise)\)|\.+|…+)$/i

/** Normalize a transcribed chunk and drop non-speech Whisper artifacts. */
export function cleanTranscriptChunk(raw: string): string {
  const normalized = String(raw ?? "").replace(/\s+/g, " ").trim()
  if (!normalized) return ""
  if (NOISE_ARTIFACT_RE.test(normalized)) return ""
  if (!/[\p{L}\p{N}]/u.test(normalized)) return ""
  return normalized
}

/** Decide whether a turn contains enough substance to generate/update an answer. */
export function shouldTriggerAnswer(text: string): boolean {
  const cleaned = cleanTranscriptChunk(text)
  if (!cleaned) return false
  const words = cleaned.split(/\s+/).filter(Boolean)
  if (words.length >= 2) return true
  if (cleaned.includes("?")) return true
  return cleaned.replace(/\s+/g, "").length >= 10
}

const TRAILING_INCOMPLETE_RE =
  /(?:,|:|;|—|-|\b(?:and|or|but|so|because|since|if|when|while|where|that|which|who|whom|whose|with|for|to|of|in|on|at|by|from|into|about|like|such as|for example))$/i

const CONTINUATION_START_RE =
  /^(?:[a-z]|(?:and|or|but|so|because|also|then|which|that|who|where|when|if|while|specifically|for example|what about|how about)\b)/

const QUESTION_COMPLETE_RE =
  /(?:\?$|^(?:tell me|walk me through|explain|describe|compare|design|write|implement|can you|could you|would you|how (?:do|would|can|did|does)|what (?:is|are|would|do|did)|why (?:do|does|would|did|is)|when would)\b.*[.!?]$)/i

/**
 * Decide whether an incoming transcript chunk is a continuation of the
 * previous speaker turn (so multi-part long questions stay together).
 */
export function shouldStitchWithPreviousTurn(
  prevText: string,
  nextText: string,
  gapMs: number,
  prevAlreadyAnswered: boolean
): boolean {
  const prev = prevText.trim()
  const next = nextText.trim()
  if (!prev || !next) return false
  // Hard cap so an old answered question from long ago never merges into a new one.
  if (gapMs > 12_000) return false
  if (TRAILING_INCOMPLETE_RE.test(prev)) return true
  if (!/[.!?]$/.test(prev)) return true
  if (CONTINUATION_START_RE.test(next) && gapMs <= 8_000) return true
  // If the prior turn wasn't a finished question and the gap is short, keep them together.
  if (!prevAlreadyAnswered && !prev.endsWith("?") && gapMs <= 7_000) return true
  // Rapid back-to-back clauses within 4.5s (e.g., context sentence + question sentence).
  if (gapMs <= 4_500 && !prev.endsWith("?")) return true
  return false
}

/**
 * Stitch two transcript parts cleanly, trimming duplicated overlap words at the boundary.
 */
export function stitchTranscriptParts(prevText: string, nextText: string): string {
  const prev = prevText.trim()
  const next = nextText.trim()
  if (!prev) return next
  if (!next) return prev

  const prevWords = prev.split(/\s+/)
  const nextWords = next.split(/\s+/)
  const maxOverlap = Math.min(4, prevWords.length, nextWords.length)
  let overlapCount = 0
  const norm = (w: string) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")

  for (let k = maxOverlap; k >= 1; k--) {
    let matches = true
    for (let i = 0; i < k; i++) {
      if (norm(prevWords[prevWords.length - k + i]) !== norm(nextWords[i])) {
        matches = false
        break
      }
    }
    if (matches) {
      overlapCount = k
      break
    }
  }

  const remainder = overlapCount > 0 ? nextWords.slice(overlapCount).join(" ") : next
  if (!remainder) return prev
  return `${prev} ${remainder}`
}

/**
 * Return how long (ms) to wait before triggering an LLM answer for the current
 * turn: fast (~250ms) when it looks like a finished question, or ~1500ms when
 * it looks like the incomplete setup of a longer multi-part question.
 */
export function answerCoalesceDelayMs(turnText: string): number {
  const t = turnText.trim()
  if (!t) return 1500
  if (TRAILING_INCOMPLETE_RE.test(t) || !/[.!?]$/.test(t)) return 1500
  if (QUESTION_COMPLETE_RE.test(t)) return 250
  return 1000
}

/** Build a context-aware prompt for realistic interview & meeting Q&A. */
export function buildMeetingAnswerPrompt(
  priorTurns: string[],
  currentTurn: string,
  resumeProfile?: string
): string {
  const recent = priorTurns.slice(-8)
  let context = ""
  for (let i = recent.length - 1; i >= 0; i--) {
    const line = recent[i]
    const next = context ? `${line}\n${context}` : line
    if (next.length > 4500) break
    context = next
  }

  const resume = String(resumeProfile ?? "").trim().slice(0, 3200)
  const resumeBlock = resume
    ? `Candidate resume brief (use ONLY when the question asks about the candidate's experience, projects, background, or skills; never invent facts not listed here):
${resume}

`
    : ""
  const resumeRule = resume
    ? "- If the question relates to the candidate's resume, past work, projects, or experience, answer in first person (\"I...\") grounded strictly in the resume brief above. If it is a general technical, coding, or conceptual question unrelated to the resume, answer it directly without forcing resume details.\n"
    : ""

  return `You are a real-time interview & meeting assistant listening to the interviewer or other participant on a live call (Google Meet / Zoom).
Read the full current question/statement below (along with prior conversation context for any follow-ups) and give the user a clear, accurate, interview-ready answer they can use immediately.

Guidelines:
- Address the entire question, including any constraints, scenario details, or multi-part requirements.
${resumeRule}- Keep it crisp and structured: start with a direct 1-2 sentence takeaway, followed by key talking points, trade-offs, or brief code/complexity if it is a technical or coding question.
- No filler preamble ("Sure!", "Great question!").
- If the line is purely casual greeting/small talk with no question or technical topic, give a 1-sentence suggested response.

${resumeBlock}${context ? `Earlier in the conversation:\n${context}\n\n` : ""}Current interviewer turn (complete question/context):
${currentTurn}`
}
