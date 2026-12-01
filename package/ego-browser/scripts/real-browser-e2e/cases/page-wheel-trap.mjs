export function pageWheelTrapCase() {
  return `
    const task = await taskSpace(taskName);
    const page = await newPageAt(task, baseUrl + "/wheel-trap?trap=1");
    const state = () =>
      page.evaluate(() => ({
        scrollY,
        value: document.querySelector("#target").value,
        wheelEvents: window.__wheelEvents,
      }));

    let startedAt = Date.now();
    await page.fill("#target", "hello");
    const trapped = await state();
    const trappedMs = Date.now() - startedAt;
    assertEqual(trapped.value, "hello", "fill reaches an input below a wheel trap");
    assert(trapped.scrollY > 0, "the page scrolled past the wheel trap: " + JSON.stringify(trapped));
    assert(trapped.wheelEvents > 0, "wheel input was tried first: " + JSON.stringify(trapped));
    assert(trappedMs < 3000, "fill past a wheel trap finished within the default timeout: " + trappedMs + "ms");

    await page.goto(baseUrl + "/wheel-trap?trap=0");
    startedAt = Date.now();
    await page.fill("#target", "plain");
    const plain = await state();
    assertEqual(plain.value, "plain", "fill still works on an ordinary page");
    assert(plain.scrollY > 0 && plain.wheelEvents > 1, "an ordinary page scrolls with wheel input: " + JSON.stringify(plain));

    // Each wheel event blocks the page for 400ms, so a full wheel motion would
    // take several seconds. The first slow event must end the motion, and the
    // target must then be scrolled into view without wheel input.
    await page.goto(baseUrl + "/wheel-trap?trap=1&slow=400");
    startedAt = Date.now();
    await page.fill("#target", "slow", { timeout: 2000 });
    const slowMs = Date.now() - startedAt;
    const slow = await state();
    assertEqual(slow.value, "slow", "fill reaches an input below a slow wheel trap");
    assert(slow.scrollY > 0, "the page scrolled past the slow wheel trap: " + JSON.stringify(slow));
    assertEqual(slow.wheelEvents, 1, "the wheel motion stopped after its first slow event");
    assert(slowMs < 1500, "fill did not spend its budget on slow wheel events: " + slowMs + "ms");

    await page.close();
  `;
}
