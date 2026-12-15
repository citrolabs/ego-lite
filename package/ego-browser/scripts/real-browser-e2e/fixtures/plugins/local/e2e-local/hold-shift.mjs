// Leaves Shift pressed and hangs. The runtime must release it on timeout.
export default async function holdShift(args, { page }) {
  await page.keyboard.down("Shift");
  await new Promise(() => {});
}
