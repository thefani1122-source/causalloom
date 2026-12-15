/**
 * Scoring of review findings against seeded defects.
 *
 * A finding matches a defect when it names the defect's file and a line within
 * `tolerance` lines of the defect span. Each defect matches at most one finding
 * and each finding at most one defect (greedy by line distance). Unmatched
 * findings are false positives, unmatched defects false negatives. Duplicate
 * findings on an already matched defect count as false positives, because a
 * reviewer has to read them.
 */
export function scoreFindings(findings, defects, { tolerance = 3 } = {}) {
  const normalized = (findings ?? []).map((finding, index) => ({ index, file: String(finding.file ?? '').replace(/^\.\//, ''), line: Number(finding.line) }));
  const pairs = [];
  for (const finding of normalized) {
    for (const defect of defects) {
      if (finding.file !== defect.file || !Number.isFinite(finding.line)) continue;
      const distance = finding.line < defect.startLine ? defect.startLine - finding.line : finding.line > defect.endLine ? finding.line - defect.endLine : 0;
      if (distance <= tolerance) pairs.push({ finding: finding.index, defect: defect.id, distance });
    }
  }
  pairs.sort((a, b) => a.distance - b.distance || a.finding - b.finding);
  const usedFindings = new Set();
  const usedDefects = new Set();
  const matches = [];
  for (const pair of pairs) {
    if (usedFindings.has(pair.finding) || usedDefects.has(pair.defect)) continue;
    usedFindings.add(pair.finding);
    usedDefects.add(pair.defect);
    matches.push(pair);
  }
  const tp = matches.length;
  const fp = normalized.length - tp;
  const fn = defects.length - tp;
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = defects.length ? tp / defects.length : null;
  const f1 = precision && recall ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    tp, fp, fn, precision, recall, f1,
    meanLocalizationError: matches.length ? matches.reduce((sum, match) => sum + match.distance, 0) / matches.length : null,
    matched: matches.map(match => match.defect), missed: defects.filter(defect => !usedDefects.has(defect.id)).map(defect => defect.id),
    unmatchedFindings: normalized.filter(finding => !usedFindings.has(finding.index)).map(finding => `${finding.file}:${finding.line}`)
  };
}

/** Micro-averaged totals over runs. */
export function aggregate(scores) {
  const tp = scores.reduce((sum, score) => sum + score.tp, 0);
  const fp = scores.reduce((sum, score) => sum + score.fp, 0);
  const fn = scores.reduce((sum, score) => sum + score.fn, 0);
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall = tp + fn ? tp / (tp + fn) : null;
  const f1 = precision && recall ? (2 * precision * recall) / (precision + recall) : 0;
  const localized = scores.filter(score => score.meanLocalizationError !== null);
  return { runs: scores.length, tp, fp, fn, precision, recall, f1, meanLocalizationError: localized.length ? localized.reduce((sum, score) => sum + score.meanLocalizationError, 0) / localized.length : null };
}
