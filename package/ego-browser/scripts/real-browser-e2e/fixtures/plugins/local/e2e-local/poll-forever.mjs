// Keeps using the Page after its deadline. The runtime must stop these calls
// once runPlugin has reported TIMEOUT.
export default async function pollForever(args, { page }) {
  for (;;) {
    await page.evaluate(() => {
      window.__pluginTicks = (window.__pluginTicks || 0) + 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
