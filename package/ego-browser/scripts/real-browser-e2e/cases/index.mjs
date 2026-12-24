import { environmentCase } from "./environment.mjs";
import { helperSurfaceCase } from "./helper-surface.mjs";
import { crossSpaceV2Case, taskSpaceCase } from "./task-space.mjs";
import { profileSelectionCase } from "./profile-selection.mjs";
import { navigationCase } from "./navigation.mjs";
import { observationCase } from "./observation.mjs";
import { pointerCase } from "./pointer.mjs";
import { keyboardCase } from "./keyboard.mjs";
import { keyboardRegressionCase } from "./keyboard-regression.mjs";
import { pageKeyboardInterfaceCase } from "./page-keyboard.mjs";
import { pageClickHitTargetCase } from "./page-click-hit-target.mjs";
import { pageActionMotionCase } from "./page-action-motion.mjs";
import { pageDragAndDrawCase } from "./page-drag-and-draw.mjs";
import { pageJavaScriptDialogHandlingCase } from "./page-dialogs.mjs";
import { pageMediaPlaybackCase } from "./page-media-playback.mjs";
import { pageScrolledScreenshotCase } from "./page-screenshot.mjs";
import {
  pageDefaultScreenshotPathFirstRunCase,
  pageDefaultScreenshotPathSecondRunCase,
} from "./page-default-screenshot-path.mjs";
import {
  pageSnapshotDiffChangeCase,
  pageSnapshotDiffFullCase,
  pageSnapshotDiffPrepareCase,
  pageSnapshotDiffUnchangedCase,
} from "./page-snapshot-diff.mjs";
import { pageSnapshotLocatorCase } from "./page-snapshot-locators.mjs";
import { pageSnapshotViewportOverflowCase } from "./page-snapshot-viewport-overflow.mjs";
import { pageWheelTrapCase } from "./page-wheel-trap.mjs";
import {
  pageSnapshotFrameRootCollisionCase,
  pageSnapshotIframeViewportCase,
  pageSnapshotLazyIframeCase,
  pageSnapshotNestedIframeCase,
  pageSnapshotReplacedIframeCase,
  pageSnapshotSiblingIframeCase,
  pageSnapshotSubtreeCase,
} from "./page-snapshot-subtree.mjs";
import { pageShadowDomCase } from "./page-shadow-dom.mjs";
import {
  pageRefIdentityCase,
  pageRefPrepareRoundCase,
  pageRefResumeRoundCase,
} from "./page-ref-identity.mjs";
import {
  pageRefDialogWorkflowCase,
  pageRefFailedActionPrepareCase,
  pageRefFailedActionResumeCase,
  pageRefUploadPrepareCase,
  pageRefUploadResumeCase,
} from "./page-ref-workflows.mjs";
import { pageTextLocatorCase } from "./page-text-locators.mjs";
import { pageSelectorCompatibilityCase } from "./page-selector-compatibility.mjs";
import { pagePopupWaiterCase } from "./page-popup-waiter.mjs";
import {
  pageActionIdleFailFastCase,
  pageActionPopupReceiptCase,
} from "./page-action-latency.mjs";
import {
  concurrentTaskSpaceDownloadCase,
  concurrentPageSlowDownloadCase,
  pageDownloadCase,
  pageDownloadPrepareRoundCase,
  pagePdfViewerDownloadCase,
  pageDownloadResumeRoundCase,
} from "./page-download.mjs";
import { pageOopifActionCase, pageOopifRestoreCase } from "./page-oopif.mjs";
import { pageLoadStatesCase } from "./page-load-states.mjs";
import { pageAutomationHooksCase } from "./page-automation-hooks.mjs";
import {
  pageAudioWorkletCase,
  pageDedicatedWorkerCase,
  pageServiceWorkerCase,
  pageSharedWorkerCase,
} from "./page-workers.mjs";
import { pageApiAlignmentCase } from "./page-api-alignment.mjs";
import { pageActionabilityCase } from "./page-actionability.mjs";
import { pageFillCodeEditorCase } from "./page-fill-code-editor.mjs";
import { pageFillDirectInputsCase } from "./page-fill-direct-inputs.mjs";
import { pageEvaluateTimeoutCase } from "./page-evaluate-timeout.mjs";
import {
  pagePendingNavigationCase,
  pagePendingNavigationEvaluateScreenshotCase,
  pagePendingNavigationFreshProcessCase,
  pageRenderBlockedScreenshotCase,
} from "./page-pending-navigation.mjs";
import {
  pageDelayedPopupResumeCase,
  pageDelayedPopupScheduleCase,
} from "./page-delayed-popup.mjs";
import { runtimeCase } from "./runtime.mjs";
import { pageParallelLoadCase } from "./page-parallel.mjs";
import { runtimeRegressionCase } from "./runtime-regression.mjs";
import { eventIsolationCase } from "./event-isolation.mjs";
import {
  pageAdoptionCompatibilityCase,
  pageClaimContinuationCase,
  pageUserTabsProtectedCase,
  roundStatusFinishCase,
  roundStatusInactiveCase,
  roundStatusClaimCase,
  roundStatusCleanupCase,
  pageActionsAndPopupCase,
  pageBasicOperationsCase,
  pageComplexEvaluateCase,
  pageFetchCase,
  pageBudgetCase,
  pageLabelCloseCase,
  pageLabelCreateCase,
  pageLabelHardStopCase,
  pageLabelHardStopRestoreCase,
  pageLabelRestoreCase,
} from "./page-labels.mjs";
import {
  portableKeyboardWorkflowCase,
  pureCdpWorkflowCase,
  snapshotWorkflowCase,
  v1V2ActionParityCase,
  visualWorkflowCase,
} from "./workflow-chains.mjs";
import {
  sitePluginBackgroundFinishCase,
  sitePluginBackgroundStartCase,
  sitePluginHintCase,
  sitePluginHintOnceCase,
  sitePluginRunCase,
  sitePluginTimeoutCase,
} from "./site-plugins.mjs";

