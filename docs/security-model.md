# Security of the page

This page is for a developer who serves a page with this library on it. It covers what your server and your page have to add, what a program's output can do on the page, and what stays in the browser.

A terminal is a shell. Whoever can use the page can do on the server what the shell's user can do there.

## What you have to add

- Ask for a login. The library has none. It calls the session API with `fetch` and opens its WebSocket on the page's own origin, so the browser sends your login's cookie with both. Your server refuses a request without one. The library does not tell people apart, so whoever is signed in sees and can use every terminal the server lists.
- End the open connections when a login ends. A WebSocket that your server let in stays open after the cookie is gone, and typing in it still works. [Signing in](https://github.com/cplieger/web-terminal-engine/blob/dev/docs/sign-in.md) shows how the engine closes them.
- Check the origin and the host of each request. Any page a person visits can open a WebSocket to your server with that cookie. [Security for embedders](https://github.com/cplieger/web-terminal-engine/blob/main/docs/security-model.md) lists the checks for the server.
- Serve the page over HTTPS, except on `localhost`. The browser gives a page on plain HTTP no access to the clipboard, so paste from the menu does not work there.
- Keep other people's pages, files and scripts off the terminal's origin. A script that runs on it can use the terminal with the person's login and read what the browser stores.
- Send a content security policy as a response header. This one is enough for the page in [`scaffold/index.html`](../scaffold/index.html) and a tabbed preset:

```text
default-src 'self'; script-src 'self' 'sha256-<import map>' 'sha256-<start script>'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'
```

The scaffold's import map and its start script stand in the page itself, so the policy names the hash of each. A `<style>` block of your page needs one too. The library needs neither `'unsafe-inline'` nor `'unsafe-eval'`, because it sets styles through properties, which the policy does not restrict. `connect-src 'self'` covers the WebSocket too in current browsers. `frame-ancestors 'none'` keeps another site from showing your terminal in a frame and leading a person's click into it.

## What a program's output can do

Treat everything a terminal shows as written by a stranger. `cat` of a downloaded file is enough to put chosen text and escape sequences on the screen.

- Output, tab titles and messages reach the page as text and never as HTML. The library parses only fixed HTML of its own.
- A link opens in a new tab that gets neither a referrer nor access to your page. Only `http:` and `https:` links are live, and an address that hides its real host is not. [Links](https://github.com/cplieger/web-terminal-engine/blob/main/docs/rendering.md#links) has the rule. A program can still give a link another text than its address, as on any web page.
- A program can put text on the clipboard with `OSC 52`, and a toast says "Copied". Pass `programCopy: false` to switch that off. No program can read the clipboard.
- A program chooses its tab's title and the text of its notifications. If you show either in your own page, set it as text.

## What a paste can do

The library replaces the escape character in a paste when the program asked for bracketed paste, so pasted text cannot end the paste early and pass for typing. It also removes null characters. When the program did not ask for bracketed paste, each line break counts as Enter. At a shell prompt it runs the line before it, as in every terminal.

## What stays in the browser

| Stored in | Key | What it holds | When it goes |
| --- | --- | --- | --- |
| `sessionStorage` and `localStorage` | `wt-arrangement:` and the session API's path | Which tab each half shows, by the tabs' public names | With the site's data |
| `localStorage` | `wt-text-size` | The text size, once somebody has chosen one | With the site's data |
| `localStorage` | `wt-swipe-hint-seen` | That the swipe hint was shown | With the site's data |
| `sessionStorage` | `vterm-session-id`, and `vterm-session-id:2` for a second pane | The session id of a terminal without tabs | When the browser tab closes |
| `localStorage` | `wt.scrollback.` and the session id | The newest lines of a terminal, only with `persistScrollback` | When the session closes, or at the next visit once it is seven days old |

A session id lets its holder attach to the session unless your server asks for a login. The kept lines hold whatever the terminal showed, and everybody who uses that browser profile can read them.

When a person signs out, take the terminal down in every open tab of your page, and delete the kept lines last. `destroy()` saves them once more, so a tab that is taken down after the deletion brings its lines back:

```ts
import { clearLocalScrollback } from "@cplieger/web-terminal-ui";

terminal.destroy();
clearLocalScrollback();
```

Pass `clearLocalScrollback` the same `prefix` as `localScrollbackStorage` if you set one. A storage of your own needs the same order. [Keeping scrollback across a reload](scrollback-persistence.md) covers the option.
