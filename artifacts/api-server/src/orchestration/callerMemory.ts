/**
 * Graphiti-style three-layer caller memory — never forgets
 * ─────────────────────────────────────────────────────────────────
 *
 * L0 — caller_facts      (atomic fact nodes)
 *       Conflict resolution: superseded_by edges (old fact → new fact)
 *       Provenance:          fact_sources edges  (fact → source sentences)
 *       "Current" facts: WHERE superseded_by_id IS NULL
 *
 * L1 — caller_call_archive  (episode nodes)
 *       Synthesis:   insight_facts edges (episode → facts extracted from it)
 *       One row per call, never deleted.
 *
 * L2 — caller_sentences  (sentence nodes)
 *       Sequential utterances within an episode, ordered by sequence_num.
 *       NEXT edges = sequence_num ordering within episode_id.
 *
 * Integration (both session.ts and webcall.ts):
 *   Call start  → loadCallerContext()  + injectEnhancedMemory()
 *   Mid-call    → latchCallerName()    (real-time name detection)
 *              → latchCallerFact()     (real-time pattern-based facts)
 *   Call end    → updateCallerProfile() (archives + LLM extraction + supersession)
 */

import {
  db,
  callerProfilesTable,
  scheduledCallbacksTable,
  callerFactsTable,
  callerCallArchiveTable,
  callerSentencesTable,
  callerFactSentenceLinksTable,
  callerEpisodeFactLinksTable,
  pendingCallerFactsTable,
  canonicalizeCallerKey,
  isRealPhoneNumber,
  humanPhone,
  resolveCallerKey,
  type CallDirection,
} from "@workspace/db";
import { compactPromptCore } from "@workspace/db/prompt-core";

// Re-export the shared caller-identity helpers so existing importers
// (session.ts, etc.) keep working through callerMemory's public surface.
export { canonicalizeCallerKey, isRealPhoneNumber, humanPhone, resolveCallerKey };
export type { CallDirection };
import { and, eq, ne, desc, isNull, inArray, sql } from "drizzle-orm";
import { normalizeSpokenEmail } from "./transcriptQuality.js";
import { createHash } from "node:crypto";
import type { ConversationTurn } from "./types.js";
import type { createLLMAdapter } from "./adapters/llm/index.js";
import { logger } from "../lib/logger.js";
import {
  DURABLE_FACT_LABELS,
  durableFactsPromptBlock,
  isDurableFactKey,
  validateFactCandidate,
  isFactValueGrounded,
  shouldSupersedeFact,
  canonicalizeFactKey,
  extractDateOfBirthFactValue,
  extractPhoneFactValue,
  extractEmailFactValue,
} from "./callerMemory-durable-facts.js";

export {
  DURABLE_FACT_KEYS,
  canonicalizeFactKey,
  isDurableFactKey,
  normalizeDurableFact,
  validateFactCandidate,
  shouldSupersedeFact,
  MIN_FACT_CONFIDENCE,
  HIGH_CONFIDENCE_OVERRIDE,
} from "./callerMemory-durable-facts.js";

// ── Types ────────────────────────────────────────────────────────────────────

type LLMAdapter = ReturnType<typeof createLLMAdapter>;

export interface CallerProfile {
  id: number;
  agentId: number;
  phoneNumber: string;
  name: string | null;
  summary: string | null;
  callCount: number;
  lastCalledAt: Date | null;
  lastCallDropped: boolean;
  lastCallDroppedAt: Date | null;
  predictedIntent: string | null;
  riskScore: number | null;
  sentimentTrend: string | null;
  /** BCP-47 code of the language the caller was speaking when the last call ended.
   *  When languageAutoDetect is ON, the next call starts in this language. */
  preferredLanguage: string | null;
}

export interface CallerFact {
  id: number;
  key: string;
  value: string;
  confidence: number;
  sourceCallId: number | null;
  /** L2 sentence IDs this fact was sourced from (fact_sources provenance) */
  sourceSentenceIds: number[];
  /** Non-null if this fact has been superseded (points to the newer fact's id) */
  supersededById: number | null;
  createdAt: Date;
}

export interface CallerCallRecord {
  id: number;
  callId: number | null;
  summary: string | null;
  durationSeconds: number | null;
  sentiment: string | null;
  createdAt: Date;
}

export interface CallerContext {
  profile: CallerProfile | null;
  facts: CallerFact[];         // only current (non-superseded) facts
  recentCalls: CallerCallRecord[];  // last 5 archived calls
  /** Tail (last few utterances) of the prior conversation when it ended abruptly
   *  (dropped within the dropped-call window). null when there is nothing to resume. */
  abruptEndTail?: Array<{ speaker: "agent" | "caller"; text: string }> | null;
  /** True when this caller's stored memory was written under a DIFFERENT agent
   *  persona than the one currently configured (the agent was repurposed). When
   *  set, injectEnhancedMemory suppresses ALL domain-bearing memory so a stale
   *  persona's intent/facts/episodes can't bleed into the new one. */
  personaChanged?: boolean;
}

// Reserved caller_fact key holding a fingerprint of the agent persona that last
// wrote this caller's memory. Lets us detect persona/domain whiplash when an
// agent is repurposed (e.g. real-estate → insurance) so stale intent/facts are
// not reused. Never shown to the LLM — filtered out of the facts list on load.
export const PERSONA_HASH_FACT_KEY = "__agent_persona_hash";

/** Freeform operator / CRM note written via API or campaign lead notes. */
export const OPERATOR_UPDATE_FACT_KEY = "operator_update";
/** Prefix for structured CRM/request fields written via the caller-memory update API. */
export const EXTERNAL_FACT_PREFIX = "ext_";
const OPERATOR_FACT_VALUE_MAX = 2000;

export function isOperatorFactKey(key: string): boolean {
  return key === OPERATOR_UPDATE_FACT_KEY || key.startsWith(EXTERNAL_FACT_PREFIX);
}

/**
 * Canonical key for an operator/CRM fact. Identity keys stay durable (name, email, …);
 * request-status fields are namespaced `ext_*` so they always inject even though they
 * are not durable identity facts.
 */
export function sanitizeExternalFactKey(raw: string): string | null {
  const original = raw.trim();
  if (!original || original.startsWith("__")) return null;
  const slug = original
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!slug) return null;
  if (slug === OPERATOR_UPDATE_FACT_KEY) return OPERATOR_UPDATE_FACT_KEY;
  if (slug.startsWith(EXTERNAL_FACT_PREFIX)) {
    const rest = slug.slice(EXTERNAL_FACT_PREFIX.length).replace(/^_+/, "");
    if (!rest) return null;
    return `${EXTERNAL_FACT_PREFIX}${rest}`.slice(0, 48);
  }
  return `${EXTERNAL_FACT_PREFIX}${slug}`.slice(0, 48);
}

/** Lead-sheet / campaign variable key (no `ext_` prefix so `{{order_status}}` still works). */
export function sanitizeLeadContextKey(raw: string): string | null {
  const original = raw.trim();
  if (!original || original.startsWith("__")) return null;
  let slug = original
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  if (!slug) return null;
  if (slug.startsWith(EXTERNAL_FACT_PREFIX) && slug.length > EXTERNAL_FACT_PREFIX.length) {
    slug = slug.slice(EXTERNAL_FACT_PREFIX.length);
  }
  return slug || null;
}

export interface ExternalMemoryUpdate {
  note?: string;
  facts?: Array<{ key: string; value: string }>;
  context?: Record<string, string>;
}

export function parseExternalMemoryBody(body: unknown): { error: string } | { update: ExternalMemoryUpdate } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "JSON object required" };
  }
  const raw = body as Record<string, unknown>;
  const update: ExternalMemoryUpdate = {};

  if (raw["note"] != null) {
    if (typeof raw["note"] !== "string") return { error: "note must be a string" };
    const note = raw["note"].trim();
    if (note) update.note = note.slice(0, OPERATOR_FACT_VALUE_MAX);
  }

  if (raw["facts"] != null) {
    if (!Array.isArray(raw["facts"])) return { error: "facts must be an array" };
    const facts: Array<{ key: string; value: string }> = [];
    for (const item of raw["facts"]) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const key = typeof rec["key"] === "string" ? rec["key"].trim() : "";
      const value = rec["value"] == null ? "" : String(rec["value"]).trim();
      if (key && value) facts.push({ key, value: value.slice(0, OPERATOR_FACT_VALUE_MAX) });
    }
    if (facts.length) update.facts = facts;
  }

  if (raw["context"] != null) {
    if (typeof raw["context"] !== "object" || Array.isArray(raw["context"])) {
      return { error: "context must be an object of string values" };
    }
    const context: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw["context"] as Record<string, unknown>)) {
      if (v == null) continue;
      const value = String(v).trim();
      if (k.trim() && value) context[k.trim()] = value.slice(0, OPERATOR_FACT_VALUE_MAX);
    }
    if (Object.keys(context).length) update.context = context;
  }

  if (!update.note && !update.facts && !update.context) {
    return { error: "Provide note, facts, and/or context" };
  }
  return { update };
}

