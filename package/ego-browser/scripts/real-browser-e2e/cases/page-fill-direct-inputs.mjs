// CITRO-6276: date, time, range and color inputs are filled by assigning the
// value. React shadows "value" on a controlled input to remember what it last
// saw, so an assignment through that property made the following input event
// look like no change and onChange never ran. A color the browser lowercases
// was also reported as malformed.
export function pageFillDirectInputsCase() {
  return `
    const task = await taskSpace(taskName);
    const page = await newPageAt(task, baseUrl + "/?page-fill-direct-inputs=" + Date.now());

    try {
      await page.evaluate(() => {
        document.body.innerHTML =
          '<input id="date" type="date" value="2026-01-01">' +
          '<input id="time" type="time" value="01:00">' +
          '<input id="range" type="range" min="0" max="100" value="10">' +
          '<input id="color" type="color" value="#000000">';
        // The same own-property tracker React installs on controlled inputs.
        window.__stats = {};
        for (const el of document.querySelectorAll("input")) {
          const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
          const stats = { tracked: el.value, onChange: 0, events: [] };
          window.__stats[el.id] = stats;
          Object.defineProperty(el, "value", {
            configurable: true,
            get() { return native.get.call(this); },
            set(next) { stats.tracked = String(next); native.set.call(this, next); },
          });
          el.addEventListener("input", () => {
            stats.events.push("input");
            if (el.value !== stats.tracked) {
              stats.tracked = el.value;
              stats.onChange += 1;
            }
          });
          el.addEventListener("change", () => stats.events.push("change"));
        }
      });
      const read = (id) => page.evaluate((key) => ({
        value: document.getElementById(key).value,
        ...window.__stats[key],
        events: window.__stats[key].events.join(),
      }), id);

      for (const [id, value, stored] of [
        ["date", "2026-06-15", "2026-06-15"],
        ["time", "09:30", "09:30"],
        ["range", "75", "75"],
        ["color", "#FF00AA", "#ff00aa"],
      ]) {
        await page.fill("#" + id, value);
        const state = await read(id);
        assertEqual(state.value, stored, id + " input holds the filled value");
        assertEqual(state.onChange, 1, id + " fill reaches a React-style change handler");
        assertEqual(state.events, "input,change", id + " fill sends input then change");
      }

      // A value the browser rejects or adjusts is reported, sends no event
      // and leaves the field as it was.
      for (const [id, value, kept] of [
        ["date", "not-a-date", "2026-06-15"],
        ["range", "150", "75"],
        ["color", "red", "#ff00aa"],
      ]) {
        await assertRejects(
          () => page.fill("#" + id, value),
          "malformed value: input[type=" + id + "] does not accept " + JSON.stringify(value),
          id + " fill names the rejected value"
        );
        const state = await read(id);
        assertEqual(state.value, kept, id + " keeps its value after a rejected fill");
        assertEqual(state.events, "input,change", id + " sends no event for a rejected fill");
      }
    } finally {
      await page.close();
    }
  `;
}
