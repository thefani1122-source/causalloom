/**
 * Scoring of review findings against seeded defects: location AND mechanism.
 *
 * A finding is a candidate for a defect when it names one of the defect's
 * locations (its primary span or an accepted alternative such as the root cause
 * in another file) within `tolerance` lines. Location alone is not enough: the
 * finding's title and explanation must also describe the defect's mechanism.
 * Each defect lists its mechanism as concept groups (`mechanism: [{ name, any:
 * [regex, ...] }]`):
 *
 *   match     every group is mentioned            → true positive
 *   partial   some but not all groups are mentioned → needs human adjudication
 *   mismatch  no group is mentioned                → not this defect
 *
 * So an unrelated finding at the right line (a naming nit on the defect line,
 * say) is a false positive, and the defect stays a false negative.
 *
 * Pairing is one-to-one and greedy: semantic matches first, then partials, then
 * by line distance. Duplicates of an already matched defect are false positives,
 * because a reviewer has to read them.
 *
 * Three scores are reported, never mixed:
 *   strict      partials count as misses (finding = FP, defect = FN)
 *   lenient     partials count as matches
 *   adjudicated human decisions (see applyAdjudications) override automatic
 *               ones; findings a human marked `valid-unseeded` (a real problem
 *               the ground truth lacks) are excluded from false positives and
 *               counted. Null unless decisions are supplied and every partial
 *               match in the run has one.
 *
 * Known limit: the mechanism check is keyword matching. A finding at the right
 * place that happens to use the defect's words for another reason (for example
 * a message-wording nit that mentions "currency" and "error") still matches.
 * Strict scores are therefore an upper bound on semantic agreement; a person can
 * overrule any automatic decision through adjudication.
 *
 * Every decision is listed with its reason (location distance, concept groups
 * hit and missed), so a score can be audited line by line.
 */
import { createHash } from 'node:crypto';

