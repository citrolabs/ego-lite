import {
  collectPosts,
  extractPostsInPage,
  waitForPosts,
} from "./lib/posts.mjs";

/** One post by URL or id, optionally with its first replies. */
export default async function post(args, context) {
  const { page } = context;
  const id = postId(args);
  if (!id) {
    context.fail(
      "INVALID_ARGS",
      "pass { url } of an x.com post or its numeric { id }",
    );
  }
  await page.goto(`https://x.com/i/status/${id}`, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  await waitForPosts(page, context, { emptyIsOk: false });
  // The focal post may render a moment after its parent posts.
  let focal;
  for (let attempt = 0; attempt < 10 && !focal; attempt += 1) {
    focal = (await page.evaluate(extractPostsInPage)).find(
      (item) => item.id === id,
    );
    if (!focal) await page.waitForTimeout(500);
  }
  if (!focal) {
    context.fail(
      "NOT_FOUND",
      `post ${id} did not render; it may be deleted or private`,
    );
  }
  if (args.replies === 0) return { post: focal, replies: [] };

  // Parent posts render above the focal post; replies render below it.
  const rendered = await page.evaluate(extractPostsInPage);
  const focalIndex = rendered.findIndex((item) => item.id === id);
  const above = new Set(
    rendered.slice(0, Math.max(focalIndex, 0)).map((item) => item.id),
  );
  const replies = await collectPosts(page, {
    limit: args.replies,
    skip: (item) => item.id === id || above.has(item.id),
    // Below the replies X may add a headed section of recommended posts.
    cut: async () => {
      const { after, reached } = await page.evaluate(conversationEndInPage, id);
      return { exclude: new Set(after), reached };
    },
  });
  return { post: focal, replies };
}

/** The post id from { url } (an x.com status URL) or a numeric { id }. */
function postId({ url, id }) {
  if (id !== undefined) {
    const value = String(id).trim();
    return /^\d{1,25}$/.test(value) ? value : undefined;
  }
  if (url === undefined) return undefined;
  let parsed;
  try {
    parsed = new URL(String(url).trim());
  } catch {
    return undefined;
  }
  if (
    !/^(?:www\.|mobile\.)?(?:x|twitter)\.com$/i.test(parsed.hostname) ||
    !/^https?:$/.test(parsed.protocol)
  ) {
    return undefined;
  }
  // /<user>/status/<id>, and the shared-link forms /i/status/<id> and
  // /i/web/status/<id>.
  return parsed.pathname.match(
    /^\/(?:i\/web|[^/]+)\/status\/(\d{1,25})(?:\/|$)/,
  )?.[1];
}

/**
 * Find where the conversation ends: the first section heading after the
 * focal post (X titles its recommendations below a thread). Returns the ids
 * of posts rendered after that heading. Runs in the page.
 */
function conversationEndInPage(focalId) {
  const idOf = (cell) =>
    cell
      .querySelector('article[data-testid="tweet"] time')
      ?.closest('a[href*="/status/"]')
      ?.getAttribute("href")
      ?.match(/\/status\/(\d+)/)?.[1];
  const cells = [...document.querySelectorAll('[data-testid="cellInnerDiv"]')];
  // Once the focal post scrolled out of the list, every cell is below it.
  let below = !cells.some((cell) => idOf(cell) === focalId);
  let reached = false;
  const after = [];
  for (const cell of cells) {
    const id = idOf(cell);
    if (!below) {
      if (id === focalId) below = true;
      continue;
    }
    if (reached) {
      if (id) after.push(id);
      continue;
    }
    if (!id && cell.querySelector('h2, [role="heading"]')) reached = true;
  }
  return { after, reached };
}
