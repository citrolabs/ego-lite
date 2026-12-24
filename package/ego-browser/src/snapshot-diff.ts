import { hash } from "node:crypto";

// Keep a fingerprint of the rendered line, including its public ref, attributes
// and indentation. Never put the previous page's text or values in the cache.
export type LineStamp = [digest: string, indent: number, ref: string];

export function stampLines(lines: string[], document: string): LineStamp[] {
  return lines.map((line) => [
    hash("sha256", document + line, "base64url").slice(0, 22),
    line.length - line.trimStart().length,
    // Only node prefixes carry refs. Ignore @N inside names and locators.
    /^ *(?:[a-z][\w-]*(?: "(?:[^"\\]|\\.)*")? )?(@\d+)(?= |$)/.exec(
      line,
    )?.[1] ?? "",
  ]);
}

type Edit = { from: number; to: number; start: number; end: number };

// Unchanged lines delimit replacements. Only unique lines can anchor a gap;
// equal runs at its edges also match. Repeated text never triggers a quadratic
// search. Skipped anchors can enlarge a replacement, but cannot hide a change.
export function edits(before: LineStamp[], after: LineStamp[]): Edit[] {
  const out: Edit[] = [];
  let from = 0,
    start = 0;
  function gap(to: number, end: number) {
    while (from < to && start < end && before[from][0] === after[start][0]) {
      from++;
      start++;
    }
    while (
      from < to &&
      start < end &&
      before[to - 1][0] === after[end - 1][0]
    ) {
      to--;
      end--;
    }
    if (from < to || start < end) out.push({ from, to, start, end });
  }
  const unique = new Map<string, number>();
  before.forEach(([key], i) => unique.set(key, unique.has(key) ? -1 : i));
  const seen = new Set<string>();
  for (const [key] of after) {
    if (seen.has(key)) unique.delete(key);
    seen.add(key);
  }
  after.forEach(([key], index) => {
    const anchor = unique.get(key);
    if (anchor === undefined || anchor < from) return;
    gap(anchor, index);
    from = anchor + 1;
    start = index + 1;
  });
  gap(before.length, after.length);
  return out;
}

// A diff always carries current lines, including plain text and disabled
// controls. A minus sign describes an observation leaving this scope only.
export function renderChanges(
  before: LineStamp[],
  after: LineStamp[],
  lines: string[],
): string | undefined {
  const changes = edits(before, after);
  if (!changes.length) return "";
  const removed = new Map<number, string[]>();
  const marks = new Map<number, string>();
  const include = new Set<number>();
  let replaced = 0;
  for (const { from, to, start, end } of changes) {
    replaced += to - from;
    const refs = new Set(after.slice(start, end).map(([, , ref]) => ref));
    const oldRefs = new Set(before.slice(from, to).map(([, , ref]) => ref));
    let lost = false;
    for (let i = from; i < to; ++i) {
      const [, indent, ref] = before[i];
      const paired = start + i - from;
      if (ref ? refs.has(ref) : paired < end && !after[paired][2]) continue;
      let last = i;
      while (last + 1 < to && before[last + 1][1] > indent) ++last;
      const removedRefs = before
        .slice(i, last + 1)
        .map(([, , id]) => id)
        .filter((id) => id && !refs.has(id));
      const label =
        removedRefs.join(" ") ||
        (last === i ? `line ${i + 1}` : `lines ${i + 1}-${last + 1}`);
      const position = Math.min(paired, end);
      const group = removed.get(position) ?? [];
      group.push("- " + " ".repeat(indent) + label);
      removed.set(position, group);
      lost = true;
      i = last;
    }
    for (let i = start; i < end; ++i) {
      const ref = after[i][2];
      const paired = from + i - start;
      const known = ref ? oldRefs.has(ref) : paired < to && !before[paired][2];
      marks.set(i, known ? "~ " : "+ ");
      include.add(i);
      if (
        ref &&
        after[i + 1]?.[1] > after[i][1] &&
        lines[i + 1].trimStart().startsWith('"')
      )
        include.add(i + 1);
    }
    // Keep the join visible on insertion/removal or when a value has no ref.
    if (lost || end - start !== to - from || !after[start]?.[2]) {
      if (start > 0) include.add(start - 1);
      if (end < lines.length) include.add(end);
    }
  }
  if (replaced > before.length * 0.7) return undefined;

  // Carry the enclosing path and row labels, even when only a leaf changed.
  const path: number[] = [];
  for (let i = 0; i < after.length; i++) {
    while (path.length && after[path.at(-1)!][1] >= after[i][1]) path.pop();
    if (include.has(i)) {
      for (const ancestor of path) {
        include.add(ancestor);
        if (/^ *row\b/.test(lines[ancestor])) include.add(ancestor + 1);
      }
    }
    path.push(i);
  }
  const result: string[] = [];
  for (let i = 0; i <= lines.length; ++i) {
    if (removed.has(i)) result.push(...removed.get(i)!);
    if (include.has(i)) result.push((marks.get(i) ?? "  ") + lines[i]);
  }
  return result.join("\n");
}
