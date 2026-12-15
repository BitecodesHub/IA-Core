import React, { useCallback, useEffect, useRef, useState } from "react"
import { IoLogOutOutline } from "react-icons/io5"
import { AlertTriangle, Check, Copy, Loader2, Mic, Radio, Settings, Square, X } from "lucide-react"
import bitecodesLogo from "../../assets/bitecodes-logo.png"
import MessageRenderer from "../ui/MessageRenderer"
import { formatProviderError } from "../../lib/providerError"
import {
  UtteranceSegmenter,
  answerCoalesceDelayMs,
  buildMeetingAnswerPrompt,
  cleanTranscriptChunk,
  encodeWavBase64,
  shouldStitchWithPreviousTurn,
  shouldTriggerAnswer,
  stitchTranscriptParts,
} from "../../lib/liveMeetingAudio"

interface QueueCommandsProps {
  screenshots: Array<{ path: string; preview: string }>
  onChatToggle: () => void
  onSettingsToggle: () => void
  /** Current AI mode, derived from the active provider. Drives the mode badge. */
  mode: "offline" | "online"
}

type VoicePhase = "idle" | "acquiring" | "listening" | "transcribing"
type AudioSourceMode = "meeting" | "both" | "mic"

interface UtteranceItem {
  id: string
  text: string
  at: number
}

interface AnswerState {
  text: string
  streaming: boolean
  error?: string
}

interface VoiceError {
  message: string
  kind: "mic" | "transcribe"
}

interface QueuedAudioChunk {
  samples: Float32Array
  sampleRate: number
}

const MIN_RECORD_SECONDS = 0.7
const MAX_QUEUED_CHUNKS = 4
const MAX_UTTERANCES = 40

const SOURCE_LABELS: Record<AudioSourceMode, string> = {
  meeting: "Meeting",
  both: "Meeting + Mic",
  mic: "Mic",
}

const SOURCE_ORDER: AudioSourceMode[] = ["meeting", "both", "mic"]

