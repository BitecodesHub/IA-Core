import React from "react"
import zlib from "node:zlib"
import { describe, expect, it, vi } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  compactResumeText,
  extractDocxText,
  extractPdfText,
  parseResumeFileBuffer,
} from "../electron/resume/parseResume"
import ResumeSection from "../src/components/Settings/ResumeSection"

function makeMinimalZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf-8")
    const compressed = zlib.deflateRawSync(entry.data)

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8) // deflate
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)
    localParts.push(local, compressed)

    const cd = Buffer.alloc(46 + nameBuf.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt32LE(compressed.length, 20)
    cd.writeUInt32LE(entry.data.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(offset, 42)
    nameBuf.copy(cd, 46)
    centralParts.push(cd)

    offset += local.length + compressed.length
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localParts, centralDir, eocd])
}

function makeMinimalFlatePdf(streamContent: string): Buffer {
  const compressed = zlib.deflateSync(Buffer.from(streamContent, "latin1"))
  return Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, "latin1"),
    compressed,
    Buffer.from("\nendstream\nendobj\n%%EOF", "latin1"),
  ])
}

describe("parseResume", () => {
  it("extracts text from .txt, .docx, and FlateDecode .pdf files", () => {
    const txt = parseResumeFileBuffer("resume.txt", Buffer.from("Jane Doe\nStaff Engineer at Acme"))
    expect(txt).toBe("Jane Doe\nStaff Engineer at Acme")

    const docxXml =
      '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Jane Doe</w:t></w:r></w:p><w:p><w:r><w:t>Built GraphQL &amp; Redis caching</w:t></w:r></w:p></w:body></w:document>'
    const docx = extractDocxText(makeMinimalZip([{ name: "word/document.xml", data: Buffer.from(docxXml) }]))
    expect(docx).toBe("Jane Doe\nBuilt GraphQL & Redis caching")

    const pdf = extractPdfText(
      makeMinimalFlatePdf(
        "BT /F1 12 Tf 72 720 Td (Jane Doe - Senior Backend Engineer) Tj 0 -16 Td [(Built ) -200 (distributed ) -200 (queues)] TJ ET"
      )
    )
    expect(pdf).toContain("Jane Doe - Senior Backend Engineer")
    expect(pdf).toContain("Built distributed queues")
  })

  it("compacts long resume text cleanly on line boundaries", () => {
    const long = Array.from({ length: 40 }, (_, i) => `Bullet ${i}: Delivered distributed system milestone.`).join("\n")
    const compacted = compactResumeText(long, 300)
    expect(compacted.length).toBeLessThanOrEqual(305)
    expect(compacted).toContain("Bullet 0")
  })
})

describe("ResumeSection UI", () => {
  it("saves, learns, uploads, and clears candidate resume", async () => {
    const user = userEvent.setup()
    const api = window.electronAPI as any
    api.getResume = vi.fn(async () => ({ fileName: "", text: "", profile: "", learned: false, updatedAt: null }))
    api.saveResumeText = vi.fn(async ({ fileName, text }: { fileName?: string; text: string }) => ({
      ok: true,
      resume: {
        fileName: fileName || "Pasted resume",
        text,
        profile: "Learned brief: " + text,
        learned: true,
        updatedAt: "now",
      },
    }))
    api.uploadResumeFile = vi.fn(async ({ fileName }: { fileName: string }) => ({
      ok: true,
      resume: {
        fileName,
        text: "Uploaded resume content",
        profile: "Learned uploaded brief",
        learned: true,
        updatedAt: "now",
      },
    }))
    api.clearResume = vi.fn(async () => ({
      ok: true,
      resume: { fileName: "", text: "", profile: "", learned: false, updatedAt: null },
    }))

    render(<ResumeSection />)
    const section = await screen.findByRole("region", { name: /Candidate resume settings/i })
    const textarea = within(section).getByLabelText("Resume text")
    await user.type(textarea, "Led Kafka migration cutting latency 40%")
    await user.click(within(section).getByRole("button", { name: /Save & Learn/i }))

    await waitFor(() => expect(api.saveResumeText).toHaveBeenCalledWith({
      fileName: "Pasted resume",
      text: "Led Kafka migration cutting latency 40%",
      learn: true,
    }))
    expect(await within(section).findByText(/Learned \(Pasted resume\)/i)).toBeInTheDocument()
    expect(within(section).getByText(/Learned brief:/i)).toBeInTheDocument()

    // Upload a file via hidden input
    const fileInput = within(section).getByLabelText("Upload resume file") as HTMLInputElement
    const file = new File(["My resume"], "cv.txt", { type: "text/plain" })
    // jsdom File may lack arrayBuffer in older environments; ensure it exists
    if (!file.arrayBuffer) {
      ;(file as any).arrayBuffer = async () => Buffer.from("My resume").buffer
    }
    await user.upload(fileInput, file)
    await waitFor(() => expect(api.uploadResumeFile).toHaveBeenCalledWith(expect.objectContaining({ fileName: "cv.txt" })))
    expect(await within(section).findByText(/Learned \(cv\.txt\)/i)).toBeInTheDocument()

    // Clear resume
    await user.click(within(section).getByRole("button", { name: /^Clear$/i }))
    await waitFor(() => expect(api.clearResume).toHaveBeenCalledOnce())
    expect(await within(section).findByText("Not uploaded")).toBeInTheDocument()
  })
})