const normalizeFile = file => String(file ?? '').replace(/^\.\//, '').replace(/^\/+/, '');

/** Stable id of a finding within a run, for adjudication files. */
export function findingFingerprint(caseId, finding) {
  const key = [caseId, normalizeFile(finding.file), Number(finding.line), String(finding.title ?? '').trim().toLowerCase()].join('\u0000');
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function semanticMatch(finding, defect) {
  const text = `${finding.title ?? ''}\n${finding.explanation ?? ''}\n${finding.category ?? ''}`.toLowerCase();
  const groups = defect.mechanism ?? [];
  if (!groups.length) throw new Error(`defect ${defect.id} has no mechanism; semantic scoring needs one`);
  const hit = [];
  const missing = [];
  for (const group of groups) {
    const term = group.any.find(pattern => new RegExp(pattern, 'i').test(text));
    if (term) hit.push({ group: group.name, term }); else missing.push(group.name);
  }
  const verdict = missing.length === 0 ? 'match' : hit.length ? 'partial' : 'mismatch';
  return { verdict, hit, missing, categoryAgrees: finding.category ? String(finding.category).toLowerCase() === String(defect.category).toLowerCase() : null };
}

function distanceTo(defect, finding) {
  const spans = [{ file: defect.file, startLine: defect.startLine, endLine: defect.endLine }, ...(defect.alsoAtSpans ?? [])];
  let best = null;
  for (const span of spans) {
    if (span.file !== finding.file || !Number.isFinite(finding.line)) continue;
    const distance = finding.line < span.startLine ? span.startLine - finding.line : finding.line > span.endLine ? finding.line - span.endLine : 0;
    if (best === null || distance < best.distance) best = { distance, span: `${span.file}:${span.startLine}` };
  }
  return best;
}

const RANK = { match: 0, partial: 1 };

function summarize(tp, fp, fn, defectCount, distances) {
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = defectCount ? tp / defectCount : null;
  const f1 = precision && recall ? (2 * precision * recall) / (precision + recall) : (defectCount ? 0 : null);
  return { tp, fp, fn, precision, recall, f1, meanLocalizationError: distances.length ? distances.reduce((a, b) => a + b, 0) / distances.length : null };
}

/**
 * @param {object[]} findings agent findings ({ file, line, title, explanation, category? })
 * @param {object[]} defects materialized defects ({ id, file, startLine, endLine, alsoAtSpans?, mechanism, category })
 * @param {{ tolerance?: number, caseId?: string, adjudications?: Map<string, object> }} options
 */
export function scoreFindings(findings, defects, { tolerance = 3, caseId = '', adjudications = null } = {}) {
  const normalized = (findings ?? []).map((finding, index) => ({ index, ...finding, file: normalizeFile(finding.file), line: Number(finding.line), fingerprint: findingFingerprint(caseId, finding) }));
  const pairs = [];
  const nearMisses = new Map(); // finding index -> closest mismatching defect (for the audit trail)
  for (const finding of normalized) {
    for (const defect of defects) {
      const location = distanceTo(defect, finding);
      if (!location || location.distance > tolerance) continue;
      const semantic = semanticMatch(finding, defect);
      if (semantic.verdict === 'mismatch') { if (!nearMisses.has(finding.index)) nearMisses.set(finding.index, { defect: defect.id, location, semantic }); continue; }
      pairs.push({ finding: finding.index, defect: defect.id, distance: location.distance, at: location.span, semantic });
    }
  }
  pairs.sort((a, b) => RANK[a.semantic.verdict] - RANK[b.semantic.verdict] || a.distance - b.distance || a.finding - b.finding);
  const usedFindings = new Map();
  const usedDefects = new Set();
  for (const pair of pairs) {
    if (usedFindings.has(pair.finding) || usedDefects.has(pair.defect)) continue;
    usedFindings.set(pair.finding, pair);
    usedDefects.add(pair.defect);
  }
  const decisions = normalized.map(finding => {
    const pair = usedFindings.get(finding.index);
    const base = { fingerprint: finding.fingerprint, file: finding.file, line: finding.line, title: finding.title ?? null };
    if (pair) return { ...base, automatic: pair.semantic.verdict === 'match' ? 'true-positive' : 'needs-adjudication', defect: pair.defect, distance: pair.distance, at: pair.at, conceptsHit: pair.semantic.hit, conceptsMissing: pair.semantic.missing, categoryAgrees: pair.semantic.categoryAgrees };
    const near = nearMisses.get(finding.index);
    const lost = pairs.filter(item => item.finding === finding.index).sort((a, b) => RANK[a.semantic.verdict] - RANK[b.semantic.verdict])[0];
    const reason = lost
      ? `${lost.semantic.verdict === 'match' ? 'full' : `partial (missing: ${lost.semantic.missing.join(', ')})`} match to ${lost.defect}, which another finding already matched more closely`
      : near ? `at ${near.location.span} (distance ${near.location.distance}) but describes none of the mechanism of ${near.defect} (${near.semantic.missing.join(', ')})` : 'no seeded defect at this location';
    return { ...base, automatic: 'false-positive', defect: null, reason, ...(lost ? { candidateDefect: lost.defect, conceptsHit: lost.semantic.hit, conceptsMissing: lost.semantic.missing } : {}) };
  });

  const strictMatched = decisions.filter(item => item.automatic === 'true-positive');
  const partial = decisions.filter(item => item.automatic === 'needs-adjudication');
  const strict = summarize(strictMatched.length, normalized.length - strictMatched.length, defects.length - strictMatched.length, defects.length, strictMatched.map(item => item.distance));
  const lenientMatched = [...strictMatched, ...partial];
  const lenient = summarize(lenientMatched.length, normalized.length - lenientMatched.length, defects.length - lenientMatched.length, defects.length, lenientMatched.map(item => item.distance));

  let adjudicated = null;
  if (adjudications) {
    const covered = decisions.filter(item => adjudications.has(item.fingerprint));
    // Adjudicated only when every finding that needs a decision has one.
    if (partial.every(item => adjudications.has(item.fingerprint))) {
      const matchedDefects = new Set();
      let tp = 0, fp = 0;
      const unseeded = [];
      const distances = [];
      for (const item of decisions) {
        const human = adjudications.get(item.fingerprint);
        const verdict = human?.verdict ?? (item.automatic === 'true-positive' ? 'match' : 'no-match');
        const defect = human?.defect ?? item.defect;
        item.final = human ? { verdict, defect: defect ?? null, by: human.by ?? null, note: human.note ?? null } : { verdict, defect: defect ?? null, by: 'automatic' };
        if (verdict === 'valid-unseeded') { unseeded.push(item.fingerprint); continue; }
        if (verdict === 'match' && defect && !matchedDefects.has(defect)) { matchedDefects.add(defect); tp++; if (item.distance !== undefined) distances.push(item.distance); } else fp++;
      }
      adjudicated = { ...summarize(tp, fp, defects.length - tp, defects.length, distances), validUnseeded: unseeded.length, humanDecisions: covered.length };
    }
  }
  return {
    ...strict, // top-level numbers are the strict score
    strict, lenient, adjudicated,
    pendingAdjudication: partial.length,
    matched: strictMatched.map(item => item.defect),
    missed: defects.filter(defect => !strictMatched.some(item => item.defect === defect.id)).map(defect => defect.id),
    decisions
  };
}

/**
 * Human decisions: an array of { case, condition?, attempt?, fingerprint, verdict, defect?, by, note }.
 * verdict: match | no-match | valid-unseeded. Keyed by fingerprint (which includes the case id),
 * so a decision applies to the same finding wherever it recurs.
 */
export function loadAdjudications(entries) {
  const map = new Map();
  for (const entry of entries ?? []) {
    if (!['match', 'no-match', 'valid-unseeded'].includes(entry.verdict)) throw new Error(`adjudication ${entry.fingerprint}: verdict must be match, no-match or valid-unseeded`);
    if (entry.verdict === 'match' && !entry.defect) throw new Error(`adjudication ${entry.fingerprint}: a match names its defect`);
    map.set(entry.fingerprint, entry);
  }
  return map;
}

/** Micro-averaged totals over runs, for one scoring mode (strict, lenient or adjudicated). */
export function aggregate(scores, mode = 'strict') {
  const selected = scores.map(score => (mode === 'strict' ? score.strict ?? score : score[mode])).filter(Boolean);
  const sum = key => selected.reduce((total, score) => total + score[key], 0);
  const tp = sum('tp');
  const fp = sum('fp');
  const fn = sum('fn');
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  const f1 = precision && recall ? (2 * precision * recall) / (precision + recall) : 0;
  const localized = selected.filter(score => score.meanLocalizationError !== null);
  return { mode, runs: selected.length, runsWithoutThisScore: scores.length - selected.length, tp, fp, fn, precision, recall, f1, meanLocalizationError: localized.length ? localized.reduce((total, score) => total + score.meanLocalizationError, 0) / localized.length : null };
}
