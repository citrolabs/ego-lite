# Native WebMCP tool requirement

## WebMCP tool names in `ego.listTabs()`

Please add the tools a page registered through WebMCP to each tab that
`ego.listTabs()` returns:

```js
{
  index: 0,
  targetId: "...",
  url: "https://www.allbirds.com/",
  title: "Allbirds",
  active: true,
  webMcp: {
    count: 12,
    names: ["ask_business", "browse_store", "cancel_cart" /* ... */],
  },
}
```

| Field          | Meaning                                                                            |
| -------------- | ---------------------------------------------------------------------------------- |
| `webMcp`       | Omitted when the page has no tools                                                 |
| `webMcp.count` | Number of tools the main frame registered                                          |
| `webMcp.names` | Their names, at most 20, in the order of `document.modelContext.getTools()`, as is |

### Why

Every round ends with a status line built from one `ego.listTabs()` read. The
SDK lists each Page's tools there, so an Agent learns that a site offers
`search_catalog` from the page it opened anyway:

```text
[1 "shop" ready: p1 "Allbirds" (WebMCP: search_catalog, get_product, +10)]
```

`listTabs()` returns `index`, `targetId`, `url`, `title` and `active` today
(`CliTask::ListTabs` in `browser/cli/cli_task.cc`). To get the names itself,
the SDK would attach a CDP session to every tab at the end of every round,
send `WebMCP.enable` and wait for `WebMCP.toolsAdded`: a round trip per tab on
every call, with a timeout whenever a page is busy or shows a dialog. The
browser process already has the list.

### Behaviour

1. **Current.** After a navigation, a reload, or a tool being registered or
   removed, the next `listTabs()` reports the new state. No tool of the
   previous document remains.
2. **Never waits for the page.** `listTabs()` reads browser-process state
   today and must still answer at once while a page is busy or shows a
   JavaScript dialog.
3. **Background tabs included**, without bringing them to the front and
   without the SDK attaching CDP first.
4. **Not gated by `kEgoSitePlugins`.** That switch covers toolsets only.
5. **Main frame only**, as in Playwright's `page.webmcp`.

### Where the data is

In Chromium 160 the browser process keeps the tools of each document in
`ScriptToolDocumentUserData`
(`content/browser/renderer_host/script_tools/script_tool_document_user_data.{h,cc}`,
`script_tools()`). The renderer reports every registration and removal over
mojo (`RegisterScriptTool` / `UnregisterScriptTool` in
`third_party/blink/public/mojom/content_extraction/script_tools.mojom`), and
the data is attached to the document, so it goes away with it on navigation.
The class is internal to `content`; `ListTabs` needs a small accessor for the
main frame's tool names. `chrome/browser/actor/tools/script_tool_host.cc` and
`chrome/browser/ui/webui/ai_overlay_dialog/page_context_monitor.cc` are
existing consumers.

### Acceptance

1. On `https://www.allbirds.com/`, the tab's `webMcp.count` equals
   `(await document.modelContext.getTools()).length` in the page, and `names`
   contains `search_catalog`.
2. On `https://example.com/` the tab has no `webMcp` field.
3. After navigating from the first page to the second, the field is gone.
4. A tool registered with `document.modelContext.registerTool()` appears in
   the next `listTabs()`, and disappears after it is unregistered.
5. `listTabs()` answers at once while the page's main thread is busy.
6. Browser tests cover 2 to 5 with a local page.

### What it removes

Nothing has to be removed: the SDK does not work around the missing field.
Until the browser reports it, the status line names only toolset tools, and
`page.webmcp.tools()` and `callTool()` work through the CDP `WebMCP` domain,
which must stay reachable through `ego.sendCDPMessage()`.
