# agent-memory

Long-term memory for AI agents. No database. No embeddings. Just markdown files that agents already know how to read and write.

## The Problem

Most agent memory systems introduce a stack of their own: vector databases, embedding pipelines, retrieval APIs, custom query languages. They work in demos but create friction in practice — another service to run, another API to integrate, another thing that breaks at 2 AM.

Meanwhile, agents like [OpenCode](https://github.com/nicepkg/opencode) and Claude Code already have a built-in **skill system**: markdown files with YAML frontmatter that agents load on demand based on relevance. The agent reads the description, decides if it needs the content, and loads it. That's a retrieval mechanism. It's just not called one.

This project uses that mechanism for memory. Nothing more.

## How It Works

Memory is stored as skill files — plain markdown. The agent's own intelligence handles retrieval: it reads skill descriptions (always visible) and decides which to load. No embedding similarity search. No re-ranking. The agent *is* the retrieval engine.

### Architecture

Two paths, by design. The 80/20 rule: a small amount of curated memory serves most retrieval needs. Everything else is recorded cheaply and retrieved rarely.

```mermaid
flowchart LR
    Conv(Conversation)

    subgraph Curated ["Curated Path"]
        direction TB
        Detect("Agent detects<br/>valuable info") --> Mgr("memory-manager")
        Mgr --> P("memory-profile")
        Mgr --> Pr("memory-procedures")
        Mgr --> D("memory-directives")
    end

    subgraph Episodic ["Episodic Path"]
        direction TB
        Hook("Plugin hook /<br/>SessionEnd") --> Skill("SKILL.md<br/>summaries + keywords")
        Hook --> Ref("reference/*.md<br/>daily logs")
    end

    Conv -->|"high value<br/>high frequency"| Detect
    Conv -->|"all conversations<br/>low frequency"| Hook

    style Curated fill:#e8f5e9,stroke:#43a047
    style Episodic fill:#e3f2fd,stroke:#1e88e5
```

**Curated path** (left): The agent, guided by `memory-manager`, classifies and stores high-value information into dedicated skill files — one per category. Few entries, frequently retrieved. Each skill's frontmatter description acts as an always-visible index, making retrieval fast and precise.

**Episodic path** (right): Every conversation is recorded automatically. Summaries go into a single `SKILL.md`; raw logs go into `reference/`. Many entries, rarely retrieved — only when the user asks "what did we do last time?" Tiered storage keeps cost low.

```
skills/
  memory-profile/SKILL.md       # Who the user is, what the context is
  memory-procedures/SKILL.md    # How to do things
  memory-directives/SKILL.md    # What should or shouldn't be done
  memory-episodes/SKILL.md      # What happened (auto-managed)
  memory-manager/SKILL.md       # Classification guide for the agent

plugins/
  memory-episodes.js            # Hook that records conversations automatically
```

### Four Orthogonal Categories

| Category | Question it answers | Examples |
|----------|-------------------|----------|
| **Profile** | What is true? | "Backend is Python + FastAPI", "User's timezone is UTC+8" |
| **Procedures** | How to do X? | "Deploy: run CI, then code review, then push to prod" |
| **Directives** | Should I do X? | "Always confirm before deleting files", "Don't use ORM for bulk inserts — too slow" |
| **Episodes** | What happened? | "Mar 10: migrated auth to JWT, resolved token refresh bug" |

The first three are managed by the agent through the **memory-manager** skill. The fourth is managed automatically by a plugin hook that records every conversation.

### Tiered Storage

Each skill file has a three-tier structure:

```
frontmatter description    ≤1000 tokens    Always visible (agent decides relevance)
body                       ≤10k tokens     Loaded on demand
reference/*.md             Unlimited        Read when detail is needed
```

When the body grows large, the agent (guided by memory-manager) moves details to `reference/` and keeps only an index in the body. This is described in the management guide — the agent handles it.

## Installation

Copy `skills/` and `plugins/` to your agent's config directory:

```bash
# OpenCode
cp -r skills/* .opencode/skill/
cp -r plugins/* .opencode/plugin/

# Claude Code
cp -r skills/* .claude/skills/
```

### Episodic Memory on Claude Code

Claude Code doesn't support JS plugin hooks, but it has `SessionEnd` hooks — shell commands that run when a conversation ends, with access to the full transcript.

**1. Add the hook** to `.claude/settings.json`:

```json
{
  "hooks": {
    "SessionEnd": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "bash .claude/hooks/capture-episode.sh"
          }
        ]
      }
    ]
  }
}
```

**2. Create the capture script** at `.claude/hooks/capture-episode.sh`:

```bash
#!/bin/bash
# Read hook input (JSON with session_id, transcript_path, etc.)
INPUT=$(cat)
TRANSCRIPT=$(echo "$INPUT" | jq -r '.transcript_path')

[ ! -f "$TRANSCRIPT" ] && exit 0

# Extract user/assistant turns from JSONL transcript
USER=$(jq -rs '[.[] | select(.role=="user")] | last | .content[:500]' "$TRANSCRIPT")
ASSISTANT=$(jq -rs '[.[] | select(.role=="assistant")] | last | .content[:1000]' "$TRANSCRIPT")

DATE=$(date +%Y-%m-%d)
TIME=$(date +%H:%M)
DIR=".claude/skills/memory-episodes/reference"
mkdir -p "$DIR"

# Append raw log
cat >> "$DIR/$DATE.md" <<EOF
## [$TIME]

> **User**
> $USER

**Assistant**
$ASSISTANT

---

EOF

# Optional: call Gemini Flash to generate a summary for SKILL.md
# Requires GEMINI_API_KEY in environment
if [ -n "$GEMINI_API_KEY" ]; then
  PROMPT="Summarize this conversation as one episode entry.\nUser: $USER\nAssistant: $ASSISTANT\nFormat:\n### $TIME — [title]\n**Keywords**: [3-5 keywords]\n[2-3 line summary]"
  SUMMARY=$(curl -s "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=$GEMINI_API_KEY" \
    -H "Content-Type: application/json" \
    -d "{\"contents\":[{\"parts\":[{\"text\":\"$PROMPT\"}]}],\"generationConfig\":{\"maxOutputTokens\":300}}" \
    | jq -r '.candidates[0].content.parts[0].text // empty')

  if [ -n "$SUMMARY" ]; then
    SKILL=".claude/skills/memory-episodes/SKILL.md"
    # Append summary under today's date header (simple append)
    echo -e "\n## $DATE\n\n$SUMMARY\n" >> "$SKILL"
  fi
fi
```

```bash
chmod +x .claude/hooks/capture-episode.sh
```

This gives Claude Code users the same episodic memory capability — raw logs always written, LLM summaries when `GEMINI_API_KEY` is set.

The episodic memory plugin needs an LLM for summarisation. Set `GEMINI_API_KEY` in your environment. Without it, raw conversation logs are still written — only the summaries are skipped.

## Design Decisions

**Why not a vector database?**
Adding a retrieval service means adding a dependency. Skill descriptions serve as a lightweight index. For the volume of personal memory (hundreds of entries, not millions), keyword matching in descriptions is sufficient. If the agent can read, it can retrieve.

**Why only 3+1 categories?**
We started with more. Fewer categories mean less ambiguity when classifying. Three manually-managed categories (profile, procedures, directives) plus one auto-managed (episodes) cover the space without overlap. The memory-manager skill can create new categories if needed — but in practice, three is enough.

**Why is memory-manager a skill, not code?**
Because the classification logic should be legible and editable. A markdown file that says "preferences and lessons both go to directives" is easier to adjust than a config object or a prompt buried in source code.

## Compatibility

Skills work with any agent that supports markdown files with YAML frontmatter — including [OpenCode](https://github.com/nicepkg/opencode), Claude Code, and their forks. The episodic memory plugin uses OpenCode's `chat.message`, `experimental.text.complete`, and `event` hooks.

## License

MIT
