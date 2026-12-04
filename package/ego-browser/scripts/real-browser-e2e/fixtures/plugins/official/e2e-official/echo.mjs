export default async function echo(args, { page }) {
  return { text: args.text, title: await page.title() };
}
