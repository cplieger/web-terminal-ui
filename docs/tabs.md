# Tabs, activity dots and notifications

This page describes what `presetTabbed()` and `presetAgentTabbed()` show on each tab and when they notify, for a developer choosing between the two or theming them.

## What the tabbed presets need

Both presets need a server that serves the engine's session API: `/api/sessions`, `/ws?session=` and the status stream `/api/sessions/events`. A server that mounts the engine's `SessionManager` routes (`MountSessionRoutes` or `MountAPI`) serves them. A server that has its terminals in an API of its own hands them to the page through the [`server` option](server-api.md) instead. The server also keeps the tab order, so every device shows the same row. Which tab a page shows is its own ([Where the arrangement is kept](split-view.md#where-the-arrangement-is-kept)).

## Tabs on a phone

On a wide screen the tabs sit in a strip along the bottom edge. When the terminal is 600 px wide or less, or 500 px tall or less, the strip becomes a switcher bar that shows the current tab. Swipe the bar sideways to change tab. Swipe it up or tap it to open a list of your other tabs. The switch button carries a dot for the most urgent unread tab you cannot see: a crash or an error before a request for input, and that before a finished turn.

## How many tabs a server takes

A server can keep only so many terminals at once, 50 for the engine unless its operator says otherwise. When you open the last one it takes, a toast says "Max tab count reached" and the plus button leaves both bars. It comes back once fewer are open, whoever closed one and on whatever device. The page learns the number from the engine's list of sessions, so a server with an engine before 6.6.0-dev.147 keeps the button, and a press of it then shows the toast alone.

## The settings button

With `settings`, passed as `features: () => presetTabbed({ settings: settingsMenu() })`, both bars end with a button that opens [the settings menu](settings-menu.md). Without it they have none.

## Tab titles

A tab's title is whatever the server reports for the session. The program's own window title, set through OSC 0 or OSC 2, comes first and stays current while the program changes it. Without one, the server infers a name from the foreground process or the working directory. A user can rename a tab from its menu, and the server keeps that name.

A full-page terminal also names the browser tab after the active tab, the selected pane's tab in a split, followed by the title the page was served with: `fix build · Web Terminal`. The tab comes first, so a browser that shortens a long title cuts the page title, not the tab. The name follows every switch and rename, and the `(N)` count stays in front of it. With no tab open the browser tab shows the served title alone, and so does a page after `destroy()`.

## Each tab's address

A full-page terminal (`layout: "viewport"`) puts the shown tab in the page address, after a `#`. The name is the session's alias, which the server reports with each session, such as a random 8-character name or the running program's own session id. Opening that address, reloading it or pasting it into another browser tab shows that tab. The address needs engine 6.2 or later on the server. With an older server the address carries no fragment.

Switching tabs adds a history entry, so the browser's back and forward buttons move between the tabs you looked at. When the server changes what is shown, for example because a tab was opened on another device or a program has ended, the current entry is rewritten instead. Editing the fragment by hand shows the tab it names without reloading the page. A change of alias, such as the program in the tab starting a new session of its own, rewrites the current entry instead of adding one. The address only shows tabs that are already open. It never opens or closes a terminal.

An address naming a tab that is no longer open keeps what is shown and rewrites the address to match. A fresh load or a hand-edited address also shows "That tab is no longer open". A reload and the back and forward buttons correct the address without a message. While a live tab is open, a fresh load naming a tab whose program has ended opens on a live tab instead, also without a message. An embedded terminal (`layout: "container"`) leaves the page address to its host. [Split view](split-view.md#the-splits-address) describes the address of two panes.

A server that restores its tabs after a restart keeps their aliases, so an address saved before the restart opens the same tab. A page that loads while the server is not ready waits, says so on the loading overlay, and reads its address only once the tabs are back.

When the server restarts under an open page, the page drops the tabs it had and waits for the restored ones. It then shows the tabs the address names, else the arrangement this window kept, as a fresh load does. It creates no tab while it waits, and it shows no "no longer open" message, because the address was not opened just now.

## The activity dot

Each tab can carry a status dot that the activity monitor drives from the server's status stream. Under `presetTabbed()` the dot appears only once a session reports `OSC 7501` status, `OSC 9;4` progress or a classified `OSC 9` notification, or its process crashed or could not start, so a plain shell keeps clean, label-only tabs. Under `presetAgentTabbed()` the idle dot shows from the moment the tab opens.

The dot has eight built-in states:

- three animated states for working, warning and error: working and error from `OSC 7501` status, all three from `OSC 9;4` progress or a classified `OSC 9` notification
- a still, ringed dot for a program waiting on the user
- a green disc for a finished turn and a red disc for a process that crashed or could not start
- two hollow dots, one for idle and a dim one for a program that has ended by itself

A host's notification classifier can return a status outside these. Such a status shows as the idle dot, with the status itself as its tooltip and in the tab's accessible name, and raises no cue.

When a program reports a percentage, as `OSC 7501` progress or with `OSC 9;4`, the chip also draws a 2px progress bar. It shows under every status until the program clears it or the process ends, because a program can report its status with `OSC 7501` and its progress with `OSC 9;4`. The number itself is announced in the tab's accessible name and drawn nowhere. A chip that shrinks toward a 100px minimum has no room for it. It is never written to the browser's document title either, since one page title cannot represent several sessions.

## The background-activity mark

Beside the dot, every chip can carry a second mark for a host-reported background task that outlives a turn, such as a long-running workflow. The mark is a rounded-square ring, so it does not read as a second status dot. The width of its band carries three states:

- While a task runs, a 2px band whose center closes and reopens on each beat.
- While a task is paused and resumable, a 1px band with a halo.
- While a task is blocked on the user, a 2px band with the same halo.

The state and the count are announced in the tab's accessible name and repeated as the mark's tooltip. The mark is independent of the dot, so a tab can show one and not the other. With no background activity it takes no width, so the chip measures the same as a chip without it. It draws from `--status-working` and `--status-input`, so theming the dot palette themes the mark too.

## Browser notifications

When a program raises an OSC 9 notification and the user is not looking at that terminal, the tabs feature posts a browser notification. Permission is requested on a press or tap of the tab bar or the tab list, once per page. It is asked only while the browser counts the press as a user gesture, which for a touch is when the finger lifts. A denied permission leaves the tab dots as the only signal.

Clicking a notification switches to the session that raised it. Reading that session closes its notification: opening its tab, opening the tab list or having it open when the cue arrives, returning to the page while the tab is on screen, or reading it on any device or window showing this server. These are non-persistent notifications. A browser that does not offer the Notification constructor, or refuses it, leaves the tab dots as the signal. iOS Safari is one, installed to the Home Screen or not, and so are Chrome and Samsung Internet on Android, which show notifications only from a service worker. Those browsers are never asked for the permission.

## Sounds

A program can ask for notes with DEC's Play Sound sequence (DECPS, `CSI volume ; duration ; note … , ~`). The engine carries them on the status stream, and the tabs feature plays them with Web Audio, whichever tab the session is in. A sound is a best-effort live event: a page that is not connected when the server sends it never hears it, and nothing replays it. Sounds need an engine release whose status stream carries the `sound` field; against an older engine nothing plays.

- Sound starts only after a key press other than Esc, a click or a tap on the page, the browser's autoplay rule. A page hidden and shown again while the browser kept its audio running needs no new tap. After the browser stops the page's audio (an interruption, a frozen page, a return from the back-forward cache), sound resumes on the next key press, click or tap, and what arrived meanwhile is dropped, never played late. One case slips through: sounds the browser received before that tap but handed to the page only after it play then, because a page cannot learn when the browser received an event. Each distinct sound plays once, so several can play this way, within the 16-note, 8-second and per-tab limits below.
- One tab's sound plays at a time. A sound from another tab that arrives while one plays is dropped; a second part of the same tab's sound is appended. A tab's sound stops when the tab closes or the server removes it.
- Output from any program in a tab can play sounds, a `cat` of a file holding DECPS included. A page holds at most 16 notes and 8 seconds ahead, and a tab may sound for at most 8 seconds in any 30. The notes past those limits are dropped. This bounds how long a tab sounds, not whether it takes the turn of another tab's sound. Windows Terminal instead plays each note in real time and Ctrl+C skips the rest; a page cannot hold back a program's output, so it drops notes instead.
- Three controls stay separate. The program decides when a sound is relevant, for example only while the terminal reports it unfocused. A connected page plays it while the browser lets it play audio, whether or not the page is in front. The browser's site or tab mute silences the page, and a phone's own silent mode can silence it while the page still plays.
- Two pages open on one server both play a sound, as both post its notification.

## Cues outside the page

While a background tab wants the user, the tabs feature puts a `(N)` count at the start of the document title. It also sets the app badge with `navigator.setAppBadge`. A page cannot read the badge back, so the feature writes it again whenever the page comes back into view, gains focus or reconnects to the status stream. Which cues have been seen is server state, so a cue read on one device or window stops counting on every other one, and stays read across a reload. A window left visible on a tab counts as reading it, even when another window covers it or it sits on another monitor, so the other devices never count that tab's cues while it stays visible. Each new cue is counted again, including a second "done" or "input" in a row: a new turn or a new prompt is news even when the status repeats. Out-of-page cues need the engine's seen route and the status-stream fields that number each status, which engine 6.4.0 adds; against an older server no cue counts as unread.

With `attentionIcons: true`, passed as `features: () => presetTabbed({ attentionIcons: true })`, it also swaps the page's icon links to a status variant. It is off by default, because the variant images are files your page must serve.

With `attentionIcons: "drawn"` you serve no such file. The page draws a dot in the color of the status onto its own icon, where a `link rel="icon"` names an SVG that comes from the address of your page. A content security policy needs `data:` in `img-src` for it. Where the page has no such icon, or cannot load it, the icon stays as it is. [The whole page](whole-page.md) always does this. Safari keeps the icon it has loaded first, whichever of the two you use.
