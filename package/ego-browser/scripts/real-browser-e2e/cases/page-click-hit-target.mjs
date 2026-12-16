export function pageClickHitTargetCase() {
  return `
    const task = await taskSpace(taskName);
    const page = await newPageAt(task, baseUrl + "/?workflow=page-click-hit-target");

    await page.evaluate(() => {
      const target = document.createElement("button");
      target.id = "covered-target";
      target.textContent = "Covered target";
      target.style.cssText =
        "position:fixed;left:100px;top:100px;width:240px;height:80px;z-index:10";
      const overlay = document.createElement("button");
      overlay.id = "click-overlay";
      overlay.textContent = "Overlay";
      overlay.style.cssText =
        "position:fixed;left:80px;top:80px;width:280px;height:120px;z-index:20";
      window.__hitTargetClicks = { target: 0, overlay: 0 };
      target.addEventListener("click", () => window.__hitTargetClicks.target++);
      overlay.addEventListener("click", () => window.__hitTargetClicks.overlay++);
      document.body.append(target, overlay);
    });

    await assertRejects(
      () => page.click("#covered-target", { timeout: 500 }),
      "intercepts pointer events",
      "high-level click rejects when another element covers its action point"
    );
    assertEqual(
      JSON.stringify(await page.evaluate("window.__hitTargetClicks")),
      JSON.stringify({ target: 0, overlay: 0 }),
      "an intercepted high-level click reaches neither element"
    );

    const coveredPoint = await page.evaluate(() => {
      const rect = document.querySelector("#covered-target").getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    });
    await page.mouse.click(coveredPoint.x, coveredPoint.y);
    assertEqual(
      (await page.evaluate("window.__hitTargetClicks")).overlay,
      1,
      "low-level coordinate click still targets the topmost element"
    );

    await page.evaluate(() => {
      setTimeout(() => document.querySelector("#click-overlay")?.remove(), 650);
    });
    await page.click("#covered-target");
    assertEqual(
      JSON.stringify(await page.evaluate("window.__hitTargetClicks")),
      JSON.stringify({ target: 1, overlay: 1 }),
      "the high-level click waits until a temporary overlay is removed"
    );

    // A cover over the center leaves both ends of the target exposed.
    await page.evaluate(() => {
      const target = document.createElement("button");
      target.id = "partial-target";
      target.textContent = "Partly covered";
      target.style.cssText =
        "position:fixed;left:100px;top:240px;width:280px;height:80px;z-index:10";
      const mask = document.createElement("div");
      mask.id = "partial-mask";
      mask.style.cssText =
        "position:fixed;left:180px;top:230px;width:120px;height:100px;z-index:20;background:#c33";
      window.__partialClicks = { target: [], mask: 0 };
      target.addEventListener("click", (event) =>
        window.__partialClicks.target.push(event.clientX - 100));
      mask.addEventListener("click", () => window.__partialClicks.mask++);
      document.body.append(target, mask);
    });
    await page.click("#partial-target");
    let partialClicks = await page.evaluate("window.__partialClicks");
    assertEqual(partialClicks.target.length, 1, "click reaches a target whose center is covered");
    assertEqual(partialClicks.mask, 0, "the cover over the center receives no click");
    assert(
      partialClicks.target[0] < 80 || partialClicks.target[0] >= 200,
      "the click lands on an exposed part of the target"
    );
    await page.click("#partial-target", { position: { x: 20, y: 40 } });
    partialClicks = await page.evaluate("window.__partialClicks");
    assertEqual(
      JSON.stringify([partialClicks.target.length, Math.round(partialClicks.target[1]), partialClicks.mask]),
      JSON.stringify([2, 20, 0]),
      "click with a position on an exposed part lands at that position"
    );
    await page.hover("#partial-target", { position: { x: 260, y: 40 } });
    await assertRejects(
      () => page.click("#partial-target", { position: { x: 140, y: 40 }, timeout: 500 }),
      "intercepts pointer events",
      "click with a position under the cover is rejected"
    );
    await page.evaluate(() => {
      document.querySelector("#partial-mask").style.cssText =
        "position:fixed;left:90px;top:230px;width:300px;height:100px;z-index:20;background:#c33";
    });
    await assertRejects(
      () => page.click("#partial-target", { timeout: 500 }),
      "intercepts pointer events",
      "click is rejected once the cover hides the whole target"
    );
    await page.evaluate(() => {
      document.querySelector("#partial-mask").remove();
      const backdrop = document.createElement("div");
      backdrop.id = "modal-backdrop";
      backdrop.style.cssText =
        "position:fixed;inset:0;z-index:30;background:rgba(0,0,0,0.4)";
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.setAttribute("aria-label", "Blocking");
      dialog.style.cssText =
        "position:fixed;left:180px;top:230px;width:120px;height:100px;background:#fff";
      backdrop.append(dialog);
      document.body.append(backdrop);
    });
    await assertRejects(
      () => page.click("#partial-target", { timeout: 500 }),
      "intercepts pointer events",
      "click is rejected under a modal backdrop"
    );
    assertEqual(
      JSON.stringify(await page.evaluate("[window.__partialClicks.target.length, window.__partialClicks.mask]")),
      JSON.stringify([2, 0]),
      "rejected clicks reach neither the target nor its cover"
    );
    await page.evaluate(() => {
      document.querySelector("#modal-backdrop").remove();
      document.querySelector("#partial-target").remove();
      const card = document.createElement("div");
      card.id = "card-target";
      card.setAttribute("role", "button");
      card.style.cssText =
        "position:fixed;left:100px;top:240px;width:280px;height:80px;z-index:10;background:#dde";
      const inner = document.createElement("button");
      inner.id = "card-inner";
      inner.textContent = "Inner";
      inner.style.cssText =
        "position:absolute;left:100px;top:20px;width:80px;height:40px";
      window.__cardClicks = { card: 0, inner: 0 };
      inner.addEventListener("click", (event) => {
        event.stopPropagation();
        window.__cardClicks.inner++;
      });
      card.addEventListener("click", () => window.__cardClicks.card++);
      card.append(inner);
      document.body.append(card);
    });
    await page.click("#card-target");
    assertEqual(
      JSON.stringify(await page.evaluate("window.__cardClicks")),
      JSON.stringify({ card: 1, inner: 0 }),
      "a card whose center holds another control is still clicked on its own content"
    );
    await page.evaluate(() => document.querySelector("#card-target").remove());

    await page.evaluate(() => {
      document.querySelector("#covered-target").remove();
      const target = document.createElement("button");
      target.id = "hover-covered-target";
      target.textContent = "Covered after hover";
      target.style.cssText =
        "position:fixed;left:100px;top:240px;width:240px;height:80px;z-index:10";
      window.__hoverCoveredClicks = { target: 0, overlay: 0 };
      target.addEventListener("mouseenter", () => {
        if (document.querySelector("#hover-overlay")) return;
        const overlay = document.createElement("button");
        overlay.id = "hover-overlay";
        overlay.textContent = "Appeared on hover";
        overlay.style.cssText =
          "position:fixed;left:80px;top:220px;width:280px;height:120px;z-index:20";
        overlay.addEventListener("click", () => window.__hoverCoveredClicks.overlay++);
        document.body.append(overlay);
      });
      target.addEventListener("click", () => window.__hoverCoveredClicks.target++);
      document.body.append(target);
    });
    await assertRejects(
      () => page.click("#hover-covered-target", { timeout: 500 }),
      "intercepts pointer events",
      "click rechecks the hit target after mouse movement"
    );
    assertEqual(
      JSON.stringify(await page.evaluate("window.__hoverCoveredClicks")),
      JSON.stringify({ target: 0, overlay: 0 }),
      "an overlay created by hover receives no click"
    );

    await page.evaluate(() => {
      document.querySelector("#hover-overlay").remove();
      document.querySelector("#hover-covered-target").remove();
      const button = document.createElement("button");
      button.id = "descendant-target";
      button.style.cssText =
        "position:fixed;left:100px;top:380px;width:240px;height:80px;z-index:10";
      button.innerHTML = '<span id="target-child">Child content</span>';
      window.__descendantClicks = 0;
      button.addEventListener("click", () => window.__descendantClicks++);
      document.body.append(button);
    });
    await page.click("#descendant-target");
    assertEqual(
      await page.evaluate("window.__descendantClicks"),
      1,
      "a descendant at the action point is a valid hit target"
    );

    await page.evaluate(() => {
      const menuItem = document.createElement("li");
      menuItem.id = "ancestor-hit-target";
      menuItem.setAttribute("role", "menuitem");
      menuItem.style.cssText =
        "position:fixed;left:100px;top:500px;width:240px;height:80px;z-index:10;list-style:none";
      const label = document.createElement("span");
      label.textContent = "Ancestor receives click";
      label.style.pointerEvents = "none";
      menuItem.append(label);
      window.__ancestorHitClicks = 0;
      menuItem.addEventListener("click", () => window.__ancestorHitClicks++);
      document.body.append(menuItem);
    });
    await page.click('text="Ancestor receives click"');
    assertEqual(
      await page.evaluate("window.__ancestorHitClicks"),
      1,
      "an interactive ancestor at the action point receives the click"
    );

    await page.evaluate(() => {
      for (const text of ["First duplicate", "Second duplicate"]) {
        const button = document.createElement("button");
        button.className = "strict-duplicate";
        button.textContent = text;
        document.body.append(button);
      }
    });
    await assertRejects(
      () => page.click("button.strict-duplicate"),
      "matched 2 elements",
      "raw CSS Page actions reject ambiguous selectors"
    );

    await page.evaluate(() => {
      const hiddenButton = document.createElement("button");
      hiddenButton.className = "usable-duplicate";
      hiddenButton.hidden = true;
      const visibleButton = document.createElement("button");
      visibleButton.className = "usable-duplicate";
      visibleButton.textContent = "Only usable action";
      visibleButton.addEventListener("click", () => window.__usableDuplicateClicks++);
      window.__usableDuplicateClicks = 0;
      document.body.append(hiddenButton, visibleButton);

      const hiddenInput = document.createElement("input");
      hiddenInput.className = "fillable-duplicate";
      hiddenInput.hidden = true;
      const visibleInput = document.createElement("input");
      visibleInput.className = "fillable-duplicate";
      visibleInput.id = "visible-fillable-duplicate";
      document.body.append(hiddenInput, visibleInput);
    });
    await page.click(".usable-duplicate", { timeout: scrollingActionTimeout });
    assertEqual(
      await page.evaluate("window.__usableDuplicateClicks"),
      1,
      "click uses the sole visible, enabled duplicate"
    );
    await page.fill(".fillable-duplicate", "filled", { timeout: scrollingActionTimeout });
    assertEqual(
      await page.evaluate("document.querySelector('#visible-fillable-duplicate').value"),
      "filled",
      "fill uses the sole visible, enabled duplicate"
    );

    await page.evaluate(() => {
      const zero = document.createElement("button");
      zero.id = "zero-sized-target";
      zero.style.cssText = "display:block;width:0;height:0;padding:0;border:0;overflow:hidden";
      document.body.append(zero);
    });
    await assertRejects(
      () => page.click("#zero-sized-target", { timeout: 400 }),
      "viewport",
      "visibility failure includes rect and viewport diagnostics"
    );

    await page.close();
  `;
}