/**
 * Site plugins are off unless the browser's kEgoSitePlugins feature is on;
 * their cases skip, with this reason, on a browser where it is off.
 */
const sitePluginsFeature = {
  name: "sitePlugins",
  skipReason:
    'site plugins are off in this browser; turn on chrome://flags "ego site plugins" (or start it with --enable-features=EgoSitePlugins) and restart it',
};

export const e2eCases = [
  { name: "environment initialization", body: environmentCase },
  { name: "helper surface", body: helperSurfaceCase },
  { name: "task spaces and control", body: taskSpaceCase },
  { name: "TaskSpace profile selection", body: profileSelectionCase },
  { name: "v2 cross-space routing", body: crossSpaceV2Case },
  { name: "navigation helpers", body: navigationCase },
  { name: "observation helpers", body: observationCase },
  { name: "pointer and scroll helpers", body: pointerCase },
  { name: "keyboard and file helpers", body: keyboardCase },
  { name: "keyboard regression", body: keyboardRegressionCase },
  { name: "wait, fetch, cdp, js, help", body: runtimeCase },
  { name: "runtime regression", body: runtimeRegressionCase },
  { name: "target-scoped event isolation", body: eventIsolationCase },
  { name: "page labels: create", body: pageLabelCreateCase },
  { name: "page labels: restore and reuse", body: pageLabelRestoreCase },
  { name: "page labels: close and do not reuse", body: pageLabelCloseCase },
  {
    name: "page labels: persist before hard stop",
    body: pageLabelHardStopCase,
    expectedTermination: true,
    markerName: "hard-stop-page.json",
  },
  {
    name: "page labels: restore after hard stop",
    body: pageLabelHardStopRestoreCase,
  },
  { name: "page inventory and budget", body: pageBudgetCase },
  {
    name: "page adopt and release compatibility",
    body: pageAdoptionCompatibilityCase,
  },
  {
    name: "page labels continue after a claim",
    body: pageClaimContinuationCase,
  },
  { name: "finish leaves user Pages open", body: pageUserTabsProtectedCase },
  {
    name: "Pages of one space load in parallel",
    body: pageParallelLoadCase,
    timeoutMs: 60_000,
  },
  {
    name: "round status: finish keeps a Page",
    body: roundStatusFinishCase,
    expectedOutput:
      ' round status" finished: p2 "ego-lite secondary" | kept p2 for the user; when the user is done with it, claim the space and call finish({ keep: [] })]',
  },
  {
    name: "round status: a caught inactive lookup still stops",
    body: roundStatusInactiveCase,
    expectedTermination: true,
    markerName: "inactive-space.txt",
    expectedOutput:
      "A question about progress or results is not permission to resume",
  },
  {
    name: "round status: claim continues",
    body: roundStatusClaimCase,
    expectedOutput:
      ' round status" ready: p2 "ego-lite secondary", p3 "ego-lite nav target"]',
  },
  {
    name: "round status: v1 cleanup is not reported",
    body: roundStatusCleanupCase,
    forbiddenOutput: ' round status" ',
  },
  { name: "page basic operations", body: pageBasicOperationsCase },
  { name: "page complex evaluate", body: pageComplexEvaluateCase },
  { name: "page fetch", body: pageFetchCase },
  { name: "page actions and popup adoption", body: pageActionsAndPopupCase },
  { name: "Page action popup receipts", body: pageActionPopupReceiptCase },
  { name: "Page action idle fail-fast", body: pageActionIdleFailFastCase },
  { name: "Page click hit target", body: pageClickHitTargetCase },
  { name: "Page action motion tolerance", body: pageActionMotionCase },
  { name: "Page drag and canvas drawing", body: pageDragAndDrawCase },
  {
    name: "Page JavaScript dialog handling",
    body: pageJavaScriptDialogHandlingCase,
  },
  { name: "Page media playback", body: pageMediaPlaybackCase },
  { name: "Page scrolled screenshot", body: pageScrolledScreenshotCase },
  {
    name: "Page default screenshot path: first run",
    body: pageDefaultScreenshotPathFirstRunCase,
  },
  {
    name: "Page default screenshot path: second run",
    body: pageDefaultScreenshotPathSecondRunCase,
  },
  { name: "Page snapshot locator quality", body: pageSnapshotLocatorCase },
  {
    name: "Page snapshot diff: prepare",
    body: pageSnapshotDiffPrepareCase,
    expectedOutput: [
      '[p1 "Download entry"]',
      "Order pending",
      "Archive record 24",
    ],
  },
  {
    name: "Page snapshot diff: change",
    body: pageSnapshotDiffChangeCase,
    expectedOutput: ['[p1 "Download entry" diff]', "~ ", "Order shipped"],
    forbiddenOutput: "Archive record 24",
  },
  {
    name: "Page snapshot diff: unchanged",
    body: pageSnapshotDiffUnchangedCase,
    expectedOutput: '[p1 "Download entry" unchanged]',
    forbiddenOutput: "Archive record 24",
  },
  {
    name: "Page snapshot diff: full",
    body: pageSnapshotDiffFullCase,
    expectedOutput: [
      '[p1 "Download entry"]',
      "Order shipped",
      "Archive record 24",
    ],
  },
  {
    name: "Page snapshot iframe viewport",
    body: pageSnapshotIframeViewportCase,
  },
  { name: "Page snapshot subtree", body: pageSnapshotSubtreeCase },
  {
    name: "Page snapshot subtree rooted inside a cross-origin iframe",
    body: pageSnapshotFrameRootCollisionCase,
  },
  { name: "Page auto-scroll past a wheel trap", body: pageWheelTrapCase },
  {
    name: "Page snapshot viewport overflow hint",
    body: pageSnapshotViewportOverflowCase,
  },
  {
    name: "Page ref identity across partial snapshots",
    body: pageRefIdentityCase,
  },
  { name: "Page refs across rounds: prepare", body: pageRefPrepareRoundCase },
  { name: "Page refs across rounds: resume", body: pageRefResumeRoundCase },
  { name: "Page refs in dialog workflows", body: pageRefDialogWorkflowCase },
  {
    name: "Page refs after failed actions: prepare",
    body: pageRefFailedActionPrepareCase,
  },
  {
    name: "Page refs after failed actions: resume",
    body: pageRefFailedActionResumeCase,
  },
  { name: "Page refs after upload: prepare", body: pageRefUploadPrepareCase },
  { name: "Page refs after upload: resume", body: pageRefUploadResumeCase },
  { name: "Page snapshot lazy iframe", body: pageSnapshotLazyIframeCase },
  {
    name: "Page snapshot sibling iframes",
    body: pageSnapshotSiblingIframeCase,
  },
  { name: "Page snapshot nested iframes", body: pageSnapshotNestedIframeCase },
  {
    name: "Page snapshot replaced iframe",
    body: pageSnapshotReplacedIframeCase,
  },
  { name: "Page open Shadow DOM locators", body: pageShadowDomCase },
  { name: "Page text locators", body: pageTextLocatorCase },
  {
    name: "Page Playwright selector compatibility",
    body: pageSelectorCompatibilityCase,
  },
  { name: "Page popup waiter and URL diagnostic", body: pagePopupWaiterCase },
  { name: "Page download lifecycle", body: pageDownloadCase },
  {
    name: "Concurrent TaskSpace downloads",
    body: concurrentTaskSpaceDownloadCase,
  },
  {
    name: "Concurrent Page downloads: slow response",
    body: concurrentPageSlowDownloadCase,
  },
  {
    name: "Page Chromium PDF viewer download",
    body: pagePdfViewerDownloadCase,
  },
  {
    name: "Page download across rounds: prepare",
    body: pageDownloadPrepareRoundCase,
  },
  {
    name: "Page download across rounds: resume",
    body: pageDownloadResumeRoundCase,
  },
  { name: "Page OOPIF actions", body: pageOopifActionCase },
  { name: "Page OOPIF restore and close", body: pageOopifRestoreCase },
  { name: "Page load states", body: pageLoadStatesCase },
  { name: "Page automation hooks", body: pageAutomationHooksCase },
  { name: "Page dedicated Worker startup", body: pageDedicatedWorkerCase },
  { name: "Page AudioWorklet startup", body: pageAudioWorkletCase },
  { name: "Page SharedWorker startup", body: pageSharedWorkerCase },
  { name: "Page Service Worker startup", body: pageServiceWorkerCase },
  { name: "Page API alignment", body: pageApiAlignmentCase },
  { name: "Page actionability", body: pageActionabilityCase },
  { name: "Page fill into a code editor", body: pageFillCodeEditorCase },
  {
    name: "Page fill into date, range and color inputs",
    body: pageFillDirectInputsCase,
  },
  {
    name: "Page evaluate timeout recovery",
    body: pageEvaluateTimeoutCase,
    timeoutMs: 60_000,
  },
  {
    name: "Page pending navigation: same process",
    body: pagePendingNavigationCase,
    timeoutMs: 60_000,
  },
  {
    name: "Page pending navigation: fresh process",
    body: pagePendingNavigationFreshProcessCase,
    timeoutMs: 60_000,
  },
  {
    name: "Page pending navigation: evaluate and screenshot",
    body: pagePendingNavigationEvaluateScreenshotCase,
    timeoutMs: 60_000,
  },
  {
    name: "Page render-blocked screenshot keeps loading",
    body: pageRenderBlockedScreenshotCase,
    timeoutMs: 60_000,
  },
  {
    name: "Page delayed popup: schedule",
    body: pageDelayedPopupScheduleCase,
  },
  {
    name: "Page delayed popup: resume",
    body: pageDelayedPopupResumeCase,
    forbiddenOutput: "[ego-browser:pages]",
  },
  { name: "v1 and v2 action parity", body: v1V2ActionParityCase },
  { name: "portable keyboard workflow", body: portableKeyboardWorkflowCase },
  { name: "Page keyboard interface", body: pageKeyboardInterfaceCase },
  { name: "pure CDP workflow", body: pureCdpWorkflowCase },
  { name: "snapshot workflow", body: snapshotWorkflowCase },
  { name: "visual workflow", body: visualWorkflowCase },
  // Last: they leave the plugin settings in the shared SDK process until the
  // runner's final reset, and run in this order across rounds.
  {
    requiresFeature: sitePluginsFeature,
    name: "site plugins: hint on a plugin site",
    body: sitePluginHintCase,
    expectedOutput: [
      "[ego-browser:plugins] Page ",
      " is on 127.0.0.1. Site plugin ",
      "e2e-local",
    ],
    forbiddenOutput: "e2e-official",
  },
  {
    requiresFeature: sitePluginsFeature,
    name: "site plugins: hint once per space",
    body: sitePluginHintOnceCase,
    forbiddenOutput: "[ego-browser:plugins]",
  },
  {
    requiresFeature: sitePluginsFeature,
    name: "site plugins: background download starts",
    body: sitePluginBackgroundStartCase,
  },
  {
    requiresFeature: sitePluginsFeature,
    name: "site plugins: background download finishes",
    body: sitePluginBackgroundFinishCase,
  },
  {
    requiresFeature: sitePluginsFeature,
    name: "site plugins: run and errors",
    body: sitePluginRunCase,
  },
  {
    requiresFeature: sitePluginsFeature,
    name: "site plugins: timeout cancels the plugin",
    body: sitePluginTimeoutCase,
  },
];
