# Native popup download requirement

A download that starts in a tab other than the one the Agent is waiting on never
reaches the SDK. The common case is a `target="_blank"` link whose new tab
turns into a download (GitHub #689, and "View PDF" on ScienceDirect).

## What happens today

Measured on ego lite 0.6.6.11 (macOS) and 0.6.5.39 (Windows) with a loopback
fixture. The link is `<a target="_blank">`; the Agent clicks it on the source
Page.

| New tab's navigation                            | Waiter on                             | Result                                                                                              |
| ----------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Redirects straight to an attachment             | source Page                           | times out; the tab closes; the file is written to the shared directory under its guid with no owner |
| Redirects straight to an attachment             | new Page, armed after the click       | times out; the event fired before the SDK could attach and the tab is gone                          |
| HTML page that navigates to an attachment later | source Page                           | times out; the tab stays open                                                                       |
| HTML page that navigates to an attachment later | new Page, armed before the navigation | works                                                                                               |

Chromium sends `Page.downloadWillBegin` and `Page.downloadProgress` only to the
sessions of the frame that started the download, here the new tab. The SDK
subscribes on the Page that called `waitForEvent("download")`
(`package/ego-browser/src/driver/downloads.ts`). In the first two rows no
SDK-side subscription can win: the new tab exists for a few milliseconds.

The browser-level events would solve this, but the bridge cannot enable them:

- `Browser.setDownloadBehavior { eventsEnabled: true }` on a Page session
  returns `{}` and changes the directory (the setting is per profile, see
  `components/download/ego_devtools_download_state.cc`), yet no
  `Browser.downloadWillBegin` arrives on that session for a download in
  another tab.
- The same command with no `sessionId` fails with
  `'Browser.setDownloadBehavior' wasn't found`. `NodeCdpBridge` attaches to
  `DevToolsAgentHost::CreateForDiscovery()` (`browser/node/node_cdp_bridge.cc`),
  which has no `Browser` domain.

## What the SDK would have to do instead

Attach to every new tab of the space as it opens and race the download, which
loses in the first two rows above; or scan the shared download directory for a
new guid-named file after a timeout. The scan has no URL or filename, cannot
tell this Agent's file from another process's, and runs on every timed-out
wait. Orphaned files stay until the 24-hour sweep.

## Proposed interface

Either of these is enough; the first needs no new protocol.

1. Let the bridge's root session accept `Browser.setDownloadBehavior` with
   `eventsEnabled`, and deliver `Browser.downloadWillBegin`
   (`frameId`, `guid`, `url`, `suggestedFilename`) and
   `Browser.downloadProgress` for every download in the profile. The SDK
   matches `frameId` to the popup it already knows from the click receipt
   (a new tab's main `frameId` equals its `targetId`).
2. Or forward `Page.downloadWillBegin` / `Page.downloadProgress` to the opener
   tab's sessions as well when the downloading tab has an opener, with the
   downloading tab's `frameId` unchanged.

With (1) the events must only cover tabs in task spaces the calling process
may control, in the same way the bridge gates commands.

Separately, `downloadProgress.state` is `canceled` for every interruption. A
connection dropped mid-transfer makes Chromium resume with the same URL; a
one-time signed URL then answers 403 and the SDK can only report
`download failed: canceled`. Reporting the interrupt reason (for example a
`reason` string from `download::DownloadInterruptReason`) would let the SDK
tell the Agent to start the download again from the page.

## SDK code this removes or avoids

No per-popup attach race and no directory scan. `preparePageDownload` keeps
one subscription and gains attribution by `frameId`; the Page-level
subscription and the guid-file polling fallback can be dropped once the
browser-level events are reliable.

## Acceptance

From a source Page with `waitForEvent("download")` armed before the click:

- `target="_blank"` link redirecting to an attachment: the waiter resolves with
  the URL and filename, `saveAs()` writes the full file, no orphan remains;
- `target="_blank"` link to an HTML page that navigates to the attachment
  after 800 ms: same;
- the same with `rel="noopener"`;
- two source Pages in two task spaces clicking at the same time: each waiter
  gets its own download;
- a same-tab attachment still resolves as today;
- a transfer cut by the server reports a failure that is distinguishable from
  a user cancel.