const fmtClock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s) % 60).padStart(2, "0")}`
const fmtTime = (t: number) =>
  new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })

/** IPC wraps main-process errors: "Error invoking remote method '…': Error: <reason>". */
const cleanIpcError = (err: unknown): string =>
  String((err as any)?.message ?? err ?? "")
    .replace(/^Error invoking remote method '[^']+': (Error: )?/, "")
    .trim()

function friendlyVoiceError(raw: string): VoiceError {
  if (/sign in/i.test(raw))
    return {
      kind: "transcribe",
      message: "Sign in with Bitecodes to transcribe voice. Open Settings, sign in, then try again.",
    }
  if (/no longer supported|download the update/i.test(raw)) return { kind: "transcribe", message: raw }
  if (/fetch failed|network|ECONNREFUSED|ENOTFOUND|could not reach/i.test(raw))
    return {
      kind: "transcribe",
      message: "Could not reach Bitecodes. Check your connection and try again.",
    }
  if (/timed?\s?out|aborted/i.test(raw))
    return { kind: "transcribe", message: "Transcription timed out. Try again." }
  return { kind: "transcribe", message: raw || "Voice transcription failed. Please try again." }
}

const blobToBase64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onloadend = () => resolve(String(reader.result).split(",")[1] ?? "")
    reader.onerror = () => reject(new Error("Could not read the recording."))
    reader.readAsDataURL(blob)
  })

/** Live audio loudness so the user can see when the meeting/mic is hearing speech. */
const LevelMeter: React.FC<{ level: number }> = ({ level }) => (
  <span className="flex h-4 items-end gap-[2px]" aria-hidden="true">
    {[0.45, 0.75, 1, 0.75, 0.45].map((w, i) => (
      <span
        key={i}
        className="w-[3px] rounded-full bg-red-400 transition-[height] duration-100 ease-out"
        style={{ height: `${4 + Math.round(level * w * 12)}px` }}
      />
    ))}
  </span>
)

function stopStreamTracks(stream: MediaStream | null | undefined): void {
  if (!stream) return
  try {
    stream.getTracks().forEach((t) => t.stop())
  } catch {
    /* ignore */
  }
}

const QueueCommands: React.FC<QueueCommandsProps> = ({
  onChatToggle,
  onSettingsToggle,
  mode,
}) => {
  const [phase, setPhase] = useState<VoicePhase>("idle")
  const [sourceMode, setSourceMode] = useState<AudioSourceMode>("meeting")
  const [activeSourceLabel, setActiveSourceLabel] = useState<string>("Meeting audio")
  const [elapsed, setElapsed] = useState(0)
  const [level, setLevel] = useState(0)
  const [utterances, setUtterances] = useState<UtteranceItem[]>([])
  const [transcribingCount, setTranscribingCount] = useState(0)
  const [answerState, setAnswerState] = useState<AnswerState | null>(null)
  const [voiceError, setVoiceError] = useState<VoiceError | null>(null)
  const [copied, setCopied] = useState(false)
  const [panelOpen, setPanelOpen] = useState(false)
  const [hasResumeContext, setHasResumeContext] = useState(false)

  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamsRef = useRef<MediaStream[]>([])
  const chunksRef = useRef<Blob[]>([])
  const startedAtRef = useRef(0)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const processorRef = useRef<ScriptProcessorNode | null>(null)
  const segmenterRef = useRef<UtteranceSegmenter | null>(null)
  const rafRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const requestRef = useRef(0)
  const audioRequestRef = useRef<string | null>(null)
  const cancelAnswerRef = useRef<(() => void) | null>(null)
  const answerGenRef = useRef(0)
  const chunkQueueRef = useRef<QueuedAudioChunk[]>([])
  const workerRunningRef = useRef(false)
  const turnsRef = useRef<UtteranceItem[]>([])
  const lastChunkAtRef = useRef(0)
  const answeredTurnIdsRef = useRef<Set<string>>(new Set())
  const answerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingAnswerTurnRef = useRef<UtteranceItem | null>(null)
  const speakerActiveRef = useRef(false)
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const transcriptScrollRef = useRef<HTMLDivElement | null>(null)
  const resumeProfileRef = useRef<string>("")

  useEffect(() => {
    let cancelled = false
    const applyResume = (data?: { profile?: string; text?: string }) => {
      if (cancelled || !data) return
      const profile = (data.profile || data.text || "").trim()
      resumeProfileRef.current = profile
      setHasResumeContext(Boolean(profile))
    }
    window.electronAPI.getResume?.().then(applyResume).catch(() => {})
    const off = window.electronAPI.onResumeChanged?.(applyResume)
    return () => {
      cancelled = true
      off?.()
    }
  }, [])

  // Keep transcript auto-scrolled to newest speech.
  useEffect(() => {
    const el = transcriptScrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [utterances.length, transcribingCount])

  const releaseAudio = useCallback(() => {
    cancelAnimationFrame(rafRef.current)
    rafRef.current = 0
    if (timerRef.current !== null) clearInterval(timerRef.current)
    timerRef.current = null
    const proc = processorRef.current
    processorRef.current = null
    if (proc) {
      proc.onaudioprocess = null
      try {
        proc.disconnect()
      } catch {
        /* ignore */
      }
    }
    for (const st of streamsRef.current) stopStreamTracks(st)
    streamsRef.current = []
    const ctx = audioCtxRef.current
    audioCtxRef.current = null
    if (ctx) void ctx.close().catch(() => {})
  }, [])

  const clearAnswerTimer = useCallback(() => {
    if (answerTimerRef.current !== null) {
      clearTimeout(answerTimerRef.current)
      answerTimerRef.current = null
    }
    pendingAnswerTurnRef.current = null
  }, [])

  const cancelInFlightRequests = useCallback(() => {
    clearAnswerTimer()
    if (audioRequestRef.current) window.electronAPI.cancelAudioTranscription(audioRequestRef.current)
    audioRequestRef.current = null
    cancelAnswerRef.current?.()
    cancelAnswerRef.current = null
    answerGenRef.current++
    chunkQueueRef.current = []
    workerRunningRef.current = false
  }, [clearAnswerTimer])

  const invalidateSession = useCallback(() => {
    requestRef.current++
    cancelInFlightRequests()
    speakerActiveRef.current = false
    busyRef.current = false
    segmenterRef.current?.reset()
    segmenterRef.current = null
    const rec = recorderRef.current
    recorderRef.current = null
    if (rec) {
      rec.ondataavailable = null
      rec.onstop = null
      rec.onerror = null
      try {
        if (rec.state !== "inactive") rec.stop()
      } catch {
        /* tracks still get released */
      }
    }
    chunksRef.current = []
    releaseAudio()
    if (mountedRef.current) {
      setTranscribingCount(0)
    }
  }, [cancelInFlightRequests, releaseAudio])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      invalidateSession()
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [invalidateSession])

  const cancelListening = useCallback(() => {
    invalidateSession()
    setAnswerState((current) => (current ? { ...current, streaming: false } : null))
    setPhase("idle")
    setElapsed(0)
    setLevel(0)
  }, [invalidateSession])

  const triggerLiveAnswer = useCallback((sessionId: number, activeTurn: UtteranceItem) => {
    if (sessionId !== requestRef.current || !mountedRef.current) return
    const streamFn =
      typeof window.electronAPI.meetingChatStream === "function"
        ? window.electronAPI.meetingChatStream
        : window.electronAPI.chatStream
    if (typeof streamFn !== "function") return

    // Supersede any older in-flight answer stream with the latest meeting context.
    cancelAnswerRef.current?.()
    cancelAnswerRef.current = null
    const gen = ++answerGenRef.current
    answeredTurnIdsRef.current.add(activeTurn.id)

    const currentIndex = turnsRef.current.findIndex((t) => t.id === activeTurn.id)
    const priorTurns = (currentIndex >= 0 ? turnsRef.current.slice(0, currentIndex) : turnsRef.current).map(
      (t) => t.text
    )
    const prompt = buildMeetingAnswerPrompt(priorTurns, activeTurn.text, resumeProfileRef.current)
    setAnswerState({ text: "", streaming: true })

    let accumulated = ""
    const cancel = streamFn(prompt, {
      onToken: (token) => {
        if (sessionId !== requestRef.current || gen !== answerGenRef.current || !mountedRef.current) return
        accumulated += token
        setAnswerState({ text: accumulated, streaming: true })
      },
      onDone: (full) => {
        if (sessionId !== requestRef.current || gen !== answerGenRef.current || !mountedRef.current) return
        cancelAnswerRef.current = null
        const finalText = (full || accumulated).trim()
        setAnswerState({ text: finalText, streaming: false })
      },
      onError: (error) => {
        if (sessionId !== requestRef.current || gen !== answerGenRef.current || !mountedRef.current) return
        cancelAnswerRef.current = null
        const formatted = formatProviderError(error)
        if (/sign in|no longer supported/i.test(formatted)) {
          cancelListening()
          setVoiceError(friendlyVoiceError(formatted))
          return
        }
        setAnswerState((prev) => ({
          text: prev?.text ?? accumulated,
          streaming: false,
          error: formatted,
        }))
      },
    })
    cancelAnswerRef.current = cancel
  }, [cancelListening])

  const scheduleLiveAnswer = useCallback((sessionId: number, activeTurn: UtteranceItem) => {
    clearAnswerTimer()
    if (!shouldTriggerAnswer(activeTurn.text)) return

    // If the interviewer is actively speaking or another chunk is already queued,
    // wait briefly so the upcoming chunk can stitch into the same full question.
    const waitingForMoreSpeech = chunkQueueRef.current.length > 0 || speakerActiveRef.current
    const delayMs = waitingForMoreSpeech ? 800 : answerCoalesceDelayMs(activeTurn.text)

    if (delayMs === 0) {
      triggerLiveAnswer(sessionId, activeTurn)
      return
    }

    pendingAnswerTurnRef.current = activeTurn
    // Show subtle waiting state if no answer is currently rendered yet.
    setAnswerState((prev) => prev ?? { text: "", streaming: true })

    answerTimerRef.current = setTimeout(() => {
      answerTimerRef.current = null
      const readyTurn = pendingAnswerTurnRef.current
      pendingAnswerTurnRef.current = null
      if (readyTurn && sessionId === requestRef.current) {
        triggerLiveAnswer(sessionId, readyTurn)
      }
    }, delayMs)
  }, [clearAnswerTimer, triggerLiveAnswer])

  const drainChunkQueue = useCallback(async (sessionId: number) => {
    if (workerRunningRef.current) return
    workerRunningRef.current = true
    try {
      while (chunkQueueRef.current.length > 0) {
        if (sessionId !== requestRef.current || !mountedRef.current) break
        const first = chunkQueueRef.current.shift()!
        // Merge any backlogged PCM chunks of the same sample rate into a single
        // Whisper call so transcription never falls behind live speech.
        const batch: Float32Array[] = [first.samples]
        while (
          chunkQueueRef.current.length > 0 &&
          chunkQueueRef.current[0].sampleRate === first.sampleRate
        ) {
          batch.push(chunkQueueRef.current.shift()!.samples)
        }
        let mergedSamples = first.samples
        if (batch.length > 1) {
          const total = batch.reduce((n, b) => n + b.length, 0)
          mergedSamples = new Float32Array(total)
          let offset = 0
          for (const b of batch) {
            mergedSamples.set(b, offset)
            offset += b.length
          }
        }
        const wavBase64 = encodeWavBase64(mergedSamples, first.sampleRate)
        const audioId = crypto.randomUUID()
        audioRequestRef.current = audioId
        setTranscribingCount((c) => c + 1)
        try {
          let rawText = ""
          let timestamp = Date.now()
          if (typeof window.electronAPI.transcribeAudioChunk === "function") {
            const res = await window.electronAPI.transcribeAudioChunk(wavBase64, "audio/wav", audioId)
            rawText = res?.text ?? ""
            timestamp = res?.timestamp ?? timestamp
          } else {
            const res = await window.electronAPI.analyzeAudioFromBase64(wavBase64, "audio/wav", {
              id: audioId,
              onTranscribed: () => {},
            })
            rawText = res?.text ?? ""
            timestamp = res?.timestamp ?? timestamp
          }
          if (sessionId !== requestRef.current || !mountedRef.current) break
          const cleaned = cleanTranscriptChunk(rawText)
          if (cleaned) {
            setVoiceError(null)
            const now = Date.now()
            const currentTurns = turnsRef.current
            const lastTurn = currentTurns[currentTurns.length - 1]
            const gapMs = lastTurn ? now - lastChunkAtRef.current : Number.POSITIVE_INFINITY
            const prevAnswered = Boolean(lastTurn && answeredTurnIdsRef.current.has(lastTurn.id))

            let activeTurn: UtteranceItem
            let nextTurns: UtteranceItem[]
            if (lastTurn && shouldStitchWithPreviousTurn(lastTurn.text, cleaned, gapMs, prevAnswered)) {
              activeTurn = {
                ...lastTurn,
                text: stitchTranscriptParts(lastTurn.text, cleaned),
              }
              nextTurns = [...currentTurns.slice(0, -1), activeTurn]
            } else {
              activeTurn = { id: audioId, text: cleaned, at: timestamp }
              nextTurns = [...currentTurns, activeTurn].slice(-MAX_UTTERANCES)
            }
            lastChunkAtRef.current = now
            turnsRef.current = nextTurns
            setUtterances(nextTurns)
            scheduleLiveAnswer(sessionId, activeTurn)
          }
        } catch (err) {
          if (sessionId !== requestRef.current || !mountedRef.current) break
          const cleanedErr = cleanIpcError(err)
          if (!/abort|cancel/i.test(cleanedErr)) {
            const friendly = friendlyVoiceError(cleanedErr)
            setVoiceError(friendly)
            // Stop automatically on auth/update blocks so the user can sign in.
            if (/sign in|no longer supported/i.test(cleanedErr)) {
              cancelListening()
              break
            }
          }
        } finally {
          audioRequestRef.current = null
          if (mountedRef.current) setTranscribingCount((c) => Math.max(0, c - 1))
        }
      }
    } finally {
      workerRunningRef.current = false
      // Pick up any chunk pushed right as the loop exited.
      if (chunkQueueRef.current.length > 0 && sessionId === requestRef.current && mountedRef.current) {
        void drainChunkQueue(sessionId)
      }
    }
  }, [cancelListening, scheduleLiveAnswer])

  const enqueueSpeechSegment = useCallback((sessionId: number, samples: Float32Array, sampleRate: number) => {
    if (sessionId !== requestRef.current || !mountedRef.current) return
    if (chunkQueueRef.current.length >= MAX_QUEUED_CHUNKS) {
      chunkQueueRef.current.shift()
    }
    chunkQueueRef.current.push({ samples, sampleRate })
    void drainChunkQueue(sessionId)
  }, [drainChunkQueue])

  const finalizeFallbackRecorder = useCallback(async (id: number, rec: MediaRecorder) => {
    if (id !== requestRef.current || recorderRef.current !== rec) return
    recorderRef.current = null
    rec.ondataavailable = null
    rec.onstop = null
    rec.onerror = null
    releaseAudio()
    setLevel(0)
    const seconds = (Date.now() - startedAtRef.current) / 1000
    const chunks = chunksRef.current
    chunksRef.current = []
    const blob = new Blob(chunks, { type: chunks[0]?.type || rec.mimeType || "audio/webm" })
    if (seconds < MIN_RECORD_SECONDS || blob.size < 1200) {
      busyRef.current = false
      setPhase("idle")
      setElapsed(0)
      setVoiceError({
        kind: "transcribe",
        message: "That recording was too short. Listen for at least a second and try again.",
      })
      return
    }

    setPhase("transcribing")
    setElapsed(0)
    const startedAt = Date.now()
    timerRef.current = setInterval(() => {
      if (id === requestRef.current) setElapsed(Math.floor((Date.now() - startedAt) / 1000))
    }, 500)
    let transcribed = false
    try {
      const base64 = await blobToBase64(blob)
      if (id !== requestRef.current) return
      const audioId = crypto.randomUUID()
      audioRequestRef.current = audioId
      const result = await window.electronAPI.analyzeAudioFromBase64(base64, blob.type, {
        id: audioId,
        onTranscribed: (early) => {
          if (id !== requestRef.current || !early.text.trim()) return
          transcribed = true
          const cleaned = cleanTranscriptChunk(early.text)
          if (cleaned) {
            const item = { id: audioId, text: cleaned, at: early.timestamp }
            turnsRef.current = [...turnsRef.current, item].slice(-MAX_UTTERANCES)
            setUtterances(turnsRef.current)
          }
          setPanelOpen(true)
          setAnswerState(early.analyzing ? { text: "", streaming: true } : null)
          busyRef.current = false
          setPhase("idle")
          setElapsed(0)
        },
      })
      if (id !== requestRef.current) return
      const cleaned = cleanTranscriptChunk(result?.text ?? "")
      if (!cleaned) {
        if (!transcribed) {
          setVoiceError({
            kind: "transcribe",
            message: "No speech was detected. Check that audio is playing or speak closer to the mic.",
          })
        }
      } else {
        let turn = turnsRef.current.find((u) => u.id === audioId)
        if (!turn) {
          turn = { id: audioId, text: cleaned, at: result.timestamp }
          turnsRef.current = [...turnsRef.current, turn].slice(-MAX_UTTERANCES)
          setUtterances(turnsRef.current)
        }
        setPanelOpen(true)
        if (result?.analysis?.trim()) {
          setAnswerState({ text: result.analysis.trim(), streaming: false })
        } else if (shouldTriggerAnswer(cleaned)) {
          triggerLiveAnswer(id, turn)
        } else {
          setAnswerState((prev) => (prev ? { ...prev, streaming: false } : null))
        }
        setVoiceError(null)
      }
    } catch (err) {
      if (id !== requestRef.current) return
      if (!transcribed) setVoiceError(friendlyVoiceError(cleanIpcError(err)))
      else setAnswerState((prev) => (prev ? { ...prev, streaming: false } : null))
    } finally {
      if (id === requestRef.current) {
        audioRequestRef.current = null
        releaseAudio()
        busyRef.current = false
        setPhase("idle")
        setElapsed(0)
      }
    }
  }, [releaseAudio, triggerLiveAnswer])

  const stopListening = useCallback(() => {
    const id = requestRef.current
    const rec = recorderRef.current
    if (rec && rec.state !== "inactive") {
      try {
        releaseAudio()
        rec.stop()
      } catch {
        cancelListening()
        setVoiceError({ kind: "mic", message: "Could not finish listening. Please try again." })
      }
      return
    }

    // Real-time PCM/VAD path: flush any trailing utterance without clearing history/answers.
    const ctx = audioCtxRef.current
    const seg = segmenterRef.current
    const sampleRate = ctx?.sampleRate ?? 16000
    const tail = seg?.flush()
    segmenterRef.current = null
    releaseAudio()
    busyRef.current = false
    setPhase("idle")
    setElapsed(0)
    setLevel(0)
    if (tail && tail.length > 0) {
      enqueueSpeechSegment(id, tail, sampleRate)
    } else if (pendingAnswerTurnRef.current) {
      const pending = pendingAnswerTurnRef.current
      clearAnswerTimer()
      triggerLiveAnswer(id, pending)
    }
  }, [cancelListening, clearAnswerTimer, enqueueSpeechSegment, releaseAudio, triggerLiveAnswer])

  const acquireAudioStreams = useCallback(async (modeChoice: AudioSourceMode): Promise<{
    streams: MediaStream[]
    label: string
  }> => {
    const media = navigator.mediaDevices
    if (!media) throw Object.assign(new Error("Audio devices unavailable"), { name: "NotFoundError" })

    const acquired: MediaStream[] = []
    let hasLoopback = false
    let hasMic = false
    let micError: any = null

    if ((modeChoice === "meeting" || modeChoice === "both") && typeof media.getDisplayMedia === "function") {
      try {
        const display = await media.getDisplayMedia({ video: true, audio: true })
        // Stop video immediately; only loopback audio is ever kept.
        display.getVideoTracks().forEach((t) => {
          t.stop()
          display.removeTrack(t)
        })
        if (display.getAudioTracks().length > 0) {
          acquired.push(display)
          hasLoopback = true
        } else {
          stopStreamTracks(display)
        }
      } catch {
        // Loopback unavailable (e.g., non-Windows or denied); fall through to mic fallback.
      }
    }

    const needMic = modeChoice === "mic" || modeChoice === "both" || !hasLoopback
    if (needMic && typeof media.getUserMedia === "function") {
      try {
        const mic = await media.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
        if (mic.getAudioTracks().length > 0) {
          acquired.push(mic)
          hasMic = true
        } else {
          stopStreamTracks(mic)
        }
      } catch (err) {
        micError = err
      }
    }

    if (acquired.length === 0) {
      throw micError ?? Object.assign(new Error("No audio source available"), { name: "NotFoundError" })
    }

    const label =
      hasLoopback && hasMic
        ? "Meeting + Mic"
        : hasLoopback
          ? "Meeting audio"
          : modeChoice === "meeting"
            ? "Mic (fallback)"
            : "Mic"
    return { streams: acquired, label }
  }, [])

  const startListening = useCallback(async () => {
    if (busyRef.current || !mountedRef.current) return
    invalidateSession()
    turnsRef.current = []
    lastChunkAtRef.current = 0
    answeredTurnIdsRef.current.clear()
    setUtterances([])
    setAnswerState(null)
    setVoiceError(null)
    setCopied(false)
    busyRef.current = true
    const id = ++requestRef.current
    setPhase("acquiring")
    // Pre-warm the Meeting key model list in parallel with audio acquisition so the
    // first answer starts streaming immediately with zero discovery round-trip.
    window.electronAPI.warmMeetingModel?.()

    let streams: MediaStream[]
    let label: string
    try {
      const result = await acquireAudioStreams(sourceMode)
      streams = result.streams
      label = result.label
    } catch (err: any) {
      if (id !== requestRef.current) return
      cancelListening()
      const name = err?.name ?? ""
      setVoiceError({
        kind: "mic",
        message:
          name === "NotAllowedError" || name === "SecurityError"
            ? "Microphone access is blocked. Allow Notes to use the microphone, then try again."
            : name === "NotFoundError" || name === "OverconstrainedError"
              ? "No microphone or meeting audio source was found. Connect an audio device and try again."
              : "Could not start audio capture. Close other apps blocking audio and try again.",
      })
      return
    }

    if (id !== requestRef.current) {
      for (const st of streams) stopStreamTracks(st)
      return
    }
    streamsRef.current = streams
    setActiveSourceLabel(label)
    setPanelOpen(true)

    // Preferred real-time path: Web Audio API (16 kHz PCM + VAD + continuous streaming WAV chunks).
    const Ctx = window.AudioContext ?? (window as any).webkitAudioContext
    if (Ctx) {
      try {
        const ctx: AudioContext = new Ctx({ sampleRate: 16000 })
        audioCtxRef.current = ctx
        if (ctx.state === "suspended") void ctx.resume().catch(() => {})
        if (typeof ctx.createScriptProcessor === "function") {
          const mixer = ctx.createGain()
          mixer.gain.value = 1
          for (const st of streams) {
            ctx.createMediaStreamSource(st).connect(mixer)
          }

          const analyser = ctx.createAnalyser()
          analyser.fftSize = 512
          mixer.connect(analyser)
          const meterData = new Uint8Array(analyser.fftSize)
          const tick = () => {
            if (id !== requestRef.current || streamsRef.current.length === 0) return
            analyser.getByteTimeDomainData(meterData)
            let sum = 0
            for (let i = 0; i < meterData.length; i++) {
              const v = (meterData[i] - 128) / 128
              sum += v * v
            }
            const next = Math.min(1, Math.sqrt(sum / meterData.length) * 3)
            setLevel((prev) => (Math.abs(next - prev) > 0.03 ? next : prev))
            rafRef.current = requestAnimationFrame(tick)
          }
          rafRef.current = requestAnimationFrame(tick)

          const segmenter = new UtteranceSegmenter({ sampleRate: ctx.sampleRate })
          segmenterRef.current = segmenter
          const processor = ctx.createScriptProcessor(1024, 1, 1)
          processorRef.current = processor
          const silentOut = ctx.createGain()
          silentOut.gain.value = 0

          processor.onaudioprocess = (ev) => {
            if (id !== requestRef.current) return
            const wasSpeaking = speakerActiveRef.current
            const input = ev.inputBuffer.getChannelData(0)
            const segments = segmenter.push(input)
            const speakingNow = segmenter.isSpeaking()
            speakerActiveRef.current = speakingNow
            if (speakingNow && answerTimerRef.current !== null && pendingAnswerTurnRef.current) {
              // Speaker resumed mid-question — hold off firing until this new audio finishes.
              clearTimeout(answerTimerRef.current)
              answerTimerRef.current = null
            } else if (
              wasSpeaking &&
              !speakingNow &&
              segments.length === 0 &&
              pendingAnswerTurnRef.current &&
              answerTimerRef.current === null
            ) {
              // False-positive click was discarded by VAD — resume pending answer timer.
              scheduleLiveAnswer(id, pendingAnswerTurnRef.current)
            }
            for (const seg of segments) {
              enqueueSpeechSegment(id, seg, ctx.sampleRate)
            }
          }

          mixer.connect(processor)
          processor.connect(silentOut)
          silentOut.connect(ctx.destination)

          startedAtRef.current = Date.now()
          setElapsed(0)
          setPhase("listening")
          timerRef.current = setInterval(() => {
            if (id !== requestRef.current) return
            setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000))
          }, 500)
          return
        }
      } catch {
        // Fall through to MediaRecorder fallback if Web Audio initialization fails.
        const ctx = audioCtxRef.current
        audioCtxRef.current = null
        if (ctx) void ctx.close().catch(() => {})
      }
    }

    // Fallback path (e.g., jsdom tests or environments without ScriptProcessorNode): MediaRecorder.
    try {
      const primaryStream = streams[0]
      const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : undefined
      const recorder = mime
        ? new MediaRecorder(primaryStream, { mimeType: mime })
        : new MediaRecorder(primaryStream)
      recorderRef.current = recorder
      chunksRef.current = []
      recorder.ondataavailable = (e) => {
        if (id === requestRef.current && e.data.size > 0) chunksRef.current.push(e.data)
      }
      recorder.onstop = () => {
        void finalizeFallbackRecorder(id, recorder)
      }
      recorder.onerror = () => {
        if (id !== requestRef.current) return
        cancelListening()
        setVoiceError({ kind: "mic", message: "Recording failed. Please try again." })
      }
      startedAtRef.current = Date.now()
      recorder.start(250)
      if (id !== requestRef.current || recorderRef.current !== recorder) return
      setElapsed(0)
      setPhase("listening")
      timerRef.current = setInterval(() => {
        if (id !== requestRef.current) return
        setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000))
      }, 250)
    } catch {
      cancelListening()
      setVoiceError({ kind: "mic", message: "Could not start recording on this device. Please try again." })
    }
  }, [
    acquireAudioStreams,
    cancelListening,
    enqueueSpeechSegment,
    finalizeFallbackRecorder,
    invalidateSession,
    sourceMode,
  ])

  // Escape stops/discards active listening before window-level shortcuts.
  useEffect(() => {
    if (phase !== "listening" && phase !== "acquiring") return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return
      e.preventDefault()
      e.stopPropagation()
      cancelListening()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [phase, cancelListening])

  const cycleSourceMode = useCallback(() => {
    if (phase !== "idle") return
    setSourceMode((cur) => SOURCE_ORDER[(SOURCE_ORDER.indexOf(cur) + 1) % SOURCE_ORDER.length])
  }, [phase])

  const handleCopy = useCallback(async () => {
    const transcriptText = utterances.map((u) => u.text).join("\n")
    const answerText = answerState?.text?.trim() ?? ""
    const payload = [transcriptText, answerText ? `\nAnswer:\n${answerText}` : ""].filter(Boolean).join("\n")
    if (!payload) return
    let ok = false
    try {
      const res = await window.electronAPI.copyToClipboard(payload)
      ok = res?.ok !== false
    } catch {
      ok = false
    }
    if (!ok) {
      try {
        await navigator.clipboard.writeText(payload)
        ok = true
      } catch {
        return
      }
    }
    if (!mountedRef.current) return
    setCopied(true)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopied(false), 1600)
  }, [answerState?.text, utterances])

  const dismissPanel = useCallback(() => {
    if (phase === "listening" || phase === "acquiring") {
      cancelListening()
    } else {
      cancelInFlightRequests()
    }
    turnsRef.current = []
    lastChunkAtRef.current = 0
    answeredTurnIdsRef.current.clear()
    setUtterances([])
    setAnswerState(null)
    setPanelOpen(false)
  }, [cancelInFlightRequests, cancelListening, phase])

  const showLivePanel = panelOpen || utterances.length > 0 || Boolean(answerState)

  return (
    <div className="relative z-[1000] w-fit shrink-0 p-1" data-overlay-interactive>
      <style>{`
        @keyframes border-flow {
          0% { background-position: 0% 50%; }
          100% { background-position: 200% 50%; }
        }

        .glass-capsule {
          background: rgba(0, 0, 0, 0.85);
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          border: 2px solid rgba(255, 255, 255, 0.3);
          border-radius: 9999px;
          position: relative;
          overflow: visible;
          min-height: 48px;
          padding: 8px 16px;
          isolation: isolate;
          will-change: auto;
        }

        .glass-capsule::before {
          content: '';
          position: absolute;
          top: 0; left: 0; right: 0; bottom: 0;
          border-radius: inherit;
          padding: 1px;
          background: linear-gradient(
            90deg,
            rgba(255, 255, 255, 0.6),
            rgba(255, 255, 255, 0.1),
            rgba(255, 255, 255, 0.6)
          );
          background-size: 200% 100%;
          animation: border-flow 3s linear infinite;
          -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
          -webkit-mask-composite: xor;
          mask-composite: exclude;
          pointer-events: none;
          opacity: 0.4;
        }

        .logo-circle {
          position: relative;
          background: #ffffff;
          overflow: hidden;
        }

        .logo-circle::before {
          content: '';
          position: absolute;
          top: 0; left: 0; right: 0; bottom: 0;
          border-radius: inherit;
          padding: 2px;
          background: linear-gradient(
            45deg,
            rgba(255, 255, 255, 0.7),
            rgba(255, 255, 255, 0.2),
            rgba(255, 255, 255, 0.7)
          );
          background-size: 200% 200%;
          animation: border-flow 2s linear infinite;
          -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
          -webkit-mask-composite: xor;
          mask-composite: exclude;
          pointer-events: none;
        }

        .glass-capsule,
        .voice-panel {
          --text-primary: #ffffff;
          --text-secondary: rgba(255, 255, 255, 0.8);
          --text-muted: rgba(255, 255, 255, 0.6);
        }

        .stable-button {
          background: #000000;
          border: 1px solid rgba(255, 255, 255, 0.5);
          transition: border-color 0.2s ease, background-color 0.2s ease;
          position: relative;
          isolation: isolate;
        }

        .stable-button:hover {
          background: rgba(255, 255, 255, 0.2);
          border-color: rgba(255, 255, 255, 1);
        }

        .stable-button:focus-visible,
        .voice-icon-btn:focus-visible,
        .voice-action:focus-visible {
          outline: 2px solid rgba(255, 255, 255, 0.8);
          outline-offset: 1px;
        }

        .voice-panel {
          background: rgba(0, 0, 0, 0.85);
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          border: 1px solid rgba(255, 255, 255, 0.25);
          border-radius: 16px;
          padding: 12px 14px;
          box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
          text-align: left;
          animation: voice-in 180ms ease-out;
        }

        .voice-panel-error {
          border-color: rgba(248, 113, 113, 0.45);
        }

        @keyframes voice-in {
          from { opacity: 0; transform: translateY(-4px); }
          to { opacity: 1; transform: none; }
        }

        .voice-icon-btn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 24px;
          height: 24px;
          border-radius: 8px;
          color: rgba(255, 255, 255, 0.65);
          transition: background-color 0.15s ease, color 0.15s ease;
        }

        .voice-icon-btn:hover {
          background: rgba(255, 255, 255, 0.15);
          color: #ffffff;
        }

        .voice-action {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          border-radius: 8px;
          border: 1px solid rgba(255, 255, 255, 0.35);
          padding: 4px 10px;
          font-size: 11px;
          line-height: 1;
          color: #ffffff;
          transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
        }

        .voice-action:hover {
          background: rgba(255, 255, 255, 0.2);
          border-color: #ffffff;
        }

        .voice-scroll {
          scrollbar-width: thin;
          scrollbar-color: rgba(255, 255, 255, 0.3) rgba(255, 255, 255, 0.06);
        }
        .voice-scroll::-webkit-scrollbar { width: 6px; }
        .voice-scroll::-webkit-scrollbar-track { background: rgba(255, 255, 255, 0.06); border-radius: 3px; }
        .voice-scroll::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.3); border-radius: 3px; }
        .voice-scroll::-webkit-scrollbar-thumb:hover { background: rgba(255, 255, 255, 0.45); }

        .rec-pulse { animation: rec-pulse 1.2s ease-in-out infinite; }
        @keyframes rec-pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.35; }
        }
      `}</style>

      <div className="text-xs text-white glass-capsule flex items-center justify-center gap-3 sm:gap-4 draggable-area rounded-full relative">
        {/* Logo + name */}
        <div className="flex items-center gap-2 sm:gap-3">
          <div className="logo-circle w-8 h-8 sm:w-9 sm:h-9 rounded-full flex items-center justify-center border-2 border-white">
            <img src={bitecodesLogo} alt="Bitecodes" className="w-full h-full object-contain scale-[1.3]" draggable={false} />
          </div>
          <span className="text-xs sm:text-sm font-semibold text-white whitespace-nowrap">
            Bitecodes&apos;s AI
          </span>
        </div>

        {/* Mode indicator (non-interactive; inside the content-protected window). */}
        <div
          className="flex items-center gap-1.5"
          title={
            mode === "online"
              ? "Online mode — OpenRouter. ⌘⌥⇧M to toggle."
              : "Offline mode — local Ollama. ⌘⌥⇧M to toggle."
          }
        >
          <span
            className={`inline-block w-2 h-2 rounded-full ${
              mode === "online" ? "bg-sky-400" : "bg-emerald-400"
            }`}
          />
          <span className="text-[11px] leading-none text-white/80 whitespace-nowrap">
            {mode === "online" ? "Online" : "Offline"}
          </span>
        </div>

        {/* Separator */}
        <div className="hidden sm:block h-6 w-px bg-white/20" />

        {/* Real-time meeting listening: click once to auto-transcribe & answer continuously */}
        {phase === "listening" ? (
          <div className="flex items-center gap-1.5" role="status" aria-live="polite">
            <button
              className="stable-button rounded-lg px-2.5 py-1 text-[11px] leading-none !bg-red-600 !border-red-400 text-white flex items-center gap-1.5"
              onClick={stopListening}
              type="button"
              title="Stop listening"
              aria-label="Stop listening"
            >
              <Square className="w-2.5 h-2.5 fill-current" />
              <span className="whitespace-nowrap">Stop</span>
            </button>
            <span className="text-[11px] leading-none text-red-300 tabular-nums whitespace-nowrap">
              <span className="rec-pulse mr-1 inline-block w-1.5 h-1.5 rounded-full bg-red-400 align-middle" />
              <span aria-hidden="true">{fmtClock(elapsed)}</span>
            </span>
            <LevelMeter level={level} />
            <button
              className="voice-icon-btn"
              onClick={cancelListening}
              type="button"
              title="Stop and discard (Esc)"
              aria-label="Discard recording"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : phase === "acquiring" ? (
          <div className="flex items-center gap-1.5">
            <span role="status" className="text-[11px]">Connecting audio…</span>
            <button className="voice-icon-btn" onClick={cancelListening} type="button" aria-label="Cancel audio request">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : phase === "transcribing" ? (
          <button
            className="stable-button rounded-lg px-2.5 py-1 text-[11px] leading-none text-white flex items-center gap-1.5 opacity-90"
            type="button"
            disabled
            role="status"
            aria-live="polite"
            aria-label="Transcribing recording"
          >
            <Loader2 className="w-3 h-3 animate-spin" />
            <span className="whitespace-nowrap">
              Transcribing… <span aria-hidden="true">{fmtClock(elapsed)}</span>
            </span>
          </button>
        ) : (
          <div className="flex items-center gap-1">
            <button
              className="stable-button rounded-lg px-2.5 py-1 text-[11px] leading-none text-white flex items-center gap-1.5"
              onClick={() => void startListening()}
              type="button"
              title="Listen to meeting audio and show live transcript + answers in real time"
              aria-label="Record voice"
            >
              <Radio className="w-3 h-3 text-emerald-400" />
              <span className="whitespace-nowrap">Listen</span>
            </button>
            <button
              className="rounded-md border border-white/20 px-1.5 py-1 text-[10px] leading-none text-white/75 hover:border-white/50 hover:text-white transition-colors"
              onClick={cycleSourceMode}
              type="button"
              title="Audio source: Meeting (opposite side), Meeting + Mic, or Mic only"
              aria-label={`Audio source: ${SOURCE_LABELS[sourceMode]}`}
            >
              {SOURCE_LABELS[sourceMode]}
            </button>
          </div>
        )}

        <button
          className="stable-button rounded-lg px-2.5 py-1 text-[11px] leading-none text-white"
          onClick={onChatToggle}
          type="button"
        >
          <span className="whitespace-nowrap">Chat</span>
        </button>

        <button
          className="stable-button rounded-full w-7 h-7 flex items-center justify-center text-white"
          onClick={onSettingsToggle}
          type="button"
          title="Settings"
          aria-label="Settings"
        >
          <Settings className="w-4 h-4" />
        </button>

        {/* Separator */}
        <div className="hidden sm:block h-6 w-px bg-white/20" />

        {/* Quit */}
        <button
          className="text-white/70 transition-colors hover:text-red-400 hover:cursor-pointer"
          title="Quit"
          aria-label="Quit"
          onClick={() => window.electronAPI.quitApp()}
        >
          <IoLogOutOutline className="w-4 h-4 sm:w-5 sm:h-5" />
        </button>
      </div>

      {/* Error card — distinct from live meeting panel, with a recovery action. */}
      {voiceError && (
        <div
          className="voice-panel voice-panel-error mt-3 w-[420px] max-w-[calc(100vw-16px)] text-white"
          role="alert"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-red-400" />
            <span className="text-[11px] font-semibold uppercase tracking-wide text-red-300">
              {voiceError.kind === "mic" ? "Audio unavailable" : "Transcription failed"}
            </span>
            <button
              className="voice-icon-btn ml-auto"
              onClick={() => setVoiceError(null)}
              type="button"
              title="Dismiss"
              aria-label="Dismiss error"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-white/85">{voiceError.message}</p>
          <div className="mt-2.5 flex items-center gap-2">
            {voiceError.kind === "mic" ? (
              <button
                className="voice-action"
                onClick={() => void window.electronAPI.openPrivacySettings("microphone")}
                type="button"
              >
                Open microphone settings
              </button>
            ) : (
              <button
                className="voice-action"
                onClick={() => void startListening()}
                type="button"
              >
                <Mic className="w-3 h-3" />
                Try again
              </button>
            )}
          </div>
        </div>
      )}

      {/* Live meeting transcript + real-time streaming answer panel */}
      {showLivePanel && (
        <div
          className="voice-panel mt-3 w-[420px] max-w-[calc(100vw-16px)] text-white"
          role="status"
          aria-live="polite"
        >
          <div className="flex items-center gap-2">
            <span
              className={`inline-block w-2 h-2 rounded-full shrink-0 ${
                phase === "listening" ? "rec-pulse bg-emerald-400" : "bg-white/40"
              }`}
            />
            <span className="text-[11px] font-semibold uppercase tracking-wide text-white/90">
              {phase === "listening" ? `Live · ${activeSourceLabel}` : "Meeting transcript"}
            </span>
            {hasResumeContext && (
              <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] text-sky-300">
                Resume
              </span>
            )}
            <div className="ml-auto flex items-center gap-1">
              {(utterances.length > 0 || Boolean(answerState?.text)) && (
                <button
                  className="voice-action"
                  onClick={() => void handleCopy()}
                  type="button"
                  title="Copy transcript and answer"
                  aria-label="Copy transcript"
                >
                  {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  {copied ? "Copied" : "Copy"}
                </button>
              )}
              <button
                className="voice-icon-btn"
                onClick={dismissPanel}
                type="button"
                title="Dismiss"
                aria-label="Dismiss transcript"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div
            ref={transcriptScrollRef}
            className="voice-scroll mt-2 max-h-36 space-y-1.5 overflow-y-auto pr-1.5"
          >
            {utterances.length === 0 ? (
              <p className="text-xs text-white/55">
                {phase === "listening"
                  ? "Listening for speech from the meeting…"
                  : "No speech transcribed yet."}
              </p>
            ) : (
              utterances.map((item) => (
                <div key={item.id} className="select-text text-[12px] leading-relaxed text-white/90">
                  <span className="mr-1.5 text-[10px] text-white/40 tabular-nums">{fmtTime(item.at)}</span>
                  <span className="whitespace-pre-wrap break-words">{item.text}</span>
                </div>
              ))
            )}
            {transcribingCount > 0 && (
              <div className="flex items-center gap-1.5 text-[11px] text-white/60">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>Transcribing speech…</span>
              </div>
            )}
          </div>

          {(answerState || phase === "listening") && (
            <div className="mt-2.5 border-t border-white/15 pt-2">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-white/55">
                  Live answer
                </span>
                {answerState?.streaming && (
                  <Loader2 className="h-3 w-3 animate-spin text-sky-400" aria-label="Generating answer" />
                )}
              </div>
              <div className="voice-scroll mt-1 max-h-56 overflow-y-auto pr-1.5 select-text break-words text-[13px] leading-relaxed text-white">
                {answerState?.error ? (
                  <p className="text-xs text-red-300">{answerState.error}</p>
                ) : answerState?.text ? (
                  <MessageRenderer text={answerState.text} />
                ) : answerState?.streaming ? (
                  <span className="text-xs text-white/60">Preparing answer…</span>
                ) : (
                  <span className="text-xs text-white/50">
                    Answers stream here automatically as the speaker talks.
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default QueueCommands