/** Keep only caller/agent speech — tool JSON must never feed extraction or L2 archive. */
export function speakerTurns(history: ConversationTurn[]): ConversationTurn[] {
  return history.filter((t) => {
    if (t.role !== "user" && t.role !== "assistant") return false;
    const text = (t.content ?? "").trim();
    if (!text) return false;
    // Inline tool echoes sometimes land as assistant content
    if (/^\[Tool (?:result|call)/i.test(text)) return false;
    if (t.role === "assistant" && t.toolCalls && t.toolCalls.length > 0 && !text) return false;
    return true;
  });
}

export function formatSpeakerTranscript(history: ConversationTurn[]): string {
  return speakerTurns(history)
    .map((t) => `${t.role === "user" ? "Caller" : "Agent"}: ${t.content}`)
    .join("\n");
}

const EPISODE_SKIP_LINE =
  /^(yes|yeah|yep|ok|okay|no|nah|hmm|uh|um|hi|hello|thanks|thank you|please|wait|சரி|ஆமா|ஆம்|இல்ல|இல்லை|ஹாய்|வணக்கம்)[.!?]*$/iu;

const EPISODE_IMPORTANT_CUE =
  /(?:\bname\b|பேரு|பேர்|பெயர்|\bperu\b|\bpeyar\b|\bage\b|வயசு|ஊர்|\boor\b|\bfrom\b|\blive\b|\bwork\b|வேலை|பணி|\bprofessor\b|\bpolicy\b|\bplan\b|\bproduct\b|\bemail\b|\bmail\b|\bdob\b|\bbirthday\b|date of birth|\bphone\b|\bmobile\b|\bwhatsapp\b|\bwtsp\b|கிடையாது|\bella\b|\bwant\b|\bneed\b|வேணும்|வேண்டும்|\benoda\b|\bennoda\b|நான்\s)/iu;

/**
 * Caller lines worth keeping on the episode card when the extract LLM is down.
 * Identity / need cues first; otherwise the longest recent caller utterances.
 */
export function pickImportantCallerLines(
  sentences: Array<{ speaker: string; text: string }>,
  max = 3,
): string[] {
  const caller = sentences
    .filter((s) => s.speaker === "caller")
    .map((s) => s.text.replace(/\s+/g, " ").trim())
    .filter((t) => t.length >= 8 && !EPISODE_SKIP_LINE.test(t));
  const cued = caller.filter((t) => EPISODE_IMPORTANT_CUE.test(t));
  const pool = (cued.length > 0 ? cued : caller.filter((t) => t.length >= 18)).slice(-max);
  return pool.map((t) => (t.length > 180 ? `${t.slice(0, 177)}…` : t));
}

/** Readable episode blurb when the extract LLM omits / fails summary. */
export function buildFallbackEpisodeSummary(opts: {
  name?: string | null;
  facts: Array<{ key: string; value: string }>;
  wasDropped?: boolean;
  callerHighlights?: string[];
}): string {
  const parts: string[] = [];
  const name = opts.name?.trim();
  if (name) parts.push(`Caller ${name}`);

  const skip = new Set(["name", "language_pref", PERSONA_HASH_FACT_KEY]);
  const detailBits: string[] = [];
  for (const f of opts.facts) {
    if (skip.has(f.key)) continue;
    const label = isDurableFactKey(f.key) ? DURABLE_FACT_LABELS[f.key] : f.key;
    detailBits.push(`${label} ${f.value}`);
  }
  if (detailBits.length > 0) {
    parts.push(parts.length ? `shared ${detailBits.join(", ")}` : `Caller shared ${detailBits.join(", ")}`);
  }

  let summary = parts.length > 0
    ? `${parts.join(" — ")}.`
    : "Call completed; limited caller details were captured.";
  const highlights = (opts.callerHighlights ?? []).filter(Boolean);
  if (highlights.length > 0) {
    summary += ` Caller said: ${highlights.join(" / ")}`;
  }
  if (opts.wasDropped) {
    summary += " Call dropped before a natural ending.";
  }
  return summary.slice(0, 800);
}

// BCP-47 → plain-name value stored in the language_pref fact. Reverse of the
// LANG_PREF_TO_BCP47 map session.ts uses at call start to seed the STT/agent
// language from this fact — keys/values MUST stay in sync with that map.
const BCP47_TO_LANG_PREF: Record<string, string> = {
  "en-IN": "english",
  "hi-IN": "hindi",
  "ta-IN": "tamil",
  "te-IN": "telugu",
  "kn-IN": "kannada",
  "ml-IN": "malayalam",
  "mr-IN": "marathi",
  "bn-IN": "bengali",
  "gu-IN": "gujarati",
  "pa-IN": "punjabi",
  "or-IN": "odia",
  "ur-IN": "urdu",
};

/**
 * Stable fingerprint of an agent's persona. Derived from the system prompt only
 * (the persona definition that changes when an agent is repurposed) — NOT from
 * compliance toggles, dates, or call-specific data, which would cause false
 * invalidation. Returns "" for an empty prompt (treated as "no fingerprint").
 */
export function computePersonaHash(systemPrompt: string | null | undefined): string {
  const src = (systemPrompt ?? "").trim();
  if (!src) return "";
  return createHash("sha1").update(src).digest("hex").slice(0, 16);
}

/**
 * Prefix on hashes derived from promptCore Identity (name/role/company).
 * Lets us tell leftover-script fingerprints apart from identity fingerprints
 * so migrating an essay into Identity/Flow does not look like a domain swap.
 */
export const PERSONA_IDENTITY_HASH_PREFIX = "id:";

/**
 * Fingerprint used for caller-memory persona-swap detection.
 *
 * Structured agents (promptCore with Identity) hash name/role/company only —
 * editing Additional script, Flow, or Instructions must not wipe returning-caller
 * memory. Legacy agents without Identity still hash the raw system prompt.
 */
export function computeAgentPersonaHash(opts: {
  systemPrompt?: string | null;
  promptCore?: unknown;
}): string {
  const identity = compactPromptCore(opts.promptCore)?.identity;
  const identitySrc = [identity?.name, identity?.role, identity?.company]
    .map((v) => (v ?? "").trim())
    .filter(Boolean)
    .join("\n");
  if (identitySrc) {
    return PERSONA_IDENTITY_HASH_PREFIX + computePersonaHash(`identity\n${identitySrc}`);
  }
  return computePersonaHash(opts.systemPrompt);
}

/** True when stored vs current hashes mean the agent was actually repurposed. */
export function isPersonaSwap(
  stored: string | null | undefined,
  current: string | null | undefined,
): boolean {
  if (!stored || !current) return false;
  const storedIdentity = stored.startsWith(PERSONA_IDENTITY_HASH_PREFIX);
  const currentIdentity = current.startsWith(PERSONA_IDENTITY_HASH_PREFIX);
  // Scheme change (essay-hash ↔ identity-hash) is a migration, not a new business.
  if (storedIdentity !== currentIdentity) return false;
  return stored !== current;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function daysSinceLabel(d: Date | null): string | null {
  if (!d) return null;
  const days = Math.floor((Date.now() - d.getTime()) / 86_400_000);
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7)  return `${days} days ago`;
  if (days < 30) return `${Math.floor(days / 7)} week${Math.floor(days / 7) > 1 ? "s" : ""} ago`;
  if (days < 365) return `${Math.floor(days / 30)} month${Math.floor(days / 30) > 1 ? "s" : ""} ago`;
  return `${Math.floor(days / 365)} year${Math.floor(days / 365) > 1 ? "s" : ""} ago`;
}

// ── Abrupt-end / dropped-call detection ──────────────────────────────────────

/** A prior call counts as "abruptly ended" if it was flagged dropped and that
 *  drop happened within this window. Used to decide whether to resume the thread. */
const DROPPED_CALL_WINDOW_MS = 60 * 60 * 1000;

/** How many trailing utterances of the prior conversation to keep for resuming. */
const ABRUPT_END_TAIL_SIZE = 6;

export function isAbruptEnd(profile: CallerProfile | null): boolean {
  if (
    profile?.lastCallDropped !== true
    || profile.lastCallDroppedAt == null
    || Date.now() - profile.lastCallDroppedAt.getTime() >= DROPPED_CALL_WINDOW_MS
  ) {
    return false;
  }
  // A later completed call updates lastCalledAt but may fail to clear the
  // sticky drop flag (call 21824 resumed a finished 21822). The drop is stale
  // once lastCalledAt is after the drop stamp.
  if (
    profile.lastCalledAt
    && profile.lastCalledAt.getTime() > profile.lastCallDroppedAt.getTime() + 1000
  ) {
    return false;
  }
  return true;
}

/** True when this call should resume a recently dropped thread (not cold-start). */
export function isResumeDroppedCall(ctx: CallerContext): boolean {
  if (ctx.personaChanged) return false;
  if (!isAbruptEnd(ctx.profile)) return false;
  return isResumableTail(ctx.abruptEndTail ?? null);
}

/** Fetch the last `limit` utterances of an archived episode (L2), in chronological order. */
async function loadEpisodeTail(
  episodeId: number,
  limit: number,
): Promise<Array<{ speaker: "agent" | "caller"; text: string }>> {
  const rows = await db
    .select({
      speaker:     callerSentencesTable.speaker,
      text:        callerSentencesTable.text,
      sequenceNum: callerSentencesTable.sequenceNum,
    })
    .from(callerSentencesTable)
    .where(eq(callerSentencesTable.episodeId, episodeId))
    .orderBy(desc(callerSentencesTable.sequenceNum))
    .limit(limit);
  return rows
    .reverse()
    .map(r => ({ speaker: r.speaker as "agent" | "caller", text: r.text }));
}

/**
 * Decide whether an abrupt-end conversation tail is worth resuming.
 *
 * The "resume, do not restart" behaviour suppresses the agent's scripted opening
 * (brand/persona intro) and tells the model to pick the prior conversation back
 * up. That is only safe when the prior tail is a real, coherent exchange. If the
 * previous call was itself broken — the agent looping the same line, or the
 * caller side being STT garbage — resuming it drops the model straight back into
 * the broken state and the scripted intro never happens, and the new call tends
 * to drop too, feeding the next call (a self-perpetuating loop). In that case it is
 * treated as an unresumable drop: caller memory cold-starts (name only) so the
 * scripted opening is restored, rather than resuming the broken thread.
 */
function isResumableTail(
  tail: Array<{ speaker: "agent" | "caller"; text: string }> | null,
): boolean {
  if (!tail || tail.length === 0) return false;

  const normalize = (s: string) =>
    s.toLowerCase().replace(/[\s।॥,.!?…\-–—]+/g, " ").trim();

  // Looping prior call: the agent repeated the same — or a near-identical — line.
  // Resuming such a call drops the model straight back into the loop, so start
  // fresh instead. We fail safe toward "not resumable": a false positive just
  // means the agent gives its normal scripted opening, which is the desired
  // behaviour anyway.
  const agentLines = tail
    .filter(t => t.speaker === "agent")
    .map(t => normalize(t.text))
    .filter(t => t.length > 0);
  if (agentLines.length >= 2) {
    if (new Set(agentLines).size < agentLines.length) return false; // exact repeat
    for (let i = 0; i < agentLines.length; i++) {
      for (let j = i + 1; j < agentLines.length; j++) {
        const a = agentLines[i]!;
        const b = agentLines[j]!;
        const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
        // near-duplicate: one line contains the other, or they share a long prefix
        if (shorter.length >= 16 && longer.includes(shorter)) return false;
        let k = 0;
        while (k < shorter.length && a[k] === b[k]) k++;
        if (k >= 20) return false;
      }
    }
  }

  // A resume only makes sense if the caller actually contributed something
  // substantive to continue from. Reject all-agent tails and tails whose caller
  // turns are all empty or a single repeated token (typical STT garbage, e.g.
  // "मैं मैं मैं") — there is no real thread to pick back up.
  const callerLines = tail
    .filter(t => t.speaker === "caller")
    .map(t => normalize(t.text))
    .filter(t => t.length > 0);
  const hasSubstantiveCaller = callerLines.some(
    line => new Set(line.split(" ").filter(Boolean)).size >= 2,
  );
  if (!hasSubstantiveCaller) return false;

  return true;
}

/**
 * Resolve a caller-memory phone key from a known email fact (meeting attendees).
 * Returns the profile phoneNumber when an active email fact matches.
 */
export async function findCallerPhoneByEmail(
  agentId: number,
  email: string,
): Promise<string | null> {
  const normalized = email.trim().toLowerCase();
  if (!normalized || !normalized.includes("@")) return null;
  try {
    const [row] = await db
      .select({ phoneNumber: callerFactsTable.phoneNumber })
      .from(callerFactsTable)
      .where(and(
        eq(callerFactsTable.agentId, agentId),
        eq(callerFactsTable.key, "email"),
        sql`lower(${callerFactsTable.value}) = ${normalized}`,
        isNull(callerFactsTable.supersededById),
      ))
      .limit(1);
    const phone = row?.phoneNumber?.trim();
    return phone ? (canonicalizeCallerKey(phone) ?? phone) : null;
  } catch (err) {
    logger.warn({ err, agentId, email: normalized }, "findCallerPhoneByEmail failed");
    return null;
  }
}

// ── Layer 1 compat: load just the profile row ─────────────────────────────────

export async function loadCallerProfile(
  agentId: number,
  phoneNumber: string,
): Promise<CallerProfile | null> {
  // Defense-in-depth: never trust the caller to be already canonical.
  phoneNumber = canonicalizeCallerKey(phoneNumber) ?? phoneNumber;
  const [row] = await db
    .select()
    .from(callerProfilesTable)
    .where(and(eq(callerProfilesTable.agentId, agentId), eq(callerProfilesTable.phoneNumber, phoneNumber)));
  return row ?? null;
}

// ── L0+L1+L2: load full context ───────────────────────────────────────────────

export async function loadCallerContext(
  agentId: number,
  phoneNumber: string,
  currentPersonaHash?: string,
): Promise<CallerContext> {
  // Defense-in-depth: read with the SAME canonical key the write path uses, so a
  // non-canonical caller string can never silently miss stored memory.
  phoneNumber = canonicalizeCallerKey(phoneNumber) ?? phoneNumber;
  const [profile, currentFacts, recentCalls] = await Promise.all([
    // L1 profile
    loadCallerProfile(agentId, phoneNumber),

    // L0 — only CURRENT facts (WHERE superseded_by_id IS NULL)
    db
      .select()
      .from(callerFactsTable)
      .where(and(
        eq(callerFactsTable.agentId, agentId),
        eq(callerFactsTable.phoneNumber, phoneNumber),
        isNull(callerFactsTable.supersededById),
      ))
      .orderBy(desc(callerFactsTable.createdAt)),

    // L1 episodes — last 5
    db
      .select({
        id:              callerCallArchiveTable.id,
        callId:          callerCallArchiveTable.callId,
        summary:         callerCallArchiveTable.summary,
        durationSeconds: callerCallArchiveTable.durationSeconds,
        sentiment:       callerCallArchiveTable.sentiment,
        createdAt:       callerCallArchiveTable.createdAt,
      })
      .from(callerCallArchiveTable)
      .where(and(
        eq(callerCallArchiveTable.agentId,     agentId),
        eq(callerCallArchiveTable.phoneNumber, phoneNumber),
      ))
      .orderBy(desc(callerCallArchiveTable.createdAt))
      .limit(5),
  ]);

  const normalizedProfile: CallerProfile | null = profile ? {
    ...profile,
    predictedIntent:   (profile as any).predictedIntent   ?? null,
    riskScore:         (profile as any).riskScore         ?? null,
    sentimentTrend:    (profile as any).sentimentTrend    ?? null,
    preferredLanguage: (profile as any).preferredLanguage ?? null,
  } : null;

  // Self-heal previously-corrupted names on read (e.g. "tomorrow by" latched
  // before the NAME_STOPWORDS fix below existed). isPlausibleName is only a
  // structural check, not a semantic one, so a bad value written under the
  // old rules can sit in the DB indefinitely otherwise. Prefer the most
  // recent "name" fact (written via the more careful LLM extraction path) as
  // the fallback; if that's also implausible or missing, clear to null so the
  // agent asks the caller for their name instead of repeating garbage back.
  // Self-heal honorific-polluted names on read (e.g. "Karthik Madam" latched
  // before honorific stripping existed). Persist the cleaned form so the agent
  // never reads the honorific back as if it were part of the caller's name.
  if (normalizedProfile?.name) {
    const stripped = stripNameHonorifics(normalizedProfile.name);
    if (stripped !== normalizedProfile.name) {
      const badName = normalizedProfile.name;
      normalizedProfile.name = stripped || null;
      logger.warn(
        { agentId, phoneNumber, badName, healedName: normalizedProfile.name },
        "Caller memory: stripped honorific from stored name on read (self-heal)",
      );
      db.update(callerProfilesTable)
        .set({ name: normalizedProfile.name, updatedAt: new Date() })
        .where(and(
          eq(callerProfilesTable.agentId,     agentId),
          eq(callerProfilesTable.phoneNumber, phoneNumber),
        ))
        .catch((err) => logger.warn({ err, agentId, phoneNumber }, "Caller memory: honorific self-heal DB write failed"));
    }
  }

  if (normalizedProfile?.name && !isPlausibleName(normalizedProfile.name)) {
    const badName = normalizedProfile.name;
    const factName = currentFacts.find(r => r.key === "name")?.value ?? null;
    const healedName = factName && isPlausibleName(factName) ? factName : null;
    normalizedProfile.name = healedName;
    logger.warn(
      { agentId, phoneNumber, badName, healedName },
      "Caller memory: discarded implausible stored name on read (self-heal)",
    );
    db.update(callerProfilesTable)
      .set({ name: healedName, updatedAt: new Date() })
      .where(and(
        eq(callerProfilesTable.agentId,     agentId),
        eq(callerProfilesTable.phoneNumber, phoneNumber),
      ))
      .catch((err) => logger.warn({ err, agentId, phoneNumber }, "Caller memory: self-heal name DB write failed"));
  }

  // Self-heal mangled email facts on read (e.g., "ar.right.jimel.dot_five@gmail.com" from old pre-normalizer calls).
  const sanitizedFacts = currentFacts
    .map((f) => {
      if (!f) return null;
      if (f.key === "email" && f.value) {
        let cleaned = f.value
          .replace(/ar\.right/gi, "@")
          .replace(/dot_five/gi, "5")
          .replace(/\.?jimel\.?/gi, "gmail");
        cleaned = normalizeSpokenEmail(cleaned);
        const isValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned);
        if (!isValid) {
          logger.warn(
            { agentId, phoneNumber, invalidEmail: f.value },
            "Caller memory: discarded invalid stored email fact on read (self-heal)",
          );
          return null;
        }
        if (cleaned !== f.value) {
          logger.info(
            { agentId, phoneNumber, oldEmail: f.value, healedEmail: cleaned },
            "Caller memory: self-healed stored email fact on read",
          );
          return { ...f, value: cleaned };
        }
      }
      return f;
    })
    .filter((f): f is NonNullable<typeof f> => f !== null);

  // ── Resume support: when the previous call ended abruptly (dropped within the
  //    window), load the tail of that last episode so the agent can pick the
  //    thread back up instead of restarting. Best-effort — never blocks memory. ──
  let abruptEndTail: Array<{ speaker: "agent" | "caller"; text: string }> | null = null;
  if (isAbruptEnd(normalizedProfile) && recentCalls.length > 0) {
    try {
      const tail = await loadEpisodeTail(recentCalls[0]!.id, ABRUPT_END_TAIL_SIZE);
      if (tail.length > 0) abruptEndTail = tail;
    } catch (tailErr) {
      logger.warn({ agentId, phoneNumber, tailErr }, "Failed to load abrupt-end conversation tail — continuing without resume context");
    }
  }

  // ── Persona-change detection ───────────────────────────────────────────────
  // The reserved marker fact records the persona that last wrote this caller's
  // memory. If it exists and differs from the current agent persona, the agent
  // was repurposed — flag it so domain memory is suppressed for this call.
  // Absence = first persona ever seen = no mismatch (nothing stale to suppress).
  const storedPersonaHash = sanitizedFacts.find(r => r.key === PERSONA_HASH_FACT_KEY)?.value ?? null;
  const personaChanged = isPersonaSwap(storedPersonaHash, currentPersonaHash);
  if (personaChanged) {
    logger.warn(
      { agentId, phoneNumber, storedPersonaHash, currentPersonaHash },
      "Caller memory: agent persona changed since last contact — suppressing stale domain memory for this call",
    );
  }

  // Retrieval diagnostic: make memory hit/miss observable in the logs so a future
  // "the agent doesn't remember me" report is immediately diagnosable. The write
  // side already logs; this covers the read side keyed on the canonical identity.
  logger.info(
    {
      agentId,
      phoneNumber,
      hit: !!normalizedProfile,
      callCount: normalizedProfile?.callCount ?? 0,
      factCount: sanitizedFacts.filter(r => r.key !== PERSONA_HASH_FACT_KEY).length,
      archiveCount: recentCalls.length,
    },
    "Caller memory retrieval",
  );

  return {
    profile: normalizedProfile,
    facts: sanitizedFacts
      .filter(r => r.key !== PERSONA_HASH_FACT_KEY)
      .map(r => ({
        id:                r.id,
        key:               r.key,
        value:             r.value,
        confidence:        r.confidence,
        sourceCallId:      r.sourceCallId,
        sourceSentenceIds: [],  // fetched via junction table in detail endpoints only
        supersededById:    r.supersededById,
        createdAt:         r.createdAt,
      })),
    personaChanged,
    recentCalls: recentCalls.map(r => ({
      id:              r.id,
      callId:          r.callId,
      summary:         r.summary,
      durationSeconds: r.durationSeconds,
      sentiment:       r.sentiment ?? null,
      createdAt:       r.createdAt,
    })),
    abruptEndTail,
  };
}

// ── Layer 1 compat: inject old-style memory block ─────────────────────────────

export function injectCallerMemory(systemPrompt: string, profile: CallerProfile): string {
  const ctx: CallerContext = { profile, facts: [], recentCalls: [] };
  return injectEnhancedMemory(systemPrompt, ctx);
}

// ── Enhanced memory injection (all layers) ────────────────────────────────────

const STALE_DAYS = 90;  // facts older than this get a stale marker

