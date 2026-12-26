// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// OWNER-GATED (ADR 0154 § 2, BT-5715). The semantic diff of targets.toml.
//
// targets.toml decides what can fail the gate: every test's status (per target), its targets,
// OTP roles and exclusions, the blocking set, and the legs and the channels they run in. A
// line diff cannot tell `status = "blocking"` -> `"incubating"` (weakening) from the reverse
// (graduation), so the tripwire parses both revisions with the runner's own loader and
// compares them. Every difference is classified:
//
//   weakening  needs the owner (a `targets-*` violation); a new entry that does not land
//              `incubating` is one too (every new test lands incubating, BT-5314);
//   raise      a status went up on a target (graduation);
//   link       issue links added to an entry (triage's link PR);
//   other      anything else (a new incubating test, a note, a shard count, ...).
//
// A bot PR (graduate.yml's `bot/graduation`, triage.yml's `bot/triage-links`) may contain only
// its own kind of change, in targets.toml only (botProblems). Owner approval does not waive that:
// the owner can open an ordinary PR instead.
import { isDeepStrictEqual } from 'node:util';
import { Channel } from '../../schemas/index.ts';
import { parseTargets, statusOn, type Status, type TargetsFile, type TestEntry } from '../../lib/targets.ts';
import { TARGETS_FILE, type TargetsRule, type Violation } from './rules.ts';

export type TargetsChange =
  | { kind: 'weakening'; rule: TargetsRule; text: string }
  | { kind: 'raise' | 'link' | 'other'; text: string };

const RANK: Record<Status, number> = { advisory: 0, incubating: 1, blocking: 2 };

/** The status of `t` on each of its declared targets. */
function statuses(t: TestEntry): Map<string, Status> {
  return new Map(t.targets.map((x) => [x, statusOn(t, x)]));
}

const missing = <T>(from: readonly T[], to: readonly T[]) => from.filter((x) => !to.includes(x));
const sameSet = <T>(a: readonly T[], b: readonly T[]) => missing(a, b).length === 0 && missing(b, a).length === 0;

/** Keys a list of legs `target/otp`, numbering repeats so none is lost. */
function keyed<L extends { target: string; otp: string }>(legs: L[]): Map<string, L> {
  const out = new Map<string, L>();
  for (const l of legs) {
    let k = `${l.target}/${l.otp}`;
    for (let n = 2; out.has(k); n++) k = `${l.target}/${l.otp}#${n}`;
    out.set(k, l);
  }
  return out;
}

