# Keyboard, mouse and touch input

This page describes how the terminal takes keyboard, mouse and touch input, for a developer embedding it next to other controls or supporting phone users.

## The keyboard target

The terminal output is display-only and is never focused. A hidden `<textarea>` is the single keyboard target, and it also receives IME composition, dictation and autocorrect. Keeping the two apart lets the first touch-drag scroll instead of placing a caret, and lets a text selection survive a redraw.

When a mouse selection leaves focus on the page body, the first key the terminal acts on takes the keyboard back and reaches the terminal. That covers typed characters and the Ctrl, Alt and Cmd combinations the terminal encodes, such as Ctrl+G. A page with its own document-level shortcuts opts out by calling `preventDefault()` on the keys it owns.

On an iPad with a hardware keyboard, a press on the terminal also gives focus to the page body, so that text can be selected natively. The terminal then takes the keys typed on the body itself, as long as the last press landed inside it. A page with its own `keydown` listener on the document, such as a type-ahead into a search field, must leave a key alone when focus is on the body and the last pointer press landed inside the terminal. Otherwise the listener takes keys meant for the terminal. Listen for `pointerdown` in the capture phase to know where the last press landed.

In that state Tab stays with the browser. While the terminal holds a selection, Ctrl+C and Ctrl+Insert copy it, as Cmd+C does. Combinations the terminal does not encode, such as Cmd+V, also stay with the browser.

Every preset adds a scroll-to-bottom button that returns to live output.

## Touch and the key bar

On a touchscreen, `presetTouch()` and the tabbed presets add a key bar with Tab, Esc, the arrow keys, Enter and a sticky Ctrl. A sticky Ctrl applies to the next character typed, and any other input releases it. The terminal also handles the iOS soft keyboard, screen rotation and font-load reflows, so the terminal stays sized to the space left above the keyboard.

A clean tap on the terminal focuses the input and raises the soft keyboard. A tap while text is selected clears the selection instead. A swipe the terminal scrolls while an application tracks the mouse, one finger or two, a tap that stops its flick, and a touch that was down when the terminal switched session, leave the keyboard down and the selection in place.

## The context menu, copy and paste

The context menu offers Copy, Select All and Paste. It opens on a right-click and on a touch long-press. Paste is the reason it exists. The keyboard target is a hidden `<textarea>`, so no platform can offer its own paste over the output.

On touch the platform keeps its long-press. Word selection and the system copy menu run untouched, and the terminal's menu appears on release only when the press selected nothing and the terminal did not take it, as a scroll, as the touch that stopped a flick, or as a touch that was down when the terminal switched session. Paste reads the Clipboard API, which needs a secure context, so touch paste needs HTTPS. The browser may first ask for permission; when another tab is on screen by the time it hands over the text, nothing is pasted and a toast says "Paste cancelled". The system paste gesture on iOS and Cmd+V from an external keyboard also paste into the focused terminal.

A program can also copy through OSC 52. To switch that off, pass `programCopy: false` to the preset or to `clipboard()`; the user's own copy and paste stay. The `clipboard` feature writes that text to the system clipboard and a toast says "Copied". Some browsers refuse a clipboard write that no click or key caused, and the toast then says "Copy failed". A server built on engine 6.6.0-dev.1 or later refuses a copy of more than about 768 KiB of text, so the clipboard keeps its old contents and the toast says "Copy too large, clipboard unchanged". A program that retries the copy gets that toast once per session, and again only after 10 seconds without a refusal or after a copy that went through. Each toast goes through the `toast` option, so it appears only when the page passes one. "Copied" carries `severity: "success"`. "Copy failed", "Copy too large, clipboard unchanged", "Paste blocked" (a refused clipboard read), "Paste cancelled" for a paste whose tab you left and "Clipboard unavailable" (a page that is not a secure context) carry `"warning"`. See [Toasts and announcements](configuration.md#toasts-and-announcements).

A paste of any size is delivered whole and in order, and keys typed during it reach the program after it. While part of a paste is still waiting to be sent, a toast shows how much is left. The toast is how a screen reader hears the first count, or `announce` when the page passes no `toast`. Escape or Ctrl+C, from the keyboard or the key bar, drops the rest. The program still receives the closing bracket of a bracketed paste, then the Escape or Ctrl+C itself, so it never stays in paste mode. A cancel cannot recall bytes the server already has.

