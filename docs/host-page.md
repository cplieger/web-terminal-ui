# Setting up the host page

This page covers what your page serves and how it calls `createTerminal`, for a developer wiring web-terminal-ui into a full page or into an existing application layout.

## How the terminal is built

`createTerminal(target, { features })` builds the whole terminal UI inside one container element you provide. A small core is always present and owns the terminal itself. Feature modules you pick add everything around it, such as tabs, the key bar and the context menu.

The core shows terminal output in a display-only element, so native text selection survives redraws. A hidden `<textarea>` owns the keyboard and the IME. [Keyboard, mouse and touch input](input.md) explains what that split means for a host page.

## The engine version

`@cplieger/web-terminal-engine` is a peer dependency, so your page pins the engine version itself. The page needs engine 6.6.0-dev.145 or later, whose client API this UI calls. The server needs engine 6.4.0 or later: unread cues need the server's seen route and the two status-stream fields that number each status, which no wire floor checks. A server older than 6.6.0-dev.1 drops a program's copy that is too large without telling the page, so the user sees no "Copy too large" notice. Whether an engine and this UI can talk is decided by the engine's [wire contract](https://github.com/cplieger/web-terminal-engine#wire-protocol), not by matching package versions. When the two cannot talk, the connection banner stays up and asks the user to update the server or reload the page.

`@cplieger/ui` is a peer dependency too, at 1.3.0-dev.110 or later in 1.3. The [settings menu](settings-menu.md) needs 1.3.0-dev.154. The engine's renderer imports `@cplieger/ui/link` and the split-view divider imports `@cplieger/ui/splitter`, so the import map below resolves both.

## Choose the CSS bundle

The CSS ships as separate files plus manifests that list them. Concatenate the files a manifest names, in the order it names them, because that order is the cascade.

### A full-page terminal

When the terminal is the whole page, concatenate `css/MANIFEST` into the `style.css` your page links. It holds `css/page.css` and the complete component set. A full-page terminal with tabs also owns the page address fragment, so keep your own page state out of `location.hash`.

`css/page.css` is the page kit. It resets `html` and `body`, styles the loading overlay and places the toasts of `@cplieger/ui` at the top of the window, clear of the newest lines. `css/fonts.css` declares the `@font-face` rules for two font families and expects their files, which this package has under `fonts/`, at `/vendor/fonts/`:

- The four `MonaspaceNeonNF-*.woff2` faces back both the terminal display and the chrome text. A full-page host must serve them.
- `WebTerminalGlyphs.woff2` is a tiling overlay that draws the box-drawing, block, braille and powerline cells. Serve each font with its `LICENSE-*` file beside it, and this one with its `NOTICE-*` file too.

A host that does not serve the overlay file still works. That face fails to load, and the terminal draws those cells from Monaspace and the system font instead.

### With a bundler

Import `@cplieger/web-terminal-ui/css/page` in place of the joined file. It names the same stylesheets in the same order, that of `@cplieger/ui` before them, and the font files of this package. `/css/single`, `/css/touch` and `/css/tabbed` stand for the other three manifests. For a page that shows nothing but terminals, [one call](whole-page.md) brings the page and its stylesheet.

### A terminal inside your own layout

When the terminal is a panel or a pane in your application, concatenate the manifest that matches your preset: `css/MANIFEST.single`, `css/MANIFEST.touch` or `css/MANIFEST.tabbed`. These hold only component styles scoped to the terminal root. They carry no page reset, no fonts and no document-level rules.

Chrome text then falls back to your platform's monospace font. Declare the `@font-face` rules yourself if you want the panel to match the full-page look. Pass `layout: "container"` so the terminal fills your container element and positions its chrome against it instead of the viewport.

Your container can be any height. The terminal leaves the part of its height that is not whole rows as padding under the last row, so while it follows the output, no part of a row is cut off at its top edge.

## Load the modules

The package ships TypeScript source. Your build compiles it with the rest of your TypeScript, and an import map resolves the bare specifiers to the JavaScript your build emits:

```html
<div id="terminal"></div>
<div
  id="loading"
  class="wt-loading"
  role="status"
  aria-label="Loading"
>
  <div
    class="wt-loading-bar"
    aria-hidden="true"
  ></div>
</div>
<script type="importmap">
  {
    "imports": {
      "@cplieger/ui/link": "/vendor/cplieger-ui/content/link/link.js",
      "@cplieger/ui/splitter": "/vendor/cplieger-ui/layout/splitter/splitter.js",
      "@cplieger/web-terminal-engine": "/vendor/cplieger-web-terminal-engine/index.js",
      "@cplieger/web-terminal-ui": "/vendor/cplieger-web-terminal-ui/index.js",
      "@cplieger/web-terminal-ui/presets": "/vendor/cplieger-web-terminal-ui/presets.js"
    }
  }
</script>
<script type="module">
  import { createTerminal } from "@cplieger/web-terminal-ui";
  import { presetTabbed } from "@cplieger/web-terminal-ui/presets";
  createTerminal("#terminal", {
    features: presetTabbed,
    loading: document.getElementById("loading"),
  });
  // For a server that exposes the WebSocket elsewhere, or a custom font:
  // createTerminal("#terminal", { features: presetTabbed, wsPath: "/api/term/ws", fontReady: '14px "MyMono"' });
</script>
```

The `@cplieger/ui` modules keep the package's source layout under their vendor directory, because they import each other by relative path.

`scaffold/index.html` is a complete reference page to copy and adapt.

## Call createTerminal

`target` is a CSS selector or an element. From a page, pass a selector such as `"#terminal"`. Pass an element only when you created it yourself. `features` is a function, such as `presetTabbed` or `() => presetTabbed({ attentionIcons: true })`, never the result of calling one. Both are resolved inside the library's startup-failure handling, so a missing element or a preset that throws reaches that handling instead of leaving your page on a spinner. [Startup failures and ended sessions](failure-handling.md) describes that panel.

The library builds the terminal's own elements and finds them by class, so your page reproduces no element ids. Every style and CSS custom property is scoped to the `wt-root` class it adds to your element, and `destroy()` removes that class again.

Call `createTerminal` at most once per document while the previous terminal is alive. The document title, the loading overlay, the status stream and the notification permission belong to the document, so one terminal owns them. A full-page terminal with tabs puts the active tab's title in front of your page's `<title>`, so keep that title to the app's name. A second call reports a `kernel-init` failure and throws without touching the page. Call `destroy()` on the first terminal before you build another, or use the `split` option for a second pane.

## Pick a preset or features

Four presets are provided. Each is a plain function that returns an array of features, so you can spread it and edit the result.

- `presetSingle()` is the single-pane desktop UI, with the context menu, clipboard, scroll-to-bottom, predictive echo and the connection banner.
- `presetTouch()` is `presetSingle()` plus the on-screen key bar.
- `presetTabbed()` is `presetTouch()` plus tabs, the activity monitor and animations. It needs a server that serves the engine's session API: `/api/sessions`, `/ws?session=` and the status stream `/api/sessions/events`, or one with the terminals in [an API of its own](server-api.md).
- `presetAgentTabbed()` has the same features as `presetTabbed()`, tuned for an agent shell, a host whose every tab runs a program that reports its activity. Each tab's activity dot shows from the moment the tab opens instead of waiting for the program's first status or progress report.

[Tabs, activity dots and notifications](tabs.md) describes what the two tabbed presets show.

Import the barrel `@cplieger/web-terminal-ui/presets` for convenience, or one preset's own module for the smallest import graph: `…/presets/single`, `…/presets/touch`, `…/presets/tabbed` or `…/presets/agent-tabbed`. The barrel imports every feature. The touch module, for example, never imports the tabs module.

For a composition of your own, import single features from `…/features/<name>`. The names are `clipboard`, `context-menu`, `scroll-to-bottom`, `predictive-echo`, `connection-banner`, `mobile-toolbar`, `tabs`, `activity-monitor` and `animations`.

## The loading overlay

Keep the loading overlay in your served HTML so it paints before the module loads. Give it the `wt-loading` class, a `wt-loading-bar` child and `role="status"`. `LOADING_OVERLAY_CLASSES` publishes those class names, because the markup usually lives in a static HTML file no compiler reads. Recolor the overlay by setting the `--wt-loading-*` custom properties on your own element.

