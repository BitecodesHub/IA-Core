import React, { useEffect, useRef, useState } from "react"
import { KeyRound, ShieldCheck, Wifi } from "lucide-react"
import { matchesSetting } from "../../lib/modelOptions"

interface MeetingKeySectionProps {
  search?: string
}

const MeetingKeySection: React.FC<MeetingKeySectionProps> = ({ search = "" }) => {
  const [hasKey, setHasKey] = useState(false)
  const [providerName, setProviderName] = useState<string | undefined>(undefined)
  const [secureAvailable, setSecureAvailable] = useState(true)
  const [draft, setDraft] = useState("")
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err" | "info"; text: string } | null>(null)
  const requestRef = useRef(0)

  useEffect(() => {
    let cancelled = false
    window.electronAPI
      .getMeetingKeyStatus?.()
      .then((res) => {
        if (cancelled || !res) return
        setHasKey(res.hasKey)
        setProviderName(res.providerName)
        setSecureAvailable(res.secureStorageAvailable)
      })
      .catch(() => {})
    return () => {
      cancelled = true
      requestRef.current++
    }
  }, [])

  if (
    search.trim() &&
    !matchesSetting("Meeting key live voice groq gemini openrouter nvidia", search)
  ) {
    return null
  }

  const saveKey = async () => {
    if (saving) return
    const req = ++requestRef.current
    setSaving(true)
    setStatusMsg(null)
    try {
      const res = await window.electronAPI.setMeetingKey(draft)
      if (req !== requestRef.current) return
      if (res.ok) {
        setHasKey(res.hasKey)
        setProviderName(res.providerName)
        setDraft("")
        setStatusMsg({
          kind: "ok",
          text: res.hasKey
            ? `Meeting key saved${res.providerName ? ` (${res.providerName})` : ""}.`
            : "Meeting key cleared.",
        })
      } else {
        setStatusMsg({ kind: "err", text: res.error ?? "Could not save meeting key." })
      }
    } catch (err: any) {
      if (req === requestRef.current) {
        setStatusMsg({ kind: "err", text: err?.message ?? "Could not save meeting key." })
      }
    } finally {
      if (req === requestRef.current) setSaving(false)
    }
  }

  const clearKey = async () => {
    if (saving) return
    const req = ++requestRef.current
    setSaving(true)
    setStatusMsg(null)
    try {
      const res = await window.electronAPI.setMeetingKey("")
      if (req !== requestRef.current) return
      setHasKey(res.hasKey)
      setProviderName(res.providerName)
      setDraft("")
      setStatusMsg({ kind: "info", text: "Meeting key removed. Live meetings will use your active provider." })
    } catch (err: any) {
      if (req === requestRef.current) {
        setStatusMsg({ kind: "err", text: err?.message ?? "Could not remove meeting key." })
      }
    } finally {
      if (req === requestRef.current) setSaving(false)
    }
  }

  const testKey = async () => {
    if (testing) return
    const req = ++requestRef.current
    setTesting(true)
    setStatusMsg({ kind: "info", text: "Testing meeting key…" })
    try {
      const candidate = draft.trim() ? draft.trim() : undefined
      const res = await window.electronAPI.testMeetingKey(candidate)
      if (req !== requestRef.current) return
      if (res.ok) {
        setStatusMsg({
          kind: "ok",
          text: `Connected via ${res.providerName ?? "provider"}${res.model ? ` (${res.model}` : ""}${typeof res.latencyMs === "number" ? ` · ${res.latencyMs} ms` : ""}${res.model ? ")" : ""}.`,
        })
      } else {
        setStatusMsg({
          kind: "err",
          text: res.error ?? "Meeting key test failed.",
        })
      }
    } catch (err: any) {
      if (req === requestRef.current) {
        setStatusMsg({ kind: "err", text: err?.message ?? "Meeting key test failed." })
      }
    } finally {
      if (req === requestRef.current) setTesting(false)
    }
  }

  return (
    <section
      aria-label="Meeting key settings"
      className="border border-white/15 rounded-md p-2.5 space-y-2 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-white">
          <KeyRound className="w-3.5 h-3.5 text-emerald-400" />
          <span>Meeting key</span>
        </div>
        <span className={`text-[11px] flex items-center gap-1 ${hasKey ? "text-green-400" : "text-white/50"}`}>
          {hasKey ? (
            <>
              <ShieldCheck className="w-3 h-3" />
              {providerName ? `Stored (${providerName})` : "Stored"}
            </>
          ) : (
            "Not set"
          )}
        </span>
      </div>

      <p className="text-[11px] text-white/55">
        Dedicated API key for real-time meeting answers (supports Groq <code className="text-white/75">gsk_…</code>, Gemini <code className="text-white/75">AIza…</code>, OpenRouter, NVIDIA, or OpenAI).
      </p>

      {!secureAvailable && (
        <div className="text-[11px] text-amber-300">
          OS secure storage is unavailable in this session; key cannot be persisted.
        </div>
      )}

      <div className="flex items-center gap-1.5">
        <input
          type="password"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={hasKey ? "•••••••• (stored — paste to replace)" : "Paste meeting API key (e.g. gsk_…)"}
          aria-label="Meeting key"
          className="flex-1 min-w-0 bg-black border border-white/30 rounded px-2 py-1 text-xs text-white"
        />
        <button
          type="button"
          onClick={() => void saveKey()}
          disabled={saving || !draft.trim()}
          className="px-2 py-1 rounded border border-white/30 hover:bg-white/10 disabled:opacity-40"
        >
          {saving ? "Saving…" : "Save"}
        </button>
        <button
          type="button"
          onClick={() => void testKey()}
          disabled={testing || (!draft.trim() && !hasKey)}
          title="Test this meeting key against its provider"
          className="px-2 py-1 rounded border border-white/30 hover:bg-white/10 disabled:opacity-40 flex items-center gap-1"
        >
          <Wifi className="w-3 h-3" />
          {testing ? "Testing…" : "Test"}
        </button>
        {hasKey && (
          <button
            type="button"
            onClick={() => void clearKey()}
            disabled={saving}
            className="px-2 py-1 rounded border border-white/25 text-white/75 hover:bg-white/10 disabled:opacity-40"
          >
            Clear
          </button>
        )}
      </div>

      {statusMsg && (
        <div
          role="status"
          className={`text-[11px] ${
            statusMsg.kind === "ok"
              ? "text-green-400"
              : statusMsg.kind === "err"
                ? "text-red-400"
                : "text-white/70"
          }`}
        >
          {statusMsg.text}
        </div>
      )}
    </section>
  )
}

export default MeetingKeySection
