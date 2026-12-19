# AI Workflow Visual Flowchart

We used AI where it is strong — parallel data research, French language extraction, adversarial review — and deterministic code where trust matters: every euro on screen is computed by hand-coded billing rules, never by a model. Diagram 1 shows how we researched, designed and built with AI during the day; Diagram 2 shows the runtime pipeline that handles a real job. Colours mark **AI steps** (purple), **deterministic CODE steps** (teal) and **HUMAN decisions** (orange).

## Diagram 1 · Build-time orchestration

```mermaid
flowchart TD
    subgraph RES["1 · Research — morning"]
        RAW["20 raw French exports<br/>CSV + JSONL"]:::code
        SUB["Parallel Claude subagents<br/>Python data analysis"]:::ai
        INT["15 staff interviews<br/>claims vs data"]:::human
        FIND["Quantified money leaks<br/>renewals 72% vs 17%, €528k quotes"]:::code
        RAW --> SUB --> FIND
        INT --> FIND
    end

    subgraph STRAT["2 · Strategy"]
        ADV["Proprietary advisor engine<br/>multi-turn offer and pricing"]:::ai
        FACT["Fact-check vs data and law<br/>several ideas rejected"]:::human
        ADV --> FACT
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
        LAYNE["Layne + coding agents<br/>app built to spec"]:::ai
        RULES["Deterministic billing engine<br/>hand-coded, no LLM"]:::code
    end

    subgraph TEST["5 · Test"]
        ACC["Acceptance tests<br/>on real jobs"]:::code
        REPLAY["Batch replay score<br/>invoices match to the cent"]:::code
    end

    DEPLOY["Hosted public URL<br/>incognito-tested, demo recorded"]:::human

    FIND --> ADV
    FACT --> R1
    FACT --> R2
    FIX --> SPEC --> LAYNE --> RULES
    RULES --> ACC --> REPLAY --> DEPLOY

    classDef ai fill:#7c3aed,stroke:#5b21b6,color:#ffffff
    classDef code fill:#0e7490,stroke:#155e75,color:#ffffff
    classDef human fill:#d97706,stroke:#92400e,color:#ffffff
```

## Diagram 2 · Runtime pipeline — AI vs CODE vs HUMAN

```mermaid
flowchart LR
    JOB["Today's jobs<br/>joint Paris + Lyon CRM"]:::code
    VOICE["Technician speaks<br/>typed-text fallback"]:::human
    STT["French speech-to-text"]:::ai
    EXTRACT["Claude extracts JSON<br/>parts, duration, result"]:::ai
    BILL["Coded billing rules<br/>rate card + contract terms"]:::code
    WARR["Warranty + flags<br/>no-contract, F-gas, R404A"]:::code
    GUARD["Over-billing block<br/>covered lines removed"]:::code
    APPROVE["Office one-tap approval<br/>edits recompute via rules"]:::human
    EXPORT["Sage / EBP import file"]:::code

    JOB --> VOICE --> STT --> EXTRACT --> BILL --> WARR --> GUARD --> APPROVE --> EXPORT

    classDef ai fill:#7c3aed,stroke:#5b21b6,color:#ffffff
    classDef code fill:#0e7490,stroke:#155e75,color:#ffffff
    classDef human fill:#d97706,stroke:#92400e,color:#ffffff
```

## Legend — what each colour really did

- **Purple (AI):** parallel Claude data-analysis subagents ran Python over the 20 raw French exports to quantify leaks (unbilled jobs, lapsed renewals 72% vs 17%, overdue F-gas checks, €528k unsent quotes, DSO); Claude handles French STT output and extracts structured job facts at runtime.
- **Strategy came from a proprietary advisor engine** (ours, distilled from operators who have scaled service businesses past $100M/yr), consulted in multi-turn sessions for offer and pricing design.
- **We rejected AI advice when the data or French law disagreed:** annual prepay already existed, payment terms over 60 days are illegal, weekend ops were out — rejected, not just noted.
- **Two independent AI reviewers** (Claude Fable 5.1 and GPT-6.3-Astra via Codex) critiqued the proposition and reproduced our numbers; their corrections drove the two-tier money story and a simpler demo.
- **Teal (CODE):** every invoice amount is computed by deterministic, hand-coded rules from the 2026 rate card and contract terms — no LLM ever sets a price, so edits recompute exactly and the over-billing guard can hard-block covered lines.
- **Orange (HUMAN):** a technician can always type instead of speak, and nothing reaches the Sage/EBP export without one-tap office approval.
- **Verification:** acceptance tests on real jobs (PLAN-2026-0073 at €263.48, re-edited to 55 min gives €220.48; a historical over-billing case is blocked) plus a batch replay that scores how many historical invoices the engine reproduces to the cent.
- **Honest limits:** ambiguous part matches are marked "à confirmer" rather than silently guessed, and the whole system produces import files and logs — it never sends anything to a real customer.
