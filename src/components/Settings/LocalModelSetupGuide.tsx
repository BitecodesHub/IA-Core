import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Check, ChevronDown, Copy, Download, RefreshCw, Server, Sparkles } from "lucide-react"
import type { ModelInfo } from "../../../electron/llm/providers"

interface LocalSystemProfile {
  platform: string
  architecture: string
  cpuModel: string
  logicalCores: number
  totalMemoryBytes: number
}

type CheckState = "checking" | "unreachable" | "empty" | "no-vision" | "ready"

interface LocalModelSetupGuideProps {
  selectedVisionModel: string
  onSetVisionModel: (model: string) => void
}

function recommendationFor(memoryGiB: number) {
  if (memoryGiB >= 48) return { model: "qwen2.5vl:32b", download: "about 21 GB" }
  if (memoryGiB >= 16) return { model: "qwen2.5vl:7b", download: "about 6 GB" }
  return { model: "qwen2.5vl:3b", download: "about 3.2 GB" }
}

function formatComputer(profile: LocalSystemProfile | null): string {
  if (!profile) return "Checking this computer…"
  const memoryGiB = Math.round(profile.totalMemoryBytes / 1024 ** 3)
  const cpu = profile.cpuModel.trim()
  return `${memoryGiB} GB RAM · ${profile.logicalCores} logical cores${cpu ? ` · ${cpu}` : ` · ${profile.architecture}`}`
}

