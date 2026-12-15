// Single canonical declaration of the preload bridge surface exposed on
// `window.electronAPI`. Keep this in sync with electron/preload.ts.
import type { AppSettings, ShortcutActionId, Binding } from "./settings"
import type { BitecodesAuthState } from "../../electron/bitecodesAuth"
import type { UpdateState } from "../../electron/updateCheck"
import type {
  ShortcutsSnapshot,
  SetShortcutResult,
  RegistrationResult,
  RegistrationReport,
  ShortcutExport,
  ImportResult,
} from "../../electron/shortcuts/types"
import type { AcceleratorValidation } from "../../electron/shortcuts/validation"
import type { ModelDiscoveryResult, ProviderHealth } from "../../electron/llm/providers"
import type { PermissionReport } from "../../electron/permissions"
import type { SettingsPersistenceStatus } from "../../electron/config/SettingsService"
import type { PendingTextAction } from "../../electron/TextActionCoordinator"
import type { ResumeData } from "../../electron/config/ResumeService"

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] }

export interface ElectronAPI {
  // Window + screenshots
  updateContentDimensions: (dimensions: { width: number; height: number; center?: boolean }) => Promise<number | null>
  getScreenshots: () => Promise<Array<{ path: string; preview: string }>>
  deleteScreenshot: (path: string) => Promise<{ success: boolean; error?: string }>
  copyToClipboard: (text: string) => Promise<{ ok: boolean; error?: string }>
  onTextActionAvailable: (callback: (data: { openChat: boolean }) => void) => () => void
  claimTextAction: () => Promise<PendingTextAction | null>
  cancelTextAction: () => void
  getTextAccessibility: () => Promise<{ supported: boolean; trusted: boolean; error?: string }>
  requestTextAccessibility: () => Promise<{ supported: boolean; trusted: boolean; error?: string }>
  /** Blink positional dots for a detected MCQ answer (letters A–E). Fire-and-forget. */
  showMcqHint: (letters: string[]) => void
  takeScreenshot: () => Promise<void>
  moveWindowLeft: () => Promise<void>
  moveWindowRight: () => Promise<void>
  moveWindowUp: () => Promise<void>
  moveWindowDown: () => Promise<void>
  quitApp: () => Promise<void>
  setMouseIgnore: (ignore: boolean) => void

  // Event subscriptions (return an unsubscribe fn)
  onScreenshotTaken: (callback: (data: { path: string; preview: string }) => void) => () => void
  onSolutionsReady: (callback: (solutions: string) => void) => () => void
  onResetView: (callback: () => void) => () => void
  onSolutionStart: (callback: () => void) => () => void
  onDebugStart: (callback: () => void) => () => void
  onDebugSuccess: (callback: (data: any) => void) => () => void
  onSolutionError: (callback: (error: string, requestId?: string) => void) => () => void
  onProcessingNoScreenshots: (callback: () => void) => () => void
  onProblemExtracted: (callback: (data: any) => void) => () => void
  onSolutionSuccess: (callback: (data: any) => void) => () => void
  onScreenshotAnalysisStream: (callback: (data: any) => void) => () => void
  onUnauthorized: (callback: () => void) => () => void
  onDebugError: (callback: (error: string) => void) => () => void

  // Audio / image
  analyzeAudioFromBase64: (
    data: string,
    mimeType: string,
    progress: { id: string; onTranscribed: (result: { text: string; timestamp: number; analyzing: boolean }) => void }
  ) => Promise<{ text: string; analysis?: string; timestamp: number }>
  transcribeAudioChunk: (data: string, mimeType: string, id: string) => Promise<{ text: string; timestamp: number }>
  cancelAudioTranscription: (id: string) => void
  analyzeAudioFile: (path: string) => Promise<{ text: string; analysis?: string; timestamp: number }>
  getImageBase64: (path: string) => Promise<string>
  processScreenshotWithChoice: (
    analysisType: "analyze" | "answer",
    requestId: string
  ) => Promise<{ success: boolean; error?: string }>
  cancelScreenshotProcessing: (requestId: string) => Promise<{ success: boolean; error?: string }>
  onScreenshotError: (
    callback: (data: { message: string; code?: string; actionable?: boolean }) => void
  ) => () => void
  getScreenPermission: () => Promise<string>
  getPermissions: () => Promise<PermissionReport>
  refreshPermissions: () => Promise<PermissionReport>
  onPermissionsChanged: (callback: (report: PermissionReport) => void) => () => void
  openPrivacySettings: (kind: "screen" | "microphone" | "accessibility") => Promise<{ ok: boolean }>
  openScreenRecordingSettings: () => Promise<{ ok: boolean }>

