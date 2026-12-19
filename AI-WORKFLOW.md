# AI Workflow Visual Flowchart

We used AI where it is strong — parallel data research, French language extraction, adversarial review — and deterministic code where trust matters: every euro on screen is computed by hand-coded billing rules, never by a model. Diagram 1 shows how we researched, designed and built with AI during the day; Diagram 2 shows the runtime pipeline that handles a real job; Diagram 3 shows the code architecture as actually deployed and live-tested today. Colours mark **AI steps** (purple), **deterministic CODE steps** (teal) and **HUMAN decisions** (orange).

## Diagram 1 · Build-time orchestration

```mermaid
flowchart TD
    subgraph RES["1 · Research — morning"]
        RAW["20 raw French exports<br/>CSV + JSONL, Paris + Lyon"]:::code
        SUB["Parallel Claude subagents<br/>Python data analysis"]:::ai
        INT["15 staff interviews<br/>claims vs data"]:::human
        FIND["Quantified money leaks<br/>renewals 72% vs 17%, €528k quotes"]:::code
        RAW --> SUB --> FIND
        INT --> FIND
    end

    subgraph STRAT["2 · Strategy — the core of our approach"]
        ADV["Our proprietary advisor engine —<br/>purpose-built to gut and re-architect<br/>service businesses, distilled from operators<br/>who've scaled past $100M/yr"]:::ai
        FACT["Adversarial fact-check of every recommendation<br/>against our own data and French law"]:::human
        REJ["Advice REJECTED when reality disagreed:<br/>annual prepay already existed, 60-day<br/>payment-term limit, weekend ops out"]:::human
        KEEP["Advice adopted:<br/>offer design + pricing structure"]:::human
        ADV --> FACT
        FACT --> REJ
        FACT --> KEEP
    end

    subgraph REV["3 · Adversarial review"]
        R1["Claude Fable 5.1<br/>independent critique"]:::ai
        R2["GPT-6.3-Astra via Codex<br/>reproduced our numbers"]:::ai
        FIX["Corrections adopted<br/>two-tier story, simpler demo"]:::human
        R1 --> FIX
        R2 --> FIX
    end

    SPEC["BUILD_SPEC.md<br/>blocks 0 to 5, 7 acceptance tests"]:::human

    subgraph BUILD["4 · Build"]
        AGENTS["Engineer + coding agents<br/>app built to spec"]:::ai
        RULES["Deterministic billing engine<br/>hand-coded, no LLM"]:::code
    end

    subgraph TEST["5 · Test"]
        ACC["Acceptance tests<br/>on real jobs"]:::code
        REPLAY["Historical-case replay endpoint<br/>LY26-5271 wrong €86 line blocked"]:::code
    end

    DEPLOY["Hosted public URL<br/>incognito-tested, demo recorded"]:::human

    FIND --> ADV
    KEEP --> R1
    KEEP --> R2
    FIX --> SPEC --> AGENTS --> RULES
    RULES --> ACC --> REPLAY --> DEPLOY

    classDef ai fill:#7c3aed,stroke:#5b21b6,color:#ffffff
    classDef code fill:#0e7490,stroke:#155e75,color:#ffffff
    classDef human fill:#d97706,stroke:#92400e,color:#ffffff
```

## Diagram 2 · Runtime pipeline — AI vs CODE vs HUMAN

```mermaid
flowchart LR
    JOB["Today's jobs<br/>joined Paris + Lyon CRM"]:::code
    VOICE["Technician speaks<br/>typed-text fallback"]:::human
    STT["French speech-to-text"]:::ai
    EXTRACT["Claude extracts JSON<br/>parts, duration, result"]:::ai
    BILL["Coded billing rules<br/>rate card + contract terms"]:::code
    WARR["Warranty + flags<br/>no-contract, F-gas, R404A"]:::code
    GUARD["Over-billing hard block<br/>covered lines removed"]:::code
    APPROVE["Office one-tap approval<br/>edits recompute via rules"]:::human
    EXPORT["Sage / EBP import file"]:::code

    JOB --> VOICE --> STT --> EXTRACT --> BILL --> WARR --> GUARD --> APPROVE --> EXPORT

    classDef ai fill:#7c3aed,stroke:#5b21b6,color:#ffffff
    classDef code fill:#0e7490,stroke:#155e75,color:#ffffff
    classDef human fill:#d97706,stroke:#92400e,color:#ffffff
```

## Diagram 3 · Code architecture (as deployed)

Every component below is running on the live app and was exercised today; nothing here is aspirational.

