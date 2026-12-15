import fs from "node:fs"
import path from "node:path"
import { app } from "electron"
import { compactResumeText, normalizeResumeText } from "../resume/parseResume"

export interface ResumeData {
  fileName: string
  text: string
  /** LLM-distilled or deterministically compacted profile used in live prompts. */
  profile: string
  learned: boolean
  updatedAt: string | null
}

const EMPTY_RESUME: ResumeData = {
  fileName: "",
  text: "",
  profile: "",
  learned: false,
  updatedAt: null,
}

export class ResumeService {
  private static instance: ResumeService | null = null
  private readonly filePath: string
  private cache: ResumeData | null = null
  private listeners = new Set<(data: ResumeData) => void>()

  private constructor() {
    this.filePath = path.join(app.getPath("userData"), "resume.json")
  }

  static getInstance(): ResumeService {
    if (!ResumeService.instance) ResumeService.instance = new ResumeService()
    return ResumeService.instance
  }

  public get(): ResumeData {
    if (this.cache) return { ...this.cache }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf-8")) as Partial<ResumeData>
      const text = normalizeResumeText(typeof parsed?.text === "string" ? parsed.text : "")
      const profile =
        typeof parsed?.profile === "string" && parsed.profile.trim()
          ? parsed.profile.trim()
          : compactResumeText(text)
      this.cache = {
        fileName: typeof parsed?.fileName === "string" ? parsed.fileName : "",
        text,
        profile,
        learned: Boolean(parsed?.learned && profile),
        updatedAt: typeof parsed?.updatedAt === "string" ? parsed.updatedAt : null,
      }
    } catch {
      this.cache = { ...EMPTY_RESUME }
    }
    return { ...this.cache }
  }

  public save(next: { fileName: string; text: string; profile?: string; learned?: boolean }): ResumeData {
    const cleaned = normalizeResumeText(next.text)
    if (!cleaned) {
      return this.clear()
    }
    const data: ResumeData = {
      fileName: next.fileName.trim() || "Resume",
      text: cleaned,
      profile: next.profile?.trim() ? next.profile.trim() : compactResumeText(cleaned),
      learned: Boolean(next.learned && next.profile?.trim()),
      updatedAt: new Date().toISOString(),
    }
    this.write(data)
    return { ...data }
  }

  public clear(): ResumeData {
    const empty = { ...EMPTY_RESUME }
    this.cache = empty
    try {
      fs.unlinkSync(this.filePath)
    } catch {
      /* ignore */
    }
    this.emit(empty)
    return { ...empty }
  }

  public onChange(listener: (data: ResumeData) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(data: ResumeData): void {
    const snapshot = { ...data }
    for (const l of this.listeners) {
      try {
        l(snapshot)
      } catch {
        /* isolate listener failures */
      }
    }
  }

  private write(data: ResumeData): void {
    const dir = path.dirname(this.filePath)
    const tmp = `${this.filePath}.${process.pid}.tmp`
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf-8")
    try {
      fs.renameSync(tmp, this.filePath)
    } catch {
      fs.copyFileSync(tmp, this.filePath)
      fs.unlinkSync(tmp)
    }
    this.cache = data
    this.emit(data)
  }
}
