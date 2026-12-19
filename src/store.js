// In-memory application state: the office queue, the approval counter and
// the log of simulated sends. Nothing here ever leaves the server.
import crypto from "node:crypto";
import { round2 } from "./csv.js";

const submissions = new Map();
const outboxEntries = [];

const newId = (prefix) => `${prefix}-${crypto.randomBytes(4).toString("hex")}`;

export const store = {
  submissions,

  addSubmission(submission) {
    // A new note for the same job replaces the draft still waiting for approval.
    for (const [id, existing] of submissions) {
      if (existing.jobId === submission.jobId && existing.status === "pending" && existing.replay === submission.replay) {
        submissions.delete(id);
      }
    }
    submission.id = submission.id || newId("SUB");
    submission.createdAt = submission.createdAt || new Date().toISOString();
    submissions.set(submission.id, submission);
    return submission;
  },

  listSubmissions() {
    return [...submissions.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  },

  submittedJobIds() {
    return new Set([...submissions.values()].filter((s) => !s.replay).map((s) => s.jobId));
  },

  counter() {
    let approvedCount = 0;
    let recoveredHt = 0;
    let pendingCount = 0;
    let pendingHt = 0;
    let warrantyHt = 0;
    for (const s of submissions.values()) {
      const total = s.draft?.totalHt || 0;
      const warranty = (s.draft?.warranty || []).reduce((sum, w) => sum + (w.claimHt || 0), 0);
      if (s.status === "approved") {
        approvedCount += 1;
        // Only invoice euros that reached the export count. A replay of an old
        // job checks a past invoice: it is not new money.
        if (!s.replay) recoveredHt += total;
        if (!s.replay) warrantyHt += warranty;
      } else {
        pendingCount += 1;
        if (!s.replay) pendingHt += total;
      }
    }
    return {
      approvedCount,
      recoveredHt: round2(recoveredHt),
      pendingCount,
      pendingHt: round2(pendingHt),
      warrantyHt: round2(warrantyHt),
    };
  },

  outbox: {
    add({ kind, ref, to, subject, body, amountHt }) {
      const entry = {
        id: newId("ENV"),
        createdAt: new Date().toISOString(),
        kind,
        ref: ref ?? null,
        to: to ?? null,
        subject: subject ?? null,
        body: body ?? "",
        amountHt: amountHt ?? null,
      };
      outboxEntries.push(entry);
      return entry;
    },
    list() {
      return [...outboxEntries].reverse();
    },
  },
};
