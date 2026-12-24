# Install or upgrade ego lite

Read this file for a missing CLI, unsupported `skill` or desktop request command, an outdated bundled server or SDK, or a user request to install or upgrade ego lite. For day-to-day browser work, follow the [entry Skill](../SKILL.md).

The ego lite app provides the local `ego-browser` command. A standalone server can list authorized devices without installing the app locally. Once ego lite is installed and you've completed onboarding, no additional setup is normally needed.

ego lite website: https://lite.ego.app/

## Upgrade an older ego lite

Upgrade ego lite if its CLI lacks `skill` or the desktop request command, or its bundled server or SDK requires an update. If the user chose a standalone server, keep their path and update that server separately. For an ego lite upgrade, get approval unless already requested, then run:

```bash
ego-browser upgrade
```

After upgrading, restart the updated app if required and reconnect the host to load the new tools. Verify the original task before continuing.

If `upgrade` is also an unknown command, reinstall with the steps for the user's operating system. Then continue with "After installing: confirm `ego-browser` is available" in that file.

## Install

The install steps, the commands that confirm the installation, and the troubleshooting differ by operating system. Read the file for the machine you are running on and follow it to the end:

- macOS: [install-macos.md](install-macos.md)
- Windows: [install-windows.md](install-windows.md)
- Other platforms: there is no installer. Have the user check https://lite.ego.app/ for a build; if none exists, ego-browser is not available on this machine.

## Onboarding

Onboarding is a step the user completes in the GUI, on every platform:

- Choose to import data from Chrome or another browser as needed.
- Onboarding registers the `ego-browser` command on the PATH.

After the app opens, wait for the user to confirm they've finished onboarding before continuing. The per-platform file explains how to confirm the command is available afterwards.

## After that, return to the original task

Return to the [entry Skill](../SKILL.md). Check the current session for the ego-browser server’s `js_repl` tool. Resume existing tasks through the original interface.
