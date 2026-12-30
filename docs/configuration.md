# Options and the terminal handle

This page lists every `createTerminal` option, the handle it returns and the theme tokens, for a developer tuning the terminal beyond the preset defaults.

## Every option

| Option | Default | Purpose |
| --- | --- | --- |
| `features` | _(none, the bare terminal)_ | A function returning the feature list. Pass a preset by name or a factory of your own. Omitted builds only the terminal, with no chrome |
| `layout` | `"viewport"` | `"viewport"` makes the root a fixed full-viewport box, and the tabs feature then owns the page address fragment (see [Each tab's address](tabs.md#each-tabs-address)) and puts the active tab's name in front of the page title (see [Tab titles](tabs.md#tab-titles)). `"container"` fills your container element, which becomes the styling and positioning boundary, and leaves the page address to your page |
| `wsPath` | `"/ws"` | The WebSocket endpoint path the engine connects to |
| `server` | _(none)_ | Your app's generated client and live lists, in place of `wsPath` and the engine's session API. Needs the tabs feature. See [Terminals in your app's own API](server-api.md) |
| `fontReady` | `'14px "Monaspace Neon NF"'` | The CSS font shorthand awaited, for at most 3 seconds, before the first resize. See [Waiting for the font](#waiting-for-the-font) |
| `scrollbackLines` | _(engine default)_ | Retained scrollback lines per terminal and per tab. See [Scrollback size](#scrollback-size) |
| `persistScrollback` | _(off)_ | Storage you supply to keep each session's scrollback across a page reload. See [Keeping scrollback across a reload](scrollback-persistence.md) |
| `loading` | _(none)_ | The pre-JS loading overlay element, faded out and removed once the first frame renders |
| `loadingMessages` | _(library wording)_ | Rewords the overlay's slow-start status lines. Anything omitted keeps the default |
| `onFatalError` | _(built-in Reload panel)_ | Called with a `TerminalStartupFailure` after a fatal startup failure. See [Startup failures](failure-handling.md#startup-failures) |
| `reload` | _(the page reloads)_ | Runs in place of the page reload when the user presses **Reload** on the startup-failure panel. See [Your own reload](failure-handling.md#your-own-reload) |
| `onSessionEnded` | _(none)_ | Called when the active session's process has ended and nothing is retrying. See [When a session ends](failure-handling.md#when-a-session-ends) |
| `theme` | _(none)_ | CSS custom properties set on the terminal root. See [Themes](#themes) |
| `split` | `false` | Two panes side by side, opened from the tab chrome. Needs the tabs feature. See [Split view](split-view.md) |
| `announce` | _(none, silent)_ | Speaks the terminal's announcements to a screen reader. See [Toasts and announcements](#toasts-and-announcements) |
| `toast` | _(none, no toasts)_ | Raises the terminal's toasts. See [Toasts and announcements](#toasts-and-announcements) |

`features` is a function rather than an array so that a preset which throws does so inside the library's startup-failure handling. A preset that takes arguments is written `features: () => presetTabbed({ attentionIcons: true })`.

## The terminal handle

`createTerminal()` returns a handle with these methods:

- `focus()` focuses the terminal input, which opens the soft keyboard on a touchscreen.
- `send(bytes)` sends bytes to the active session through the same input path as typing. Use it for a "type this command" button. You can call it at once: no input reaches the server before the terminal has told it its size, so a command sent to a fresh session runs at the terminal's real width.
- `reset()` drops the local scrollback and screen. It types nothing, so send a redraw key such as Ctrl+L yourself if you want a fresh prompt.
- `reattach()` connects again to whatever the server serves now, for a session that has ended. See [When a session ends](failure-handling.md#when-a-session-ends).
- `setShown(shown)` says whether the terminal is on the screen. Call `setShown(false)` before a panel around it closes. The terminal then keeps receiving output, up to `scrollbackLines`, but draws nothing, so a busy program costs your page no layout. Call `setShown(true)` once the panel is open again. Each pane that is on the screen then draws what has changed and sends its size. A pane that reconnects in between holds what you `send()` until then, because it has no size. The reader is back at the same line if it is still kept. A browser tab in the background needs no call.
- `setTextSize(px)` draws the text of every pane at another size, one of the exported `TEXT_SIZES` (12, 14, 16, 18, 20, 24 and 28 pixels, in rows of 15, 17, 20, 22, 24, 29 and 34), and `textSize()` answers the present one. The default is 14. Columns and rows follow, and each program hears of them as after a resize of the window. The browser keeps the size for the next page load, for every terminal of your site. A browser that refuses `localStorage` keeps it until the page closes. The call answers `false` for any other number, because box drawing leaves seams at sizes in between.
- `destroy()` tears every feature down and releases the terminal.

With `split: true` the handle also carries `split`, the controller described in [Split view](split-view.md). In a split, `focus()`, `send()`, `reset()` and `reattach()` act on the selected pane.

A feature reaches each pane through `ctx.shell.pane(side)`, for a host that sends on its own schedule:

- The `input:ready` event fires each time a pane's connection starts sending input, at every connect. The server has the pane's size by then. After a server restart it fires once `connection:state` reads `restarted`, so a command sent from it reaches the new shell.
- `inputReady()` says whether the pane's current socket has started sending input, so input sent now goes on the wire at once rather than waiting for the next socket. It reads true from `input:ready`, inside that event's listeners too, and false from the moment the connection closes, reconnects, switches session, ends or forgets the shown session. While the host holds input (`holdInput()`), it stays true but input waits off the wire until the release. A socket whose server dies before the browser sees it close still reads true until the close, and a server restart drops what was sent on it, as `connection:state` `restarted` reports. A host that queues commands sends them while it reads true and flushes its queue on the next `input:ready`.
- `announceSize()` sends the pane's size now, once its font has settled.
- `fontSettled` is a promise that resolves when the pane's font wait ends, or when the pane is destroyed first. `announceSize()` sends from then on.
- `holdInput()` keeps the shown session's input from the server until you call the release it returns. Input sent meanwhile waits in order with that session and never moves to another one. A server restart drops it, as it drops all input meant for the old process.

## Toasts and announcements

The terminal draws no toast and no live region of its own. It hands both to your page through two options, so they share your app's toast stack and its one live region.

```ts
announce?: (message: string, politeness?: "polite" | "assertive") => void;
toast?: (t: {
  message: string;
  ms?: number;
  sticky?: boolean;
  busy?: boolean;
  severity?: "info" | "success" | "warning" | "danger";
}) => {
  update(message: string): void;
  dismiss(): void;
};
```

Pass `announce`, or the terminal's announcements are silent for screen readers. They cover tab moves, renames, the split opening and closing, the selected pane, connection changes, a tab catching up on its backlog, paste progress when no `toast` is passed, and the wait for a server that is not ready yet when neither the loading overlay nor a toast says it. `politeness` is `"polite"` when omitted.

Pass `toast` for the terminal to raise toasts: "Copied", a failed create or close, a session that could not start and paste progress, among others. Without it the terminal raises none. Your toast surface decides how a toast looks and whether a screen reader hears it, since the terminal does not also announce a toast's words. `ms` is how long the toast stays, and your default applies when it is omitted.

`severity` says what kind of outcome a toast reports. It is `"success"` on "Copied". It is `"danger"` when a change to the terminals did not happen: a session that could not start, or a failed create, close, rename or tab move, but not a create that a full server refuses. It is `"warning"` for a refusal or a wait that loses nothing: a clipboard the browser refused or does not offer, a server that is not ready yet, or a failed pane-layout write or read mark. It is absent on every other toast, which is info. [Failure toasts](host-page.md#failure-toasts) lists the failure toasts with theirs.

Paste progress raises one `sticky` toast with `busy: true`, calls `update` with each new count at most every 250 ms while the paste is sent, and takes it down through `dismiss` when the paste ends, is cancelled or the terminal is destroyed. `update` changes only the words, so the toast stays `sticky` and `busy` until it is dismissed. A paste that is all sent ends with `dismiss` alone and raises no outcome toast. Only a cancel raises one, "Paste cancelled", which is not `busy`. No other toast is `busy`. With `toast` passed, the first count is heard only through your toast surface; without it, the terminal speaks the first count once through `announce`. The terminal never speaks the later ones. Whether `update` is read out is your toast surface's choice; a count read every 250 ms talks over the program, so a surface that can rewrite a working toast silently does so for a `busy` one. The terminal calls `update` and `dismiss` on no other toast.

`announce` matches `announce` from `@cplieger/ui/announce`, so a page built on `@cplieger/ui` passes it as it is. That `announce` does nothing until `installAnnouncer()` has made the page's live regions, so the page calls it once at startup. Its `toast` takes a `title`, a `life` and a `kind`, and its handle's `update` takes the whole options again, so wrap it:

```ts
import { announce, installAnnouncer } from "@cplieger/ui/announce";
import { toast } from "@cplieger/ui/toast";

installAnnouncer({ signal: page.signal });

createTerminal("#terminal", {
  features: presetTabbed,
  announce,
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
});
```

`page.signal` is the `AbortSignal` that ends your page's lifetime; omit it for a page that lives as long as the tab. The wrapper passes `busy` on as `@cplieger/ui`'s `busy`, which shows a loader on the paste-progress toast, and `severity` as its `kind`, so a `danger` toast is said assertively. `@cplieger/ui` says a `busy` toast when it appears, when an update drops `busy` and when an update turns it into a `danger` toast, and changes the words of one that stays `busy` silently. The wrapper keeps `busy` on every `update`, so a screen reader hears the first paste count as the toast appears and no later count. A page that passes no `toast` hears the first count through `announce` instead.

## Waiting for the font

The terminal waits for the `fontReady` font before its first resize. The server is then sized against the web font's real cell metrics rather than a fallback. Name only the family that carries those metrics. The Web Terminal Glyphs overlay copies Monaspace's metrics and has no letter for the width probe to measure. Naming it too would let WebKit finish the wait on the overlay alone while Monaspace is still loading. WebKit is Safari and every iOS browser.

The wait ends after 3 seconds whatever the fonts do, which is the `font-display: block` period the bundled faces declare. A stalled request leaves the terminal sized on fallback metrics rather than never sized at all. A font that lands later costs one corrective resize. A pane's `fontSettled` promise resolves when the wait ends, so a host never needs its own copy of the deadline.

## Scrollback size

`scrollbackLines` bounds the scrollback each terminal keeps, and each tab under the tabs feature. It is the page's largest memory setting. It bounds the styled text each session keeps and the DOM rows the renderer keeps, one row element per retained line. Safari on iOS reclaims a page under memory pressure, so a host there can pass a smaller value and accept a shorter scrollback.

The budget never evicts the visible screen. A value at or below the terminal height keeps the full screen with no scrollback. Choose a value a few times the tallest expected terminal. Near or below that height, the batched eviction falls back to one line at a time. Non-integer and non-positive values are ignored.

Left unset, the engine decides. It keeps 5000 lines against a server that cannot serve history back. Once a server declares demand-paged scrollback, it keeps a 1500-line tail plus a cache filled on demand. Leave it unset if you can. The depth then lives on the server, and the phone holds a working set. An explicit value opts out of that switch and holds in both cases.

## Themes

`theme` sets CSS custom properties on the terminal root, so you can recolor the UI without shipping CSS. The library ships neutral defaults. The supported keys are:

- `--accent`
- `--tab-bg`, `--tab-hover-bg`, `--tab-active-bg`, `--tab-active-fg` and `--tab-active-border`
- the activity-dot palette `--status-working`, `--status-done`, `--status-input`, `--status-warning` and `--status-failed`

- the connection banner's text colours `--banner-offline` and `--banner-restarted`

The banner's defaults suit the dark default `--surface`. If your theme gives `--surface` a light colour, set both banner tokens to darker colours that reach 4.5:1 contrast against it (WCAG 1.4.3).

If you recolor `--status-working`, `--status-warning` and `--status-failed`, keep their lightness apart. The three differ only in hue, so replacements of equal lightness look the same in greyscale and to a reader with deuteranopia.

### Checking your theme keys

`theme` accepts any key and sets it on the root as written. A key the library renamed or retired is therefore a live declaration that nothing reads. You get no error, only the library's defaults where your colors should be. The supported keys are published as data, so your own test can check them:

```ts
import { PUBLIC_THEME_TOKENS } from "@cplieger/web-terminal-ui/style-contract";
// or from the package root. The subpath imports nothing and touches no DOM,
// so a Node script can read it too.

for (const key of Object.keys(MY_THEME)) {
  expect(PUBLIC_THEME_TOKENS).toContain(key); // your test, our list
}
```

This package's tests guarantee that a shipped rule both declares and reads every token on that list, so setting it changes what renders. That second half is the one you cannot check from outside. A key not on the list is internal and may be renamed without a release note.
