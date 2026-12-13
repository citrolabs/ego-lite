/** Rewrite only ref metadata, never quoted names or locator values. */
export function rewriteSnapshotRefIds(
  content: string,
  refIds: ReadonlyMap<string, string>,
): string {
  // Seek only lines with a possible ref. The first hit may be in a quoted
  // name, so check its entire line once, including the prefix.
  const marked = /\[ref=[^\r\n]*/g;
  let copied = 0;
  let output = "";
  for (let hit; (hit = marked.exec(content)); ) {
    let from = hit.index;
    while (from && content[from - 1] !== "\n" && content[from - 1] !== "\r")
      from--;
    const line = content.slice(from, marked.lastIndex);
    const start = findSnapshotMetadataStart(line);
    if (start < 0) continue;
    const digits = start + "[ref=".length;
    const id = line.slice(digits).match(/^[^,\]]+/)?.[0];
    if (!id) continue;
    const replacement = refIds.get(id);
    if (replacement === undefined) continue;
    output += content.slice(copied, from + digits) + replacement;
    copied = from + digits + id.length;
  }
  return copied ? output + content.slice(copied) : content;
}

function findSnapshotMetadataStart(text: string): number {
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && character === "\\") {
      escaped = true;
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (
      !quoted &&
      text.startsWith("[ref=", index) &&
      (index === 0 || /\s/.test(text[index - 1]))
    ) {
      return index;
    }
  }
  return -1;
}
