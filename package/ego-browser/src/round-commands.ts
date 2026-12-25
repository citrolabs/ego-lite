// The SDK caller may stop waiting before the browser replies. Track actual
// native completion and CDP responses against a single cleanup deadline.
type Kind = "command" | "release" | "probe";
let nativePending = 0;
const unconfirmed = new Map<number, Kind>();
let releaseFailed = false;
let ambiguousSends = false;
let onDrained: (() => void) | undefined;

export function clearReceipts(pending: ReadonlyMap<number, unknown>): void {
  // Shared probes still waiting for an answer can outlive this round. If
  // a caller has already abandoned one, don't retain its id indefinitely
  // or attribute a later id-less send failure to another command.
  for (const [id, kind] of unconfirmed) {
    if (kind === "probe" && pending.has(id)) continue;
    if (kind === "probe") ambiguousSends = true;
    unconfirmed.delete(id);
  }
  releaseFailed = false;
  onDrained = undefined;
}

function waitingForCommand(): boolean {
  if (nativePending) return true;
  for (const kind of unconfirmed.values()) {
    if (kind !== "probe") return true;
  }
  return false;
}

export function roundCommandsConfirmed(): boolean {
  return !waitingForCommand() && !releaseFailed;
}

export function beginNativeCommand(): () => void {
  nativePending++;
  return () => {
    nativePending--;
    if (onDrained && !waitingForCommand()) onDrained();
  };
}

export function trackCommand(id: number, kind: Kind): void {
  unconfirmed.set(id, kind);
}

export function confirmSendFailure(): void {
  if (!ambiguousSends && unconfirmed.size === 1)
    confirmCommand(unconfirmed.keys().next().value!, true);
}

export function confirmCommand(id: number, failed: boolean): void {
  const command = unconfirmed.get(id);
  if (!command) return;
  if (failed && command === "release") releaseFailed = true;
  unconfirmed.delete(id);
  if (onDrained && !waitingForCommand()) onDrained();
}

export async function drainRoundCommands(budget: number): Promise<boolean> {
  if (waitingForCommand() && budget > 0) {
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        if (onDrained === finish) onDrained = undefined;
        resolve();
      };
      const timer = setTimeout(finish, budget);
      onDrained = finish;
    });
  }
  return roundCommandsConfirmed();
}
