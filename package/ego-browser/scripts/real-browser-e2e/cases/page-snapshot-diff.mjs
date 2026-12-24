// Each case runs in a separate CLI invocation. Only the runner sees the
// formatted output, so also check the string the script gets before logging it.
export function pageSnapshotDiffPrepareCase() {
  return `
    const task = await createTaskSpace(taskName + " snapshot diff");
    const page = task.page("p1");
    await page.goto(baseUrl + "/download-entry");
    await page.evaluate(() => {
      document.body.innerHTML = '<button id="order">Order pending</button>';
      for (let i = 1; i <= 24; i++) {
        const button = document.createElement("button");
        button.textContent = "Archive record " + i;
        document.body.append(button);
      }
    });
    const snapshot = await page.snapshot({ scope: "full_page" });
    assertIncludes(snapshot, "Order pending", "the first snapshot shows the original order");
    console.log(snapshot);
  `;
}

export function pageSnapshotDiffChangeCase() {
  return `
    const task = await useTaskSpace(taskName + " snapshot diff");
    const page = task.page("p1");
    await page.evaluate(() => {
      document.getElementById("order").textContent = "Order shipped";
    });
    const snapshot = await page.snapshot({ scope: "full_page" });
    assertIncludes(snapshot, "Order shipped", "the script sees the changed order");
    assertIncludes(snapshot, "Archive record 24", "the script still sees unchanged buttons");
    console.log(snapshot);
  `;
}

export function pageSnapshotDiffUnchangedCase() {
  return `
    const task = await useTaskSpace(taskName + " snapshot diff");
    const snapshot = await task.page("p1").snapshot({ scope: "full_page" });
    assertIncludes(snapshot, "Order shipped", "an unchanged snapshot still returns the order");
    console.log(snapshot);
  `;
}

export function pageSnapshotDiffFullCase() {
  return `
    const task = await useTaskSpace(taskName + " snapshot diff");
    try {
      console.log(await task.page("p1").snapshot({ scope: "full_page", diff: false }));
    } finally {
      const result = await task.finish({ keep: [] });
      assert(result.closedSpace, "the snapshot diff space is closed");
    }
  `;
}
