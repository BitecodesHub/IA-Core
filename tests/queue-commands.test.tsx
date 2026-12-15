import React from "react"
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import QueueCommands from "../src/components/Queue/QueueCommands"

function renderBar(overrides: Partial<React.ComponentProps<typeof QueueCommands>> = {}) {
  const onChatToggle = vi.fn()
  const onSettingsToggle = vi.fn()
  const view = render(
    <QueueCommands
      screenshots={[]}
      mode="offline"
      onChatToggle={onChatToggle}
      onSettingsToggle={onSettingsToggle}
      {...overrides}
    />
  )
  return { ...view, onChatToggle, onSettingsToggle }
}

describe("QueueCommands (main capsule)", () => {
  it("shows a Settings button that opens settings", async () => {
    const user = userEvent.setup()
    const { onSettingsToggle } = renderBar()
    const btn = screen.getByRole("button", { name: /settings/i })
    await user.click(btn)
    expect(onSettingsToggle).toHaveBeenCalledOnce()
  })

  it("shows a Chat button that toggles chat", async () => {
    const user = userEvent.setup()
    const { onChatToggle } = renderBar()
    await user.click(screen.getByRole("button", { name: /^chat$/i }))
    expect(onChatToggle).toHaveBeenCalledOnce()
  })

  it("does NOT show the '?' help button", () => {
    renderBar()
    expect(screen.queryByRole("button", { name: "?" })).not.toBeInTheDocument()
    expect(screen.queryByText("?")).not.toBeInTheDocument()
  })

  it("does NOT show the Show/Hide control or shortcut hints", () => {
    renderBar()
    expect(screen.queryByText(/show\/hide/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/keyboard shortcuts/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/toggle window/i)).not.toBeInTheDocument()
    expect(screen.queryByText("⌘")).not.toBeInTheDocument()
    expect(screen.queryByText("B")).not.toBeInTheDocument()
  })

  it("still shows the mode indicator", () => {
    renderBar({ mode: "online" })
    expect(screen.getByText(/online/i)).toBeInTheDocument()
  })
})

// --- Live meeting & voice flow ----------------------------------------------