export function injectEnhancedMemory(
  systemPrompt: string,
  ctx: CallerContext,
  opts?: {
    suppressGenderFact?: boolean;
    agentName?: string | null;
    direction?: "inbound" | "outbound";
    /** Canonical number of the person on this call (the line they are on now). */
    callerPhone?: string | null;
  },
): string {
  const { profile, facts, recentCalls } = ctx;
  // Persona whiplash guard: when the agent was repurposed since this caller's
  // memory was written, suppress ALL domain-bearing memory (predicted intent,
  // facts, summary, episodes, sentiment/risk, resume thread, and the
  // returning-caller instruction) and treat the call as cold. Only the caller's
  // name and the name-priority safety rule survive.
  const personaChanged = ctx.personaChanged ?? false;

  const lines: string[] = ["=== CALLER MEMORY ==="];

  const rawName = profile?.name ?? facts.find(f => f.key === "name")?.value ?? "unknown";
  const agentName = (opts?.agentName ?? "").trim();
  const nameIsAgent = callerNameCollidesWithAgent(rawName, agentName);
  const namePart = nameIsAgent ? "unknown" : rawName;
  const callCount  = profile?.callCount ?? 0;

  const headerParts: string[] = [`Name: ${namePart}`];

  const isRecentDrop = !personaChanged && isAbruptEnd(profile);
  // Only treat the drop as resumable when the prior tail is a coherent exchange.
  // A looping/garbage prior call must NOT suppress the scripted opening, or the
  // agent re-enters the broken thread and never re-introduces itself (doom loop).
  const abruptEndTail = ctx.abruptEndTail ?? null;
  const resumeDrop = isRecentDrop && isResumableTail(abruptEndTail);

  // A dropped call we've decided NOT to resume is treated as a cold start, just
  // like a persona change: the profile/summary/episodes were written by the
  // broken call and are contaminated, so we suppress all domain-bearing memory
  // and let the agent give its normal scripted opening instead of the
  // "don't re-introduce yourself" returning-caller behaviour. Only the caller's
  // name (and the name-priority safety rule) survive.
  const unresumableDrop = isRecentDrop && !resumeDrop;
  const suppressDomain = personaChanged || unresumableDrop;

  if (!suppressDomain && callCount > 0) {
    headerParts.push(`Calls: ${callCount}`);
  }
  if (resumeDrop) headerParts.push("⚠️ LAST CALL DROPPED");
  lines.push(headerParts.join("  |  "));

  // ── Historical-date guard ─────────────────────────────────────────────────
  // Summaries/facts below were written on PAST calls. A booking made "tomorrow"
  // last week is not "tomorrow" today. Even though the live prompt carries the
  // real current date, the model will happily parrot a stale relative word it
  // sees in memory — so tell it explicitly to recompute before speaking.
  if (!suppressDomain) {
    lines.push("");
    lines.push(
      "[DATE NOTE] Everything in this caller memory is from PAST calls. Do NOT repeat relative " +
        'time words ("today", "tomorrow", "yesterday", "next week") as written here — they were ' +
        "true when recorded, not necessarily now. Always recompute dates against the current " +
        "date/time given elsewhere in your instructions before saying them aloud (e.g. a meeting " +
        'stored as "tomorrow" may actually be today).',
    );
    // Call 21628: memory said the child was in eighth standard (itself recorded
    // as a "correction" from a prior call). The caller said twelfth four times
    // and the agent kept re-asserting eighth, ending with "you're saying eighth
    // or twelfth — which one should I update?" until the caller asked to be
    // called back. Stored facts are stale by definition; the live caller is not.
    lines.push(
      "[LIVE CORRECTION WINS] If the caller says anything in THIS call that contradicts a fact " +
        "above, the caller is right and the memory is out of date. Accept it immediately, use the " +
        "new value for the rest of the call, and do NOT argue, repeat the old value back, or ask " +
        "the caller to choose between the stored value and what they just told you.",
    );
    lines.push(
      "[NOT SAID ON THIS CALL] Do not speak or save a surname, email, pincode, date of birth, " +
        "or degree from this memory unless the caller says it again on this call.",
    );
  }

  // ── Previous call summary (single line — most recent call only) ───────────
  const latestSummary = suppressDomain
    ? null
    : (recentCalls.find(c => c.summary)?.summary ?? profile?.summary ?? null);
  if (latestSummary) {
    lines.push("");
    lines.push(`Previous call summary: ${latestSummary.trim()}`);
    // Anti-stall directive (call 4814): summaries describing a scheduled
    // callback or a topic that never actually started make weak models loop on
    // "shall we continue from earlier?" — asked 4× in one call, even after the
    // caller agreed twice. Tell the model how to ACT on the summary, not just
    // what it says.
    lines.push(
      "HOW TO USE THIS SUMMARY: On the OPENING of this call only, continue the pending topic. " +
        "After the caller has spoken on THIS call, answer what they just said — memory is background, " +
        "not a script. Do not re-open the prior-call pitch or re-ask a question already asked in this " +
        "conversation. Ask at most ONE short \"shall we continue?\"-style question for the whole call — " +
        "once the caller agrees (any yes/okay), or if you already asked once, go straight into the " +
        "substance. Never re-ask permission to continue.",
    );
  }

  // Predicted next-call intent (profile only today — now actually used live).
  if (!suppressDomain && profile?.predictedIntent?.trim()) {
    lines.push("");
    lines.push(`Likely reason for this call: ${profile.predictedIntent.trim()}`);
  }

  // ── L0: current (non-superseded) structured facts ─────────────────────────
  // These are the details already known about the caller — the agent must
  // rely on them instead of re-asking questions the caller already answered.
  const now = Date.now();
  const displayFacts = suppressDomain ? [] : facts.filter(f => {
    if (f.key === "name") return false;
    if (f.confidence < 0.5) return false;
    // Always suppress language_pref — agents have a fixed configured language;
    // stored preferences must not override it.
    if (f.key === "language_pref") return false;
    // Suppress a stored gender fact when the agent's gender-detection toggle is
    // OFF — otherwise the LLM keeps addressing the caller as Sir/Ma'am from
    // memory captured during earlier detection-ON calls. The fact stays in the
    // DB and becomes visible again if the toggle is turned back ON.
    if (opts?.suppressGenderFact && f.key === "gender") return false;
    // Soft/legacy keys from older open-vocab extracts stay in DB but are not
    // injected — only durable identity facts shape the live prompt.
    if (!isDurableFactKey(f.key)) return false;
    return true;
  });
  const currentLine = opts?.callerPhone ? extractPhoneFactValue(opts.callerPhone) : null;
  if (currentLine) {
    lines.push("");
    lines.push(
      `CALLER'S CURRENT LINE: ${currentLine} — the number they are on right now. When they say ` +
        `"same number" / "this number", this is the number. Never say these digits out loud — ` +
        `just say "this number". Only read back a number the caller dictated on this call.`,
    );
  }
  if (displayFacts.length > 0) {
    lines.push("");
    lines.push("KNOWN DETAILS ABOUT THIS CALLER (stable identity — do not re-ask):");
    for (const f of displayFacts) {
      const ageDays = Math.floor((now - f.createdAt.getTime()) / 86_400_000);
      const staleTag = ageDays > STALE_DAYS ? "  ⚠️ STALE — re-verify with the caller before relying on this" : "";
      const label = isDurableFactKey(f.key) ? DURABLE_FACT_LABELS[f.key] : f.key;
      lines.push(`• ${label}: ${f.value}${staleTag}`);
    }
  }

  // Operator / CRM updates are ground truth for this request. Always inject —
  // even when durable domain memory is suppressed (persona change / unresumable
  // drop) — so follow-up questions about the live request stay accurate.
  const operatorFacts = facts.filter((f) => isOperatorFactKey(f.key) && f.confidence >= 0.5 && f.value.trim());
  if (operatorFacts.length > 0) {
    lines.push("");
    lines.push(
      "OPERATOR / CRM UPDATES (current ground truth for this request — use to answer follow-ups; do not re-ask):",
    );
    for (const f of operatorFacts) {
      const label =
        f.key === OPERATOR_UPDATE_FACT_KEY
          ? "Latest update"
          : f.key.replace(new RegExp(`^${EXTERNAL_FACT_PREFIX}`), "").replace(/_/g, " ");
      lines.push(`• ${label}: ${f.value}`);
    }
  }

  // ── Resume thread: tail of the abruptly-ended prior conversation (L2) ──────
  const hasResumeTail = resumeDrop && !!abruptEndTail && abruptEndTail.length > 0;
  if (hasResumeTail) {
    lines.push("");
    lines.push("LAST EXCHANGES BEFORE THE CALL DROPPED (resume from here):");
    for (const t of abruptEndTail!) {
      const who = t.speaker === "caller" ? "Caller" : "You";
      lines.push(`${who}: ${t.text.trim()}`);
    }
  }

  // ── Behavioural instruction ───────────────────────────────────────────────
  // These directives are HIGH PRIORITY and must override any "introduce
  // yourself" / scripted-intro behaviour in the agent's base prompt below.
  lines.push("");
  // Identity contamination guard: the stored name may be from a previous caller
  // who used the same phone number. If this caller states their own name at any
  // point during the call, that self-stated name is authoritative and overrides
  // whatever is stored in memory above. Never keep calling the caller by the
  // stored name after they have told you a different name.
  lines.push(
    "⚠️ NAME PRIORITY RULE: If the caller states their own name at any point during this call " +
    "(e.g. \"My name is Gopi\", \"I'm Ravi\", \"This is Priya\"), immediately switch to that name " +
    "and use it exclusively for the rest of the call. The caller's self-stated name takes absolute " +
    "priority over the stored name shown above, which may belong to a previous caller on the same number.",
  );
  if (agentName) {
    lines.push(
      `⚠️ YOUR NAME IS ${agentName}. That name is you, not the caller. Never greet or address the caller as ${agentName}. ` +
      `Never add Madam, Sir, or Ma'am because of your own name.`,
    );
  }
  if (resumeDrop) {
    lines.push(
      "⚠️ IMPORTANT — RESUME, DO NOT RESTART: Your previous call with this caller ended abruptly (it dropped). " +
      "Do NOT re-introduce yourself or your company and do NOT start the conversation over. " +
      "Do NOT open with a fresh name greeting (no வணக்கம்/hello + name / how are you). " +
      "If YOU are speaking the very first opening line of THIS call (no assistant message has been spoken yet), " +
      "briefly acknowledge the drop in natural colloquial language, then immediately continue the topic " +
      "from LAST EXCHANGES BEFORE THE CALL DROPPED above — mid-thread, not from the beginning. " +
      "If an opening was ALREADY spoken on this call, do NOT acknowledge any drop/cut again — answer the " +
      "caller's latest message only. LAST EXCHANGES are background after the opening, not a script to replay. " +
      "Never invent a drop apology unless this is the opening OR the caller just said the call dropped. " +
      (hasResumeTail
        ? "On the opening only, pick up where those exchanges left off."
        : "On the opening only, continue naturally from the prior context above."),
    );
  } else if (!suppressDomain && callCount >= 1 && opts?.direction === "outbound") {
    // Call 42507: the "wait for them to speak" opener below made an outbound
    // follow-up re-pitch from step 1 — re-asking BHK, budget and timeline right
    // after the previous call had booked a site visit. On outbound WE called,
    // so the opener has to say why, tied to the last call.
    const namePhrase = namePart !== "unknown" ? ` by name (${namePart})` : "";
    lines.push(
      `⚠️ IMPORTANT — THIS IS A FOLLOW-UP CALL TO SOMEONE YOU ALREADY SPOKE WITH (call #${callCount + 1}). ` +
      `Do NOT introduce yourself or your company as if meeting for the first time, and do NOT restart your script from the first step. ` +
      `Open by greeting them${namePhrase} and, in one short clause, say you are following up on your last conversation ` +
      `(refer to what was agreed or pending in the Previous call summary, e.g. the booked visit or the brochure), then ask if it is a good time. ` +
      `After that, continue from where the previous call ended: treat every step already answered or agreed in the Previous call summary ` +
      `(requirement, budget, timeline, booking) as done — confirm or update it only if needed, and move to what is still pending.`,
    );
  } else if (!suppressDomain && callCount >= 1) {
    const namePhrase = namePart !== "unknown" ? ` by name (${namePart})` : " by name if known";
    lines.push(
      `⚠️ IMPORTANT — THIS IS A RETURNING CALLER YOU ALREADY KNOW (call #${callCount + 1}). ` +
      `Do NOT introduce yourself or your company as if meeting for the first time, and do NOT speak a generic first-time intro. ` +
      `Open by greeting them${namePhrase} in one short clause and ask if it is a good time to talk. ` +
      `Do NOT recap previous bookings, slots, times, or call summaries in the opener — wait for them to speak. ` +
      `Continue the relationship rather than starting cold.`,
    );
  }
  // Blanket "don't re-ask" rule: the agent's base script below was written as
  // if this were always a first-time caller, so on its own it will walk
  // through its scripted questions (name, what they're calling about, etc.)
  // regardless of what's already known. This directive overrides that for
  // any field already answered by the memory above, on EVERY returning-caller
  // path (normal repeat call, resumed drop) — not just the "don't
  // re-introduce yourself" case.
  if (!suppressDomain && (callCount >= 1 || resumeDrop)) {
    lines.push(
      "⚠️ DO NOT RE-ASK KNOWN INFORMATION: The base instructions below may include scripted " +
      "questions (e.g. asking for the caller's name, what they're calling about, or other " +
      "details, requirement, budget, timeline, or a booking) written as if this were a brand-new caller. " +
      "If the answer to any such question " +
      "is already present above (Name, Previous call summary, or Known details), treat it as " +
      "already answered — do NOT ask that question again. Use the known fact and move forward. " +
      "Do not ask permission to continue or recap the prior call. Only ask a scripted question " +
      "if its answer is genuinely missing from the memory above.",
    );
  }
  if (operatorFacts.length > 0) {
    lines.push(
      "⚠️ OPERATOR UPDATES ARE GROUND TRUTH: The OPERATOR / CRM UPDATES block above was written " +
      "by the team or CRM after the last conversation. Treat it as the current status of this " +
      "caller's request. Answer follow-up questions from it. Do not contradict it or re-ask for " +
      "details already stated there.",
    );
  }

  lines.push("=====================================");

  return `${lines.join("\n")}\n\n${systemPrompt}`;
}

/**
 * After the opening has been spoken, LAST EXCHANGES + the resume-drop banner
 * must not stay in the live system prompt. Weak models treat them as this-turn
 * homework and recap the prior call on every "continue" / "we already discussed"
 * (call 21828). Facts and name stay; the resume agenda does not.
 */
export function demoteResumeMemoryAfterOpening(systemPrompt: string): string {
  if (!systemPrompt.includes("=== CALLER MEMORY ===")) return systemPrompt;
  if (
    !systemPrompt.includes("LAST EXCHANGES BEFORE THE CALL DROPPED")
    && !systemPrompt.includes("RESUME, DO NOT RESTART")
    && !systemPrompt.includes("LAST CALL DROPPED")
  ) {
    return systemPrompt;
  }

  let out = systemPrompt.replace(/\s*\|\s*⚠️ LAST CALL DROPPED/g, "");
  out = out.replace(
    /\nLAST EXCHANGES BEFORE THE CALL DROPPED \(resume from here\):[\s\S]*?(?=\n⚠️ NAME PRIORITY RULE:)/,
    "\n",
  );
  out = out.replace(
    /\n⚠️ IMPORTANT — RESUME, DO NOT RESTART:[\s\S]*?(?=\n⚠️ |\n=====)/,
    "\n",
  );
  out = out.replace(
    /\nHOW TO USE THIS SUMMARY:[\s\S]*?(?=\n\n|\nLikely reason|\nKNOWN DETAILS|\n⚠️ )/,
    "\nHOW TO USE THIS SUMMARY: Background only — the opening already happened. Do not recap or re-ask permission to continue.\n",
  );
  return out;
}

// ── Graph helper: supersede or insert a fact (L0 conflict resolution) ─────────

/**
 * Insert a new fact node, superseding any existing current fact with the same key.
 *
 * - If the key doesn't exist: plain insert (no supersession).
 * - If the key exists with the SAME value: no-op (returns existing id).
 * - If the key exists with a DIFFERENT value: insert new node, draw
 *   superseded_by edge from old → new.
 *
 * Returns the id of the current (live) fact row.
 */
