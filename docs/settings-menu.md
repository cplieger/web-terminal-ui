# The settings menu

This page describes the `settingsMenu` feature, for a developer whose terminal page has settings: the text size, which this package brings, and sections of your own.

## What people see

Both tabbed presets can end their bar with a settings button, on a wide screen and on a phone. It opens the settings over the terminal. The programs go on, no key reaches them meanwhile, and closing the settings shows the same screen with the keyboard where it was. Escape closes them too.

Without sections of your own, the menu shows only the text size, which each device keeps for itself ([`setTextSize`](configuration.md#the-terminal-handle)). With them, the text size becomes the first section, **This device**, and yours follow it. The list of sections, the search above it and the forms are [`settings` of `@cplieger/ui`](https://github.com/cplieger/ui/blob/dev/docs/layout/settings.md).

## Setting it up

```ts
import { createTerminal } from "@cplieger/web-terminal-ui";
import { settingsMenu } from "@cplieger/web-terminal-ui/features/settings-menu";
import { presetTabbed } from "@cplieger/web-terminal-ui/presets/tabbed";

const menu = settingsMenu({
  sections: [
    {
      name: "account",
      label: "Your account",
      terms: ["Password", "Passkeys"],
      open: async (box, { signal }) => {
        const { account } = await import("./account.js");
        if (!signal.aborted) {
          account(box, signal);
        }
        return undefined;
      },
    },
  ],
});

createTerminal("#terminal", { features: () => presetTabbed({ settings: menu }) });
```

- `sections` takes the sections of `@cplieger/ui/settings`: a form from its `calls` and `fields`, or a part of the page that you draw in `open`. Leave out a section that the person may not see. The name `device` is taken.
- `menu.api` has `open(section?)` and `close()` once the terminal has started, for a link or a message of yours that leads to a setting.
- A terminal without tabs lists `menu` among its features and opens it from a control of its own. A terminal of your own composition gives it to `tabs({ settings: menu })` and lists it before the tabs.

## What your page needs

- The stylesheet `css/33-settings.css`, which `css/MANIFEST` and `css/MANIFEST.tabbed` name, and `@cplieger/ui/css/system` before it. The menu takes its colours, its font and its corners from the terminal's [theme tokens](configuration.md#themes).
- `@cplieger/ui` 1.3.0-dev.154 or later, and the packages `@cplieger/reactive` and `@cplieger/httpwire`, which are optional peers of this package. A bundler needs them with and without sections of your own. The browser never loads `@cplieger/httpwire`, and it loads the frame only when the menu has sections of yours.
- With an import map, entries for `@cplieger/web-terminal-ui/features/settings-menu`, `@cplieger/ui/settings` and `@cplieger/reactive/dom`.

The browser loads the frame for your sections when somebody opens the settings for the first time. When that fails, the menu says so and offers another try. An older browser may need a reload of the page for it. A page that does not import `settingsMenu` loads nothing of it.
