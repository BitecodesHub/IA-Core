import React from "react"
import { describe, expect, it, vi } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  buildMeetingProviderConfig,
  pickBestMeetingModel,
  resolveMeetingProviderSpec,
} from "../electron/llm/meetingKey"
import MeetingKeySection from "../src/components/Settings/MeetingKeySection"

describe("meetingKey resolution", () => {
  it("detects provider from standard API key prefixes and defaults unknown keys to Groq", () => {
    expect(resolveMeetingProviderSpec("gsk_abc123").id).toBe("groq")
    expect(resolveMeetingProviderSpec("AIzaSyTest").id).toBe("gemini")
    expect(resolveMeetingProviderSpec("sk-or-v1-test").id).toBe("openrouter")
    expect(resolveMeetingProviderSpec("nvapi-test").id).toBe("nvidia")
    expect(resolveMeetingProviderSpec("sk-proj-test").id).toBe("openai")
    expect(resolveMeetingProviderSpec("custom-key").id).toBe("groq")
  })

  it("selects the fastest preferred chat model and ignores non-chat models", () => {
    const spec = resolveMeetingProviderSpec("gsk_test")
    const model = pickBestMeetingModel(
      [
        { providerId: "groq", name: "whisper-large-v3", vision: false, capabilities: ["text"] },
        { providerId: "groq", name: "qwen/qwen3.8-27b", vision: false, capabilities: ["text"] },
        { providerId: "groq", name: "openai/gpt-oss-120b", vision: false, capabilities: ["text"] },
      ],
      spec
    )
    expect(model).toBe("openai/gpt-oss-120b")

    const cfg = buildMeetingProviderConfig(spec)
    expect(cfg.endpoint).toBe("https://api.groq.com/openai/v1")
    expect(cfg.allowRemote).toBe(true)
  })

  it("prefers newer Flash chat models when preferred Gemini IDs are absent", () => {
    const spec = resolveMeetingProviderSpec("AIzaTest")
    const model = pickBestMeetingModel(
      [
        { providerId: "gemini", name: "gemini-3.8-pro", vision: true, capabilities: ["text", "vision"] },
        { providerId: "gemini", name: "gemini-3.8-flash", vision: true, capabilities: ["text", "vision"] },
      ],
      spec
    )
    expect(model).toBe("gemini-3.8-flash")
  })
})

describe("MeetingKeySection UI", () => {
  it("stores, tests, and clears the dedicated meeting key", async () => {
    const user = userEvent.setup()
    const api = window.electronAPI as any
    api.getMeetingKeyStatus = vi.fn(async () => ({
      hasKey: false,
      secureStorageAvailable: true,
    }))
    api.setMeetingKey = vi.fn(async (key: string) => ({
      ok: true,
      hasKey: Boolean(key.trim()),
      providerName: key.trim() ? "Groq" : undefined,
    }))
    api.testMeetingKey = vi.fn(async () => ({
      ok: true,
      providerName: "Groq",
      model: "openai/gpt-oss-120b",
      latencyMs: 95,
    }))

    render(<MeetingKeySection />)
    const section = await screen.findByRole("region", { name: /Meeting key settings/i })
    const input = within(section).getByLabelText("Meeting key")

    // Test draft before saving
    await user.type(input, "gsk_test_key_123")
    await user.click(within(section).getByRole("button", { name: /^Test$/i }))
    expect(api.testMeetingKey).toHaveBeenCalledWith("gsk_test_key_123")
    expect(
      await within(section).findByText(/Connected via Groq \(openai\/gpt-oss-120b · 95 ms\)/i)
    ).toBeInTheDocument()

    // Save the key
    await user.click(within(section).getByRole("button", { name: /^Save$/i }))
    await waitFor(() => expect(api.setMeetingKey).toHaveBeenCalledWith("gsk_test_key_123"))
    expect(await within(section).findByText(/Stored \(Groq\)/i)).toBeInTheDocument()

    // Test stored key with empty input
    await user.click(within(section).getByRole("button", { name: /^Test$/i }))
    expect(api.testMeetingKey).toHaveBeenLastCalledWith(undefined)

    // Clear stored key
    await user.click(within(section).getByRole("button", { name: /^Clear$/i }))
    await waitFor(() => expect(api.setMeetingKey).toHaveBeenLastCalledWith(""))
    expect(await within(section).findByText("Not set")).toBeInTheDocument()
  })
})