/** Public wrapper for writing a single durable caller fact (e.g. next meeting). */
export async function rememberCallerFact(opts: {
  agentId: number;
  phoneNumber: string;
  key: string;
  value: string;
  sourceCallId: number;
  confidence?: number;
}): Promise<void> {
  await supersedeFact({
    agentId: opts.agentId,
    phoneNumber: opts.phoneNumber,
    key: opts.key,
    value: opts.value,
    confidence: opts.confidence ?? 0.9,
    sourceCallId: opts.sourceCallId,
  });
}

export interface WrittenCallerFact {
  key: string;
  value: string;
  id: number | null;
}

/**
 * Write operator/CRM facts for a caller so the next call (inbound, outbound, or
 * campaign) injects them as ground truth. Creates a stub caller_profiles row when
 * this number has never called, so it appears in Memory.
 */
export async function upsertExternalCallerFacts(opts: {
  agentId: number;
  phoneNumber: string;
  update: ExternalMemoryUpdate;
}): Promise<{ phoneNumber: string; written: WrittenCallerFact[] }> {
  const phoneNumber = canonicalizeCallerKey(opts.phoneNumber);
  if (!phoneNumber) {
    throw new Error("Invalid phone number");
  }

  await db.insert(callerProfilesTable)
    .values({ agentId: opts.agentId, phoneNumber })
    .onConflictDoNothing();

  const written: WrittenCallerFact[] = [];
  const pairs: Array<{ key: string; value: string }> = [];

  if (opts.update.note?.trim()) {
    pairs.push({ key: OPERATOR_UPDATE_FACT_KEY, value: opts.update.note.trim() });
  }
  for (const f of opts.update.facts ?? []) {
    pairs.push(f);
  }
  if (opts.update.context) {
    for (const [k, v] of Object.entries(opts.update.context)) {
      pairs.push({ key: k, value: v });
    }
  }

  for (const pair of pairs) {
    const value = pair.value.trim();
    if (!value) continue;
    const key = pair.key === OPERATOR_UPDATE_FACT_KEY
      ? OPERATOR_UPDATE_FACT_KEY
      : sanitizeExternalFactKey(pair.key);
    if (!key) continue;
    const id = await supersedeFact({
      agentId: opts.agentId,
      phoneNumber,
      key,
      value,
      confidence: 1,
      sourceCallId: null,
      respectConfidenceGate: false,
      valueMaxLen: OPERATOR_FACT_VALUE_MAX,
    });
    written.push({ key, value: value.slice(0, OPERATOR_FACT_VALUE_MAX), id });
  }

  return { phoneNumber, written };
}

async function supersedeFact(opts: {
  agentId: number;
  phoneNumber: string;
  key: string;
  value: string;
  confidence: number;
  /** Null for operator/CRM writes that are not tied to a call. */
  sourceCallId: number | null;
  sourceSentenceIds?: number[];
  /** When false, skip confidence gate (persona marker / explicit language). Default true for caller facts. */
  respectConfidenceGate?: boolean;
  valueMaxLen?: number;
}): Promise<number | null> {
  const {
    agentId, phoneNumber, key, value, confidence, sourceCallId,
    sourceSentenceIds = [],
    respectConfidenceGate = true,
    valueMaxLen = 512,
  } = opts;

  try {
    // Wrapped in a transaction so the check-then-insert-then-update sequence
    // is atomic: without it, two near-simultaneous calls to supersedeFact for
    // the same key (e.g. rapid back-to-back caller utterances) could both
    // read the same "current" fact, both insert a new row, and both try to
    // supersede the same old row — forking the supersession chain so two
    // facts end up marked "current" at once. A row lock (FOR UPDATE) on the
    // read makes the second transaction wait for the first to commit its
    // supersede-edge before it sees the fact as current.
    return await db.transaction(async (tx) => {
      // Find current (non-superseded) fact with this key
      const [existing] = await tx
        .select({
          id: callerFactsTable.id,
          value: callerFactsTable.value,
          confidence: callerFactsTable.confidence,
        })
        .from(callerFactsTable)
        .where(and(
          eq(callerFactsTable.agentId, agentId),
          eq(callerFactsTable.phoneNumber, phoneNumber),
          eq(callerFactsTable.key, key),
          isNull(callerFactsTable.supersededById),
        ))
        .orderBy(desc(callerFactsTable.createdAt))
        .limit(1)
        .for("update");

      if (existing) {
        const decision = respectConfidenceGate
          ? shouldSupersedeFact({
              currentValue: existing.value,
              currentConfidence: existing.confidence ?? 0,
              newValue: value,
              newConfidence: confidence,
            })
          : (existing.value === value ? "noop" : "supersede");

        if (decision === "noop") return existing.id;
        if (decision === "discard") {
          logger.info(
            { agentId, phoneNumber, key, currentConfidence: existing.confidence, newConfidence: confidence },
            "supersedeFact: discarded lower-confidence candidate",
          );
          return null;
        }
      }

      // Insert new fact node
      const [newRow] = await tx
        .insert(callerFactsTable)
        .values({
          agentId,
          phoneNumber,
          key,
          value:        value.slice(0, valueMaxLen),
          confidence:   Math.min(1, Math.max(0, confidence)),
          sourceCallId,
        })
        .returning({ id: callerFactsTable.id });

      if (!newRow) return null;

      // Draw superseded_by edge: old → new
      if (existing) {
        await tx
          .update(callerFactsTable)
          .set({ supersededById: newRow.id })
          .where(eq(callerFactsTable.id, existing.id));
      }

      // Write fact_sources edges (L0 → L2) via junction table
      if (sourceSentenceIds.length > 0) {
        await tx.insert(callerFactSentenceLinksTable).values(
          sourceSentenceIds.map(sid => ({ factId: newRow.id, sentenceId: sid })),
        );
      }

      return newRow.id;
    });
  } catch (err) {
    logger.warn({ err, agentId, phoneNumber, key }, "supersedeFact DB error");
    return null;
  }
}

// ── Archive a completed call as an episode (L1) + store sentences (L2) ────────

export async function archiveCall(opts: {
  agentId: number;
  phoneNumber: string;
  callId: number | null;
  transcript: string;
  summary: string | null;
  durationSeconds: number | null;
  factsExtracted?: boolean;
  sentiment?: string | null;
  sentences?: Array<{ speaker: "agent" | "caller"; text: string }>;
}): Promise<{ archiveId: number | null; sentenceIds: number[] }> {
  // Insert the episode row first and keep it even if sentence insert fails —
  // otherwise Facts can land later while Episodes stays empty.
  let archiveId: number | null = null;
  try {
    const [row] = await db
      .insert(callerCallArchiveTable)
      .values({
        agentId:         opts.agentId,
        phoneNumber:     opts.phoneNumber,
        callId:          opts.callId,
        transcript:      opts.transcript,
        summary:         opts.summary,
        durationSeconds: opts.durationSeconds,
        factsExtracted:  opts.factsExtracted ?? false,
        sentiment:       opts.sentiment ?? null,
      })
      .returning({ id: callerCallArchiveTable.id });
    archiveId = row?.id ?? null;
  } catch (err) {
    logger.warn({ err, agentId: opts.agentId, phoneNumber: opts.phoneNumber }, "archiveCall episode insert failed");
    return { archiveId: null, sentenceIds: [] };
  }

  let sentenceIds: number[] = [];
  if (archiveId && opts.sentences && opts.sentences.length > 0) {
    try {
      const inserted = await db
        .insert(callerSentencesTable)
        .values(opts.sentences.map((s, i) => ({
          episodeId:   archiveId!,
          sequenceNum: i + 1,
          speaker:     s.speaker,
          text:        s.text.slice(0, 4000),
        })))
        .returning({ id: callerSentencesTable.id });
      sentenceIds = inserted.map(r => r.id);
    } catch (err) {
      logger.warn(
        { err, agentId: opts.agentId, phoneNumber: opts.phoneNumber, archiveId },
        "archiveCall sentence insert failed — episode row kept",
      );
    }
  }

  return { archiveId, sentenceIds };
}

// ── Extract and save structured facts via LLM ─────────────────────────────────

interface ExtractedLLMResult {
  name?: string | null;
  summary?: string | null;
  sentiment?: string | null;
  facts?: Array<{ key: string; value: string; confidence: number; sentence_ids?: number[] }>;
}

async function runLLMExtraction(opts: {
  llm: LLMAdapter;
  /** Numbered transcript with [c123]/[a456] tags for citation. */
  annotatedTranscript: string;
  priorContext: string;
  priorFacts: CallerFact[];
  callerPhone?: string | null;
}): Promise<ExtractedLLMResult> {
  const { llm, annotatedTranscript, priorContext, priorFacts } = opts;

  const durablePrior = priorFacts.filter((f) => isDurableFactKey(f.key));
  const priorFactsStr = durablePrior.length > 0
    ? `\nAlready known durable facts (update only if the caller stated a clear change):\n${durablePrior.map(f => `  ${f.key}: ${f.value}`).join("\n")}\n`
    : "";
  const ownPhone = opts.callerPhone ? extractPhoneFactValue(opts.callerPhone) : null;
  const ownPhoneStr = ownPhone
    ? `The caller's own phone number on this call is ${ownPhone}.\n`
    : "";

  let raw = "";
  await llm.chat(
    [{
      role: "user",
      content:
        `${priorContext}${priorFactsStr}${ownPhoneStr}` +
        `Analyze this call transcript and extract:\n` +
        `1. A 2-4 sentence episode summary of THIS call (see "Episode summary" rules below)\n` +
        `2. The caller's emotional sentiment for THIS call\n` +
        `3. IMPORTANT durable facts the CALLER stated (see allowed keys)\n\n` +
        `Return ONLY valid JSON with exactly these fields:\n` +
        `{\n` +
        `  "name": "caller's first name if stated, otherwise null",\n` +
        `  "summary": "2-4 sentence summary",\n` +
        `  "sentiment": "one of: positive | neutral | negative | frustrated | resolved",\n` +
        `  "facts": [\n` +
        `    { "key": "allowed_durable_key", "value": "the value", "confidence": 0.0-1.0, "sentence_ids": [123] }\n` +
        `  ]\n` +
        `}\n\n` +
        `Citation rules:\n` +
        `- Lines tagged [cN] are CALLER utterances (id = N). Lines tagged [aN] are AGENT — never cite them.\n` +
        `- Every fact MUST include sentence_ids with one or more CALLER ids (the N from [cN]).\n` +
        `- If you cannot cite a caller line, omit the fact.\n\n` +
        `Sentiment guide:\n` +
        `- positive: caller was happy, satisfied, or grateful\n` +
        `- neutral: routine call, no strong emotion\n` +
        `- negative: caller was unhappy or expressed dissatisfaction\n` +
        `- frustrated: caller was noticeably irritated or escalating\n` +
        `- resolved: caller was frustrated but issue was resolved by end of call\n\n` +
        `${durableFactsPromptBlock()}\n\n` +
        `Transcript:\n${annotatedTranscript.slice(0, 10000)}`,
    }],
    "You extract important caller-stated facts and an episode summary from voice call transcripts in ANY language (Tamil, Hindi, English, romanized Tamil, or mixed). Return only JSON with 'name', 'summary', 'sentiment', and 'facts' (each fact needs key, value, confidence, sentence_ids citing [cN] caller lines only). Never invent. Never store agent pitches or ephemeral sales intent as facts. Never treat questions like \"who's this\" as a name.",
    () => {},
    (full) => { raw = full; },
  );

  const jsonStr = raw
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/```(?:json)?\s*/g, "")
    .replace(/\s*```\s*/g, "")
    .trim();

  return JSON.parse(jsonStr) as ExtractedLLMResult;
}

// ── Predict caller's next intent + risk score (async, post-archive) ───────────

async function predictCallerIntent(opts: {
  agentId: number;
  phoneNumber: string;
  llm: LLMAdapter;
  callCount: number;
}): Promise<void> {
  const { agentId, phoneNumber, llm, callCount } = opts;

  // Only predict after 2+ calls (not enough signal on first call)
  if (callCount < 2) return;

  try {
    // Load last 5 episodes for pattern analysis
    const episodes = await db
      .select({
        summary:   callerCallArchiveTable.summary,
        sentiment: callerCallArchiveTable.sentiment,
        createdAt: callerCallArchiveTable.createdAt,
      })
      .from(callerCallArchiveTable)
      .where(and(
        eq(callerCallArchiveTable.agentId,     agentId),
        eq(callerCallArchiveTable.phoneNumber, phoneNumber),
      ))
      .orderBy(desc(callerCallArchiveTable.createdAt))
      .limit(5);

    if (episodes.length < 2) return;

    const episodeLines = episodes
      .map((e, i) => {
        const label = daysSinceLabel(e.createdAt) ?? "—";
        const sent = e.sentiment ? ` [${e.sentiment}]` : "";
        return `Call ${i + 1} (${label})${sent}: ${e.summary ?? "No summary"}`;
      })
      .join("\n");

    // Compute sentiment trend
    const sentiments = episodes.map(e => e.sentiment).filter(Boolean) as string[];
    const sentimentTrend = computeSentimentTrend(sentiments);

    // Risk score heuristic (elevated call frequency + negative sentiment)
    const negativeCount = sentiments.filter(s => s === "frustrated" || s === "negative").length;
    const rawRisk = Math.min(1.0, (negativeCount / Math.max(sentiments.length, 1)) * 1.2);

    let raw = "";
    await llm.chat(
      [{
        role: "user",
        content:
          `Based on this caller's history, predict their likely intent for their NEXT call.\n\n` +
          `Call history (most recent first):\n${episodeLines}\n\n` +
          `Return ONLY valid JSON:\n` +
          `{\n` +
          `  "predictedIntent": "1 short sentence describing the most likely reason for their next call",\n` +
          `  "riskScore": 0.0\n` +
          `}\n\n` +
          `riskScore guide: 0.0 = no risk, 1.0 = high churn/escalation risk.\n` +
          `Consider: negative sentiment trend, unresolved issues, high call frequency as risk signals.\n` +
          `Return ONLY the JSON object, no other text.`,
      }],
      "You are a customer behaviour analyst. Predict caller intent and risk from call history. Return only a JSON object.",
      () => {},
      (full) => { raw = full; },
    );

    const jsonStr = raw
      .replace(/<think>[\s\S]*?<\/think>/g, "")
      .replace(/```(?:json)?\s*/g, "")
      .replace(/\s*```\s*/g, "")
      .trim();

    const parsed = JSON.parse(jsonStr) as { predictedIntent?: string; riskScore?: number };
    const predictedIntent = parsed.predictedIntent?.slice(0, 256) ?? null;
    const riskScore = typeof parsed.riskScore === "number"
      ? Math.min(1, Math.max(0, (parsed.riskScore + rawRisk) / 2))
      : rawRisk;

    await db
      .update(callerProfilesTable)
      .set({ predictedIntent, riskScore, sentimentTrend, updatedAt: new Date() })
      .where(and(
        eq(callerProfilesTable.agentId,     agentId),
        eq(callerProfilesTable.phoneNumber, phoneNumber),
      ));

    logger.info({ agentId, phoneNumber, predictedIntent, riskScore, sentimentTrend }, "Caller intent + risk predicted");
  } catch (err) {
    logger.warn({ err, agentId, phoneNumber }, "predictCallerIntent failed (non-fatal)");
  }
}

// ── Sentiment trend computation ───────────────────────────────────────────────