const LocalModelSetupGuide: React.FC<LocalModelSetupGuideProps> = ({
  selectedVisionModel,
  onSetVisionModel,
}) => {
  const [profile, setProfile] = useState<LocalSystemProfile | null>(null)
  const [models, setModels] = useState<ModelInfo[]>([])
  const [state, setState] = useState<CheckState>("checking")
  const [detail, setDetail] = useState("")
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState(false)
  const requestRef = useRef(0)

  const memoryGiB = profile ? profile.totalMemoryBytes / 1024 ** 3 : 0
  const recommendation = useMemo(() => recommendationFor(memoryGiB), [memoryGiB])
  const pullCommand = `ollama pull ${recommendation.model}`
  const installedVisionModels = models.filter((model) => model.vision)
  const configuredRecommendation = installedVisionModels.find(
    (model) => model.name === recommendation.model
  )
  const setupModel = configuredRecommendation ?? installedVisionModels[0]

  const refresh = useCallback(async () => {
    const request = ++requestRef.current
    setBusy(true)
    setState("checking")
    setDetail("")
    setNotice("")
    try {
      // Ollama is a local/private provider; this never contacts a remote service.
      const result = await window.electronAPI.getAiProviderModels("ollama")
      if (request !== requestRef.current) return
      if (!result.ok) {
        setModels([])
        setState("unreachable")
        setDetail(result.error ?? "Ollama did not respond at its configured address.")
      } else {
        setModels(result.models)
        setState(
          result.models.length === 0
            ? "empty"
            : result.models.some((model) => model.vision)
              ? "ready"
              : "no-vision"
        )
      }
    } catch (error: any) {
      if (request !== requestRef.current) return
      setModels([])
      setState("unreachable")
      setDetail(error?.message ?? "Ollama did not respond at its configured address.")
    } finally {
      if (request === requestRef.current) setBusy(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    window.electronAPI.getLocalSystemProfile().then((result) => {
      if (!cancelled) setProfile(result)
    }).catch(() => {
      // The guide still works without hardware data; use the smallest model.
    })
    void refresh()
    return () => {
      cancelled = true
      requestRef.current++
    }
  }, [refresh])

  const status = {
    checking: { text: "Checking Ollama…", cls: "text-white/60" },
    unreachable: { text: "Ollama not reachable", cls: "text-amber-300" },
    empty: { text: "Connected · no models installed", cls: "text-amber-300" },
    "no-vision": { text: "Connected · vision model needed", cls: "text-amber-300" },
    ready: { text: `Ready · ${installedVisionModels.length} vision model${installedVisionModels.length === 1 ? "" : "s"}`, cls: "text-green-300" },
  }[state]

  const copyCommand = async () => {
    const result = await window.electronAPI.copyToClipboard(pullCommand)
    setNotice(result.ok ? "Command copied." : (result.error ?? "Could not copy the command."))
  }

  const openDownloadPage = async () => {
    const result = await window.electronAPI.openOllamaDownloadPage()
    if (!result.ok) setNotice(result.error ?? "Could not open the Ollama download page.")
  }

  const title = profile
    ? `Local setup · ${Math.round(memoryGiB)} GB RAM · ${recommendation.model}`
    : "Local model setup"

  return (
    <details className="border border-white/15 rounded-md p-2.5 text-xs">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <Server className="h-3.5 w-3.5 shrink-0 text-white/60" />
          <span className="truncate font-medium">{title}</span>
        </span>
        <span className={`flex shrink-0 items-center gap-1 ${status.cls}`} role="status" aria-live="polite">
          {state === "ready" && <Check className="h-3 w-3" />}
          {status.text}
          <ChevronDown className="h-3 w-3 text-white/50" />
        </span>
      </summary>

      <div className="mt-2 space-y-2 border-t border-white/10 pt-2">
        <div className="text-[11px] text-white/65" title={profile?.cpuModel}>
          Detected hardware: {formatComputer(profile)}
        </div>
        <div className="flex items-start gap-1.5 text-[11px] text-white/70">
          <Sparkles className="mt-0.5 h-3 w-3 shrink-0 text-white/50" />
          <span>
            Suggested vision model: <span className="text-white">{recommendation.model}</span> ({recommendation.download} download).
            {memoryGiB > 0 && memoryGiB < 8 && " This is the smallest option; speed and memory use may be tight."}
          </span>
        </div>
        <div className="text-[10px] text-white/45">
          Estimate uses system RAM only; GPU availability is not detected. If Ollama runs on another computer, use that computer’s memory. Qwen2.5-VL requires Ollama 0.7.0 or newer.
        </div>

        {state === "unreachable" ? (
          <div className="space-y-1.5 rounded border border-white/10 p-2">
            <div className="text-[11px] text-white/75">
              Install Ollama, open it so its local service is running, then check again.
            </div>
            {detail && <div className="break-words text-[10px] text-white/45">{detail}</div>}
            <button type="button" onClick={openDownloadPage} className="rounded border border-white/30 px-2 py-1 hover:bg-white/10">
              <Download className="mr-1 inline h-3 w-3" />Download Ollama
            </button>
          </div>
        ) : (state === "empty" || state === "no-vision") ? (
          <div className="space-y-1.5 rounded border border-white/10 p-2">
            <div className="text-[11px] text-white/75">
              {state === "empty" ? "Ollama is running. Install a vision model to analyze screenshots." : "Your installed models are text-only. Add a vision model for screenshot analysis."}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <code className="rounded bg-white/10 px-1.5 py-1 text-[10px]">{pullCommand}</code>
              <button type="button" onClick={copyCommand} className="rounded border border-white/30 px-2 py-1 hover:bg-white/10">
                <Copy className="mr-1 inline h-3 w-3" />Copy command
              </button>
              <button type="button" onClick={() => void refresh()} disabled={busy} className="rounded border border-white/30 px-2 py-1 hover:bg-white/10 disabled:opacity-50">
                <RefreshCw className={`mr-1 inline h-3 w-3 ${busy ? "animate-spin" : ""}`} />Check again
              </button>
            </div>
            <div className="text-[10px] text-white/45">Run the command in Terminal / PowerShell. The model downloads from Ollama; refresh here when it finishes.</div>
          </div>
        ) : state === "ready" ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-white/10 p-2">
            <span className="min-w-0 text-[11px] text-white/75">
              {setupModel ? `Available for screenshots: ${setupModel.name}` : "A vision model is installed."}
              {setupModel && setupModel.name !== recommendation.model && " The RAM-based suggestion is not installed yet."}
            </span>
            <div className="flex shrink-0 gap-1.5">
              <button type="button" onClick={() => void refresh()} disabled={busy} title="Refresh local model list" className="rounded border border-white/30 px-2 py-1 hover:bg-white/10 disabled:opacity-50">
                <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
              </button>
              {setupModel && selectedVisionModel !== setupModel.name && (
                <button type="button" onClick={() => onSetVisionModel(setupModel.name)} className="rounded border border-white/40 px-2 py-1 hover:bg-white/10">
                  Use for screenshots
                </button>
              )}
              {setupModel && selectedVisionModel === setupModel.name && (
                <span className="flex items-center gap-1 text-[10px] text-green-300"><Check className="h-3 w-3" />Selected</span>
              )}
            </div>
          </div>
        ) : null}

        {notice && <div role="status" className="text-[10px] text-white/65">{notice}</div>}
      </div>
    </details>
  )
}

export default LocalModelSetupGuide
