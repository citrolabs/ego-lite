import { RefMap } from "./ref-map.js";

const MAX_INVALIDATED_REFS_PER_TARGET = 10_000;
const MAX_SUPERSEDED_REFS_PER_TARGET = 500;

type SnapshotRef = {
  refId?: string | number;
  backendNodeId?: number;
  frameId?: string;
  frameProvenance?: "page" | "frame" | "unknown";
  role?: string;
  name?: string;
  documentId?: string;
  rowContext?: string;
};

type StoredRef = SnapshotRef & {
  refId: string;
  active: boolean;
  rowRetired?: true;
};
export type PageRefState = { nextRef: number; refs: StoredRef[] };

/** Public Page refs retain node identity even when native snapshot ids restart. */
export class PageRefRegistry {
  readonly #targets = new Map<string, RefMap>();
  readonly #states = new Map<string, PageRefState>();
  #source?: {
    targetId: string;
    state: PageRefState;
    documents?: Map<string, string>;
    byIdentity?: Map<string, StoredRef>;
    byId?: Map<string, StoredRef>;
  };

  forTarget(targetId: string): RefMap {
    assertTargetId(targetId);
    return this.#targets.get(targetId) ?? this.#rebuild(targetId);
  }

  replace(
    targetId: string,
    snapshotRefs: SnapshotRef[] = [],
    changed?: Map<string, string>,
  ): RefMap {
    this.registerSnapshot(targetId, snapshotRefs, true, changed);
    return this.forTarget(targetId);
  }

  merge(
    targetId: string,
    snapshotRefs: SnapshotRef[] = [],
    changed?: Map<string, string>,
  ): RefMap {
    this.registerSnapshot(targetId, snapshotRefs, false, changed);
    return this.forTarget(targetId);
  }

  exportState(targetId: string): PageRefState | undefined {
    return structuredClone(this.#states.get(targetId));
  }

  restore(targetId: string, state?: PageRefState, mode?: "snapshot"): void {
    // Only the ledger's immutable snapshot view can be shared by identity.
    if (
      mode &&
      this.#source?.targetId === targetId &&
      this.#source.state === state
    )
      return;
    this.clear(targetId);
    if (!state) return;
    this.#states.set(targetId, validatePageRefState(state));
    if (mode && Object.isFrozen(state) && Object.isFrozen(state.refs))
      this.#source = { targetId, state };
    // Most restores are immediately followed by a merge/replace. Defer
    // indexing until the first read unless stale entries need pruning.
    if (state.refs.length > MAX_INVALIDATED_REFS_PER_TARGET) {
      this.#rebuild(targetId);
    }
  }

  invalidateChangedDocuments(
    targetId: string,
    documents: Map<string, string>,
  ): boolean {
    const state = this.#states.get(targetId);
    if (!state) return false;
    const source =
      this.#source?.targetId === targetId ? this.#source : undefined;
    const checked = source?.documents;
    if (
      checked?.size === documents.size &&
      Array.from(documents).every(([frame, id]) => checked.get(frame) === id)
    )
      return false;
    let changed = false;
    const superseded = new Set<StoredRef>();
    for (const ref of state.refs) {
      if (
        !ref.documentId ||
        ref.documentId !== pageRefDocumentId(ref, documents)
      ) {
        if (ref.active) changed = true;
        ref.active = false;
        superseded.add(ref);
      }
    }
    if (!changed && superseded.size <= MAX_SUPERSEDED_REFS_PER_TARGET) {
      if (source) source.documents = new Map(documents);
      return false;
    }
    this.#source = undefined;
    // Identity includes the document, so a superseded document's refs can never
    // be revived; they only serve as "Stale ref" tombstones. Keeping every one
    // makes each later snapshot load, rebuild and persist them all, so only the
    // most recently published ones are kept. `nextRef` still never goes back.
    let excess = superseded.size - MAX_SUPERSEDED_REFS_PER_TARGET;
    if (excess > 0) {
      state.refs = state.refs.filter(
        (ref) => !(superseded.has(ref) && excess-- > 0),
      );
    }
    this.#rebuild(targetId);
    return true;
  }

  /** Native id rewrites and changes to the persisted public mapping are independent. */
  registerSnapshot(
    targetId: string,
    snapshotRefs: SnapshotRef[],
    replace: boolean,
    changed?: Map<string, string> | { pageRefIds: Float64Array | null },
  ): boolean {
    assertTargetId(targetId);
    const state = this.#states.get(targetId) || { nextRef: 1, refs: [] };
    // A failed or mutating registration must reload from disk next time.
    const source =
      this.#source?.targetId === targetId ? this.#source : undefined;
    this.#source = undefined;
    const byIdentity = source?.byIdentity ?? new Map<string, StoredRef>();
    const byId = source?.byId ?? new Map<string, StoredRef>();
    if (!source?.byId) {
      for (const ref of state.refs) {
        if (ref.frameProvenance !== "unknown")
          byIdentity.set(nodeIdentity(ref), ref);
        byId.set(ref.refId, ref);
      }
    }
    const firstUnused = state.nextRef;
    let dirty = false;
    let recycledRows: Map<string, Set<string>> | undefined;
    for (let i = 0; i < snapshotRefs.length; i++) {
      const ref = snapshotRefs[i];
      if (
        !ref ||
        !Number.isSafeInteger(ref.backendNodeId) ||
        ref.backendNodeId! <= 0
      )
        continue;
      // Unknown frame provenance cannot establish identity across snapshots.
      const identity = nodeIdentity(ref);
      const previous =
        ref.frameProvenance === "unknown"
          ? undefined
          : byIdentity.get(identity);
      // A virtualized table can bind the same DOM node to a different row.
      // Retire that public handle even for a partial observation. Keeping
      // rowContext out of nodeIdentity also prevents A -> B -> A from
      // reviving a previously retired handle.
      const reused =
        previous &&
        (previous.rowContext !== ref.rowContext || previous.rowRetired);
      if (
        !previous?.active ||
        reused ||
        previous.role !== ref.role ||
        previous.name !== ref.name ||
        previous.frameProvenance !== ref.frameProvenance
      )
        dirty = true;
      if (reused) {
        if (previous.rowContext && !previous.rowRetired) {
          recycledRows ??= new Map();
          const owners =
            recycledRows.get(previous.rowContext) ?? new Set<string>();
          owners.add(JSON.stringify([previous.frameId, previous.documentId]));
          recycledRows.set(previous.rowContext, owners);
        }
        previous.active = false;
      }
      let refId = reused ? undefined : previous?.refId;
      if (!refId) {
        const nativeId = Number(ref.refId ?? ref.backendNodeId);
        const candidate =
          Number.isSafeInteger(nativeId) &&
          nativeId >= firstUnused &&
          !byId.has(String(nativeId))
            ? nativeId
            : state.nextRef;
        refId = String(candidate);
        state.nextRef = Math.max(state.nextRef, candidate + 1);
        if (!Number.isSafeInteger(state.nextRef))
          throw new Error("Page ref ids exhausted");
      }
      if (changed) {
        const nativeId = String(ref.refId ?? ref.backendNodeId);
        if (nativeId !== refId) {
          if (changed instanceof Map) changed.set(nativeId, refId);
          else {
            // Slots refer only to this response. Zero keeps the rendered id.
            changed.pageRefIds ??= new Float64Array(snapshotRefs.length);
            changed.pageRefIds[i] = Number(refId);
          }
        }
      }
      ref.refId = Number(refId);
      // A stable partial observation leaves the stored records untouched.
      // Full observations need fresh records to identify omitted entries.
      if (source && !replace && !dirty) continue;
      const stored: StoredRef = {
        refId,
        backendNodeId: ref.backendNodeId,
        role: ref.role,
        name: ref.name,
        frameId: ref.frameId,
        frameProvenance: ref.frameProvenance,
        documentId: ref.documentId,
        ...(ref.rowContext ? { rowContext: ref.rowContext } : {}),
        active: true,
      };
      byId.set(refId, stored);
      if (ref.frameProvenance !== "unknown") byIdentity.set(identity, stored);
    }
    if (replace || recycledRows) {
      // A subtree can reveal a replacement while omitting the other
      // controls in that row. Their old handles must expire together.
      for (const old of state.refs) {
        const retired =
          old.rowContext &&
          recycledRows
            ?.get(old.rowContext)
            ?.has(JSON.stringify([old.frameId, old.documentId]));
        if (!retired && !(replace && old.active)) continue;
        if (byId.get(old.refId) !== old) continue;
        // Omission alone (e.g. while filtering) is reversible. Reuse isn't.
        if (retired) old.rowRetired = true;
        old.active = false;
        dirty = true;
      }
    }
    if (!dirty && source) {
      if (replace) state.refs = [...byId.values()];
      source.byId = byId;
      source.byIdentity = byIdentity;
      this.#source = source;
      return false;
    }
    state.refs = [...byId.values()];
    this.#states.set(targetId, state);
    this.#targets.delete(targetId);
    if (state.refs.length > MAX_INVALIDATED_REFS_PER_TARGET)
      this.#rebuild(targetId);
    return dirty;
  }

  retireRow(targetId: string, refId: string): void {
    const refs = this.#states.get(targetId)?.refs;
    const saved = refs?.find((ref) => ref.refId === refId);
    if (!refs || !saved?.rowContext) return;
    for (const ref of refs) {
      if (
        ref.rowContext === saved.rowContext &&
        ref.frameId === saved.frameId &&
        ref.documentId === saved.documentId
      ) {
        ref.rowRetired = true;
        ref.active = false;
      }
    }
    this.#source = undefined;
    this.#targets.delete(targetId);
  }

  invalidate(targetId: string): void {
    assertTargetId(targetId);
    this.#source = undefined;
    const state = this.#states.get(targetId);
    if (state) for (const ref of state.refs) ref.active = false;
    this.#rebuild(targetId);
  }

  isInvalidated(targetId: string, refId: string): boolean {
    assertTargetId(targetId);
    if (this.#source?.targetId === targetId && this.#source.byId)
      return this.#source.byId.get(refId)?.active === false;
    return (
      this.#states
        .get(targetId)
        ?.refs.some((ref) => ref.refId === refId && !ref.active) ?? false
    );
  }

  clear(targetId: string): void {
    assertTargetId(targetId);
    this.#source = undefined;
    this.#targets.delete(targetId);
    this.#states.delete(targetId);
  }

  #rebuild(targetId: string): RefMap {
    const refs = new RefMap({ allowFallback: false });
    const state = this.#states.get(targetId);
    if (state) {
      let inactive = state.refs.filter((ref) => !ref.active).length;
      state.refs = state.refs.filter((ref) => {
        if (!ref.active && inactive > MAX_INVALIDATED_REFS_PER_TARGET) {
          inactive--;
          return false;
        }
        if (ref.active) {
          refs.addWithFrame(
            ref.refId,
            ref.backendNodeId,
            ref.role,
            ref.name,
            undefined,
            ref.frameId,
            ref.frameProvenance,
          );
          if (ref.rowContext) refs.get(ref.refId).rowContext = ref.rowContext;
        }
        return true;
      });
    }
    this.#targets.set(targetId, refs);
    return refs;
  }
}