  // LLM model management
  getCurrentLlmConfig: () => Promise<{
    provider: string
    model: string
    isOllama: boolean
  }>
  getLocalSystemProfile: () => Promise<{
    platform: string
    architecture: string
    cpuModel: string
    logicalCores: number
    totalMemoryBytes: number
  }>
  openOllamaDownloadPage: () => Promise<{ ok: boolean; error?: string }>
  getAvailableOllamaModels: () => Promise<string[]>
  getOllamaModelsDetailed: () => Promise<Array<{ name: string; vision: boolean }>>
  getAiProviderModels: (providerId?: string) => Promise<ModelDiscoveryResult>
  getAiProviderHealth: (providerId?: string) => Promise<ProviderHealth>
  getAiProvidersHealth: () => Promise<ProviderHealth[]>
  setAiProviderApiKey: (
    providerId: string,
    apiKey: string
  ) => Promise<{ ok: boolean; error?: string }>
  getAiProviderSecretStatus: (providerId: string) => Promise<{
    providerId: string
    hasApiKey: boolean
    secureStorageAvailable: boolean
  }>
  getMeetingKeyStatus: () => Promise<{
    hasKey: boolean
    providerName?: string
    secureStorageAvailable: boolean
  }>
  setMeetingKey: (apiKey: string) => Promise<{
    ok: boolean
    hasKey: boolean
    providerName?: string
    error?: string
  }>
  testMeetingKey: (candidateKey?: string) => Promise<{
    ok: boolean
    providerName?: string
    model?: string
    latencyMs?: number
    error?: string
  }>
  warmMeetingModel: () => void
  getResume: () => Promise<ResumeData>
  saveResumeText: (payload: { fileName?: string; text: string; learn?: boolean }) => Promise<{
    ok: boolean
    resume?: ResumeData
    error?: string
  }>
  uploadResumeFile: (payload: { fileName: string; base64: string }) => Promise<{
    ok: boolean
    resume?: ResumeData
    error?: string
  }>
  clearResume: () => Promise<{ ok: boolean; resume: ResumeData }>
  onResumeChanged: (callback: (resume: ResumeData) => void) => () => void
  bitecodesStatus: () => Promise<BitecodesAuthState>
  bitecodesLogin: () => Promise<BitecodesAuthState>
  bitecodesCancel: () => Promise<BitecodesAuthState>
  bitecodesReopen: () => Promise<void>
  bitecodesOpenPrivacy: () => Promise<void>
  updateStatus: () => Promise<UpdateState>
  updateCheck: () => Promise<UpdateState>
  updateDownload: () => Promise<boolean>
  onUpdateChanged: (cb: (s: UpdateState) => void) => () => void
  bitecodesLogout: () => Promise<BitecodesAuthState>
  onBitecodesChanged: (callback: (state: BitecodesAuthState) => void) => () => void
  getAiProviderSecretStatusAll: () => Promise<
    Array<{ providerId: string; hasApiKey: boolean; secureStorageAvailable: boolean }>
  >
  switchToOllama: (model?: string, url?: string) => Promise<{ success: boolean; error?: string }>
  testLlmConnection: (
    providerId?: string
  ) => Promise<{ success: boolean; error?: string; warning?: string }>

  // Settings
  getSettingsPersistenceStatus: () => Promise<SettingsPersistenceStatus>
  retrySettingsPersistence: () => Promise<SettingsPersistenceStatus>
  onSettingsPersistenceChanged: (callback: (status: SettingsPersistenceStatus) => void) => () => void
  getSettings: () => Promise<AppSettings>
  setSettings: (patch: DeepPartial<AppSettings>) => Promise<AppSettings>
  resetSettings: (section?: keyof AppSettings) => Promise<AppSettings>
  exportSettings: () => Promise<unknown>
  importSettings: (
    data: unknown
  ) => Promise<{ ok: boolean; settings?: AppSettings; error?: string }>
  onSettingsChanged: (callback: (settings: AppSettings) => void) => () => void

  // Shortcuts
  getShortcuts: () => Promise<ShortcutsSnapshot>
  validateShortcut: (
    accel: string,
    excludeId?: ShortcutActionId
  ) => Promise<AcceleratorValidation & { conflictsWith?: string }>
  setShortcut: (id: ShortcutActionId, accel: Binding) => Promise<SetShortcutResult>
  resetShortcut: (id: ShortcutActionId) => Promise<RegistrationResult>
  resetAllShortcuts: () => Promise<RegistrationReport>
  setMoveStep: (px: number) => Promise<{ ok: boolean; moveStep: number }>
  exportShortcuts: () => Promise<ShortcutExport>
  importShortcuts: (data: unknown) => Promise<ImportResult>
  onShortcutsStatusChanged: (callback: (report: RegistrationReport) => void) => () => void

  /** Streamed local chat. Returns a cancel function. */
  chatStream: (
    message: string,
    handlers: {
      onToken?: (token: string) => void
      onDone?: (full: string) => void
      onError?: (error: string) => void
    }
  ) => () => void
  /** Streamed live meeting answer (uses dedicated Meeting key when stored). */
  meetingChatStream: (
    message: string,
    handlers: {
      onToken?: (token: string) => void
      onDone?: (full: string) => void
      onError?: (error: string) => void
    }
  ) => () => void
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}