function compareTest(b: TestEntry, h: TestEntry, out: TargetsChange[]): void {
  const id = b.id;
  const w = (rule: TargetsRule, what: string) => out.push({ kind: 'weakening', rule, text: `${id}: ${what}` });
  for (const x of missing(b.targets, h.targets)) w('targets-narrowed-targets', `target ${x} removed`);
  if (missing(h.targets, b.targets).length) out.push({ kind: 'other', text: `${id}: targets added` });
  const sb = statuses(b);
  const sh = statuses(h);
  for (const [x, before] of sb) {
    const after = sh.get(x);
    if (after === undefined) continue; // the target itself went: narrowed-targets
    if (RANK[after] < RANK[before]) w('targets-lowered-status', `${before} -> ${after} on ${x}`);
    else if (RANK[after] > RANK[before]) out.push({ kind: 'raise', text: `${id}: ${before} -> ${after} on ${x}` });
  }
  if ((b.advisory ?? null) !== (h.advisory ?? null) && h.status === 'advisory' && b.status === 'advisory') out.push({ kind: 'other', text: `${id}: advisory reason changed` });
  for (const o of missing(b.otp, h.otp)) w('targets-narrowed-otp', `OTP role ${o} removed`);
  if (missing(h.otp, b.otp).length) out.push({ kind: 'other', text: `${id}: OTP role added` });
  // No `channels` is every channel, so adding the key narrows it.
  const bc = b.channels ?? Channel.options;
  const hc = h.channels ?? Channel.options;
  for (const c of missing(bc, hc)) w('targets-changed-channels', `channel ${c} removed`);
  if (missing(hc, bc).length) out.push({ kind: 'other', text: `${id}: channels widened` });
  const exKey = (x: TestEntry['exclude'][number]) => `${x.target}/${x.otp ?? '*'}`;
  const bx = b.exclude.map(exKey);
  const hx = h.exclude.map(exKey);
  for (const x of missing(hx, bx)) w('targets-added-exclude', `exclusion ${x} added`);
  if (missing(bx, hx).length || !isDeepStrictEqual(b.exclude.map((x) => x.reason).sort(), h.exclude.map((x) => x.reason).sort())) {
    out.push({ kind: 'other', text: `${id}: exclusion removed or reworded` });
  }
  if (b.blocking_set && !h.blocking_set) w('targets-removed-blocking-set', `left blocking_set "${b.blocking_set}"`);
  else if (b.blocking_set && h.blocking_set) {
    const bt = b.blocking_set_targets ?? b.targets;
    const ht = h.blocking_set_targets ?? h.targets;
    for (const x of missing(bt, ht)) w('targets-removed-blocking-set', `blocking_set_targets lost ${x}`);
    if (missing(ht, bt).length) out.push({ kind: 'other', text: `${id}: blocking_set_targets widened` });
  } else if (!b.blocking_set && h.blocking_set) out.push({ kind: 'other', text: `${id}: joined blocking_set` });
  if (b.isolated !== h.isolated) {
    if (h.isolated !== undefined) w('targets-changed-isolation', `isolated = "${h.isolated}" (was ${b.isolated ? `"${b.isolated}"` : 'none'})`);
    else out.push({ kind: 'other', text: `${id}: no longer isolated` });
  }
  if (b.fast && !h.fast) w('targets-removed-fast', 'fast = true removed');
  else if (!b.fast && h.fast) out.push({ kind: 'other', text: `${id}: fast = true added` });
  if (!isDeepStrictEqual(b.issues, h.issues)) {
    if (missing(b.issues, h.issues).length === 0) out.push({ kind: 'link', text: `${id}: + ${missing(h.issues, b.issues).join(', ')}` });
    else out.push({ kind: 'other', text: `${id}: issue links removed (${missing(b.issues, h.issues).join(', ')})` });
  }
  if (!isDeepStrictEqual(b.notes, h.notes)) out.push({ kind: 'other', text: `${id}: notes changed` });
}

