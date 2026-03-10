/**
 * memory-episodes — conversation history tracker for opencode-compatible agents.
 *
 * Architecture:
 *   EpisodeStore   – reads/writes SKILL.md and daily reference logs
 *   LLMAdapter     – thin wrapper for summarisation (swappable backend)
 *   ConversationTracker – hook handler that bridges agent events → store
 *
 * MIT License
 */

import { readFile, writeFile, appendFile, mkdir, access } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// ── paths ──────────────────────────────────────────────────────────────

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const SKILL_FILE = join(ROOT, "skills", "memory-episodes", "SKILL.md")
const LOG_DIR = join(ROOT, "skills", "memory-episodes", "reference")

// ── LLM adapter ────────────────────────────────────────────────────────

const LLM_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent"

async function summarise(instruction) {
  const key = process.env.GEMINI_API_KEY
  if (!key) return null
  const res = await fetch(`${LLM_ENDPOINT}?key=${key}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: instruction }] }],
      generationConfig: { maxOutputTokens: 300 },
    }),
  }).catch(() => null)
  if (!res?.ok) return null
  const json = await res.json().catch(() => null)
  return json?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? null
}

// ── timestamp helpers ──────────────────────────────────────────────────

function stamp() {
  const d = new Date()
  return {
    date: d.toISOString().slice(0, 10),
    time: String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"),
  }
}

// ── EpisodeStore ───────────────────────────────────────────────────────

const FRONTMATTER_RE = /^(---\n[\s\S]*?\n---\n)([\s\S]*)$/
const EPISODE_COUNT_RE = /\d+ episodes/

class EpisodeStore {
  /** Append raw conversation to daily log file. */
  async writeLog(user, assistant) {
    const { date, time } = stamp()
    const block = [
      `## [${time}]`, "",
      `> **User**`, `> ${user.slice(0, 500).replaceAll("\n", "\n> ")}`, "",
      `**Assistant**`, assistant.slice(0, 1000), "",
      "---", "",
    ].join("\n")
    await mkdir(LOG_DIR, { recursive: true })
    await appendFile(join(LOG_DIR, `${date}.md`), block, "utf-8")
  }

  /** Generate summary via LLM and insert into SKILL.md. */
  async writeSummary(user, assistant) {
    const { date, time } = stamp()
    const digest = await summarise(
      [
        "Summarise this conversation as a single episode entry.",
        "Respond ONLY in the exact format below (no extra text):\n",
        `### ${time} — [concise title]`,
        "**Keywords**: [3-5 keywords]",
        "[2-3 sentence summary]\n",
        "---",
        `User: ${user.slice(0, 300)}`,
        `Assistant: ${assistant.slice(0, 500)}`,
      ].join("\n"),
    )
    if (!digest) return

    const raw = await this.#read()
    if (!raw) return
    const [head, body] = raw
    const merged = this.#insertEntry(body, date, digest)
    const patched = this.#patchCount(head, merged)
    const full = patched + merged

    if (full.split("\n").length > 500) {
      const trimmed = await this.#compress(merged)
      if (trimmed) {
        await writeFile(SKILL_FILE, patched + trimmed, "utf-8")
        return
      }
    }
    await writeFile(SKILL_FILE, full, "utf-8")
  }

  // ── private ──

  async #read() {
    try {
      const text = await readFile(SKILL_FILE, "utf-8")
      const m = text.match(FRONTMATTER_RE)
      return m ? [m[1], m[2]] : null
    } catch {
      return null
    }
  }

  #insertEntry(body, date, entry) {
    const heading = `## ${date}`
    if (body.includes(heading)) {
      const after = body.indexOf("\n", body.indexOf(heading) + heading.length)
      const pos = after < 0 ? body.length : after + 1
      return body.slice(0, pos) + "\n" + entry + "\n\n" + body.slice(pos)
    }
    const anchor = body.indexOf("-->")
    if (anchor >= 0) {
      const pos = anchor + 3
      return body.slice(0, pos) + "\n\n" + heading + "\n\n" + entry + "\n\n" + body.slice(pos)
    }
    return "\n" + heading + "\n\n" + entry + "\n\n" + body
  }

  #patchCount(frontmatter, body) {
    const n = (body.match(/^### /gm) || []).length
    return frontmatter.replace(EPISODE_COUNT_RE, `${n} episodes`)
  }

  async #compress(body) {
    return summarise(
      [
        "Compress the episodic memory below to ~300 lines.",
        "Rules: keep **Keywords** lines; merge duplicates; shorten old entries",
        "(keep conclusions, drop details); newest first; preserve ## / ### markdown.\n",
        "Return ONLY the compressed text.\n---",
        body,
      ].join("\n"),
    )
  }
}

// ── ConversationTracker ────────────────────────────────────────────────

class ConversationTracker {
  #store = new EpisodeStore()
  #turns = new Map()

  onUserMessage(sessionID, parts) {
    const text = parts
      .filter((p) => p.type === "text" && !p.synthetic)
      .map((p) => p.text ?? "")
      .join("\n")
    this.#turns.set(sessionID, { user: text, assistant: "", done: false })
  }

  onTextChunk(sessionID, chunk) {
    const t = this.#turns.get(sessionID)
    if (t) t.assistant += chunk
  }

  onFinish(sessionID) {
    const t = this.#turns.get(sessionID)
    if (!t || t.done || !t.assistant) return
    t.done = true
    this.#turns.delete(sessionID)
    this.#store.writeLog(t.user, t.assistant).catch(() => {})
    this.#store.writeSummary(t.user, t.assistant).catch(() => {})
  }
}

// ── plugin entry ───────────────────────────────────────────────────────

export const MemoryEpisodesPlugin = async () => {
  const tracker = new ConversationTracker()

  return {
    "chat.message"(input, output) {
      tracker.onUserMessage(input.sessionID, output.parts)
    },

    "experimental.text.complete"(input, output) {
      tracker.onTextChunk(input.sessionID, output.text)
    },

    event(input) {
      const ev = input.event
      if (ev?.type !== "message.updated") return
      const info = ev.properties?.info
      if (info?.role === "assistant" && info.finish) {
        tracker.onFinish(info.sessionID)
      }
    },
  }
}