Pass the element as the `loading` option. The terminal fades it out and removes it once the first frame renders. On a slow start it writes a status line into the overlay after 5 seconds, then rotates four messages every 20 seconds from the 60-second mark. The `loadingMessages` option rewords those messages. A screen reader hears only the changes that mean something, not every rotation.

A server that is not ready answers 503 with a `Retry-After` header. While the terminal waits, the overlay says so in the terminal's own words. It reads "Restoring sessions, waiting…" for the engine's `session_restoring` code, and "Server is not ready yet, waiting…" for its `session_not_ready` and for a 503 without an engine code, such as a host's own. A `429` with the engine's `session_rate_limited` is waited out the same way, with "Too many were opened at once, waiting…". A screen reader hears it from the overlay, so the terminal raises no toast and no `announce` for a message the overlay has just said. With the overlay gone, or for a wait that repeats the same message after a minute, it goes through the toast, or through `announce` when the page passes no `toast`. The terminal never shows the text of a refusal, so neither the engine's `message` and `remediation` nor a host's own wording reaches the page.

The tabbed presets treat such an answer on the session list, on `GET /api/sessions/layout` or on session creation the same way. They wait on `Retry-After`, then ask both again, for up to 20 minutes before booting on the last list they got. A server that is shutting down (`session_shutting_down`) is not waited out. A list that fails without an answer, or with a server error, is asked for again for up to eight seconds. After that, and at once for any other refusal, the terminal says "Could not open a terminal" and creates no session, because it cannot know which ones there are. The next list or status event that arrives brings them.

`GET /api/sessions/layout` is where a host says that its set of sessions is complete. The terminal asks it before it lists the sessions, and does not read the body of an answer that succeeds. So a host that restores sessions answers it with 503 until the restore is done. Answer 503 only while the server is not ready, or every page load waits on the overlay that long. Any other answer, a 404 included, lets the terminal go on.

## Failure toasts

The terminal raises these through the `toast` option and raises none without it. Each carries the `severity` named below. See [Toasts and announcements](configuration.md#toasts-and-announcements).

A failed create toasts "Could not open a terminal", or "Max tab count reached" when the server keeps no more ([How many tabs a server takes](tabs.md#how-many-tabs-a-server-takes)). A failed close toasts "Could not close the terminal on the server", or "Could not close a terminal on the server" when several tabs close. A failed rename toasts "Could not save the terminal name". A failed tab move toasts "Could not save the tab order", and the terminal reads the server's order again. It says nothing when the move was only late, because a terminal was opened or closed elsewhere. A close of a terminal that another page has closed already toasts nothing. These four are `danger`, as is "Could not start the terminal" ([When a session ends](failure-handling.md#when-a-session-ends)). "Max tab count reached" has no severity. Each toast adds the terminal's wording when the refusal carries a code it words. It adds "Server is shutting down" for `session_shutting_down`. It adds "Restoring sessions" for `session_restoring`, "Server is not ready yet" for `session_not_ready` and "Too many were opened at once" for `session_rate_limited`, which a create shows once its wait ran out.

A host answers the engine's `cross_origin_refused` when it does not accept changes from the address the page was opened at. The toast then adds "Server does not accept changes from this page's address". A refused read mark toasts "Could not mark the terminal read", once per page and only for a code the terminal words. It is `warning`, since the tab stays as shown, and so is the "…, waiting…" toast raised while the terminal waits for the server.

## What ships

| Path | Purpose |
| --- | --- |
| `src/**/*.ts` | The UI modules: the core (`kernel/`), the features (`features/`), the per-preset entries (`presets/`), IME, predictive echo and viewport handling |
| `css/*.css` and manifests | Component styles scoped to the terminal root. `MANIFEST` is the full-page bundle, and `MANIFEST.single`, `MANIFEST.touch` and `MANIFEST.tabbed` are the embedder bundles |
| `css/page.css` | The page kit for full-page hosts only: the `html` and `body` reset and the loading overlay |
| `css/fonts.css` | The `@font-face` rules for `Monaspace Neon NF` and `Web Terminal Glyphs`, for full-page hosts |
| `css/bundles/*.css` | The entry of each manifest for a bundler, on npm only |
| `fonts/` | The font files and their licenses, on npm only |
| `scaffold/index.html` | A reference full-page host: the `<head>`, one empty root element and the import map |