function computeSentimentTrend(sentiments: string[]): string {
  if (sentiments.length === 0) return "unknown";

  const score = (s: string) => {
    if (s === "positive" || s === "resolved") return 1;
    if (s === "neutral") return 0;
    if (s === "negative") return -1;
    if (s === "frustrated") return -2;
    return 0;
  };

  const scores = sentiments.map(score);
  const avg = scores.reduce((a, b) => a + b, 0) / scores.length;

  if (scores.length >= 2) {
    const recent = scores.slice(0, Math.min(3, scores.length));
    const older  = scores.slice(Math.min(3, scores.length));
    const recentAvg = recent.reduce((a, b) => a + b, 0) / recent.length;
    const olderAvg  = older.length > 0 ? older.reduce((a, b) => a + b, 0) / older.length : recentAvg;

    if (recentAvg > olderAvg + 0.3)  return "improving";
    if (recentAvg < olderAvg - 0.3)  return "declining";
  }

  if (avg >= 0.7)  return "stable_positive";
  if (avg <= -0.7) return "stable_negative";
  return "mixed";
}

// ── updateCallerProfile — enhanced with graph edges ───────────────────────────

/**
 * Call-end identity-contamination override decision (pure — exported for
 * regression testing). A Tier A latch (explicit self-introduction) always
 * overrides a conflicting LLM-extracted name; a Tier B latch ("I am X")
 * defers to the full-transcript LLM extraction. An absent/null tier is
 * treated as Tier A to preserve legacy behavior for callers that don't
 * thread the tier.
 */
export function shouldLatchOverrideExtraction(latchTier?: NameLatchTier | null): boolean {
  return latchTier !== "B";
}

export async function updateCallerProfile(opts: {
  agentId: number;
  phoneNumber: string;
  history: ConversationTurn[];
  llm: LLMAdapter;
  existing: CallerProfile | null;
  callId: number;
  wasDropped?: boolean;
  durationSeconds?: number;
  /**
   * Name that was latched mid-call via real-time name detection (latchCallerName).
   * When non-null and the LLM extraction produces a conflicting name, this takes
   * priority — the caller's self-stated name is more reliable than LLM inference
   * from a transcript where the agent may have already used the wrong (stored) name.
   */
  callerNameInCall?: string | null;
  /**
   * Trust tier of the mid-call latch (see NameLatchTier). Tier "A" (explicit
   * self-introduction) keeps full override priority over a conflicting LLM
   * extraction. Tier "B" ("I am X" / "I'm X") defers to the LLM extraction at
   * call-end on conflict. Absent/null is treated as Tier A (legacy behavior).
   */
  callerNameLatchTier?: NameLatchTier | null;
  /** Current agent persona fingerprint (computePersonaHash). Written to the
   *  reserved marker fact at call end so future calls can detect a persona swap;
   *  when a swap is detected here, the caller's pre-swap memory is retired. */
  personaHash?: string;
  /**
   * BCP-47 language code of the language the caller was speaking when the call ended
   * (pipeline.getCurrentLang()). Stored as preferred_language so the next call can
   * start in this language when languageAutoDetect is ON.
   * Ignored when null/empty (don't overwrite an existing preference with nothing).
   */
  finalLanguage?: string | null;
  /**
   * BCP-47 code of a language the caller EXPLICITLY requested mid-call
   * ("Speak in Tamil" → "ta-IN"). Ground truth: supersedes the stored
   * language_pref fact directly (before/regardless of LLM extraction, which is
   * also blocked from overwriting it this call) so the NEXT call greets the
   * caller in the language they literally asked for. Only passed for
   * multilingual (languageAutoDetect) agents; null/undefined = no-op.
   */
  explicitLanguageRequest?: string | null;
  /** Agent display name. A stored or extracted caller name equal to this is discarded. */
  agentName?: string | null;
}): Promise<void> {
  const { agentId, history, llm, existing, callId, wasDropped = false, durationSeconds, callerNameInCall, callerNameLatchTier, personaHash, finalLanguage, explicitLanguageRequest } = opts;
  // Defense-in-depth: write under the SAME canonical key the read path uses.
  const phoneNumber = canonicalizeCallerKey(opts.phoneNumber) ?? opts.phoneNumber;

  if (history.length < 2) return;

  const now      = new Date();
  const newCount = (existing?.callCount ?? 0) + 1;
  const speechHistory = speakerTurns(history);
  const transcript = formatSpeakerTranscript(history);

  // ── Phase 1: counter update (always runs, same as before) ─────────────────
  // Persist the caller's preferred language (last language spoken this call)
  // when provided and non-empty, so the next call can start in that language.
  const preferredLangUpdate = finalLanguage ? { preferredLanguage: finalLanguage } : {};
  await db
    .insert(callerProfilesTable)
    .values({
      agentId, phoneNumber,
      name:              existing?.name    ?? null,
      summary:           existing?.summary ?? null,
      callCount:         newCount,
      lastCalledAt:      now,
      lastCallDropped:   wasDropped,
      lastCallDroppedAt: wasDropped ? now : null,
      ...preferredLangUpdate,
    })
    .onConflictDoUpdate({
      target: [callerProfilesTable.agentId, callerProfilesTable.phoneNumber],
      set: {
        callCount:         newCount,
        lastCalledAt:      now,
        lastCallDropped:   wasDropped,
        lastCallDroppedAt: wasDropped ? now : null,
        updatedAt:         now,
        ...preferredLangUpdate,
      },
    });

  logger.info({ agentId, phoneNumber, callId, callCount: newCount, wasDropped }, "Caller profile counter updated");

  // ── Explicit mid-call language request → ground-truth language_pref fact ──
  // The caller literally asked for this language, so it wins over both the
  // stored fact AND whatever the LLM extraction below might infer from a
  // possibly mis-transcribed transcript. Runs before extraction (so it
  // persists even if the LLM fails) and language_pref is skipped in the
  // extracted-facts loop below when this is set.
  const explicitLangPref = explicitLanguageRequest
    ? BCP47_TO_LANG_PREF[explicitLanguageRequest] ?? null
    : null;
  if (explicitLangPref) {
    try {
      const langFactId = await supersedeFact({
        agentId, phoneNumber,
        key:          "language_pref",
        value:        explicitLangPref,
        confidence:   0.98,
        sourceCallId: callId,
        respectConfidenceGate: false,
      });
      if (langFactId !== null) {
        logger.info(
          { agentId, phoneNumber, callId, languagePref: explicitLangPref },
          "Caller memory: language_pref superseded from explicit mid-call language request",
        );
      }
    } catch (langErr) {
      logger.warn({ agentId, phoneNumber, callId, langErr }, "Caller memory: explicit language_pref write failed");
    }
  }

  if (speechHistory.length < 2) {
    logger.info(
      { agentId, phoneNumber, callId, historyLen: history.length, speechLen: speechHistory.length },
      "Caller memory: skipped archive/extraction — not enough speaker turns after filtering tools",
    );
    return;
  }

  // ── Phase 2: archive episode (L1) + sentences (L2) ────────────────────────
  const parsedSentences = speechHistory.map(t => ({
    speaker: (t.role === "user" ? "caller" : "agent") as "caller" | "agent",
    text:    t.content,
  }));

  const { archiveId, sentenceIds } = await archiveCall({
    agentId, phoneNumber, callId,
    transcript,
    summary:         null,
    durationSeconds: durationSeconds ?? null,
    factsExtracted:  false,
    sentiment:       null,  // filled in Phase 3 after LLM extraction
    sentences:       parsedSentences,
  });

  // Numbered transcript for citation-grounded extraction ([cN]=caller, [aN]=agent).
  const annotatedTranscript = parsedSentences.map((s, i) => {
    const id = sentenceIds[i];
    if (id == null) return `${s.speaker === "caller" ? "Caller" : "Agent"}: ${s.text}`;
    const tag = s.speaker === "caller" ? `c${id}` : `a${id}`;
    return `[${tag}] ${s.speaker === "caller" ? "Caller" : "Agent"}: ${s.text}`;
  }).join("\n");
  const callerSentenceIds = new Set(
    parsedSentences
      .map((s, i) => (s.speaker === "caller" ? sentenceIds[i] : undefined))
      .filter((id): id is number => typeof id === "number"),
  );
  const sentenceTextById = new Map<number, string>();
  parsedSentences.forEach((s, i) => {
    const id = sentenceIds[i];
    if (typeof id === "number") sentenceTextById.set(id, s.text);
  });

  // ── Phase 3: LLM extraction (best-effort) ─────────────────────────────────
  // Mutable: the persona-swap block below clears it so the new persona's first
  // extraction never sees the retired domain's summary (would re-pollute memory).
  let priorContext = existing?.summary
    ? `Prior context from previous calls: ${existing.summary}\n\n`
    : "";

  // Load current (non-superseded) facts for LLM context
  let priorFacts: CallerFact[] = [];
  let storedPersonaMarker: string | null = null;
  try {
    const rows = await db
      .select()
      .from(callerFactsTable)
      .where(and(
        eq(callerFactsTable.agentId, agentId),
        eq(callerFactsTable.phoneNumber, phoneNumber),
        isNull(callerFactsTable.supersededById),
      ))
      .orderBy(desc(callerFactsTable.createdAt));
    storedPersonaMarker = rows.find(r => r.key === PERSONA_HASH_FACT_KEY)?.value ?? null;
    priorFacts = rows.filter(r => r.key !== PERSONA_HASH_FACT_KEY).map(r => ({
      id:                r.id,
      key:               r.key,
      value:             r.value,
      confidence:        r.confidence,
      sourceCallId:      r.sourceCallId,
      sourceSentenceIds: [],  // not needed for LLM prompt injection
      supersededById:    r.supersededById,
      createdAt:         r.createdAt,
    }));
  } catch { /* non-fatal */ }

  // ── Persona whiplash: permanently retire stale memory after an agent swap ───
  // loadCallerContext only HIDES stale domain memory for the live call. If the
  // persona changed since this caller's memory was written, retire it for good
  // here (before extraction) so it can neither contaminate this call's fact
  // extraction nor resurface on later calls once the marker matches again.
  const personaSwapped = isPersonaSwap(storedPersonaMarker, personaHash);
  if (personaSwapped) {
    try {
      const markerId = await supersedeFact({
        agentId, phoneNumber,
        key: PERSONA_HASH_FACT_KEY, value: personaHash!, confidence: 1, sourceCallId: callId,
        respectConfidenceGate: false,
      });
      // These three retirement steps must land together — if one throws
      // partway through (e.g. transient DB error), a non-transactional
      // sequence could leave old facts retired but the profile/episodes
      // still carrying the stale domain's summary/sentiment, which then
      // leaks back into predictCallerIntent on the very next call. Wrapping
      // in a transaction makes the retirement all-or-nothing.
      await db.transaction(async (tx) => {
        if (markerId) {
          await tx.update(callerFactsTable)
            .set({ supersededById: markerId })
            .where(and(
              eq(callerFactsTable.agentId, agentId),
              eq(callerFactsTable.phoneNumber, phoneNumber),
              isNull(callerFactsTable.supersededById),
              ne(callerFactsTable.key, PERSONA_HASH_FACT_KEY),
            ));
        }
        await tx.update(callerProfilesTable)
          .set({ predictedIntent: null, summary: null, riskScore: null, sentimentTrend: null, updatedAt: now })
          .where(and(
            eq(callerProfilesTable.agentId, agentId),
            eq(callerProfilesTable.phoneNumber, phoneNumber),
          ));
        // Retire pre-swap episodes (keep THIS call's archive) so old-domain
        // summaries and sentiment can't resurface via RECENT EPISODES later.
        await tx.update(callerCallArchiveTable)
          .set({ summary: null, sentiment: null })
          .where(and(
            eq(callerCallArchiveTable.agentId, agentId),
            eq(callerCallArchiveTable.phoneNumber, phoneNumber),
            // Keep THIS call's archive row intact when we know its id.
            archiveId != null ? ne(callerCallArchiveTable.id, archiveId) : undefined,
          ));
      });
      priorFacts = [];     // extraction must start cold for the new persona
      priorContext = "";   // and must NOT inherit the retired domain's summary
      logger.info({ agentId, phoneNumber, callId }, "Caller memory: retired stale persona memory after agent repurpose");
    } catch (swapErr) {
      logger.warn({ agentId, phoneNumber, callId, swapErr }, "Caller memory: persona invalidation failed — continuing");
    }
  }

  const MAX_ATTEMPTS = 3;
  const BACKOFF_BASE_MS = 1000;
  let extracted: ExtractedLLMResult = {};
  let llmSucceeded = false;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      extracted = await runLLMExtraction({
        llm,
        annotatedTranscript: annotatedTranscript || transcript,
        priorContext,
        priorFacts,
        callerPhone: phoneNumber,
      });
      llmSucceeded = true;
      break;
    } catch (llmErr) {
      logger.warn({ agentId, phoneNumber, callId, attempt, llmErr }, "Caller memory LLM extraction failed — will retry");
      if (attempt < MAX_ATTEMPTS) {
        await new Promise<void>(r => setTimeout(r, BACKOFF_BASE_MS * (2 ** (attempt - 1))));
      }
    }
  }

  if (!llmSucceeded) {
    // Do NOT bail entirely — deterministic regex facts (age / location / etc.)
    // must still land in Facts when the extract LLM is down.
    logger.error(
      { agentId, phoneNumber, callId },
      "Caller memory LLM extraction failed after all retries — continuing with regex fact gap-fill only",
    );
    extracted = { name: null, summary: null, sentiment: null, facts: [] };
  }

  // Guard against the LLM hallucinating a "name" out of a topic/product phrase
  // (e.g. caller says "I want the managed plan" → LLM mistakes "managed plan"
  // for their name). Applies the same structural check used for the real-time
  // regex latch so both paths agree on what counts as a plausible name.
  if (extracted.name && callerNameCollidesWithAgent(extracted.name, opts.agentName)) {
    logger.warn(
      { agentId, phoneNumber, callId, rejectedName: extracted.name, agentName: opts.agentName },
      "Caller memory: LLM-extracted name is the agent's own name — discarding",
    );
    extracted.name = null;
  }
  if (extracted.name && !isPlausibleName(extracted.name)) {
    logger.warn(
      { agentId, phoneNumber, callId, rejectedName: extracted.name },
      "Caller memory: LLM-extracted name failed plausibility check — discarding",
    );
    extracted.name = null;
  }

  // ── Phase 3a: validation gate → supersession (only facts that pass) ───────
  // Promote top-level `name` when it can be grounded to any caller sentence
  // that contains the name (or when a Tier-A mid-call latch already confirmed it).
  // Prefer an explicit mid-call latch (Tier A) over a missing/weak LLM name so
  // Facts still get `name` when the caller said e.g. "என்னோட பேரு Murali".
  // Tier B ("I am X") does NOT force a name fact without LLM agreement — avoids
  // turning casual phrases into durable Facts.
  const latchedNameForFacts =
    callerNameInCall?.trim() && shouldLatchOverrideExtraction(callerNameLatchTier)
      ? callerNameInCall.trim()
      : null;
  const nameForFacts = (latchedNameForFacts || extracted.name?.trim() || "") || null;
  if (latchedNameForFacts && extracted.name?.trim() &&
      extracted.name.trim().toLowerCase() !== latchedNameForFacts.toLowerCase()) {
    extracted.name = latchedNameForFacts;
  } else if (!extracted.name?.trim() && latchedNameForFacts) {
    extracted.name = latchedNameForFacts;
  }

  const nameFactCandidates = nameForFacts
    ? [{
        key: "name",
        value: nameForFacts,
        confidence: 0.95,
        sentence_ids: (extracted.facts ?? [])
          .filter((f) => canonicalizeFactKey(f.key) === "name")
          .flatMap((f) => f.sentence_ids ?? [])
          .filter((id): id is number => typeof id === "number"),
      }]
    : [];
  // If LLM named them but omitted citation, allow mid-call latch as provenance substitute.
  if (nameFactCandidates[0] && nameFactCandidates[0].sentence_ids.length === 0 && callerNameInCall) {
    // Citation optional only when Tier-A latch already wrote/confirmed the name this call.
    nameFactCandidates[0].sentence_ids = [...callerSentenceIds].slice(0, 1);
  }

  const rejectReasons: string[] = [];
  const validFacts = [...nameFactCandidates, ...(extracted.facts ?? [])]
    .map((f) => {
      const requireCitation = !(
        canonicalizeFactKey(f.key) === "name"
        && callerNameInCall
        && String(f.value).trim().toLowerCase() === callerNameInCall.toLowerCase()
      );
      const result = validateFactCandidate({
        key: f.key,
        value: f.value,
        confidence: typeof f.confidence === "number" ? f.confidence : 0,
        sentenceIds: f.sentence_ids ?? [],
        callerSentenceIds,
        // Always require citations on the call-end path (except Tier-A latched name).
        // If archive/L2 insert failed (empty callerSentenceIds), reject rather than
        // writing ungrounded facts.
        requireCitation,
      });
      if (!result.ok || !result.fact) {
        rejectReasons.push(`${f.key}:${result.reason ?? "rejected"}`);
        return null;
      }
      if (requireCitation && !isFactValueGrounded({
        key: result.fact.key,
        value: result.fact.value,
        citedText: result.fact.sentenceIds.map((id) => sentenceTextById.get(id) ?? "").join(" "),
        callerOwnPhone: phoneNumber,
      })) {
        rejectReasons.push(`${f.key}:ungrounded_value`);
        return null;
      }
      return result.fact;
    })
    .filter((f): f is NonNullable<typeof f> => f !== null);

  // Deduplicate by canonical key (last wins — last-stated in transcript order)
  const byKey = new Map<string, (typeof validFacts)[number]>();
  for (const f of validFacts) byKey.set(f.key, f);

  // Gap-fill: promote deterministic pattern matches from CALLER lines when the
  // LLM omitted them (common for code-mixed Tamil/Hindi + English, e.g.
  // "என்னோட age 25"). Never overrides an LLM/name fact already in byKey.
  const regexFillKeys: string[] = [];
  for (const cand of collectRegexDurableFactCandidates(parsedSentences, sentenceIds)) {
    if (byKey.has(cand.key)) continue;
    const result = validateFactCandidate({
      key: cand.key,
      value: cand.value,
      confidence: cand.confidence,
      sentenceIds: cand.sentence_ids,
      callerSentenceIds,
      requireCitation: true,
    });
    if (!result.ok || !result.fact) {
      rejectReasons.push(`regex:${cand.key}:${result.reason ?? "rejected"}`);
      continue;
    }
    byKey.set(result.fact.key, result.fact);
    regexFillKeys.push(result.fact.key);
  }
  if (regexFillKeys.length > 0) {
    logger.info(
      { agentId, phoneNumber, callId, keys: regexFillKeys },
      "Caller memory: regex durable facts gap-filled into Facts",
    );
  }

  const uniqueFacts = [...byKey.values()];

  const newFactIds: number[] = [];
  const changedFactIds: number[] = [];
  for (const f of uniqueFacts) {
    // The explicitly-requested language (written above) is ground truth this
    // call — don't let LLM inference from the transcript overwrite it.
    if (explicitLangPref && f.key === "language_pref") continue;
    const before = priorFacts.find((p) => p.key === f.key);
    const factId = await supersedeFact({
      agentId,
      phoneNumber,
      key:               f.key,
      value:             f.value,
      confidence:        f.confidence,
      sourceCallId:      callId,
      sourceSentenceIds: f.sentenceIds,
    });
    if (factId !== null) {
      newFactIds.push(factId);
      // Link only newly inserted / superseded rows (design §6) — not no-ops or discards.
      if (!before || before.id !== factId) {
        changedFactIds.push(factId);
      }
    }
  }

  logger.info(
    {
      agentId,
      phoneNumber,
      callId,
      savedFactKeys: uniqueFacts.map((f) => f.key),
      savedFactCount: newFactIds.length,
      changedFactCount: changedFactIds.length,
      rejected: [...new Set(rejectReasons)].slice(0, 20),
      sentiment: extracted.sentiment ?? null,
      hasName: !!extracted.name,
      hasSummary: !!extracted.summary,
    },
    "Caller memory: durable fact extraction complete",
  );

  // Prefer LLM summary; if missing (LLM down / empty), still leave a readable
  // episode card so Memory → Episodes is never a blank timestamp.
  if (!extracted.summary?.trim()) {
    extracted.summary = buildFallbackEpisodeSummary({
      name: extracted.name ?? callerNameInCall ?? existing?.name ?? null,
      facts: uniqueFacts.map((f) => ({ key: f.key, value: f.value })),
      wasDropped,
      callerHighlights: pickImportantCallerLines(parsedSentences),
    });
  }
  if (!extracted.sentiment?.trim()) {
    extracted.sentiment = wasDropped ? "frustrated" : "neutral";
  }

  // ── Phase 3b: update episode summary + sentiment + insight_facts edges ───
  if (archiveId) {
    try {
      await db
        .update(callerCallArchiveTable)
        .set({
          summary:        extracted.summary ?? null,
          sentiment:      extracted.sentiment ?? null,
          factsExtracted: newFactIds.length > 0,
        })
        .where(eq(callerCallArchiveTable.id, archiveId));

      // Insert insight_facts edges only for facts this call actually changed (design §6).
      const linkIds = [...new Set(changedFactIds)];
      if (linkIds.length > 0) {
        await db.insert(callerEpisodeFactLinksTable).values(
          linkIds.map(fid => ({ episodeId: archiveId, factId: fid })),
        );
      }
    } catch { /* non-fatal */ }
  }

  // ── Phase 3c: update profile summary (L1 backward compat) ────────────────
  // Identity contamination guard: if a name was latched during this call (via
  // latchCallerName — the caller explicitly stated "my name is X") and the LLM
  // extraction disagrees, trust the latched name. The transcript may have the
  // agent using an incorrect stored name from a previous caller, which the LLM
  // could then pick up and re-confirm. The self-stated name is the ground truth.
  if (
    callerNameInCall &&
    extracted.name &&
    extracted.name.toLowerCase() !== callerNameInCall.toLowerCase()
  ) {
    if (shouldLatchOverrideExtraction(callerNameLatchTier)) {
      logger.warn(
        { agentId, phoneNumber, callId, latchedName: callerNameInCall, extractedName: extracted.name, latchTier: callerNameLatchTier ?? "A" },
        "Caller memory: LLM-extracted name conflicts with mid-call latched name — keeping latched name to prevent identity contamination",
      );
      extracted.name = callerNameInCall;
    } else {
      logger.info(
        { agentId, phoneNumber, callId, latchedName: callerNameInCall, extractedName: extracted.name, latchTier: callerNameLatchTier },
        "Caller memory: LLM-extracted name conflicts with low-trust (Tier B) mid-call latch — deferring to LLM extraction",
      );
    }
  }
  let newName    = extracted.name    || existing?.name    || null;
  if (callerNameCollidesWithAgent(newName, opts.agentName)) {
    logger.warn(
      { agentId, phoneNumber, callId, rejectedName: newName, agentName: opts.agentName },
      "Caller memory: stored name matches the agent name — clearing it",
    );
    newName = null;
  }
  const newSummary = extracted.summary || (personaSwapped ? null : existing?.summary) || null;

  try {
    await db
      .update(callerProfilesTable)
      .set({ name: newName, summary: newSummary, updatedAt: now })
      .where(and(
        eq(callerProfilesTable.agentId,     agentId),
        eq(callerProfilesTable.phoneNumber, phoneNumber),
      ));
    logger.info({ agentId, phoneNumber, callId }, "Caller profile summary updated via LLM");
  } catch (dbErr) {
    logger.warn({ agentId, phoneNumber, callId, dbErr }, "Caller profile summary DB write failed");
  }

  // ── Phase 4: async intent prediction + risk scoring (fire-and-forget) ────
  // Skipped right after a persona swap: the just-retired episodes would otherwise
  // re-derive a stale-domain intent and re-pollute the freshly-cleared profile.
  if (!personaSwapped) {
    predictCallerIntent({ agentId, phoneNumber, llm, callCount: newCount }).catch(
      (err) => logger.warn({ err, agentId, phoneNumber }, "predictCallerIntent fire-and-forget failed"),
    );
  }

  // Refresh the persona fingerprint marker for same-persona / first-ever calls
  // (the swap path above already wrote the new marker).
  if (personaHash && !personaSwapped) {
    try {
      await supersedeFact({
        agentId, phoneNumber,
        key: PERSONA_HASH_FACT_KEY, value: personaHash, confidence: 1, sourceCallId: callId,
        respectConfidenceGate: false,
      });
    } catch (markerErr) {
      logger.warn({ agentId, phoneNumber, callId, markerErr }, "Caller memory: persona marker write failed");
    }
  }
}

