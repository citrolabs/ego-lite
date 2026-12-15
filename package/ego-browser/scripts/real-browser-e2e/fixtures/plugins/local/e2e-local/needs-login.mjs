export default async function needsLogin(args, { fail }) {
  fail("NOT_LOGGED_IN", "the fixture asks to sign in");
}