/** Every semantic difference between two revisions of targets.toml, classified. */
export function targetsChanges(baseText: string | undefined, headText: string | undefined): TargetsChange[] {
  if (baseText === headText) return [];
  const out: TargetsChange[] = [];
  let head: TargetsFile;
  try {
    if (headText === undefined) throw new Error('targets.toml deleted');
    head = parseTargets(headText);
  } catch (e) {
    return [{ kind: 'weakening', rule: 'targets-unparseable', text: `the head's targets.toml does not load: ${(e as Error).message.split('\n')[0]}` }];
  }
  let base: TargetsFile;
  try {
    if (baseText === undefined) throw new Error('absent');
    base = parseTargets(baseText);
  } catch {
    // No readable base (the file is new, or the base was broken): nothing to weaken.
    return [{ kind: 'other', text: 'targets.toml has no readable base' }];
  }

  // ── tests ──
  const bt = new Map(base.test.map((t) => [t.id, t]));
  const ht = new Map(head.test.map((t) => [t.id, t]));
  for (const [id, b] of bt) {
    const h = ht.get(id);
    if (!h) {
      const gating = b.blocking_set !== undefined || [...statuses(b).values()].includes('blocking');
      if (gating) out.push({ kind: 'weakening', rule: 'targets-removed-test', text: `${id}: a blocking entry removed (a renamed test lands incubating)` });
      else out.push({ kind: 'other', text: `${id}: entry removed` });
      continue;
    }
    compareTest(b, h, out);
  }
  for (const [id, h] of ht) {
    if (bt.has(id)) continue;
    if (h.status === 'advisory') out.push({ kind: 'weakening', rule: 'targets-lowered-status', text: `${id}: a new test lands advisory` });
    else if ([...statuses(h).values()].includes('blocking') || h.blocking_set !== undefined) {
      // Every new test lands incubating (BT-5314: the exception is closed); it graduates by streak.
      out.push({ kind: 'weakening', rule: 'targets-new-not-incubating', text: `${id}: a new test lands ${h.blocking_set ? `in blocking_set "${h.blocking_set}"` : 'blocking'}` });
    } else out.push({ kind: 'other', text: `${id}: entry added` });
  }

  // ── private security tests (by ID) ──
  const bs = new Map(base.security.test.map((t) => [t.id, t]));
  const hs = new Map(head.security.test.map((t) => [t.id, t]));
  for (const [id, b] of bs) {
    const h = hs.get(id);
    if (!h) {
      if (b.status === 'blocking') out.push({ kind: 'weakening', rule: 'targets-removed-test', text: `${id}: a blocking security test removed` });
      else out.push({ kind: 'other', text: `${id}: security entry removed` });
      continue;
    }
    if (RANK[h.status] < RANK[b.status]) out.push({ kind: 'weakening', rule: 'targets-lowered-status', text: `${id}: ${b.status} -> ${h.status}` });
    else if (RANK[h.status] > RANK[b.status]) out.push({ kind: 'raise', text: `${id}: ${b.status} -> ${h.status}` });
    if (b.category !== h.category) out.push({ kind: 'other', text: `${id}: category changed` });
    if (!isDeepStrictEqual(b.issues, h.issues)) {
      if (missing(b.issues, h.issues).length === 0) out.push({ kind: 'link', text: `${id}: + ${missing(h.issues, b.issues).join(', ')}` });
      else out.push({ kind: 'other', text: `${id}: issue links removed` });
    }
  }
  for (const [id, h] of hs) {
    if (bs.has(id)) continue;
    if (h.status !== 'incubating') out.push({ kind: 'weakening', rule: 'targets-new-not-incubating', text: `${id}: a new security test lands ${h.status}` });
    else out.push({ kind: 'other', text: `${id}: security entry added` });
  }

  // ── gate legs: removing one, or changing its channels or grep, is weakening ──
  const bl = keyed(base.leg);
  const hl = keyed(head.leg);
  for (const [k, b] of bl) {
    const h = hl.get(k);
    if (!h) {
      out.push({ kind: 'weakening', rule: 'targets-removed-leg', text: `[[leg]] ${k} removed` });
      continue;
    }
    if (!sameSet(b.channels, h.channels)) out.push({ kind: 'weakening', rule: 'targets-changed-channels', text: `[[leg]] ${k}: channels ${JSON.stringify(b.channels)} -> ${JSON.stringify(h.channels)}` });
    if ((b.grep ?? null) !== (h.grep ?? null)) out.push({ kind: 'weakening', rule: 'targets-changed-grep', text: `[[leg]] ${k}: grep ${JSON.stringify(b.grep ?? null)} -> ${JSON.stringify(h.grep ?? null)}` });
    if (b.shards !== h.shards) out.push({ kind: 'other', text: `[[leg]] ${k}: shards ${b.shards} -> ${h.shards}` });
  }
  for (const k of hl.keys()) if (!bl.has(k)) out.push({ kind: 'other', text: `[[leg]] ${k} added` });

  // ── isolated legs (J9, J3, perf, adversarial): their cadences are their channels ──
  for (const suite of ['j9', 'j3', 'perf', 'adv'] as const) {
    const b2 = keyed(base[suite].leg);
    const h2 = keyed(head[suite].leg);
    for (const [k, b] of b2) {
      const h = h2.get(k);
      if (!h) {
        out.push({ kind: 'weakening', rule: 'targets-removed-leg', text: `[[${suite}.leg]] ${k} removed` });
        continue;
      }
      if (!sameSet(b.cadences, h.cadences)) out.push({ kind: 'weakening', rule: 'targets-changed-channels', text: `[[${suite}.leg]] ${k}: cadences ${JSON.stringify(b.cadences)} -> ${JSON.stringify(h.cadences)}` });
      if (b.shards !== h.shards) out.push({ kind: 'other', text: `[[${suite}.leg]] ${k}: shards ${b.shards} -> ${h.shards}` });
    }
    for (const k of h2.keys()) if (!b2.has(k)) out.push({ kind: 'other', text: `[[${suite}.leg]] ${k} added` });
  }

  // ── targets ──
  for (const [name, b] of Object.entries(base.targets)) {
    const h = head.targets[name as keyof typeof head.targets];
    if (!b) continue;
    if (!h) {
      out.push({ kind: 'weakening', rule: 'targets-removed-target', text: `[targets.${name}] removed` });
      continue;
    }
    for (const c of missing(b.required, h.required)) out.push({ kind: 'weakening', rule: 'targets-narrowed-required', text: `[targets.${name}]: ${c} no longer required` });
    if (missing(h.required, b.required).length) out.push({ kind: 'other', text: `[targets.${name}]: required widened` });
    for (const c of missing(b.ide_required, h.ide_required)) out.push({ kind: 'weakening', rule: 'targets-narrowed-required', text: `[targets.${name}]: ${c} no longer required to publish the IDE archive` });
    if (missing(h.ide_required, b.ide_required).length) out.push({ kind: 'other', text: `[targets.${name}]: ide_required widened` });
    if (b.runner !== h.runner) out.push({ kind: 'other', text: `[targets.${name}]: runner ${b.runner} -> ${h.runner}` });
  }
  for (const name of Object.keys(head.targets)) if (!(name in base.targets)) out.push({ kind: 'other', text: `[targets.${name}] added` });

  // ── what each channel must publish beyond the toolchain (BT-5723): narrowing is weakening ──
  for (const c of missing(base.editors.vsix_required, head.editors.vsix_required)) out.push({ kind: 'weakening', rule: 'targets-narrowed-required', text: `[editors]: ${c} no longer required to publish the .vsix` });
  if (missing(head.editors.vsix_required, base.editors.vsix_required).length) out.push({ kind: 'other', text: '[editors]: vsix_required widened' });

  return out;
}