class MockMediaRecorder {
  static isTypeSupported = vi.fn(() => true)
  state: "inactive" | "recording" = "inactive"
  mimeType: string
  ondataavailable: ((e: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  constructor(_stream: unknown, opts?: { mimeType?: string }) {
    this.mimeType = opts?.mimeType ?? "audio/webm"
  }
  start() {
    this.state = "recording"
  }
  stop() {
    if (this.state === "inactive") return
    this.state = "inactive"
    this.ondataavailable?.({ data: new Blob([new Uint8Array(4096)], { type: this.mimeType }) })
    this.onstop?.()
  }
}

function makeTone(len: number, amp: number): Float32Array {
  const out = new Float32Array(len)
  for (let i = 0; i < len; i++) out[i] = Math.sin(i * 0.25) * amp
  return out
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe("QueueCommands live meeting flow", () => {
  const micTrack = { stop: vi.fn(), kind: "audio" }
  const displayAudioTrack = { stop: vi.fn(), kind: "audio" }
  const displayVideoTrack = { stop: vi.fn(), kind: "video" }
  const getUserMedia = vi.fn()
  const getDisplayMedia = vi.fn()
  let api: Record<string, ReturnType<typeof vi.fn>>
  const origMediaRecorder = (globalThis as any).MediaRecorder
  const origMediaDevices = (navigator as any).mediaDevices
  const origAudioContext = (window as any).AudioContext

  beforeEach(() => {
    micTrack.stop.mockClear()
    displayAudioTrack.stop.mockClear()
    displayVideoTrack.stop.mockClear()
    getUserMedia.mockReset().mockResolvedValue({
      getTracks: () => [micTrack],
      getAudioTracks: () => [micTrack],
    })
    getDisplayMedia.mockReset().mockResolvedValue({
      getTracks: () => [displayVideoTrack, displayAudioTrack],
      getVideoTracks: () => [displayVideoTrack],
      getAudioTracks: () => [displayAudioTrack],
      removeTrack: vi.fn(),
    })

    api = {
      analyzeAudioFromBase64: vi.fn(async () => ({
        text: "Hello from the test mic.",
        analysis: "Greet the caller back.",
        timestamp: Date.now(),
      })),
      transcribeAudioChunk: vi.fn(async () => ({
        text: "How do you handle database sharding?",
        timestamp: Date.now(),
      })),
      meetingChatStream: vi.fn((_msg, handlers) => {
        handlers.onToken?.("Use consistent hashing ")
        handlers.onToken?.("with shard keys.")
        handlers.onDone?.("Use consistent hashing with shard keys.")
        return vi.fn()
      }),
      chatStream: vi.fn((_msg, handlers) => {
        handlers.onToken?.("Use consistent hashing ")
        handlers.onToken?.("with shard keys.")
        handlers.onDone?.("Use consistent hashing with shard keys.")
        return vi.fn()
      }),
      cancelAudioTranscription: vi.fn(),
      copyToClipboard: vi.fn(async () => ({ ok: true })),
      openPrivacySettings: vi.fn(async () => ({ ok: true })),
      quitApp: vi.fn(async () => {}),
    }
    Object.assign((window as any).electronAPI, api)
    ;(globalThis as any).MediaRecorder = MockMediaRecorder
    ;(navigator as any).mediaDevices = { getUserMedia, getDisplayMedia }
    delete (window as any).AudioContext
  })

  afterEach(() => {
    ;(globalThis as any).MediaRecorder = origMediaRecorder
    if (origMediaDevices === undefined) delete (navigator as any).mediaDevices
    else (navigator as any).mediaDevices = origMediaDevices
    if (origAudioContext === undefined) delete (window as any).AudioContext
    else (window as any).AudioContext = origAudioContext
  })

  it("captures opposite-side meeting audio and streams live transcript + answer without stopping", async () => {
    let processorCallback: ((ev: any) => void) | null = null
    class MockAudioContext {
      sampleRate = 16000
      state = "running"
      destination = {}
      resume = vi.fn(async () => {})
      close = vi.fn(async () => {})
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn() })
      createMediaStreamSource = () => ({ connect: vi.fn() })
      createAnalyser = () => ({
        fftSize: 512,
        connect: vi.fn(),
        getByteTimeDomainData: (arr: Uint8Array) => arr.fill(128),
      })
      createScriptProcessor = () => {
        const node = {
          connect: vi.fn(),
          disconnect: vi.fn(),
          set onaudioprocess(fn: ((ev: any) => void) | null) {
            processorCallback = fn
          },
          get onaudioprocess() {
            return processorCallback
          },
        }
        return node
      }
    }
    ;(window as any).AudioContext = MockAudioContext

    const user = userEvent.setup()
    renderBar()

    // Click once to start listening
    await user.click(screen.getByRole("button", { name: /record voice/i }))
    expect(await screen.findByRole("button", { name: /stop listening/i })).toBeInTheDocument()
    // Video track is stopped immediately; loopback audio stays live without requiring mic.
    expect(displayVideoTrack.stop).toHaveBeenCalledOnce()
    expect(displayAudioTrack.stop).not.toHaveBeenCalled()
    expect(getUserMedia).not.toHaveBeenCalled()
    expect(screen.getByText(/Live · Meeting audio/i)).toBeInTheDocument()

    // Simulate incoming multi-part long question followed by silence pauses while STILL listening
    api.transcribeAudioChunk
      .mockResolvedValueOnce({
        text: "Suppose you have a high-traffic service and",
        timestamp: Date.now(),
      })
      .mockResolvedValueOnce({
        text: "how do you handle database sharding?",
        timestamp: Date.now(),
      })

    await act(async () => {
      processorCallback!({ inputBuffer: { getChannelData: () => makeTone(10000, 0.2) } })
      processorCallback!({ inputBuffer: { getChannelData: () => new Float32Array(24000) } }) // 1500ms silence
      processorCallback!({ inputBuffer: { getChannelData: () => makeTone(10000, 0.2) } })
      processorCallback!({ inputBuffer: { getChannelData: () => new Float32Array(24000) } }) // 1500ms silence
    })

    // Both halves stitch into ONE complete question turn and stream the full-context answer WITHOUT stopping
    const mergedText = "Suppose you have a high-traffic service and how do you handle database sharding?"
    expect(await screen.findByText(mergedText)).toBeInTheDocument()
    expect(await screen.findByText("Use consistent hashing with shard keys.")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /stop listening/i })).toBeInTheDocument()
    expect(api.transcribeAudioChunk).toHaveBeenCalledTimes(2)
    expect(api.meetingChatStream).toHaveBeenCalledOnce()
    expect(api.meetingChatStream.mock.calls[0][0]).toContain(mergedText)

    // Copy works and panel persists after stopping until dismissed
    await user.click(screen.getByRole("button", { name: /copy transcript/i }))
    expect(api.copyToClipboard).toHaveBeenCalledWith(
      expect.stringContaining(mergedText)
    )

    await user.click(screen.getByRole("button", { name: /stop listening/i }))
    expect(displayAudioTrack.stop).toHaveBeenCalled()
    expect(screen.getByText(mergedText)).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /dismiss transcript/i }))
    expect(screen.queryByText(mergedText)).not.toBeInTheDocument()
  })

  it("falls back to microphone + MediaRecorder when loopback and ScriptProcessor are unavailable", async () => {
    delete (navigator as any).mediaDevices.getDisplayMedia
    const user = userEvent.setup()
    renderBar()

    await user.click(screen.getByRole("button", { name: /record voice/i }))
    await screen.findByRole("button", { name: /stop listening/i })
    await act(() => sleep(850))
    await user.click(screen.getByRole("button", { name: /stop listening/i }))

    expect(await screen.findByText("Hello from the test mic.")).toBeInTheDocument()
    expect(screen.getByText("Greet the caller back.")).toBeInTheDocument()
    expect(micTrack.stop).toHaveBeenCalled()
  }, 15000)

  it("discards a session via Escape without transcribing", async () => {
    const user = userEvent.setup()
    renderBar()
    await user.click(screen.getByRole("button", { name: /record voice/i }))
    await screen.findByRole("button", { name: /stop listening/i })
    await user.keyboard("{Escape}")
    expect(await screen.findByRole("button", { name: /record voice/i })).toBeInTheDocument()
    expect(displayAudioTrack.stop).toHaveBeenCalled()
    expect(api.transcribeAudioChunk).not.toHaveBeenCalled()
    expect(api.analyzeAudioFromBase64).not.toHaveBeenCalled()
  })

  it("releases audio tracks that arrive after unmount", async () => {
    delete (navigator as any).mediaDevices.getDisplayMedia
    let resolve!: (stream: any) => void
    getUserMedia.mockImplementation(() => new Promise((done) => { resolve = done }))
    const user = userEvent.setup()
    const view = renderBar()
    await user.click(screen.getByRole("button", { name: /record voice/i }))
    view.unmount()
    await act(async () => {
      resolve({ getTracks: () => [micTrack], getAudioTracks: () => [micTrack] })
    })
    expect(micTrack.stop).toHaveBeenCalledOnce()
  })

  it("offers microphone settings when both loopback and mic access are blocked", async () => {
    delete (navigator as any).mediaDevices.getDisplayMedia
    getUserMedia.mockRejectedValue(Object.assign(new Error("denied"), { name: "NotAllowedError" }))
    const user = userEvent.setup()
    renderBar()
    await user.click(screen.getByRole("button", { name: /record voice/i }))
    expect(await screen.findByText(/microphone access is blocked/i)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /open microphone settings/i }))
    expect(api.openPrivacySettings).toHaveBeenCalledWith("microphone")
  })
})
