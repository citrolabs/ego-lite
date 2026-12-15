export default async function heading(args, { page }) {
  return page.evaluate(() => ({
    title: document.title,
    heading: document.querySelector("h1")?.textContent?.trim() || "",
    url: location.href,
  }));
}
