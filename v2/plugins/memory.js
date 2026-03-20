import * as fs from "node:fs/promises"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

// ─── Paths ──────────────────────────────────────────────
const pluginDir = path.dirname(fileURLToPath(import.meta.url))
const configRoot = path.resolve(pluginDir, "..")
const SKILLS_DIR = path.join(configRoot, "skills")
const RECENT_DIR = path.join(SKILLS_DIR, "memory-recent")
const RECENT_SKILL = path.join(RECENT_DIR, "SKILL.md")
const STAGING_FILE = path.join(RECENT_DIR, "staging.md")
const REF_DIR = path.join(RECENT_DIR, "reference")
const STATE_FILE = path.join(pluginDir, "memory-state.json")

const STALE_LOCK_MS = 5 * 60 * 1000

// ─── Category skill paths ───────────────────────────────
const CATEGORY_SKILLS = {
  identity: path.join(SKILLS_DIR, "memory-identity", "SKILL.md"),
  preferences: path.join(SKILLS_DIR, "memory-preferences", "SKILL.md"),
  knowledge: path.join(SKILLS_DIR, "memory-knowledge", "SKILL.md"),
  lessons: path.join(SKILLS_DIR, "memory-lessons", "SKILL.md"),
}

// ─── Gemini Flash ───────────────────────────────────────
async function callGeminiFlash(prompt, maxTokens = 500) {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) return undefined
  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: maxTokens },
        }),
      },
    )
    if (!resp.ok) return undefined
    const data = await resp.json()
    return data?.candidates?.[0]?.content?.parts?.[0]?.text
  } catch {
    return undefined
  }
}

// ─── State Management ───────────────────────────────────
async function loadState() {
  try {
    return JSON.parse(await fs.readFile(STATE_FILE, "utf-8"))
  } catch {
    return { lastSessionID: null, lastSwapTime: null, swapInProgress: false }
  }
}

async function saveState(state) {
  try {
    await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2), "utf-8")
  } catch {}
}

// ─── Frontmatter Utilities ──────────────────────────────
function parseFrontmatter(content) {
  const m = content.match(/^(---\n[\s\S]*?\n---\n)([\s\S]*)$/)
  if (!m) return { frontmatter: "", body: content }
  return { frontmatter: m[1], body: m[2] }
}

function extractKeywords(summaryText) {
  // Extract meaningful nouns/phrases from "- " fact lines
  const keywords = new Set()
  const lines = (summaryText.match(/^- .+/gm) || []).map((l) => l.slice(2))
  for (const line of lines) {
    // Pull out quoted terms, proper nouns, and key phrases
    const terms = line.match(/[\u4e00-\u9fff]{2,}|[A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)*/g) || []
    terms.slice(0, 3).forEach((t) => keywords.add(t))
  }
  return [...keywords].slice(0, 15)
}

function buildRecentFrontmatter(keywords, recordCount) {
  const kwStr = keywords.length > 0 ? ", " + keywords.slice(0, 15).join(", ") : ""
  return `---
name: memory-recent
description: |
  Recent session memory: summaries and key context from the last session.
  Load this skill when the user mentions "last time", "previously", "earlier",
  or asks recall questions like "do you know/remember X".
  Grep the reference/ directory for raw details.
  Keywords: recent session, last time, previously, recall${kwStr}.
  Currently ${recordCount} records.
---
`
}

// ─── Layer 1: Per-Turn Operations ───────────────────────
async function appendSessionLog(userText, assistantText) {
  const now = new Date()
  const dateStr = now.toISOString().slice(0, 10)
  const timeStr = now.toTimeString().slice(0, 5)

  const entry = `## [${timeStr}]\n\n**User**: ${userText.slice(0, 500)}\n\n**Assistant**: ${assistantText.slice(0, 1000)}\n\n---\n\n`
  const refFile = path.join(REF_DIR, `${dateStr}.md`)

  try {
    await fs.mkdir(REF_DIR, { recursive: true })
    await fs.appendFile(refFile, entry, "utf-8")
  } catch {}
}

