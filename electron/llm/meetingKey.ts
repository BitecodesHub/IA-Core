// Pure helpers for resolving a standalone Meeting API key to an OpenAI-compatible
// provider endpoint and selecting the fastest reliable chat model for real-time
// meeting answers. Zero Electron imports so it is unit-testable.

import type { AiProviderSettings } from "../config/schema"
import { isChatModel, rankModelCapability } from "./modelFit"
import type { ModelInfo } from "./providers"

export const MEETING_SECRET_ID = "meeting"

export interface MeetingProviderSpec {
  id: string
  name: string
  endpoint: string
  preferredModels: string[]
}

const SPECS: Record<string, MeetingProviderSpec> = {
  groq: {
    id: "groq",
    name: "Groq",
    endpoint: "https://api.groq.com/openai/v1",
    preferredModels: [
      "openai/gpt-oss-120b",
      "qwen/qwen3.8-27b",
      "openai/gpt-oss-20b",
      "llama-3.3-70b-versatile",
      "llama-3.1-8b-instant",
    ],
  },
  gemini: {
    id: "gemini",
    name: "Google Gemini",
    endpoint: "https://generativelanguage.googleapis.com/v1beta/openai",
    preferredModels: [
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "gemini-2.0-flash",
    ],
  },
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    endpoint: "https://openrouter.ai/api/v1",
    preferredModels: [
      "openai/gpt-oss-120b",
      "anthropic/claude-sonnet-5",
      "google/gemma-4-31b-it:free",
    ],
  },
  nvidia: {
    id: "nvidia",
    name: "NVIDIA NIM",
    endpoint: "https://integrate.api.nvidia.com/v1",
    preferredModels: [
      "openai/gpt-oss-20b",
      "meta/llama-3.3-70b-instruct",
    ],
  },
  openai: {
    id: "openai",
    name: "OpenAI",
    endpoint: "https://api.openai.com/v1",
    preferredModels: [
      "gpt-4o-mini",
      "gpt-4.1-mini",
      "gpt-4o",
    ],
  },
}

/**
 * Infer the provider endpoint from an API key's standard prefix, defaulting to
 * Groq (the lowest-latency free-tier option for live meetings).
 */
export function resolveMeetingProviderSpec(apiKey: string): MeetingProviderSpec {
  const k = apiKey.trim()
  if (k.startsWith("gsk_")) return SPECS.groq
  if (k.startsWith("AIza")) return SPECS.gemini
  if (k.startsWith("sk-or-")) return SPECS.openrouter
  if (k.startsWith("nvapi-")) return SPECS.nvidia
  if (k.startsWith("sk-")) return SPECS.openai
  return SPECS.groq
}

export function buildMeetingProviderConfig(spec: MeetingProviderSpec): AiProviderSettings {
  return {
    id: `meeting-${spec.id}`,
    name: spec.name,
    type: "openai-compatible",
    enabled: true,
    endpoint: spec.endpoint,
    allowRemote: true,
    apiKeyRequired: true,
    lowModel: spec.preferredModels[0] ?? "",
    highModel: spec.preferredModels[0] ?? "",
    visionModel: "",
    fallbackModels: [],
    temperature: 0.4,
    topP: 0.9,
    topK: 40,
    numCtx: 4096,
    numPredict: 1024,
    timeoutMs: 30_000,
    keepAlive: "30m",
  }
}

/**
 * Pick the best fast conversational model from a discovered catalog.
 */
export function pickBestMeetingModel(discovered: ModelInfo[], spec: MeetingProviderSpec): string {
  const chatModels = discovered.filter((m) => isChatModel(m.name))
  const byName = new Map(chatModels.map((m) => [m.name, m]))

  for (const preferred of spec.preferredModels) {
    if (byName.has(preferred)) return preferred
  }

  // For Gemini, prefer any current Flash model over heavier/preview variants for low latency.
  if (spec.id === "gemini") {
    const flash = chatModels
      .filter((m) => /flash/i.test(m.name) && !/image|audio|tts/i.test(m.name))
      .sort((a, b) => rankModelCapability(a.name) - rankModelCapability(b.name) || a.name.localeCompare(b.name))
    if (flash.length > 0) return flash[0].name
  }

  if (chatModels.length > 0) {
    const sorted = [...chatModels].sort(
      (a, b) => rankModelCapability(a.name) - rankModelCapability(b.name) || a.name.localeCompare(b.name)
    )
    return sorted[0].name
  }

  return spec.preferredModels[0] ?? ""
}
