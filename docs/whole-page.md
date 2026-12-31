# The terminal as a whole page

This page is for a developer whose app shows nothing but terminals at an address and builds its pages with a bundler. One call puts the terminal over the whole window, with the stylesheet and the fonts from this package. When you want to choose the parts yourself, or have no bundler, read [Setting up the host page](host-page.md) instead.

## Setting it up

Your page holds one element with the loading screen in it, which is there before the script is:

```html
<div id="app">
  <div
    class="wt-loading"
    role="status"
    aria-label="Loading"
  >
    <div
      class="wt-loading-bar"
      aria-hidden="true"
    ></div>
  </div>
</div>
<script
  type="module"
  src="/main.ts"
></script>
```

Your script starts the terminal in it:

```ts
import { start } from "@cplieger/web-terminal-ui/page";

start("#app", { name: "My terminals", persistScrollback: true });
```

`start` takes a selector or an element, and returns [the terminal's handle](configuration.md#the-terminal-handle). Call it once for each load of the page. When it cannot start, the page shows [a panel with a Reload button](failure-handling.md).

The module imports its stylesheet, so your bundler has to read CSS and copy the fonts that the stylesheet names. Vite does both without settings. Install `@cplieger/reactive` and `@cplieger/httpwire` too, which the [settings menu](settings-menu.md) needs. Serve the licenses of the fonts beside them. They are the files `fonts/LICENSE-*` and `fonts/NOTICE-*` of this package, which no bundler copies by itself. The module is on npm only, because JSR takes no module that imports a stylesheet.

## What the page has

It has tabs, split view, the [settings menu](settings-menu.md), a dot on the icon of the browser tab [when a terminal wants you](tabs.md#cues-outside-the-page), toasts at the top of the window, the announcements for a screen reader, and a loading screen until the first terminal is drawn. The name of your app is the page's heading for a screen reader, and the terminal is its main part.

Put these lines into the `head` of your page:

```html
<meta
  name="viewport"
  content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content"
/>
<meta
  name="color-scheme"
  content="dark"
/>
<link
  rel="icon"
  type="image/svg+xml"
  href="/icon.svg"
/>
```

The first keeps the prompt above the keyboard of an Android phone. The second keeps the window dark until the stylesheet is there. The third is your own icon. The page puts its dot onto it, which it can do with an SVG only.

## The options

| Option | What it does |
| --- | --- |
| `name` | The name of your app. Required |
| `agents` | Every tab runs a program that reports what it is doing. Each tab then shows its [activity dot](tabs.md#the-activity-dot) from the start |
| `persistScrollback` | Keeps the last lines of each terminal in the browser for the next load ([Scrollback persistence](scrollback-persistence.md)). Without it nothing is kept, and what an earlier load kept is deleted. In an app where people sign in, the end of a sign-in deletes it too. A server with an API of its own can turn it off with `kept_in_browser` in its list of terminals, and each open page then deletes what it has kept |
| `programCopy` | With `false`, [no program can write to the clipboard](input.md#the-context-menu-copy-and-paste) |
| `pictures` | Where [a pasted picture](input.md#pasting-pictures) goes. In an app with [an API of its own](#an-api-of-your-own) name the function of your client as `call`, such as `picturesAdd`, in place of `store`. Without `pictures` only text is pasted |
| `theme` | Your colors, by the names in [Themes](configuration.md#themes). The accent colors the loading screen too |

All of them are plain data, so they can come from a JSON file.

## An API of your own

The third argument of `start` is for an app whose terminals are in [an API of its own](server-api.md), in place of `/ws` and `/api/sessions`:

| Field | What it is |
| --- | --- |
| `client` | Your generated client, or an object with its functions for the terminals. Without those the page takes `/ws` and `/api/sessions`, but not in an app where people sign in |
| `lists` | The live lists of your page |
| `account` | In an app where people sign in. `ended` is called when a sign-in is over, and resolves once the same person is there again. While `isAway` answers `true` the page says nothing and keeps nothing. The keys of the lines it keeps in `localStorage` begin with `keptUnder`, and your app deletes them when the sign-in ends. How the panes stood stays, without a word of what was in them. `sections` are what a person sets about their sign-in, for the settings of the page |

An app that is built with `@cplieger/pages` names this module as its home and hands all of it over by itself.

## Security

The page needs no inline script and no inline style. This policy is enough for it when your app adds nothing else:

```text
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
```

[Security of the page](security-model.md) says what your server has to add.
