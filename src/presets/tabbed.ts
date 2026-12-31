/**
 * presetTabbed (and the shared tabbed composition builder): the full
 * multi-session UI. Requires a server that speaks the session API
 * (`/api/sessions`, `/ws?session=`, and the status SSE `/api/sessions/events`).
 *
 * @module
 */

import type { SettingsMenuApi, TerminalFeature } from "../kernel/types.js";
import { mobileToolbar } from "../features/mobile-toolbar.js";
import { tabs } from "../features/tabs/index.js";
import { activityMonitor } from "../features/activity-monitor.js";
import { animations } from "../features/animations.js";
import { presetSingle, type PresetOptions } from "./single.js";

/** Options shared by the two tabbed presets, passed through to their features.
 *  A preset that takes arguments is called as `features: () =>
 *  presetTabbed({...})`, which keeps the call inside createTerminal's failure
 *  boundary (see CreateTerminalOptions.features). */
export interface TabbedPresetOptions extends PresetOptions {
  /** Swap the page's icon links to a status variant while a background session
   *  wants the user. Off by default, and enabling it is a promise that the
   *  variant assets are served — see TabsOptions.attentionIcons for the naming
   *  contract those files must satisfy. `"drawn"` draws a dot onto the page's own SVG
   *  icon instead and needs no file. */
  attentionIcons?: boolean | "drawn";
  /** `settingsMenu(...)` of `@cplieger/web-terminal-ui/features/settings-menu`: the tab
   *  bar then ends with a button that opens it. A composition without it loads nothing
   *  of the menu. */
  settings?: TerminalFeature<SettingsMenuApi>;
}

/** buildTabbed composes the tabbed UI: the single-pane touch features, a mobile
 *  toolbar opened from the tab bar's keyboard button, the activity monitor (the
 *  status SSE), tabs wired to both, and animations. The monitor is always
 *  included: a tab's dot shows only once its session reports activity (OSC
 *  7501 status, OSC 9;4 progress or a classified OSC 9 notification), or from
 *  creation under presumeReports.
 *  The toolbar and monitor precede tabs, which reads their APIs via ctx.use.
 *  Titles are the engine's: a browser that re-derived one would disagree with
 *  the server and every other client. Shared with presetAgentTabbed. */
export function buildTabbed(
  agentShell: boolean,
  opts: TabbedPresetOptions = {},
): TerminalFeature<unknown>[] {
  const kb = mobileToolbar({ externalToggle: true });
  const monitor = activityMonitor();
  return [
    ...presetSingle(opts),
    kb,
    monitor,
    ...(opts.settings === undefined ? [] : [opts.settings]),
    tabs({
      keyboardToggle: kb,
      activityMonitor: monitor,
      presumeReports: agentShell,
      attentionIcons: opts.attentionIcons ?? false,
      ...(opts.settings === undefined ? {} : { settings: opts.settings }),
    }),
    animations(),
  ];
}

/** Tabbed UI: buildTabbed with agent activity presumed off (see buildTabbed for
 *  title and activity-dot sourcing). */
export function presetTabbed(opts: TabbedPresetOptions = {}): TerminalFeature<unknown>[] {
  return buildTabbed(false, opts);
}