```mermaid
flowchart TD
    subgraph FE["Front end — static, French, phone-first"]
        TECH["tech.html<br/>technician view"]:::code
        OFFICE["office.html<br/>office approval view"]:::code
        ESM["Plain ES modules<br/>no framework"]:::code
        TECH --- ESM
        OFFICE --- ESM
    end

    subgraph API["JSON API — same host"]
        JOBS["GET /api/jobs<br/>GET /api/jobs/:id<br/>joined context: job + client + machine<br/>+ contract + coverage + invoices"]:::code
        PREVIEW["POST /api/jobs/:id/preview<br/>POST /api/jobs/:id/submit<br/>text in → extraction + draft out"]:::code
        TRANS["POST /api/transcribe<br/>French STT"]:::ai
        OCR["POST /api/ocr<br/>paper-sheet photo"]:::ai
        QUEUE["GET /api/queue<br/>submissions + counter<br/>counter counts approved only"]:::code
        PATCHSUB["PATCH /api/submissions/:id"]:::code
        REPLAYEP["POST /api/replay/:jobId<br/>replays a real historical case"]:::code
        NOTES["GET /api/demo-notes<br/>pre-recorded voice notes"]:::code
    end

    STORE["Joined in-memory store built at startup<br/>from the 20 raw Paris + Lyon exports<br/>handles Lyon semicolon delimiter,<br/>UTF-8 BOM, French decimals"]:::code

    subgraph AILAYER["AI layer"]
        STT3["French speech-to-text"]:::ai
        EXTRACT3["Claude extraction to structured JSON<br/>parts matched to catalogue refs<br/>ambiguous → marked à confirmer"]:::ai
    end

    ENGINE["Deterministic billing engine<br/>2026 rate card + contract terms<br/>every line carries its rule text<br/>over-billing guard hard-blocks covered lines"]:::code

    APPROVAL["Human approval queue<br/>office reviews, edits, approves"]:::human

    EXPORT3["Sage / EBP-shaped CSV export"]:::code

    FE --> API
    JOBS --> STORE
    PREVIEW --> STORE
    REPLAYEP --> STORE
    QUEUE --> STORE
    TRANS --> STT3
    OCR --> EXTRACT3
    STT3 --> EXTRACT3
    PREVIEW --> EXTRACT3
    EXTRACT3 --> ENGINE
    STORE --> ENGINE
    ENGINE --> APPROVAL
    PATCHSUB --> APPROVAL
    APPROVAL --> EXPORT3

    classDef ai fill:#7c3aed,stroke:#5b21b6,color:#ffffff
    classDef code fill:#0e7490,stroke:#155e75,color:#ffffff
    classDef human fill:#d97706,stroke:#92400e,color:#ffffff
```

## Legend — what each colour really did

- **Purple (AI):** parallel Claude data-analysis subagents ran Python over the 20 raw French exports to quantify leaks (unbilled jobs, lapsed renewals 72% vs 17%, overdue F-gas checks, €528k unsent quotes, DSO); at runtime, French speech-to-text plus Claude extraction turn a spoken note into structured JSON, with parts matched to catalogue refs and anything ambiguous marked "à confirmer" instead of guessed.
- **Strategy came from our proprietary advisor engine — purpose-built to gut and re-architect service businesses, distilled from operators who've scaled past $100M/yr** — consulted in multi-turn sessions for offer and pricing design.
- **Its advice was adversarially fact-checked and sometimes rejected** when our own data or French law disagreed: annual prepay already existed, payment terms over 60 days are illegal in France, weekend ops were out — rejected, not just noted. What survived the fact-check became the offer.
- **Two independent AI reviewers** (Claude Fable 5.1 and GPT-6.3-Astra via Codex) critiqued the proposition and reproduced our numbers; their corrections drove the two-tier money story and a simpler demo.
- **Teal (CODE):** every invoice amount is computed by deterministic, hand-coded rules from the 2026 rate card and contract terms — no LLM ever sets a price, every line carries the text of the rule that produced it, so office edits recompute exactly and the over-billing guard can hard-block covered lines.
- **Orange (HUMAN):** a technician can always type instead of speak, and nothing reaches the Sage/EBP export without one-tap office approval; the queue counter counts approved items only.
- **Verification — all reproduced on the live app today:** preview of "Pompe remplacée, une heure dix, essais OK" on job PLAN-2026-0073 returns €263.48 HT; the same job edited to 55 min returns €220.48 (the 1h-minimum rule applies); POST /api/replay/LY26-5271 replays the real historical case where €86 was wrongly billed and the engine blocks the line, citing invoice LY-F2026-04095.
- **Honest limits:** ambiguous part matches are marked "à confirmer" rather than silently guessed; replay is per-case via the replay endpoint, not a batch score; and the whole system produces import files and logs — it never sends anything to a real customer.
