import { describe, expect, it } from "vitest"
import {
  UtteranceSegmenter,
  answerCoalesceDelayMs,
  buildMeetingAnswerPrompt,
  cleanTranscriptChunk,
  encodeWavBase64,
  resampleMono,
  shouldStitchWithPreviousTurn,
  shouldTriggerAnswer,
  stitchTranscriptParts,
} from "../src/lib/liveMeetingAudio"

function toneFrame(length: number, amplitude: number): Float32Array {
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    out[i] = Math.sin(i * 0.25) * amplitude
  }
  return out
}

describe("liveMeetingAudio", () => {
  it("encodes valid 16kHz mono WAV headers and resamples when needed", () => {
    const resampled = resampleMono(new Float32Array([0, 0.5, 1, 0.5]), 32000, 16000)
    expect(resampled).toHaveLength(2)

    const b64 = encodeWavBase64(toneFrame(1600, 0.25), 16000)
    const bytes = Buffer.from(b64, "base64")
    expect(bytes.toString("ascii", 0, 4)).toBe("RIFF")
    expect(bytes.toString("ascii", 8, 12)).toBe("WAVE")
    expect(bytes.toString("ascii", 12, 16)).toBe("fmt ")
    expect(bytes.readUInt32LE(24)).toBe(16000)
    expect(bytes.readUInt16LE(22)).toBe(1)
    expect(bytes.readUInt16LE(34)).toBe(16)
    expect(bytes.toString("ascii", 36, 40)).toBe("data")
    expect(bytes.readUInt32LE(40)).toBe(1600 * 2)
  })

  it("segments speech with pre-roll and flushes on natural silence pause", () => {
    const seg = new UtteranceSegmenter({
      sampleRate: 16000,
      preRollMs: 200,
      silenceFlushMs: 500,
      minUtteranceMs: 300,
      minActiveSpeechMs: 200,
    })

    // 400ms silence -> no emission
    expect(seg.push(new Float32Array(3200))).toEqual([])
    expect(seg.push(new Float32Array(3200))).toEqual([])
    expect(seg.isSpeaking()).toBe(false)

    // 500ms speech -> still accumulating
    expect(seg.push(toneFrame(4000, 0.1))).toEqual([])
    expect(seg.push(toneFrame(4000, 0.1))).toEqual([])
    expect(seg.isSpeaking()).toBe(true)

    // 500ms silence -> flushes speech including pre-roll
    const emitted = seg.push(new Float32Array(8000))
    expect(emitted).toHaveLength(1)
    expect(emitted[0].length).toBeGreaterThanOrEqual(8000 + 3200)
    expect(seg.isSpeaking()).toBe(false)
  })

  it("ignores brief transient clicks shorter than minActiveSpeechMs", () => {
    const seg = new UtteranceSegmenter({
      sampleRate: 16000,
      silenceFlushMs: 300,
      minUtteranceMs: 400,
      minActiveSpeechMs: 250,
    })
    expect(seg.push(toneFrame(1600, 0.2))).toEqual([]) // 100ms click
    expect(seg.push(new Float32Array(6400))).toEqual([]) // 400ms silence
    expect(seg.isSpeaking()).toBe(false)
  })

  it("caps continuous monologues at maxUtteranceMs with overlap so live transcript keeps updating", () => {
    const seg = new UtteranceSegmenter({
      sampleRate: 16000,
      maxUtteranceMs: 1000,
      softFlushMs: 800,
      overlapMs: 150,
      minUtteranceMs: 300,
      minActiveSpeechMs: 200,
    })

    const emitted: Float32Array[] = []
    for (let i = 0; i < 6; i++) {
      emitted.push(...seg.push(toneFrame(4000, 0.12))) // 250ms chunks -> 1.5s total
    }
    expect(emitted.length).toBeGreaterThanOrEqual(1)
    const tail = seg.flush()
    expect(tail === null || tail.length > 0).toBe(true)
  })

  it("filters Whisper silence artifacts and gates single-word filler", () => {
    expect(cleanTranscriptChunk("  [BLANK_AUDIO] ")).toBe("")
    expect(cleanTranscriptChunk("(music)")).toBe("")
    expect(cleanTranscriptChunk("   ...  ")).toBe("")
    expect(cleanTranscriptChunk("  How   would you scale Redis?  ")).toBe("How would you scale Redis?")

    expect(shouldTriggerAnswer("Okay")).toBe(false)
    expect(shouldTriggerAnswer("Why?")).toBe(true)
    expect(shouldTriggerAnswer("Tell me about caching")).toBe(true)
  })

  it("builds a bounded context-aware meeting prompt with optional resume brief", () => {
    const prompt = buildMeetingAnswerPrompt(
      ["Hello everyone", "Let's talk about system design"],
      "How do you prevent cache stampedes?"
    )
    expect(prompt).toContain("Earlier in the conversation:")
    expect(prompt).toContain("Let's talk about system design")
    expect(prompt).toContain("Current interviewer turn (complete question/context):\nHow do you prevent cache stampedes?")
    expect(prompt).not.toContain("Candidate resume brief")

    const withResume = buildMeetingAnswerPrompt(
      [],
      "Tell me about your payment migration project.",
      "Senior Backend Engineer at AcmePay — migrated Stripe webhook pipeline cutting latency by 45%."
    )
    expect(withResume).toContain("Candidate resume brief")
    expect(withResume).toContain("AcmePay")
    expect(withResume).toContain("general technical, coding, or conceptual question unrelated to the resume")
  })

  it("stitches multi-part long questions and trims overlapping boundary words", () => {
    expect(
      shouldStitchWithPreviousTurn(
        "Suppose you have a payment service with",
        "three replicas and Redis goes down, how do you recover?",
        2000,
        false
      )
    ).toBe(true)

    // Separate completed question much later starts a new turn.
    expect(
      shouldStitchWithPreviousTurn(
        "How would you design a rate limiter?",
        "Now let's move on to coding.",
        15_000,
        true
      )
    ).toBe(false)

    expect(
      stitchTranscriptParts(
        "Suppose you have a payment service with",
        "service with three replicas and Redis goes down?"
      )
    ).toBe("Suppose you have a payment service with three replicas and Redis goes down?")

    expect(answerCoalesceDelayMs("Suppose you have a payment service with")).toBe(1500)
    expect(answerCoalesceDelayMs("How would you debug Redis timeouts?")).toBe(250)
  })
})