async function appendTurnSummary(userText, assistantText) {
  const now = new Date()
  const timeStr = now.toTimeString().slice(0, 5)

  const summary = await callGeminiFlash(
    `Extract facts stated by the user from the following conversation.

User: ${userText.slice(0, 800)}
Assistant: ${assistantText.slice(0, 500)}

## What to extract
- Identity: name, title, city, team members and their roles
- Tools: software, platforms in use (e.g. Google Sheets, Shopify, Oberlo)
- Processes: workflows, formulas, methods (e.g. FBA shipping process, pricing formula)
- Preferences: user instructions to the assistant (e.g. "reply in Chinese", "use Markdown tables")
- Lessons: failure experiences, including cause and consequence (e.g. "keyword stuffing got the listing taken down")

## Do NOT extract
- User's **questions** ("I want to ask...", "do you remember...", "help me calculate...")
- Assistant's suggestions, actions, or calculation results
- Greetings or small talk

## Rules
1. **Preserve original details**: write "Shenzhen" not "a city", write "Xiao Li" not "a colleague"
2. One item = one independent fact, do not merge
3. Prefer more over fewer
4. If the user stated no facts, output an empty list

Format (no other content):
### ${timeStr} — [short title]
- [fact 1]
- [fact 2]
- ...`,
  )
  if (!summary) return

  try {
    await fs.appendFile(STAGING_FILE, "\n" + summary.trim() + "\n", "utf-8")
  } catch {}
}