/** Reject corrupt persisted mappings instead of reconstructing native ids. */
export function validatePageRefState(value: unknown): PageRefState {
  return structuredClone(checkedPageRefState(value));
}

/** Only reuse the returned object when the caller owns the parsed JSON. */
export function checkedPageRefState(value: unknown): PageRefState {
  const state = value as PageRefState;
  const ids = new Set<string>();
  if (
    !state ||
    !Number.isSafeInteger(state.nextRef) ||
    state.nextRef < 1 ||
    !Array.isArray(state.refs) ||
    state.refs.some((ref) => {
      if (
        !ref ||
        typeof ref.refId !== "string" ||
        !/^[1-9]\d*$/.test(ref.refId) ||
        ids.has(ref.refId) ||
        Number(ref.refId) >= state.nextRef ||
        !Number.isSafeInteger(ref.backendNodeId) ||
        ref.backendNodeId! <= 0 ||
        typeof ref.active !== "boolean" ||
        (ref.rowRetired !== undefined &&
          (ref.rowRetired !== true || ref.active || !ref.rowContext)) ||
        ![undefined, "page", "frame", "unknown"].includes(
          ref.frameProvenance,
        ) ||
        [ref.frameId, ref.documentId, ref.role, ref.name, ref.rowContext].some(
          (value) => value !== undefined && typeof value !== "string",
        )
      )
        return true;
      ids.add(ref.refId);
      return false;
    })
  )
    throw new Error("Invalid persisted Page refs; take a new snapshot");
  return state;
}

function nodeIdentity(ref: SnapshotRef): string {
  return JSON.stringify([
    ref.frameId ?? null,
    ref.backendNodeId,
    ref.documentId ?? null,
  ]);
}

export function pageRefDocumentId(
  ref: SnapshotRef,
  documents: Map<string, string>,
): string | undefined {
  return ref.frameProvenance === "unknown"
    ? JSON.stringify([...documents].sort(([a], [b]) => a.localeCompare(b)))
    : documents.get(ref.frameId || "");
}

function assertTargetId(targetId: string): void {
  if (typeof targetId !== "string" || targetId.length === 0) {
    throw new TypeError("PageRefRegistry requires a non-empty targetId");
  }
}
