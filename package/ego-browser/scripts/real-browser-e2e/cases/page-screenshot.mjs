export function pageScrolledScreenshotCase() {
  return `
    const task = await taskSpace(taskName);
    const page = await newPageAt(task, baseUrl + "/?workflow=page-scrolled-screenshot");

    try {
      const scrollPosition = await page.evaluate(() => {
        const viewportWidth = innerWidth;
        const viewportHeight = innerHeight;
        const contentWidth = viewportWidth + 1000;
        document.documentElement.style.cssText = "margin:0;padding:0";
        document.body.style.cssText =
          "margin:0;padding:0;width:" + contentWidth + "px";
        document.body.innerHTML =
          '<div style="width:' + contentWidth + 'px;height:' + viewportHeight + 'px;background:white"></div>' +
          '<div id="screenshot-marker" style="width:' + contentWidth + 'px;height:' + (viewportHeight + 1200) + 'px;' +
          'background:repeating-conic-gradient(#e11d48 0 12deg,#2563eb 12deg 24deg,#16a34a 24deg 36deg) 0 0/96px 96px"></div>';
        scrollTo(240, viewportHeight + 100);
        return {
          x: scrollX,
          y: scrollY,
          width: innerWidth,
          height: innerHeight,
          dpr: devicePixelRatio,
        };
      });
      assert(scrollPosition.x > 0 && scrollPosition.y > 0, "fixture is scrolled in both axes");

      const defaultPath = join(artifactDir, "nested", "scrolled-default.png");
      const rawPath = join(artifactDir, "scrolled-raw.png");
      await page.screenshot({ path: defaultPath, fullPage: false });
      await page.screenshot({ path: rawPath, fullPage: false, raw: true });

      const defaultImage = await readFile(defaultPath);
      const rawImage = await readFile(rawPath);
      assert(defaultImage.length > 100, "default scrolled screenshot is non-empty");
      assert(rawImage.length > 100, "raw scrolled screenshot is non-empty");
      const defaultSamples = countColorfulPngSamples(defaultImage);
      const rawSamples = countColorfulPngSamples(rawImage);
      assertEqual(defaultSamples.width, scrollPosition.width, "viewport CSS width");
      assertEqual(defaultSamples.height, scrollPosition.height, "viewport CSS height");
      assertEqual(rawSamples.width, Math.round(scrollPosition.width * scrollPosition.dpr), "viewport device width");
      assertEqual(rawSamples.height, Math.round(scrollPosition.height * scrollPosition.dpr), "viewport device height");
      cliLog(JSON.stringify({
        screenshotBytes: { default: defaultImage.length, raw: rawImage.length },
        screenshotSamples: { default: defaultSamples, raw: rawSamples },
      }));
      assert(
        rawSamples.colorful >= 20,
        "raw CDP capture confirms that the visible viewport contains the colored marker"
      );
      assert(
        defaultSamples.colorful >= 20,
        "default screenshot captures the colored marker at the current scroll position"
      );

      // Each expected rectangle is a solid marker surrounded by white.
      // Forgetting or double-applying either scroll offset misses the marker.
      const fixture = '<!doctype html><body style="margin:0;width:1800px;height:3100px;background:white">' +
        '<div id="visible" style="position:absolute;left:350px;top:1650px;width:160px;height:120px;background:red"></div>' +
        '<div style="position:absolute;left:10px;top:260px;width:160px;height:120px;background:green"></div>' +
        '<div style="position:absolute;left:540px;top:1820px;width:100px;height:750px;background:blue"></div>';
      for (const dpr of [1, 2]) {
        await page.goto("data:text/html," + encodeURIComponent(fixture));
        await page.cdp("Emulation.setDeviceMetricsOverride", {
          width: 640, height: 480, deviceScaleFactor: dpr, mobile: false,
        });
        const rect = await page.evaluate(() => {
          scrollTo(290, 1630);
          const { x, y, width, height } = document.querySelector("#visible").getBoundingClientRect();
          return { x, y, width, height };
        });
        assertEqual(rect.x, 60, "scrolled horizontally");
        assertEqual(rect.y, 20, "scrolled vertically");

        async function checkShot(name, options, multiplier = 1, size = options.clip) {
          const path = join(artifactDir, name + "-" + dpr + ".png");
          await page.screenshot({ path, ...options });
          const samples = countColorfulPngSamples(await readFile(path));
          assertEqual(samples.width, size.width * multiplier, name + " width at DPR " + dpr);
          assertEqual(samples.height, size.height * multiplier, name + " height at DPR " + dpr);
          assertEqual(samples.colorful, samples.sampled, name + " is fully painted at DPR " + dpr);
        }
        const clip = { ...rect, origin: "viewport" };
        await checkShot("viewport", { clip });
        await checkShot("viewport-raw", { clip, raw: true }, dpr);
        await checkShot("viewport-css", { clip, raw: true, scale: "css" });
        await checkShot("viewport-scaled", { clip: { ...clip, scale: 1.5 } }, dpr * 1.5);
        await checkShot("cli-document", { clip: { ...rect, x: 350, y: 1650 } });
        await checkShot("offscreen-document", { clip: { ...rect, x: 10, y: 260, origin: "document" } });
        await checkShot("beyond-viewport", {
          clip: { x: 250, y: 190, width: 100, height: 750, origin: "viewport" },
        });
        assertEqual(await page.evaluate(() => scrollX + "," + scrollY), "290,1630", "capture preserves scroll");

        await page.evaluate(() => {
          document.body.replaceChildren();
          document.body.style.cssText = "margin:0;width:900px;height:760px;background:blue";
          scrollTo(200, 250);
        });
        const fullSize = { width: 900, height: 760 };
        await checkShot("full-css", { fullPage: true }, 1, fullSize);
        await checkShot("full-raw", { fullPage: true, raw: true }, dpr, fullSize);
      }
    } finally {
      await page.close();
    }
  `;
}