// ─── Layer 2: Session Boundary Operations ───────────────
async function performSwap(state) {
  state.swapInProgress = true
  await saveState(state)

  try {
    // 1. Read staging (take a copy before any mutation)
    let stagingContent = ""
    try {
      stagingContent = (await fs.readFile(STAGING_FILE, "utf-8")).trim()
    } catch {}

    if (!stagingContent) return

    // 2. Clear staging IMMEDIATELY after reading, before any async work.
    //    This prevents race with new session's appendTurnSummary writing
    //    into staging while we're still processing the old content.
    await fs.writeFile(STAGING_FILE, "", "utf-8")

    // 3. Kick off classification with the string copy (fire-and-forget)
    classifyAndDistribute(stagingContent).catch(() => {})

    // 4. Extract keywords from turn summaries
    const keywords = extractKeywords(stagingContent)
    const recordCount = (stagingContent.match(/^### /gm) || []).length

    // 5. Overwrite recent SKILL.md with staging content
    const now = new Date()
    const dateStr = now.toISOString().slice(0, 10)
    const frontmatter = buildRecentFrontmatter(keywords, recordCount)
    const body = `\n# Recent Session Memory\n\n## ${dateStr}\n\n${stagingContent}\n`
    await fs.writeFile(RECENT_SKILL, frontmatter + body, "utf-8")
  } finally {
    state.swapInProgress = false
    state.lastSwapTime = new Date().toISOString()
    await saveState(state)
  }
}

async function readExistingItems(category) {
  try {
    const content = await fs.readFile(CATEGORY_SKILLS[category], "utf-8")
    const { body } = parseFrontmatter(content)
    const bodyWithoutComments = body.replace(/<!--[\s\S]*?-->/g, "")
    const items = (bodyWithoutComments.match(/^- .+/gm) || []).map((l) => l.slice(2))
    return items
  } catch {
    return []
  }
}

// ─── Category headings ─────────────────────────────────
const CATEGORY_HEADINGS = {
  identity: "User Identity",
  preferences: "Interaction Preferences & Rules",
  knowledge: "Business Domain Knowledge",
  lessons: "Lessons & Insights",
}

async function classifyAndDistribute(summaryContent) {
  // summaryContent = staging facts from appendTurnSummary (per-turn bullet lists).
  // Extract "- " lines as the fact list for classification.
  const facts = (summaryContent.match(/^- .+/gm) || []).map((l) => l.slice(2))
  if (facts.length === 0) return

  // ── Step 1: Classify facts into categories ───────────────
  const classifyResult = await callGeminiFlash(
    `Classify the following facts into 4 categories. Each fact belongs to exactly one best-fit category. Do not omit any.

| Category | What belongs here |
|----------|-------------------|
| identity | Objective info about the user: name, title, city, team |
| preferences | User instructions on assistant behavior: language, format, style |
| knowledge | Everything about the business domain: tools, platforms, processes, formulas, methods |
| lessons | Failure experiences and lessons: mistakes, losses, errors (with cause + consequence) |

## Fact list (${facts.length} items total, classify all)
${facts.map((f) => `- ${f}`).join("\n")}

Return JSON (classify only, do not rewrite content, do not omit any):
\`\`\`json
{
  "identity": ["...", "..."],
  "preferences": ["..."],
  "knowledge": ["..."],
  "lessons": ["..."]
}
\`\`\``,
    1500,
  )

  let classifications = {}
  if (classifyResult) {
    try {
      classifications = JSON.parse(
        classifyResult.replace(/```json\n?|\n?```/g, "").trim(),
      )
    } catch {}
  }

  // ── Step 2: Edit each affected category in parallel ──────
  const editPromises = []
  for (const [category, facts] of Object.entries(classifications)) {
    if (
      Array.isArray(facts) &&
      facts.length > 0 &&
      CATEGORY_SKILLS[category]
    ) {
      editPromises.push(editCategorySkill(category, facts))
    }
  }
  await Promise.all(editPromises)
}

// ─── Per-category edit (read full state -> merge -> rewrite) ─
async function editCategorySkill(category, newFacts) {
  const skillPath = CATEGORY_SKILLS[category]
  const heading = CATEGORY_HEADINGS[category]
  if (!skillPath || !heading) return

  const currentItems = await readExistingItems(category)

  const result = await callGeminiFlash(
    `You are a memory editing assistant. Merge new facts into the "${heading}" category of existing memory.

## Existing memory
${currentItems.length > 0 ? currentItems.map((i) => `- ${i}`).join("\n") : "(none)"}

## New facts
${newFacts.map((f) => `- ${f}`).join("\n")}

## Editing rules
1. Merge new facts into the existing list
2. **Deduplicate**: keep only the more complete version of semantically identical items
3. **Contradiction replacement**: when old and new conflict, replace old with new (e.g. "works in Shenzhen" -> "works in Hangzhou")
4. **Do not delete** non-conflicting existing items
5. Each memory item should be a complete sentence, one per line

Return JSON:
\`\`\`json
{
  "items": ["merged item 1", "merged item 2"],
  "description": "${heading}. Currently N records, covering: xxx, xxx. (<=150 chars, summarize content to help decide whether to load)"
}
\`\`\``,
    1000,
  )

  if (!result) return

  let parsed
  try {
    parsed = JSON.parse(result.replace(/```json\n?|\n?```/g, "").trim())
  } catch {
    return
  }

  const mergedItems = parsed?.items
  const description = parsed?.description
  if (!Array.isArray(mergedItems) || mergedItems.length === 0) return

  // Safety: don't silently lose items (allow shrink by at most 2 for dedup/contradiction)
  if (mergedItems.length < currentItems.length - 2 && currentItems.length > 0) return

  // Rewrite the complete SKILL.md
  const frontmatter =
    `---\nname: memory-${category}\ndescription: |\n` +
    `  ${(description || `${heading}. Currently ${mergedItems.length} records.`).trim()}\n` +
    `---\n`
  const body =
    `\n# ${heading}\n\n` +
    `<!-- Do NOT edit this file directly! Memory is maintained automatically by a dedicated plugin. Direct edits will cause duplicates and conflicts. -->\n` +
    mergedItems.map((i) => `- ${i}`).join("\n") +
    "\n"

  await fs.writeFile(skillPath, frontmatter + body, "utf-8")
}

// ─── Plugin Export ──────────────────────────────────────
export const MemoryPlugin = async () => {
  const sessionCache = new Map()

  return {
    "chat.message": async (input, output) => {
      const userText =
        output.parts
          .filter((p) => p.type === "text" && !p.synthetic)
          .map((p) => p.text ?? "")
          .join("\n") || ""

      sessionCache.set(input.sessionID, {
        userText,
        assistantText: "",
        finished: false,
      })

      // Session boundary detection
      const state = await loadState()
      const isNewSession =
        state.lastSessionID &&
        state.lastSessionID !== input.sessionID
      const isStale =
        state.swapInProgress &&
        state.lastSwapTime &&
        Date.now() - new Date(state.lastSwapTime).getTime() > STALE_LOCK_MS

      if (isNewSession && (!state.swapInProgress || isStale)) {
        await performSwap(state).catch(() => {})
      }

      state.lastSessionID = input.sessionID
      await saveState(state)
    },

    "experimental.text.complete": async (input, output) => {
      const cache = sessionCache.get(input.sessionID)
      if (cache) cache.assistantText += output.text
    },

    event: async (input) => {
      const event = input.event
      if (event?.type !== "message.updated") return

      const info = event.properties?.info
      if (info?.role !== "assistant" || !info.finish) return

      const cache = sessionCache.get(info.sessionID)
      if (!cache || cache.assistantText.length === 0 || cache.finished) return
      cache.finished = true

      // Layer 1: fire-and-forget
      appendSessionLog(cache.userText, cache.assistantText).catch(() => {})
      appendTurnSummary(cache.userText, cache.assistantText).catch(() => {})

      sessionCache.delete(info.sessionID)
    },
  }
}