// ── Real-time name latch ──────────────────────────────────────────────────────

/**
 * Trust tier of a real-time name latch.
 *  - "A" (high trust): explicit self-introduction ("my name is X", "this is X
 *    speaking", "call me X", Tamil/Hindi introductions). At call-end the
 *    latched name overrides a conflicting LLM-extracted name (anti-contamination).
 *  - "B" (low trust): the ambiguous "I am X" / "I'm X" pattern. Usable mid-call
 *    exactly like Tier A, but at call-end a conflicting LLM extraction from the
 *    full transcript wins.
 */
export type NameLatchTier = "A" | "B";

// \p{L} matches any Unicode letter (Latin, Tamil, Devanagari, Telugu, etc.)
// \p{M} matches combining marks (vowel signs in Indic scripts)
export const NAME_PATTERNS: { pattern: RegExp; tier: NameLatchTier }[] = [
  { pattern: /\bmy name is ([\p{L}\p{M}][\p{L}\p{M}]*(?: [\p{L}\p{M}][\p{L}\p{M}]*)?)\b/iu, tier: "A" },
  // "I am X" / "I'm X" is inherently ambiguous ("I am fine", "I am so
  // confused") — low-trust Tier B: latched for mid-call use, but defers to the
  // full-transcript LLM extraction at call-end on conflict.
  { pattern: /\bi(?:'m| am) ([\p{L}\p{M}][\p{L}\p{M}]*(?: [\p{L}\p{M}][\p{L}\p{M}]*)?)\b/iu, tier: "B" },
  // "this is X" alone is too ambiguous in real speech (introduces topics as
  // often as identities — "this is regarding the managed plan"); require an
  // explicit speaker cue so only genuine self-introductions match.
  { pattern: /\bthis is ([\p{L}\p{M}][\p{L}\p{M}]*(?: [\p{L}\p{M}][\p{L}\p{M}]*)?)\s+(?:speaking|calling|here)\b/iu, tier: "A" },
  { pattern: /\bcall me ([\p{L}\p{M}][\p{L}\p{M}]*(?: [\p{L}\p{M}][\p{L}\p{M}]*)?)\b/iu, tier: "A" },
  { pattern: /\bname(?:'s| is) ([\p{L}\p{M}][\p{L}\p{M}]*(?: [\p{L}\p{M}][\p{L}\p{M}]*)?)\b/iu, tier: "A" },
  // Tamil: "என் பேர் / பேரு / பெயர் <name>" / "என்னோட பேரு <name>"
  // Note: colloquial பேரு is பேர+ு (no pulli); literary பேர் is பேர+் — both needed.
  { pattern: /என்(?:னோட|னுடைய)?\s*(?:பேரு|பேர்|பெயர்)\s+([\p{L}\p{M}][\p{L}\p{M}]*(?:\s[\p{L}\p{M}][\p{L}\p{M}]*)?)/u, tier: "A" },
  // Romanized Tamil (STT / typed): "enoda peru Karthi", "ennoda peyar Sivaram"
  { pattern: /\ben+n?o(?:da|daya)?\s+(?:peru|per|peyar|peyer)\s+([\p{L}\p{M}][\p{L}\p{M}]*(?:\s[\p{L}\p{M}][\p{L}\p{M}]*)?)/iu, tier: "A" },
  { pattern: /\ben\s+(?:peru|per|peyar)\s+([\p{L}\p{M}][\p{L}\p{M}]*(?:\s[\p{L}\p{M}][\p{L}\p{M}]*)?)/iu, tier: "A" },
  // Tamil: "நான் <name>" when followed by speaking cue (பேசுறேன் / speaking)
  // Avoid \\b after Tamil — JS word boundaries are ASCII-oriented even with /u.
  { pattern: /நான்\s+([\p{L}\p{M}][\p{L}\p{M}]*(?:\s[\p{L}\p{M}][\p{L}\p{M}]*)?)\s*(?:பேசுறேன்|பேசுகிறேன்|speaking|calling)(?=\s|$|[.!,])/u, tier: "A" },
  // Hindi: "मेरा नाम <name>" (explicit) / "मैं <name> हूँ" (ambiguous like "I am X" → Tier B)
  { pattern: /मेरा\s*नाम\s+([\p{L}\p{M}][\p{L}\p{M}]*(?:\s[\p{L}\p{M}][\p{L}\p{M}]*)?)/u, tier: "A" },
  { pattern: /मैं\s+([\p{L}\p{M}][\p{L}\p{M}]*(?:\s[\p{L}\p{M}][\p{L}\p{M}]*)?)\s+हूँ/u, tier: "B" },
];

const NAME_STOPWORDS = new Set([
  "sure", "sorry", "good", "fine", "here", "happy", "okay", "just",
  "calling", "speaking", "back", "checking", "looking", "trying",
  "not", "also", "right", "ready", "interested",
  "a", "an",
  // Intensifiers / emotional-state words. "I am so confused" structurally
  // matches the "I am X" pattern and (pre-fix) latched "so confused" as the
  // caller's name. These are never part of a real human name.
  "so", "confused", "very", "really",
  // Scheduling/time words. "call me tomorrow by 5" / "call me back later" are
  // callback-scheduling phrases, not self-introductions, but they structurally
  // match the "call me X" / "I am X" patterns above. Without these, a captured
  // group like "tomorrow by" passes isPlausibleName() and gets latched as the
  // caller's name (confirmed from call-1691: caller was greeted "Hi tomorrow
  // by" after an earlier call said "you can call me tomorrow by 5 PM").
  "tomorrow", "today", "tonight", "yesterday", "later", "then", "again",
  "morning", "evening", "afternoon", "night", "noon", "soon", "now",
  "shortly", "eod", "asap",
]);

// Product/business vocabulary and generic phrase-continuation words that must
// never be latched as a person's name. "this is X" and "I am X" are common
// non-identity sentence starters too (e.g. "this is regarding the managed
// plan", "I am fine with the basic plan") — without this guard those get
// saved verbatim as the caller's name and then read back to them as a greeting.
const NAME_BLOCKLIST = new Set([
  "managed", "byop", "plan", "plans", "provider", "providers", "agent", "agents",
  "minute", "minutes", "credit", "credits", "wallet", "dashboard", "subscription",
  "free", "trial", "basic", "premium", "addon", "add-on", "pricing", "price",
  "cost", "billing", "payment", "regarding", "about", "for", "with", "the",
  "your", "our", "service", "services", "call", "calls", "issue", "problem",
  "question", "help", "support", "account", "number", "phone",
  // Question / deixis fragments that STT sometimes captures after "hello"
  // ("hello who's this" → must never become the caller's name).
  "who", "whose", "whos", "what", "which", "where", "when", "why", "how",
  "this", "that", "these", "those", "there", "here",
]);

// Next-token reject list: if the word IMMEDIATELY following the matched span
// is one of these, the "name" is almost certainly a sentence fragment, not an
// identity statement ("I am Arjun Kumar trying to reach…" → not a self-intro).
// Checked alongside (not replacing) isPlausibleName().
const NAME_NEXT_TOKEN_REJECTS = new Set([
  "not", "no", "unable", "unsure", "just", "really", "so", "very", "still",
  "also", "trying", "going", "looking", "calling",
  // Call 14222: "என்னோட பேரு ராஜேஸ்வரி கிடையாது … சிவராம்" — next token after
  // the denied name is a negation, not a surname.
  "கிடையாது", "இல்லை", "இல்ல", "அல்ல", "नहीं", "नही",
  "ella", "illa", "illai",
]);

/** Words that mean "is not / no" — never part of a stored name (call 14222). */
const NAME_NEGATION_WORDS = new Set([
  "not", "no", "n't",
  "கிடையாது", "இல்லை", "இல்ல", "அல்ல", "இல்லங்க",
  "नहीं", "नही",
]);

/** Discourse fillers callers put between "my name is" and the actual name. */
const NAME_FILLER_WORDS = new Set([
  "வந்து", "தான்", "actually", "really", "just",
]);

// Honorifics/titles that callers commonly attach around their name when
// speaking to an agent ("நான் கார்த்திக் மேடம்" → "Karthik Madam"). These are
// forms of address, not part of the name, and must be stripped before the
// latch stores anything — otherwise the agent reads the honorific back as if
// it were the caller's surname. Covers English, Tamil, and Hindi forms.
const NAME_HONORIFICS = new Set([
  "sir", "madam", "maam", "ji", "mr", "mrs", "ms", "miss", "dr",
  "shri", "smt", "thiru", "selvi",
  "சார்", "மேடம்", "ஜி", "ஐயா", "அய்யா", "அம்மா", "திரு", "செல்வி",
  "सर", "मैडम", "जी", "श्री", "श्रीमती",
]);

const normalizeNameWord = (w: string): string =>
  w.toLowerCase().replace(/[^\p{L}\p{M}]/gu, "");

/**
 * True when a stored "caller" name is actually the agent's own name
 * ("Malar" saved from "I am Malar", then greeted back as "Malar madam").
 */
export function callerNameCollidesWithAgent(
  name: string | null | undefined,
  agentName: string | null | undefined,
): boolean {
  const n = stripNameHonorifics(name ?? "").trim().toLowerCase();
  const a = stripNameHonorifics(agentName ?? "").trim().toLowerCase();
  if (!n || !a || n === "unknown") return false;
  if (n === a) return true;
  const aFirst = a.split(/\s+/)[0] ?? "";
  const nFirst = n.split(/\s+/)[0] ?? "";
  if (aFirst.length >= 3 && n === aFirst) return true;
  if (nFirst.length >= 3 && a === nFirst) return true;
  return false;
}

/**
 * Strips leading/trailing honorifics from a detected caller name
 * ("Karthik Madam" → "Karthik", "சார் கார்த்திக்" → "கார்த்திக்").
 * Returns "" when the candidate was ONLY honorifics (e.g. bare "Madam"),
 * which callers must treat as no-name.
 */
export function stripNameHonorifics(name: string): string {
  const words = name.trim().split(/\s+/);
  while (words.length && NAME_HONORIFICS.has(normalizeNameWord(words[words.length - 1]))) words.pop();
  while (words.length && NAME_HONORIFICS.has(normalizeNameWord(words[0]))) words.shift();
  while (words.length && NAME_FILLER_WORDS.has(normalizeNameWord(words[0]))) words.shift();
  while (words.length && NAME_FILLER_WORDS.has(normalizeNameWord(words[words.length - 1]))) words.pop();
  return words.join(" ");
}

/**
 * Rejects candidates that don't structurally look like a human name — either
 * because they're too long/short, contain digits/punctuation, or contain a
 * word from the product/business vocabulary blocklist (a strong signal the
 * LLM or regex mistook a topic phrase for an identity statement).
 */
export function isPlausibleName(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length < 2 || trimmed.length > 40) return false;
  if (/\d/.test(trimmed)) return false;
  const words = trimmed.split(/\s+/);
  if (words.length > 3) return false;
  for (const w of words) {
    const lw = w.toLowerCase().replace(/[^\p{L}\p{M}]/gu, "");
    if (!lw) return false;
    if (NAME_STOPWORDS.has(lw) || NAME_BLOCKLIST.has(lw) || NAME_NEGATION_WORDS.has(lw)) return false;
  }
  // Trailing romanized "ella"/"illa" is a denial, not a surname — but a lone
  // name "Ella" must still be allowed.
  const last = normalizeNameWord(words[words.length - 1]!);
  if (words.length >= 2 && (last === "ella" || last === "illa" || last === "illai")) return false;
  return true;
}

/**
 * Pure detection core of the real-time name latch (no DB access — exported for
 * regression testing). Runs the tiered NAME_PATTERNS over the transcript and
 * validates the capture with isPlausibleName() plus the next-token reject
 * check. Returns the detected name and its trust tier, or null.
 */
export function detectNameLatch(transcript: string): { name: string; tier: NameLatchTier } | null {
  let best: { name: string; tier: NameLatchTier; index: number } | null = null;
  for (const { pattern, tier } of NAME_PATTERNS) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    const re = new RegExp(pattern.source, flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(transcript)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      const candidate = stripNameHonorifics(match[1]?.trim() ?? "");
      if (!candidate || !isPlausibleName(candidate)) continue;
      const after = transcript.slice((match.index ?? 0) + match[0].length);
      const nextToken = after.match(/[\p{L}\p{M}]+/u)?.[0];
      const nextNorm = nextToken ? normalizeNameWord(nextToken) : "";
      if (nextNorm && (NAME_NEXT_TOKEN_REJECTS.has(nextNorm) || NAME_NEGATION_WORDS.has(nextNorm))) {
        continue;
      }
      const index = match.index ?? 0;
      if (!best || index >= best.index) {
        best = { name: candidate, tier, index };
      }
    }
  }
  return best ? { name: best.name, tier: best.tier } : null;
}

export async function latchCallerName(opts: {
  agentId: number;
  phoneNumber: string;
  transcript: string;
  existingName: string | null;
  callId: number;
  agentName?: string | null;
}): Promise<{ name: string; tier: NameLatchTier } | null> {
  const { agentId, transcript, existingName, callId } = opts;
  const phoneNumber = canonicalizeCallerKey(opts.phoneNumber) ?? opts.phoneNumber;

  const detected = detectNameLatch(transcript);
  if (!detected) return null;
  if (callerNameCollidesWithAgent(detected.name, opts.agentName)) return null;
  if (detected.name.toLowerCase() === existingName?.toLowerCase()) return null;

  try {
    await db
      .update(callerProfilesTable)
      .set({ name: detected.name, updatedAt: new Date() })
      .where(and(
        eq(callerProfilesTable.agentId,     agentId),
        eq(callerProfilesTable.phoneNumber, phoneNumber),
      ));
    logger.info({ callId, agentId, phoneNumber, detectedName: detected.name, latchTier: detected.tier }, "Caller name latched in real-time");
    return detected;
  } catch (err) {
    logger.warn({ callId, agentId, phoneNumber, err }, "Real-time caller name latch DB write failed");
    return null;
  }
}

// ── Real-time fact latch — uses supersession graph ────────────────────────────

interface FactPattern {
  key: string;
  patterns: RegExp[];
  extract: (match: RegExpMatchArray) => string;
  confidence: number;
  /** Optional guard rejecting structurally-matched-but-implausible values
   * (e.g. "Saturday" matching the location pattern). Same defense-in-depth
   * idea as isPlausibleName. */
  isPlausible?: (value: string) => boolean;
}

// Words that structurally match the location regex (capitalized word after
// "calling from"/"based in") but are never real place names — days, months,
// and common sentence-continuation words a caller might say right after
// "calling from" without stating a location at all.
const LOCATION_BLOCKLIST = new Set([
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december",
  "home", "work", "office", "here", "there", "abroad", "outside", "inside",
  "the", "your", "our", "my", "this", "that",
  // Hindi fillers that can sit in "मैं X से हूँ" without being a city
  "ठीक", "बस", "अभी", "बहुत", "सिर्फ", "केवल",
]);

function isPlausibleLocation(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length < 2 || trimmed.length > 40) return false;
  if (/\d/.test(trimmed)) return false;
  const words = trimmed.split(/\s+/);
  if (words.length > 4) return false;
  for (const w of words) {
    if (LOCATION_BLOCKLIST.has(w.toLowerCase())) return false;
  }
  return true;
}

// Words that structurally match the occupation regexes ("I work as a ___" /
// "I am a ___ by profession") but are conversational filler, hedges, or
// topic words a caller might say instead of an actual job title — the same
// class of bug that produced "tomorrow by" as a name (see NAME_STOPWORDS).
const OCCUPATION_BLOCKLIST = new Set([
  "just", "kind", "sort", "really", "actually", "also", "here", "sorry",
  "fine", "sure", "okay", "calling", "speaking", "interested", "looking",
  "trying", "fan", "believer", "customer", "caller", "client", "user",
  "friend", "regarding", "about", "for", "with", "the", "your", "our",
  "little", "bit", "lot", "way", "long", "time", "while",
  "managed", "byop", "plan", "provider", "agent", "service", "reseller",
  "policy", "insurance", "product", "premium", "coverage",
]);

function isPlausibleOccupation(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length < 2 || trimmed.length > 40) return false;
  if (/\d/.test(trimmed)) return false;
  const words = trimmed.split(/\s+/);
  if (words.length > 4) return false;
  for (const w of words) {
    const lw = w.toLowerCase().replace(/[^\p{L}\p{M}]/gu, "");
    if (!lw) return false;
    // Blocklist is Latin-only; skip native-script tokens.
    if (/^[a-z]+$/i.test(lw) && OCCUPATION_BLOCKLIST.has(lw)) return false;
  }
  return true;
}

