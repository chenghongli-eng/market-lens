# MarketLens

AI-powered personal investment assistant desktop application.

---

## MUST READ Before Any Work

### 0. Start here (if you have never read this repo)

| Document | What it gives you |
|---|---|
| [`docs/codewiki/README.md`](docs/codewiki/README.md) | 29 篇源码深潜笔记，每篇带 `Sources:` 路径+行号。从《产品概览》开始，不用翻源码 |
| [`docs/notes/README.md`](docs/notes/README.md) | 不能对外说错的事实、简历取证纪律、开发环境坑、项目沿革 |
| [`docs/notes/KNOWN-DEBTS.md`](docs/notes/KNOWN-DEBTS.md) | **写任何对外材料前必读**：评测的四条红线 |

### Required Skills

**Always load these skills when working on this project:**

| Skill | Purpose | Trigger |
|-------|---------|---------|
| LongBridge skill (`skills/longbridge*/SKILL.md`, in-repo) | LongBridge CLI integration | Market data queries |
| `~/.claude/skills/pi-coding-agent/SKILL.md` | Pi Agent extension development | Tool/extension work |
| `~/.claude/skills/craft-agent-template/SKILL.md` | Electron + React + Tailwind patterns | Frontend/architecture |

The LongBridge skills ship **in this repo** under `skills/`; the other two live in
`~/.claude/skills/` (not present on every machine — fall back to
[`docs/coding-guide.md`](docs/coding-guide.md) and [`docs/architecture.md`](docs/architecture.md)).

**Install LongBridge skill:**
```bash
npx skills add longbridge/developers -g -y
```

### Critical Rules

1. **LongBridge CLI is user-installed** — NEVER bundle it in the app
2. **Symbol validation** — Validate with `/^[A-Z0-9]{1,5}\.(US|HK|SG|SH|SZ|HAS)$/` before exec
3. **Use execa array params** — Never string concatenation for commands
4. **Session isolation** — Use `atomFamily` for per-session state
5. **Never commit registry-mirror noise** — if `bun.lock` shows `registry.npmmirror.com` churn, `git checkout -- bun.lock` first
6. **Never state unverified quality numbers** — see `docs/notes/KNOWN-DEBTS.md` before writing any external claim

### Required Setup (User Must Do)

```bash
# Install LongBridge CLI
curl -sSL https://open.longbridge.com/longbridge/longbridge-terminal/install | sh
longbridge auth login
```

---

## Quick Commands

```bash
bun install          # Install dependencies
bun run dev          # Start development
bun run build         # Build project
bun run typecheck     # Type check
```

---

## Project Structure

```
marketlens/
├── packages/
│   ├── longbridge-tools/   # CLI wrapper (executor, validator)
│   ├── pi-extension/        # Pi Agent tools (get_quote, get_portfolio)
│   └── ui/                   # React components
└── apps/
    └── electron/            # Desktop app
```

---

## Detailed Documentation (On-Demand)

| Need | Document |
|------|----------|
| Source deep-dive (29 pages) | `docs/codewiki/README.md` |
| Project notes / red lines | `docs/notes/README.md` |
| Full requirements | `docs/PRD.md` |
| System architecture | `docs/architecture.md` |
| LongBridge setup | `docs/longbridge-skill-setup.md` |
| CLI command reference | `docs/api-reference.md` |
| Coding patterns | `docs/coding-guide.md` |
| Pi Agent skill | `~/.claude/skills/pi-coding-agent/SKILL.md` |
| Electron patterns | `~/.claude/skills/craft-agent-template/SKILL.md` |

---

## Verification Before Completion

- [ ] TypeScript passes (`bun run typecheck`)
- [ ] Symbol validation before any LongBridge call
- [ ] execa uses array parameters (no shell injection)
- [ ] Error handling covers: not installed, timeout, invalid symbol

---

## Getting Help

1. **LongBridge integration** → `docs/longbridge-skill-setup.md`
2. **Pi Agent tools** → `docs/coding-guide.md` + `pi-coding-agent` skill
3. **UI/Architecture** → `craft-agent-template` skill
4. **Ask for clarification** → Don't guess