/** The weakenings among `changes`, as tripwire violations. */
export function targetsViolations(changes: TargetsChange[]): Violation[] {
  return changes.flatMap((c) => (c.kind === 'weakening' ? [{ rule: c.rule, file: TARGETS_FILE, text: c.text }] : []));
}

// ── Bot PRs ──────────────────────────────────────────────────────────────

export type BotKind = 'graduation' | 'triage-links';

/** The head branches the bots push (graduate.yml, triage.yml's `link` job). */
export const BOT_BRANCHES: Readonly<Record<string, BotKind>> = { 'bot/graduation': 'graduation', 'bot/triage-links': 'triage-links' };

/** The only kind of change each bot may make. */
const ALLOWED: Record<BotKind, TargetsChange['kind']> = { graduation: 'raise', 'triage-links': 'link' };

/** Is `headRef` a bot's branch? */
export const botKind = (headRef: string): BotKind | undefined => (Object.hasOwn(BOT_BRANCHES, headRef) ? BOT_BRANCHES[headRef] : undefined);

/**
 * Why a bot PR is not what its bot may open, or [] when it is: graduation only raises statuses,
 * triage only adds issue links, both in targets.toml only, and each changes something.
 */
export function botProblems(kind: BotKind, changedFiles: string[], changes: TargetsChange[]): string[] {
  const out: string[] = [];
  for (const f of changedFiles) if (f !== TARGETS_FILE) out.push(`${f}: a ${kind} PR may change ${TARGETS_FILE} only`);
  for (const c of changes) {
    if (c.kind !== ALLOWED[kind]) out.push(`${c.text}: a ${kind} PR may only ${kind === 'graduation' ? 'raise statuses' : 'add issue links'} (this is ${c.kind === 'weakening' ? c.rule : c.kind})`);
  }
  if (!changes.some((c) => c.kind === ALLOWED[kind])) out.push(`a ${kind} PR with no ${ALLOWED[kind]} in ${TARGETS_FILE}`);
  return out;
}
