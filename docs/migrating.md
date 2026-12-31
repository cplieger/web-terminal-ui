# Migrating

To find the steps between two pins, run `git diff <old tag>..<new tag> -- docs/migrating.md`; the lines it adds are the sections to apply.

Each section below names one change a consumer has to act on, newest first, and lists the edits in the order to make them. The sections cover every such change since the last stable release, v9.0.0. The engine's own changes, for code that calls `@cplieger/web-terminal-engine` directly and for the server's Go module, are in the engine's [migrating guide](https://github.com/cplieger/web-terminal-engine/blob/dev/docs/migrating.md).

## The answer to a new terminal is the whole terminal

This concerns a page with the option `server`. A new tab has its name, title and status with the answer to `terminalsCreate`, where it waited for the next list. So the browser's Back button leads from a new tab to the tab before.

1. Raise the server's Go module, `github.com/cplieger/web-terminal-engine/v6`, to the version whose `terminals.create` answers a terminal ([its migrating guide](https://github.com/cplieger/web-terminal-engine/blob/dev/docs/migrating.md)), and generate your client again.
2. A `terminalsCreate` that is not the engine's own row answers a terminal as in `terminalsAll`, where it answered the `id`.

## The page's fonts have a stylesheet of their own

The `@font-face` rules moved from `css/page.css` to `css/fonts.css`, which `css/MANIFEST` names after it. The package has the font files under `fonts/` now, with their licenses, and an entry for bundlers in place of each manifest: `@cplieger/web-terminal-ui/css/page`, `/css/single`, `/css/touch` and `/css/tabbed`. An app that shows nothing but terminals can [start the whole page](whole-page.md) with one call, and [a paste can carry pictures](input.md#pasting-pictures).

1. Raise `@cplieger/ui` to `~1.3.0-dev.154`, which the settings menu needed already.
2. A build that joins the files of `css/MANIFEST` changes nothing. A page that links `css/page.css` by itself adds `css/fonts.css` after it.
3. A build that downloads the fonts can copy `fonts/*.woff2`, `fonts/LICENSE-*` and `fonts/NOTICE-*` from this package instead.

## A full server takes the plus button away

While as many terminals are open as the server keeps, the tab bar has no plus button. A toast says "Max tab count reached" when this page opens the last tab, in place of "Could not open a terminal. Too many are open, so close one first".

1. Raise the server's Go module, `github.com/cplieger/web-terminal-engine/v6`, to `v6.6.0-dev.147`, whose lists say how many terminals the server keeps. The npm package of the engine stays as it is.
2. A page with `server` whose `terminalsAll` is not the engine's own row adds `limit` to its answer, `0` for no limit. Without it the button stays.

## The tab bar can open settings

A new feature, `settingsMenu`, lays the settings of your page over the terminal, with the text size as its first section ([The settings menu](settings-menu.md)). Nothing changes on a page that does not import it. The menu needs `@cplieger/ui` 1.3.0-dev.154 or later.

1. A test that builds a `ShellContext` by hand adds `textSize()` and `setTextSize(px)`.

## The text size can be chosen

`TerminalHandle` gains `setTextSize(px)` and `textSize()`, and the package exports `TEXT_SIZES` ([The terminal handle](configuration.md#the-terminal-handle)). The stylesheet reads the size from two tokens of its own, `--wt-text-size` and `--wt-row-height`. The engine peer is `^6.6.0-dev.145`, which keeps the line a reader is on while it is on its way back.

1. Raise `@cplieger/web-terminal-engine` to `^6.6.0-dev.145`.
2. A page that sets `font-size` or `line-height` on `.term` by itself deletes that rule and calls `setTextSize`.
3. A page that lists what it stores in the browser adds `wt-text-size`, in `localStorage`.
4. A test that builds a `TerminalHandle` by hand adds both methods.

## A terminal can take its tabs from your app's own API

`createTerminal` gains the option `server`, described in [Terminals in your app's own API](server-api.md). Without it nothing changes. The engine peer is `^6.6.0-dev.141`, whose connection takes a path for each session.

1. Raise `@cplieger/web-terminal-engine` to `^6.6.0-dev.141`.

## Each browser window keeps its own arrangement of tabs

Which tab each pane shows, the divider share and whether the split is open belonged to the server and were the same on every device. Now each window keeps its own, in the browser ([Where the arrangement is kept](split-view.md#where-the-arrangement-is-kept)). The tabs themselves and their order stay shared.

1. Tell your users: switching tabs on one device no longer switches them on another, and the first load after the update opens on the first tab or on the tabs its address names.
2. A page that lists what it stores in the browser adds `wt-arrangement:` and the session API's path, in `sessionStorage` and in `localStorage`.
3. The terminal sends no `PUT /api/sessions/layout` and raises no "Could not save the pane layout" any more. It still asks `GET /api/sessions/layout` before it lists the sessions, and takes a 503 there for "not ready yet".

## The terminal waits out two more answers of the server

The engine peer is `^6.6.0-dev.131`, whose server limits by itself how fast sessions are created and can say that it is not ready. The tabbed presets wait as long as `Retry-After` says after `429` with `session_rate_limited` and after `503` with `session_not_ready`, and say why in their own words.

1. Raise `@cplieger/web-terminal-engine` to `^6.6.0-dev.131`, and the server's Go module to the same version.
2. A page that shows its own words for these answers can drop them.

## A page asks its server before it tries a refused connection again

The engine peer is `^6.6.0-dev.129`, whose connection asks before it tries again. When the server refused a connection, the tabbed presets now read the list of sessions first, once for all panes. A server that keeps a cookie or a login for the WebSocket can renew it with that answer, and the browser can ask for the login.

1. Raise `@cplieger/web-terminal-engine` to `^6.6.0-dev.129`.
2. A feature of the page's own that has to talk to the server first passes a function to `ctx.shell.beforeRetry`. The terminal waits for it, at most 10 seconds.

## The terminal's handle has `setShown`

`TerminalHandle` gains `setShown(shown)`, and the engine peer is `^6.6.0-dev.126`.

1. In `package.json`, raise the engine in the same change as this package.
2. A page that puts the terminal in a panel it closes calls `setShown(false)` before the panel closes and `setShown(true)` once it is open again. A page that never hides the terminal does nothing.
3. An object of your own that is typed as `TerminalHandle`, such as a fake in a test, needs the new method.

## The split divider runs on `@cplieger/ui/splitter`

From v9.1.0-dev.23 the split-view divider is built on `@cplieger/ui/splitter`, which `@cplieger/ui` first ships in 1.3.0-dev.110. The terminal imports it statically, so every page that loads this package must resolve that specifier, whether or not it passes `split: true`. The [scaffold](../scaffold/index.html) and [Setting up the host page](host-page.md) carry the new entry.

1. In `package.json`, raise this package and the `@cplieger/ui` peer in the same change:

   ```json
   "@cplieger/web-terminal-ui": "^9.1.0-dev.23",
   "@cplieger/ui": "~1.3.0-dev.110"
   ```

   A JSR install adds no `@cplieger/ui` entry, because this package's `jsr.json` now maps it.

2. A page on an import map adds an entry for the splitter module, beside the link entry, pointing at the compiled module under the directory the page serves `@cplieger/ui` from:

   ```json
   "@cplieger/ui/splitter": "/vendor/cplieger-ui/layout/splitter/splitter.js"
   ```

   The scaffold's import map shows both `@cplieger/ui` entries with the rest of the map. The splitter imports `../../core/lifetime/lifetime.js` and `../../core/press/slop.js` by relative path, so the vendored tree keeps the package's source layout and holds `layout/splitter/splitter.js`, `core/lifetime/lifetime.js` and `core/press/slop.js`. A build that lists the `@cplieger/ui` entries it compiles adds `layout/splitter/splitter.ts`, and its output must include the two core modules. A bundler resolves the specifier from the dependency and needs no entry.

3. Read the divider's values in px. `aria-valuenow` is the left pane's width in whole px, `aria-valuemin` is 0, where the left pane closes, and `aria-valuemax` is the width that leaves the right pane its 360 px minimum. In v9.0.0 all three were whole percentages of the left pane's share. `aria-valuetext` carries that share in whole percent, so a screen reader still speaks a percent. The handle also gains `aria-controls`, naming the left pane root, whose `id` is `wt-pane-<n>`. A test or script that compares these attributes with a percent compares the px values instead, or reads the percent from `aria-valuetext`.

4. A test or script that reads the divider's state classes reads the splitter's attributes on the `.wt-split-handle` element instead. `.wt-handle-held` is gone: `data-cp-dragging` is present while a drag runs, from 8 px of travel to the release or cancel. `.wt-pane-closing` on a pane is gone: `data-cp-collapsing` names the pane a release would close, `primary` for the left pane and `secondary` for the right.

   ```js
   const handle = document.querySelector(".wt-split-handle");
   handle.hasAttribute("data-cp-dragging"); // was .wt-handle-held on the handle
   handle.getAttribute("data-cp-collapsing") === "primary"; // was .wt-pane-closing on the left pane
   ```

   A synthetic drag presses with the primary pointer and the main button, and moves 8 px or more before it checks `data-cp-dragging`.

5. Update any help text or docs of the page's own that describe the divider. Users see these changes:
   - Only the primary pointer drags the divider. A press by a pointer that is not the primary one, such as a second finger while another is already down, starts no drag.
   - A cancelled drag, such as the system taking the pointer, puts the divider back where the drag started and saves nothing. In v9.0.0 a cancel saved the layout like a release.
   - An arrow key, Home or End with Alt, Ctrl, Meta or Shift held is left to the page, and a key pressed during a drag leaves the divider with the pointer.
   - The bar darkens once a drag starts, after 8 px of travel, instead of at the press.
   - Home and End save the layout at once instead of on the key's release. Enter is taken by the divider and still closes nothing.

## `@cplieger/ui` is a required peer, and import maps map `@cplieger/ui/link`

`peerDependencies` gains `@cplieger/ui` at `~1.3.0-dev.110`, and the engine peer is `^6.6.0-dev.126`, up from `^6.5.0` in v9.0.0. The engine's renderer imports `@cplieger/ui/link` from 6.6.0-dev.69 on, so a page that loads its modules through an import map fails to load without an entry for it. The [scaffold](../scaffold/index.html) and [Setting up the host page](host-page.md) carry the entry.

1. In `package.json`, raise this package and the engine and add the peer in the same change:

   ```json
   "@cplieger/web-terminal-ui": "^9.1.0-dev.20",
   "@cplieger/web-terminal-engine": "^6.6.0-dev.126",
   "@cplieger/ui": "~1.3.0-dev.110"
   ```

   A JSR install raises the engine to `^6.6.0-dev.126` and adds no `@cplieger/ui` entry, because the engine's `jsr.json` maps it.

2. A page on an import map adds an entry for the link module, pointing at wherever the page serves the compiled `./link` export of `@cplieger/ui`:

   ```json
   "@cplieger/ui/link": "/vendor/cplieger-ui/content/link/link.js"
   ```

   A bundler resolves the specifier from the dependency and needs no entry.

3. A page that reaches the engine only through `createTerminal` does not handle the engine's `supersede` frame, its JSON refusals and their codes, the `ended` status and its end reasons, the `clipboardRefused` frame, the focus-move gesture interrupt or the terminal element's `touch-action`: this package does. A test of the page's that reads a rendered link still changes: an admitted link's `href` is the normalized URL, so `http://example.com` becomes `http://example.com/`, and a link the gate refuses is plain text. Code or tests of the page's own that call the engine, and the server, follow the engine's migrating guide.

## The terminal stops announcing what a toast says, and feature toasts report whether they were raised

With `toast` passed, the terminal no longer also speaks the first paste count, or the message about a server that is not ready yet, through `announce`; the toast surface says it. When the overlay's status line takes the waiting message, that line alone says it; the same message a minute later, which the line already shows, goes to a toast. `TerminalContext.toast(message, ms?, severity?)` now returns `true` when a toast was raised, and `TerminalContext.loadingReason(message)` returns `true` when the overlay's status line took the message. Both returned `void` in v9.0.0.

1. Make sure the surface behind `toast` speaks a new toast to a screen reader, as `@cplieger/ui`'s toast does.

2. A feature of the page's own whose toast must be heard falls back to `announce` when no toast was raised:

   ```ts
   if (!ctx.toast(message)) ctx.announce(message);
   ```

   and speaks a loading reason elsewhere only when the overlay did not take it:

   ```ts
   if (!ctx.loadingReason(message) && !ctx.toast(message)) ctx.announce(message);
   ```

3. A test fake of `TerminalContext` returns a boolean from `toast` and from `loadingReason`.

## Toast requests carry `busy` and `severity`

The request the `toast` option receives gains `busy?: boolean`, set on the paste-progress toast and kept through `update`, and `severity?: "info" | "success" | "warning" | "danger"`, absent for info ([Toasts and announcements](configuration.md#toasts-and-announcements)). `TerminalContext.toast` takes `severity` as a third argument. Both are optional, so a handler that ignores them still compiles.

1. Pass both on to the toast surface. With `@cplieger/ui`'s toast, the wrapper becomes:

   ```ts
   toast: ({ message, ms, sticky, busy, severity }) => {
     const base = {
       ...(ms === undefined ? {} : { life: ms }),
       ...(sticky ? { sticky } : {}),
       ...(busy ? { busy } : {}),
       ...(severity === undefined ? {} : { kind: severity }),
     };
     const handle = toast({ ...base, title: message });
     return {
       update: (next) => handle.update({ ...base, title: next }),
       dismiss: () => handle.dismiss(),
     };
   },
   ```

   Keeping `busy` through `update` lets `@cplieger/ui` change the paste counts, sent at most every 250 ms, without reading each one out.

## The page raises the terminal's toasts and announcements

The terminal no longer draws its own `.wt-toast` element or its own `aria-live` regions, and the stylesheet drops the `.wt-toast` rules. `CreateTerminalOptions` gains `announce?: (message, politeness?) => void` and `toast?: (t: { message; ms?; sticky? }) => { update(message); dismiss() }`, and `ctx.announce` and `ctx.toast` go through them. Without them the terminal is silent to a screen reader and raises no toast.

1. Pass `announce`. With `@cplieger/ui`, call `installAnnouncer()` once at startup and pass its `announce` as it is.

2. Pass `toast`. `@cplieger/ui`'s toast takes a `title`, a `life` and `sticky`, and its handle's `update` takes the whole options again, so wrap it:

   ```ts
   import { announce, installAnnouncer } from "@cplieger/ui/announce";
   import { toast } from "@cplieger/ui/toast";

   installAnnouncer({ signal: page.signal });

   createTerminal("#terminal", {
     features: presetTabbed,
     announce,
     toast: ({ message, ms, sticky }) => {
       const base = { ...(ms === undefined ? {} : { life: ms }), ...(sticky ? { sticky } : {}) };
       const handle = toast({ ...base, title: message });
       return {
         update: (next) => handle.update({ ...base, title: next }),
         dismiss: () => handle.dismiss(),
       };
     },
   });
   ```

   `page.signal` is the `AbortSignal` that ends the page's lifetime; omit it for a page that lives as long as the tab.

3. A page on an import map adds entries for the two modules it now imports. They import other `@cplieger/ui` modules by relative path, so serve the package's compiled tree as it is laid out in `src` and point at the files inside it:

   ```json
   "@cplieger/ui/announce": "/vendor/cplieger-ui/feedback/announce/announce.js",
   "@cplieger/ui/toast": "/vendor/cplieger-ui/feedback/toast/toast.js"
   ```

4. Load `@cplieger/ui`'s stylesheet, `@cplieger/ui/css/system`, if the page does not already; it styles the toast stack that replaces the removed `.wt-toast` rules:

   ```html
   <link rel="stylesheet" href="/vendor/cplieger-ui/css/system.css">
   ```

5. Remove page CSS and tests that target `.wt-toast` or the terminal's own `aria-live` regions. A test reads a toast's words from the `toast` handler and an announcement's from `announce`.

## A feature asks whether the terminal took a touch

`TerminalContext` gains an optional `touchOwned?(e: Event): boolean`, which reports whether the terminal took the touch behind `e`: a swipe or a fling-stopping tap under mouse tracking, or a touch that went down across a session or mode switch. With the engine peer raised, a touch under mouse tracking becomes wheel reports, so a feature that acts on every touch release would also act on the terminal's swipes.

1. A feature of the page's own that acts when a touch on the terminal ends asks first:

   ```ts
   if (ctx.touchOwned?.(e)) return;
   ```
