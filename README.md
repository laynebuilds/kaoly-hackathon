# Quitus

A refrigeration technician talks for 15 seconds after a job, and the invoice is ready for the office to approve, with the reason printed under every line.

![Quitus in action: technician note, priced invoice, office approval, blocked over-billing](docs/quitus-demo.gif)

**Live:** [kaoly-hackathon-flax.vercel.app](https://kaoly-hackathon-flax.vercel.app)

| Screen | Link |
|---|---|
| Landing page | [/](https://kaoly-hackathon-flax.vercel.app) |
| Technician (phone) | [/tech.html](https://kaoly-hackathon-flax.vercel.app/tech.html) |
| Office | [/office.html](https://kaoly-hackathon-flax.vercel.app/office.html) |
| Proof | [/office.html#preuve](https://kaoly-hackathon-flax.vercel.app/office.html#preuve) |

The data is fictional hackathon material for a refrigeration and commercial kitchen repair company, Brévane Froid & Cuisine (Paris and Lyon). The UI is in French, with an FR / EN switch.

## The problem

Brévane needs about **€1M a year** of better results, and most of it is already sitting in its own data:

- **Renewals:** lapsed contracts that got a renewal proposal renewed **72%** of the time, against **17%** for those that got nothing. 173 of 223 got nothing.
- **Unsent quotes:** **34 quotes worth about €528k** are marked "to send" and never left the building.
- **Unbilled work:** about **€100k a year** of jobs are done and never invoiced.
- **Over-billing:** contract customers sometimes pay for things their contract covers, and they notice.

The root cause is the same everywhere: the paperwork after a job is slow, manual and depends on someone remembering the price list and the contract terms.

## How it works

1. **Technician** opens today's job on his phone and dictates a short note ("Pompe remplacée, une heure dix, essais OK"). He can also type it, or photograph a paper job sheet.
2. **Speech to text** (ElevenLabs Scribe) turns the audio into French text.
3. **Claude** reads the note and returns JSON: parts fitted, time on site, result, whether a quote is needed. Parts are then matched to the catalogue by plain code; anything ambiguous is marked "à confirmer".
4. **Billing rules** (hand-coded in `src/billing.js` from the 2026 price list and contract terms) compute every invoice line and print the rule that applied. They also raise warranty claims and sales flags.
5. **Office** sees the draft in a queue, can correct the duration or parts (the rules recompute instantly), and approves with one click.
6. **Export:** approved invoices go into a Sage / EBP import CSV for the accounting software.

## What is AI and what is code

| Step | Who does it |
|---|---|
| Speech to text | AI (ElevenLabs Scribe) |
| Reading the note into structured facts | AI (Claude, structured JSON output) |
| Reading a photo of a paper job sheet | AI (Claude) |
| Drafting renewal, quote and payment reminder letters | AI (Claude) |
| Matching parts to the catalogue | Code |
| **Every euro on every invoice** | **Code** (`src/billing.js`, pure functions, no network, no LLM) |
| Warranty claims and sales flags | Code |
| Approving an invoice or a letter | Human (office, one click) |

The model never sets a price. If a number is on screen, a rule computed it, and the rule is written next to it.

## The billing rules

Rate card 2026, euros excluding VAT:

| | Île-de-France | Lyon |
|---|---|---|
| Travel (flat fee) | €79 | €69 |
| Labour, per hour | €92 | €86 |
| Leak check (flat fee) | €145 | €135 |

- **Labour** is billed per started half hour, with a one hour minimum: 55 min = 1 h, 70 min = 1.5 h, 120 min = 2 h.
- **Parts** are billed at the catalogue sale price.

What each maintenance contract covers on a breakdown:

| | Essentiel | Confort | Premium |
|---|---|---|---|
| Travel | included | included | included |
| Labour | billed | included | included |
| Parts | billed | billed | included |
| Leak check | included | included | included |
| Preventive visits per year | 1 | 2 | 2 |

Other rules:

- **Return visits:** travel on a return visit is never billed, for any customer. Labour on a return is billed only to customers without a contract.
- **Customer absent:** travel is still due without a contract; nothing is billed under contract.
- **Extra preventive visits** beyond what the contract includes in that contract year are billed at the rate card.
- **Warranty:** when a fitted part has the same brand as the machine, the machine is still inside the manufacturer warranty period and the part is not a consumable, a warranty claim is raised for the office (claim window 60 days, €65 labour allowance).
- **Flags for the office:** customer without a contract (with the price of the matching contract offer), leak check overdue on machines with 5 kg or more of refrigerant, R404A machines (refills banned since 2025, offer a replacement quote), quote needed, extra preventive visit.
- **Over-billing guard:** when a past invoice is replayed, any line the contract covers is shown as blocked with the amount.

## Worked example: PLAN-2026-0073

Ice machine, Lyon, return visit for a customer whose Premium contract expired in March 2025 (so: no contract). Note: "Pompe remplacée, une heure dix, essais OK".

| Line | Rule | Amount |
|---|---|---|
| Travel (Lyon) | return visit, travel never billed | €0.00 |
| Labour, 70 min | no contract, return labour billed; 1.5 h x €86 | €129.00 |
| Pump POMPE-GLA-107 | no contract, catalogue price | €134.48 |
| **Total excl. VAT** | | **€263.48** |

Flag: customer without a contract, Essentiel offer at €1,200 a year for the 12 machines of the old contract.

If the office corrects the time on site to **55 min**, labour becomes 1 h x €86 and the total becomes **€220.48**.

### The €86 over-billing case: LY26-5271

A real past Lyon invoice (LY-F2026-04095): a return visit for a customer with an active Essentiel contract was billed €86 of labour (27 min, so 1 h). The rules say labour on a return visit is only billed without a contract, so €0 was due. The customer had written in to complain. In the office screen, "Rejouer un cas réel : LY26-5271" replays it and shows the €86 line as blocked over-billing, next to the customer's email.

## Proof

The Proof tab replays every past invoice that has a matching job through the same rules and compares the result to what was actually invoiced:

| | Invoices | Exact to the cent |
|---|---|---|
| **All** | 35,002 | **33,208 (94.9%)** |
| Paris (Île-de-France) | 28,100 | 27,066 (96.3%) |
| Lyon | 6,902 | 6,142 (89.0%) |

The differences are listed one by one, over-billed and under-billed, with the rule that explains each.

## Office tabs

- **À valider:** queue of technician submissions with the invoice draft, edits, one-click approval and the Sage / EBP export.
- **Renouvellements:** contracts whose anniversary is coming up, with a drafted renewal letter to approve.
- **Devis:** quotes that were never sent (send in batch) and replacement quotes to draft.
- **Impayés:** overdue invoices by age, with a drafted reminder letter and hand-off to debt collection.
- **Envois:** log of every simulated send (letters, quotes, reminders, collection).
- **Preuve:** every past invoice replayed through the rules.

## Architecture

- **Node.js + Express, no build step.** Plain HTML, CSS and ES modules in `public/`.
- **Data** is loaded from the company's CSV, JSONL and Markdown exports in `data/` once at startup (about 1.5 s), Paris (Sellsy / Sage) and Lyon (EBP) formats normalized into one in-memory store. No database.
- **Hosting:** the app server runs on Railway. Vercel is the public front door: it forwards every path to Railway, except the voice endpoint (`api/transcribe.js`), which runs on Vercel.

```
server.js              Express app and API routes
api/transcribe.js      Vercel function: speech to text
src/
  data.js              loads and joins every export (clients, contracts, machines, jobs, invoices)
  csv.js               CSV readers for the Paris and Lyon formats
  billing.js           rate card, contract coverage, warranty, flags, invoice audit (no AI)
  parts.js             part references and quantities (no AI)
  ai.js                speech to text, note extraction, paper sheet reading, letter drafts
  extras.js            renewals, quotes, late payments (simulated sends)
  score.js             replays past invoices through the rules (Proof tab)
  disputes.js          customer emails disputing an invoice
  store.js             in-memory queue, approval counter, outbox log
  translate.js         FR to EN view of the screens
public/
  index.html           landing page
  tech.html            technician screen (js/tech.js)
  office.html          office screen (js/office.js + one module per tab)
test/                  node:test suites
```

## Run locally

Requires Node 22 or later.

```
npm install
```

Create a `.env` file with:

```
ANTHROPIC_API_KEY=
ELEVENLABS_API_KEY=
```

Then:

```
npm start        # http://localhost:3000, or set PORT
npm test         # 107 tests
```

Typing a note works without the speech key; only the microphone needs `ELEVENLABS_API_KEY`.

## Safety

- **Nothing is ever sent to anyone.** Every "send" (invoice, letter, quote, reminder, collection) stops at a screen, a log entry or a downloadable file.
- **No prices from the model.** The AI reads and writes text; every amount comes from the hand-coded rules and can be traced to a line of the price list or the contract terms.
- **A human approves** every invoice before it reaches the accounting export.

## Team

- Layne Singh
- Parampreet Singh

Built at the Kaoly Hackathon, Paris, 19 December 2026.
