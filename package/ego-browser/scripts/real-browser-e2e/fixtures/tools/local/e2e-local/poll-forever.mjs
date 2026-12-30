// Keeps using the Page after its deadline. The runtime must stop these calls
// once callTool has reported TIMEOUT.
export default async function pollForever(args, { page }) {
  for (;;) {
    await page.evaluate(() => {
      window.__toolsetTicks = (window.__toolsetTicks || 0) + 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