Input typed while the connection is down, or before a newly shown session has reported its terminal modes, waits and is sent once the modes are known, so keys and pastes follow the modes the program has set. If the server restarted meanwhile, that input is dropped with the rest of what was meant for the old process, and the terminal says it restarted. Each waiting input moves the view when it is sent, in the order typed: a page key the program leaves to the terminal scrolls, and anything else returns to live output. In that window a Ctrl, Alt or Cmd combination that only some modes send, such as Ctrl+= under the kitty keyboard protocol, stays with the browser.

### Pasting pictures

A terminal takes text, and a program in it reads a picture from a file. So the page can store a pasted picture on your server and type the path of the file at the prompt, without Enter. This is off until you say where the pictures go:

```ts
import { pictures } from "@cplieger/web-terminal-ui/features/pictures";

createTerminal("#terminal", {
  features: () =>
    presetTabbed({ pictures: pictures({ store: "/api/pictures", folder: "/srv/pictures" }) }),
});
```

It works with the browser's own paste into the terminal, with Ctrl+Shift+V and with Paste of the menu. A paste that holds both a picture and text takes the picture.

Your server gets one POST at `store` for each picture, one after the other. The body is the picture, and `Content-Type` is `image/png`, `image/jpeg` or `image/webp`. It stores the picture directly in `folder`, under a name that no other picture there has, and answers the path:

```json
{ "path": "/srv/pictures/pasted-2026-08-15T08-42-11-2.png" }
```

- `store` can be a function instead. It gets the picture as a `Blob` and an `AbortSignal`, and answers `{ path }`, or `{ status }` with the HTTP status of the refusal.
- The page makes a picture at most 2000 pixels long on its longest edge, unless the browser cannot read it. Check the type and the size on your server all the same, because a script can send anything to that address.
- `maxFiles` is how many pictures of one paste are sent, 25 by default. A toast says how many were left out. `maxBytes` is the largest picture your server takes, 256 MiB by default.
- The page types only a path that is directly in `folder` and whose name begins with a letter, a digit or `_` and holds nothing else but these, `.` and `-`, since a shell reads it.
- A toast says "Image too large to paste" for a 413 and for a picture over `maxBytes`, and "Image upload failed" for every other failure. The page then types nothing, and what it had sent of the same paste before stays on your server. When another tab is on screen by the time the picture is stored, or the shell has started again, nothing is typed and a toast says so. All of them carry `"warning"`.

## Predictive echo

The predictive-echo feature moves a ghost cursor as you type, before the server echoes your typing back, which hides network latency. It predicts plain ASCII characters and Backspace only, against the server's screen width. Anything else (an accented letter, Chinese or Japanese text, an emoji, Enter, Tab, an arrow key) and anything at the end of a line stops the prediction until the server's next update, because a wrong prediction is worse than a missing one. It never changes what is sent.

## Mouse reporting

A terminal application that turns on mouse tracking receives the clicks, drags and wheel gestures a user makes in the browser, as SGR reports. The pointer shows it. At rest the terminal carries a text cursor. While an application holds the mouse, the terminal and any links in it carry an arrow instead, because a click goes to that application rather than selecting text or opening the link. Shift-drag still selects and Shift-click still opens a link, following xterm's convention, so nothing becomes unreachable.

On a touchscreen, while an application tracks the mouse, a one-finger vertical swipe scrolls that application instead of the terminal's history. The swipe is sent as wheel reports, one per row of finger travel, and a quick flick keeps scrolling for a moment after the finger lifts. This works on the alternate screen of a full-screen application and on the normal screen alike. A tap reaches the application as a click, except a tap that stops a flick, which stops it without reaching the application. A press held still for 400 ms is never taken as a swipe, so a long press still selects text or opens the context menu. To reach the history while an application tracks the mouse, drag two fingers up or down together; a pinch or a twist stays the browser's. With tracking off, a swipe scrolls the history as usual.

Mouse input is best-effort, as in every terminal. A report says where the pointer is at that moment and carries nothing a receiver could use to tell it had gone stale. So a report made while the socket is down is dropped rather than delivered late against a screen that has since been repainted. Typed input keeps its delivery guarantee.

## Focus reporting

The server decides what an application is told about focus. The terminal tells the server whether its own input holds focus, and the server decides what the application hears, so several devices attached to one session cannot contradict each other. A blur that a press causes and the same gesture's click undoes is not reported, because the terminal did not lose focus.
