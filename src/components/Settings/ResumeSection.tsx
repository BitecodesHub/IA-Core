import React, { useEffect, useRef, useState } from "react"
import { CheckCircle2, FileText, Sparkles, Trash2, Upload } from "lucide-react"
import type { ResumeData } from "../../../electron/config/ResumeService"
import { matchesSetting } from "../../lib/modelOptions"

interface ResumeSectionProps {
  search?: string
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  const chunkSize = 0x8000
  let binary = ""
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

const ResumeSection: React.FC<ResumeSectionProps> = ({ search = "" }) => {
  const [resume, setResume] = useState<ResumeData | null>(null)
  const [draft, setDraft] = useState("")
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<{ kind: "ok" | "err" | "info"; text: string } | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const requestRef = useRef(0)

  useEffect(() => {
    let cancelled = false
    window.electronAPI
      .getResume?.()
      .then((data) => {
        if (cancelled || !data) return
        setResume(data)
        setDraft(data.text)
      })
      .catch(() => {})
    const off = window.electronAPI.onResumeChanged?.((data) => {
      if (cancelled) return
      setResume(data)
      setDraft(data.text)
    })
    return () => {
      cancelled = true
      requestRef.current++
      off?.()
    }
  }, [])

  if (
    search.trim() &&
    !matchesSetting("Candidate resume cv upload profile interview meeting", search)
  ) {
    return null
  }

  const handleFile = async (file: File) => {
    if (busy) return
    const req = ++requestRef.current
    setBusy(true)
    setStatus({ kind: "info", text: `Reading and learning ${file.name}…` })
    try {
      const base64 = arrayBufferToBase64(await file.arrayBuffer())
      const res = await window.electronAPI.uploadResumeFile({ fileName: file.name, base64 })
      if (req !== requestRef.current) return
      if (res.ok && res.resume) {
        setResume(res.resume)
        setDraft(res.resume.text)
        setStatus({
          kind: "ok",
          text: res.resume.learned
            ? `Learned ${res.resume.fileName} — ready for resume-based and general interview questions.`
            : `Saved ${res.resume.fileName} locally (configure Meeting key or AI provider and click Save & Learn to distill a brief).`,
        })
      } else {
        setStatus({ kind: "err", text: res.error ?? "Could not upload resume." })
      }
    } catch (err: any) {
      if (req === requestRef.current) {
        setStatus({ kind: "err", text: err?.message ?? "Could not read resume file." })
      }
    } finally {
      if (req === requestRef.current) setBusy(false)
    }
  }

  const saveAndLearn = async () => {
    if (busy || !draft.trim()) return
    const req = ++requestRef.current
    setBusy(true)
    setStatus({ kind: "info", text: "Saving and learning resume…" })
    try {
      const res = await window.electronAPI.saveResumeText({
        fileName: resume?.fileName || "Pasted resume",
        text: draft,
        learn: true,
      })
      if (req !== requestRef.current) return
      if (res.ok && res.resume) {
        setResume(res.resume)
        setDraft(res.resume.text)
        setStatus({
          kind: "ok",
          text: res.resume.learned
            ? "Resume learned — ready for resume-based and general interview questions."
            : "Resume saved locally (ready for meetings; add a Meeting key or AI provider to distill a summary).",
        })
      } else {
        setStatus({ kind: "err", text: res.error ?? "Could not save resume." })
      }
    } catch (err: any) {
      if (req === requestRef.current) {
        setStatus({ kind: "err", text: err?.message ?? "Could not save resume." })
      }
    } finally {
      if (req === requestRef.current) setBusy(false)
    }
  }

  const clear = async () => {
    if (busy) return
    const req = ++requestRef.current
    setBusy(true)
    setStatus(null)
    try {
      const res = await window.electronAPI.clearResume()
      if (req !== requestRef.current) return
      setResume(res.resume)
      setDraft("")
      setStatus({ kind: "info", text: "Resume cleared." })
    } catch (err: any) {
      if (req === requestRef.current) {
        setStatus({ kind: "err", text: err?.message ?? "Could not clear resume." })
      }
    } finally {
      if (req === requestRef.current) setBusy(false)
    }
  }

  const hasResume = Boolean(resume?.text)

  return (
    <section
      aria-label="Candidate resume settings"
      className="border border-white/15 rounded-md p-2.5 space-y-2 text-xs"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault()
        const file = e.dataTransfer.files?.[0]
        if (file) void handleFile(file)
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-white">
          <FileText className="w-3.5 h-3.5 text-sky-400" />
          <span>Candidate resume</span>
        </div>
        <span
          className={`text-[11px] flex items-center gap-1 ${
            resume?.learned
              ? "text-green-400"
              : hasResume
                ? "text-sky-300"
                : "text-white/50"
          }`}
        >
          {resume?.learned ? (
            <>
              <CheckCircle2 className="w-3 h-3" />
              Learned ({resume.fileName || "Resume"})
            </>
          ) : hasResume ? (
            `Saved (${resume?.fileName || "Resume"})`
          ) : (
            "Not uploaded"
          )}
        </span>
      </div>

      <p className="text-[11px] text-white/55">
        Upload or paste your resume before a meeting so resume-based questions are answered from your real background while general questions still answer normally.
      </p>

      <div className="flex flex-wrap items-center gap-1.5">
        <input
          ref={fileInputRef}
          type="file"
          accept=".pdf,.docx,.txt,.md,.text"
          aria-label="Upload resume file"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ""
            if (file) void handleFile(file)
          }}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={busy}
          className="px-2 py-1 rounded border border-white/30 hover:bg-white/10 disabled:opacity-40 flex items-center gap-1"
        >
          <Upload className="w-3 h-3" />
          Upload (.pdf, .docx, .txt)
        </button>
        <button
          type="button"
          onClick={() => void saveAndLearn()}
          disabled={busy || !draft.trim()}
          className="px-2 py-1 rounded border border-white/30 hover:bg-white/10 disabled:opacity-40 flex items-center gap-1"
        >
          <Sparkles className="w-3 h-3" />
          {busy ? "Learning…" : "Save & Learn"}
        </button>
        {hasResume && (
          <button
            type="button"
            onClick={() => void clear()}
            disabled={busy}
            className="px-2 py-1 rounded border border-white/25 text-white/75 hover:bg-white/10 disabled:opacity-40 flex items-center gap-1"
          >
            <Trash2 className="w-3 h-3" />
            Clear
          </button>
        )}
      </div>

      <textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={3}
        placeholder="Or paste your resume text here (or drop a .pdf / .docx / .txt file above)…"
        aria-label="Resume text"
        className="w-full bg-black border border-white/25 rounded px-2 py-1.5 text-[11px] text-white placeholder:text-white/40 resize-y"
      />

      {resume?.learned && resume.profile && (
        <details className="text-[11px] text-white/70">
          <summary className="cursor-pointer text-white/60 hover:text-white">
            View learned resume brief
          </summary>
          <div className="mt-1.5 whitespace-pre-wrap rounded border border-white/10 bg-white/5 p-2 text-[11px] leading-relaxed text-white/80 max-h-32 overflow-y-auto">
            {resume.profile}
          </div>
        </details>
      )}

      {status && (
        <div
          role="status"
          className={`text-[11px] ${
            status.kind === "ok"
              ? "text-green-400"
              : status.kind === "err"
                ? "text-red-400"
                : "text-white/70"
          }`}
        >
          {status.text}
        </div>
      )}
    </section>
  )
}

export default ResumeSection
