// An arbitrary object can also throw "page.locator is not a function". Record
// only reads on a real SDK Page. The accessor returns undefined so V8
// owns the TypeError and optional calls still short-circuit. Like any prototype
// accessor it is visible to the `in` operator.
const defaultStackFormatter = Error.prepareStackTrace;
let observed: { name: string; frames: string } | undefined;

export function resetPageMethodHint(): void {
  observed = undefined;
}

export function observeMissingPageMethods(
  prototype: object,
  isPage: (value: object) => boolean,
): void {
  for (const name of ["locator", "getByRole", "getByText"]) {
    if (name in prototype) continue;
    function read() {
      observed = undefined;
      try {
        if (!isPage(this) || Error.prepareStackTrace !== defaultStackFormatter)
          return;
        const site: { stack?: string } = {};
        Error.captureStackTrace(site, read);
        if (
          typeof site.stack === "string" &&
          site.stack.startsWith("Error\n    at ")
        ) {
          observed = { name, frames: site.stack.slice("Error".length) };
        }
      } catch {
        // Custom stack formatters must not turn an absent property into an error.
      }
    }
    Object.defineProperty(prototype, name, {
      configurable: true,
      get: read,
      set(value) {
        Object.defineProperty(this, name, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      },
    });
  }
}

// Only decorate the final, uncaught error. Match the property access to the
// complete call site (including column) rather than guessing from a name.
export function appendPageMethodHint(error: unknown): void {
  const site = observed;
  observed = undefined;
  if (!site) return;
  try {
    if (
      Error.prepareStackTrace !== defaultStackFormatter ||
      !(error instanceof TypeError) ||
      !error.message.endsWith(`.${site.name} is not a function`) ||
      typeof error.stack !== "string" ||
      !error.stack.endsWith(site.frames)
    )
      return;
    error.stack += `\nFor an ego-browser Page, page.${site.name}() is unavailable. Use page.snapshot() to find elements and page.click(ref) to interact with them.`;
  } catch {
    // A frozen or user-formatted error retains its original diagnostics.
  }
}