// Sanity bound for a stated budget: removed — budget is ephemeral, not durable.

const FACT_PATTERNS: FactPattern[] = [
  {
    key: "age",
    patterns: [
      /\bi(?:'m| am) (\d{1,3}) years? old\b/i,
      /\bmy age is (\d{1,3})\b/i,
      /\b(\d{1,3}) years? old\b/i,
      // Code-mixed / terse: "age 25", "age is 25", "என்னோட age 25 madam"
      /\bage\s*(?:is|=|:)?\s*(\d{1,3})\b/i,
      /(?:என்னோட|என்|எனக்கு)\s*age\s*(?:is\s*)?(\d{1,3})/iu,
      /(?:என்னோட|என்)\s*(\d{1,3})\s*age\b/iu,
      // Tamil: "எனக்கு 32 வயசு" / "32 வயது" / "என்னோட வயசு 25"
      /(?:எனக்கு|என்|என்னோட)\s*(\d{1,3})\s*(?:வயசு|வயது)/u,
      /(?:எனக்கு|என்|என்னோட)\s*(?:வயசு|வயது)\s*(?:is\s*)?(\d{1,3})/u,
      /(\d{1,3})\s*(?:வயசு|வயது)/u,
      // Hindi: "मेरी उम्र 32" / "32 साल"
      /(?:मेरी\s*)?उम्र\s*(?:है\s*)?(\d{1,3})/u,
      /(\d{1,3})\s*साल(?:\s*का|\s*की)?/u,
    ],
    extract: m => m[1]!,
    confidence: 0.4,
  },
  {
    key: "family_children_count",
    patterns: [
      /\b(\d+) (?:kids?|children)\b/i,
      /\bi have (\d+) (?:kids?|children|sons?|daughters?)\b/i,
      /\bfamily of (\d+)\b/i,
      // Tamil: "2 பிள்ளை" / "இரண்டு குழந்தை"
      /(\d+)\s*(?:பிள்ளை(?:கள்)?|குழந்தை(?:கள்)?)/u,
      // Hindi: "2 बच्चे"
      /(\d+)\s*(?:बच्चे|बच्ची|बच्चों)/u,
    ],
    extract: m => m[1]!,
    confidence: 0.4,
  },
  {
    key: "location",
    patterns: [
      // Case-insensitive — STT often lowercases city names ("chennai")
      /\bi(?:'m| am) (?:from|in|based in|calling from) ([A-Za-z][A-Za-z\s]{1,30}?)(?:\.|,|$)/i,
      /\bi live in ([A-Za-z][A-Za-z\s]{1,30}?)(?:\.|,|$)/i,
      /\b(?:calling from|based in)\s+([A-Za-z][A-Za-z\s]{1,30}?)(?:\.|,|$)/i,
      // Tamil / code-mixed: "என்னோட ஊர் Chennai" / "என் city is Chennai"
      /(?:என்னோட|என்|எனக்கு)\s*(?:ஊர்|இடம்|address|city|location|place)\s*(?:is\s*|=\s*)?([\p{L}\p{M}A-Za-z]+(?:\s[\p{L}\p{M}A-Za-z]+){0,3})/iu,
      // Romanized Tamil: "enoda oor Chennai" / "en city Chennai"
      /\b(?:en+n?o(?:da|daya)?|en)\s+(?:ooru|oor|city|place)\s+([\p{L}\p{M}A-Za-z]+(?:\s[\p{L}\p{M}A-Za-z]+){0,3})/iu,
      // Tamil colloquial: "நான் Chennai-ல" / "சென்னையில இருக்கு"
      /(?:நான்|நா)\s+([\p{L}\p{M}A-Za-z][\p{L}\p{M}A-Za-z\s]{1,28}?)\s*[- ]?(?:ல|இல்|யில)\b/u,
      /\b([\p{L}\p{M}A-Za-z]{3,24})\s*[- ]?ல\s+(?:இருக்கு|இருந்து|இருக்கேன்|இருக்குறேன்)/u,
      // Hindi: "मैं दिल्ली से हूँ" / "बैंगलोर में रहता हूँ"
      /मैं\s+([\p{L}\p{M}A-Za-z][\p{L}\p{M}A-Za-z\s]{1,28}?)\s+से\s+(?:हूँ|हूं)/u,
      /([\p{L}\p{M}A-Za-z][\p{L}\p{M}A-Za-z\s]{1,28}?)\s+में\s+(?:रहता|रहती|रहते)\s+(?:हूँ|हूं|हैं)/u,
    ],
    extract: m => m[1]!.trim(),
    confidence: 0.4,
    isPlausible: isPlausibleLocation,
  },
  {
    key: "occupation",
    patterns: [
      /\bi(?:'m| am) a(?:n)? ([a-zA-Z\s]{3,40}?) (?:by profession|by trade|working as)\b/i,
      /\bi work as (?:a(?:n)? )?([a-zA-Z\s]{3,40}?)\b(?:\.|,|$)/i,
      /\bmy (?:job|occupation|profession)(?:\s+is)?\s+([a-zA-Z\s]{3,40}?)(?:\.|,|$)/i,
      // Tamil: require explicit job cue (வேலை / பணி) — not generic பண்றேன் ("I do X")
      /(?:நான்|நா)\s+(?:ஒரு\s+)?([\p{L}\p{M}A-Za-z][\p{L}\p{M}A-Za-z\s]{2,36}?)\s*(?:வேலை|பணி)/u,
      /(?:என்|என்னோட)\s*(?:வேலை|job|occupation|profession)\s+(?:is\s+)?([\p{L}\p{M}A-Za-z][\p{L}\p{M}A-Za-z\s]{2,36}?)(?:\.|,|$)/iu,
      // Call 14222: "நான் professor-ஆ இருக்கேன்" / "நான் டாக்டர் ஆ இருக்கேன்"
      /(?:நான்|நா)\s+(?:ஒரு\s+)?([\p{L}\p{M}A-Za-z]{2,28})\s*[- ]?(?:ஆ|ஆக)\s*(?:இருக்கேன்|இருக்குறேன்|இருக்கிறேன்)/u,
      // Romanized: "naan professor-a irukken"
      /\bnaan\s+(?:oru\s+)?([A-Za-z]{2,28})\s*[- ]?a(?:aga)?\s+irukk(?:en|uren|iren)\b/i,
      // English copula: "I am a professor" / "I'm a teacher."
      /\bi(?:'m| am) a(?:n)? ([a-zA-Z][a-zA-Z\s]{1,28}?)(?:\.|,|$)/i,
      // Hindi: require job/work cue — not bare "मैं X हूँ" (too ambiguous with names)
      /(?:मेरा|मेरी)\s*(?:काम|नौकरी|पेशा)\s+([\p{L}\p{M}A-Za-z][\p{L}\p{M}A-Za-z\s]{2,36}?)(?:\.|,|$)/u,
      /मैं\s+(?:एक\s+)?([\p{L}\p{M}A-Za-z][\p{L}\p{M}A-Za-z\s]{2,36}?)\s+(?:का\s*काम|की\s*नौकरी|बाय\s*प्रोफेशन)/u,
    ],
    extract: m => m[1]!.trim(),
    confidence: 0.4,
    isPlausible: isPlausibleOccupation,
  },
  {
    key: "existing_product",
    patterns: [
      /\bi have (?:an? |the )?([A-Za-z][A-Za-z0-9\s&.-]{2,36}?)\s+(?:policy|plan|product)\b/i,
      /\bmy (?:policy|plan|product)(?:\s+is|\s+name)?\s+(?:is\s+)?([A-Za-z][A-Za-z0-9\s&.-]{2,36}?)(?:\.|,|$)/i,
      /(?:என்|என்னோட)\s*(?:policy|பாலிசி|plan|product)\s+(?:is\s+|வந்து\s+)?([\p{L}\p{M}A-Za-z0-9][\p{L}\p{M}A-Za-z0-9\s&.-]{1,36}?)(?:\.|,|$)/iu,
      /\b(?:en+n?o(?:da|daya)?|en)\s+(?:policy|plan|product)\s+(?:is\s+)?([A-Za-z][A-Za-z0-9\s&.-]{2,36}?)(?:\.|,|$)/i,
      /(?:मेरी|मेरा)\s*(?:policy|पॉलिसी|plan)\s+(?:है\s+)?([A-Za-z][A-Za-z0-9\s&.-]{2,36}?)(?:\.|,|$)/u,
    ],
    extract: m => m[1]!.trim(),
    confidence: 0.4,
    isPlausible: (v) => v.length >= 2 && !/^(insurance|policy|plan|product)$/i.test(v),
  },
  {
    key: "email",
    patterns: [
      /\bmy e-?mail(?:\s+(?:id|address))?(?:\s+is)?\s+(.+)/i,
      /(?:என்|என்னோட)\s*(?:e-?mail|மெயில்)\s*(?:id\s*)?(?:is\s+|வந்து\s+)?(.+)/iu,
      /\b(?:en+n?o(?:da|daya)?|en)\s+e-?mail(?:\s+id)?\s+(?:is\s+)?(.+)/i,
      /\b(?:mail id|email id)(?:\s+is)?\s+(.+)/i,
    ],
    extract: m => extractEmailFactValue(m[1]!) ?? "",
    confidence: 0.4,
  },
  {
    key: "date_of_birth",
    patterns: [
      /\b(?:my\s+)?(?:date of birth|d\.?o\.?b\.?|dob|birthday)(?:\s+is)?\s+(.+)/i,
      /\bi was born (?:on\s+)?(.+)/i,
      /(?:என்|என்னோட)\s*(?:dob|d\.o\.b|birthday|பிறந்த\s*தேதி)\s*(?:is\s+|வந்து\s+)?(.+)/iu,
      /\b(?:en+n?o(?:da|daya)?|en)\s+(?:dob|birthday)\s+(?:is\s+)?(.+)/i,
      /(?:मेरी|मेरा)\s*(?:dob|जन्म\s*तिथि|जन्मदिन)\s*(?:है\s+)?(.+)/u,
    ],
    extract: m => extractDateOfBirthFactValue(m[1]!) ?? "",
    confidence: 0.4,
  },
  {
    key: "phone_number",
    patterns: [
      /\bmy (?:phone|mobile|contact)(?: number)?(?:\s+is)?\s+(.+)/i,
      /\b(?:phone|mobile) number(?:\s+is)?\s+(.+)/i,
      /(?:என்|என்னோட)\s*(?:phone|mobile|number|போன்|மொபைல்)\s*(?:number\s*)?(?:is\s+|வந்து\s+)?(.+)/iu,
      /\b(?:en+n?o(?:da|daya)?|en)\s+(?:phone|mobile|number)\s+(?:is\s+)?(.+)/i,
      /(?:मेरा|मेरी)\s*(?:phone|mobile|नंबर)\s*(?:number\s*)?(?:है\s+)?(.+)/u,
    ],
    extract: m => extractPhoneFactValue(m[1]!) ?? "",
    confidence: 0.4,
  },
  {
    key: "whatsapp_number",
    patterns: [
      /\bmy whats(?:app)?(?: number)?(?:\s+is)?\s+(.+)/i,
      /\bwhats(?:app)?(?: number)?(?:\s+is)?\s+(.+)/i,
      /\b(?:wtsp|wa)(?: number)?(?:\s+is)?\s+(.+)/i,
      /(?:என்|என்னோட)\s*(?:whatsapp|வாட்ஸ்அப்|வாட்சப்|wtsp)\s*(?:number\s*)?(?:is\s+|வந்து\s+)?(.+)/iu,
      /\b(?:en+n?o(?:da|daya)?|en)\s+(?:whatsapp|wtsp)\s+(?:is\s+)?(.+)/i,
      /(?:मेरा|मेरी)\s*(?:whatsapp|व्हाट्सएप)\s*(?:number\s*)?(?:है\s+)?(.+)/u,
    ],
    extract: m => extractPhoneFactValue(m[1]!) ?? "",
    confidence: 0.4,
  },
  {
    key: "company_name",
    patterns: [
      /\bi work (?:at|for|with)\s+([A-Za-z][A-Za-z0-9\s&.-]{1,40}?)(?:\.|,|$)/i,
      /\bmy (?:company|employer|workplace)(?:\s+is)?\s+([A-Za-z][A-Za-z0-9\s&.-]{1,40}?)(?:\.|,|$)/i,
      /(?:என்|என்னோட)\s*(?:company|கம்பெனி|நிறுவனம்|office)\s+(?:is\s+)?([\p{L}\p{M}A-Za-z][\p{L}\p{M}A-Za-z0-9\s&.-]{1,36}?)(?:\.|,|$)/iu,
      /(?:मेरी|मेरा)\s*(?:कंपनी|कम्पनी|ऑफिस)\s+(?:है\s+)?([\p{L}\p{M}A-Za-z][\p{L}\p{M}A-Za-z0-9\s&.-]{1,36}?)(?:\.|,|$)/u,
    ],
    extract: m => m[1]!.trim(),
    confidence: 0.4,
    isPlausible: (v) => isPlausibleOccupation(v), // same length/blocklist guards
  },
  {
    key: "family_spouse_name",
    patterns: [
      /\bmy (?:wife|husband|spouse)(?:'s)?(?: name)? is ([\p{L}\p{M}][\p{L}\p{M}]*(?: [\p{L}\p{M}][\p{L}\p{M}]*)?)\b/iu,
      // Tamil: "மனைவி பேர் Priya" / "கணவர் பெயர்" (பேரு + பேர்)
      /(?:மனைவி|கணவர்)\s*(?:பேரு|பேர்|பெயர்|name)?\s*(?:is\s+)?([\p{L}\p{M}][\p{L}\p{M}]*(?:\s[\p{L}\p{M}][\p{L}\p{M}]*)?)/u,
      // Hindi: "मेरी पत्नी का नाम Priya"
      /(?:पत्नी|पति|बीवी)\s*(?:का\s*)?नाम\s+(?:है\s+)?([\p{L}\p{M}][\p{L}\p{M}]*(?:\s[\p{L}\p{M}][\p{L}\p{M}]*)?)/u,
    ],
    extract: m => m[1]!.trim(),
    confidence: 0.4,
    isPlausible: isPlausibleName,
  },
  {
    key: "gender",
    patterns: [
      /\bi(?:'m| am) (?:a )?(male|female|man|woman)\b/i,
      /\bmy gender is (male|female|other)\b/i,
      /நான்\s+(ஆண்|பெண்)/u,
      /मैं\s+(पुरुष|महिला|लड़का|लड़की)\s*(?:हूँ|हूं)?/u,
    ],
    extract: m => m[1]!,
    confidence: 0.4,
  },
];

const SAME_WHATSAPP_RE =
  /(?:whats(?:app)?|wtsp|வாட்ஸ்அப்|व्हाट्सएप).{0,48}(?:same|இதே|वही)|(?:same as (?:my |this )?(?:phone|mobile|number))/iu;

/** Pure matcher for unit tests + call-end gap-fill. Returns canonical key → value. */
export function matchCallerFactPatterns(transcript: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const fp of FACT_PATTERNS) {
    if (found.has(fp.key)) continue;
    for (const pattern of fp.patterns) {
      const match = transcript.match(pattern);
      if (!match) continue;
      let value: string;
      try { value = fp.extract(match).trim(); } catch { continue; }
      if (!value || value.length > 200) continue;
      if (fp.isPlausible && !fp.isPlausible(value)) continue;
      const canonical = canonicalizeFactKey(fp.key);
      if (!canonical) continue;
      found.set(canonical, value);
      break;
    }
  }
  const phone = found.get("phone_number");
  if (phone && !found.has("whatsapp_number") && SAME_WHATSAPP_RE.test(transcript)) {
    found.set("whatsapp_number", phone);
  }
  return found;
}

/**
 * Scan archived caller sentences and attach L2 sentence ids for citation-
 * grounded promotion into caller_facts at call-end.
 * Last matching caller utterance wins per key (most recent statement).
 */
function collectRegexDurableFactCandidates(
  sentences: Array<{ speaker: "caller" | "agent"; text: string }>,
  sentenceIds: Array<number | undefined | null>,
): Array<{ key: string; value: string; confidence: number; sentence_ids: number[] }> {
  const byKey = new Map<string, { key: string; value: string; confidence: number; sentence_ids: number[] }>();
  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i]!;
    if (s.speaker !== "caller") continue;
    const sid = sentenceIds[i];
    if (typeof sid !== "number") continue;
    const matches = matchCallerFactPatterns(s.text);
    for (const [key, value] of matches) {
      byKey.set(key, {
        key,
        value,
        // Above MIN_FACT_CONFIDENCE (0.6); mid-call pending stays at 0.4.
        confidence: 0.85,
        sentence_ids: [sid],
      });
    }
    if (SAME_WHATSAPP_RE.test(s.text) && byKey.has("phone_number") && !byKey.has("whatsapp_number")) {
      const phone = byKey.get("phone_number")!;
      byKey.set("whatsapp_number", {
        key: "whatsapp_number",
        value: phone.value,
        confidence: 0.85,
        sentence_ids: [sid],
      });
    }
  }
  return [...byKey.values()];
}

/**
 * Mid-call pattern latch — writes CANDIDATES to pending_caller_facts only
 * (design §2). Never trusted as ground truth; call-end extraction decides
 * what enters caller_facts. Still updates the in-memory map for this-call
 * personalization (e.g. saying the city back).
 */
export async function latchCallerFact(opts: {
  agentId: number;
  phoneNumber: string;
  transcript: string;
  callId: number;
  existingFacts: Map<string, string>;
}): Promise<Map<string, string>> {
  const { agentId, transcript, callId, existingFacts } = opts;
  const phoneNumber = canonicalizeCallerKey(opts.phoneNumber) ?? opts.phoneNumber;
  const updated = new Map(existingFacts);

  const matches = matchCallerFactPatterns(transcript);
  for (const [canonical, value] of matches) {
    if (updated.has(canonical)) continue;
    updated.set(canonical, value);
    const fp = FACT_PATTERNS.find((p) => canonicalizeFactKey(p.key) === canonical);
    try {
      await db.insert(pendingCallerFactsTable).values({
        callId,
        agentId,
        phoneNumber,
        key: canonical,
        valueRaw: value.slice(0, 512),
        method: "regex",
        confidence: fp?.confidence ?? 0.4,
      });
      logger.info({ callId, agentId, phoneNumber, key: canonical, value }, "Caller fact candidate staged (pending)");
    } catch (err) {
      // Table may not exist until schema push — personalization map still updated.
      logger.warn({ err, callId, agentId, phoneNumber, key: canonical }, "pending_caller_facts insert failed");
    }
  }

  return updated;
}

// ── Detect callback requests ──────────────────────────────────────────────────

export async function detectCallbackRequest(opts: {
  agentId: number;
  toNumber: string;
  userId?: string | null;
  history: ConversationTurn[];
  llm: LLMAdapter;
  callId: number;
  campaignLeadId?: number | null;
}): Promise<void> {
  const { agentId, toNumber, userId, history, llm, callId, campaignLeadId } = opts;

  if (history.length < 2) return;

  const transcript = formatSpeakerTranscript(history);
  if (!transcript.trim()) return;

  let raw = "";
  await llm.chat(
    [{
      role: "user",
      content:
        `Analyze this call transcript and determine if the caller explicitly requested a callback after a specific delay.\n` +
        `Return ONLY valid JSON with these fields:\n` +
        `- "callbackRequested": true if caller said something like "call me back", "call me in X minutes", "call me after X mins", otherwise false\n` +
        `- "delayMinutes": the number of minutes until callback (integer), or null if not applicable\n\n` +
        `Transcript:\n${transcript.slice(0, 4000)}`,
    }],
    "You detect callback scheduling requests in voice call transcripts. Return only a JSON object with 'callbackRequested' (boolean) and 'delayMinutes' (integer|null). Be conservative — only return true if the caller explicitly asked to be called back after a specific duration.",
    () => {},
    (full) => { raw = full; },
  );

  let extracted: { callbackRequested?: boolean; delayMinutes?: number | null } = {};
  try {
    const jsonStr = raw
      .replace(/<think>[\s\S]*?<\/think>/g, "")
      .replace(/```(?:json)?\s*/g, "")
      .replace(/\s*```\s*/g, "")
      .trim();
    extracted = JSON.parse(jsonStr) as typeof extracted;
  } catch {
    logger.warn({ callId, agentId }, "detectCallbackRequest JSON parse failed");
    return;
  }

  if (!extracted.callbackRequested || !extracted.delayMinutes || extracted.delayMinutes < 1) return;

  const scheduledAt = new Date(Date.now() + extracted.delayMinutes * 60_000);

  // The agent's schedule_callback tool may already have booked this same
  // request during the call. Keep ONE callback per person: move an existing
  // pending one to the earlier time instead of adding a second call.
  try {
    const digits = (n: string) => n.replace(/\D/g, "").slice(-10);
    const pending = await db
      .select({ id: scheduledCallbacksTable.id, toNumber: scheduledCallbacksTable.toNumber, scheduledAt: scheduledCallbacksTable.scheduledAt })
      .from(scheduledCallbacksTable)
      .where(and(eq(scheduledCallbacksTable.agentId, agentId), eq(scheduledCallbacksTable.status, "pending")))
      .limit(200);
    const existing = pending.find((r) => digits(r.toNumber) === digits(toNumber));
    if (existing) {
      if (scheduledAt < existing.scheduledAt) {
        await db.update(scheduledCallbacksTable).set({ scheduledAt }).where(eq(scheduledCallbacksTable.id, existing.id));
      }
      logger.info({ callId, agentId, existingId: existing.id }, "Callback request already scheduled — not adding a second one");
      return;
    }
  } catch (err) {
    logger.warn({ callId, agentId, err }, "Pending-callback check failed — scheduling anyway");
  }

  try {
    await db.insert(scheduledCallbacksTable).values({
      agentId,
      userId:              userId ?? null,
      toNumber:            toNumber,
      scheduledAt,
      createdFromCallId:   callId ?? null,
      campaignLeadId:      campaignLeadId ?? null,
    });
    logger.info({ callId, agentId, toNumber, delayMinutes: extracted.delayMinutes, scheduledAt }, "Callback scheduled");
  } catch (err) {
    logger.warn({ callId, agentId, toNumber, err }, "Callback schedule DB write failed");
  }
}
