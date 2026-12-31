# Terminals in your app's own API

This page describes the `server` option, for a developer whose server has an API with a generated client and serves its terminals in it, through the engine's package [`terminalwire`](https://github.com/cplieger/web-terminal-engine/blob/dev/docs/terminal-api.md). A server that mounts the engine's own session routes needs none of this.

## Setting it up

Give the terminal your generated client and the live lists of your page:

```ts
import { liveLists } from "@cplieger/httpwire/lists";
import { createTerminal } from "@cplieger/web-terminal-ui";
import { presetTabbed } from "@cplieger/web-terminal-ui/presets/tabbed";
import * as calls from "./api/client.gen.js";

const lists = liveLists({
  live: calls.listsLiveEndpoint.path,
  now: calls.listsNowEndpoint.path,
  worker: "/lists-worker.js",
  onAccount: () => location.reload(),
});

createTerminal("#terminal", { features: presetTabbed, server: { calls, lists } });
```

- `calls` needs the functions that [wiregen](https://github.com/cplieger/go/tree/dev/wiregen) generates for the rows of `terminalwire`, from `terminalsAll` to `terminalsOpenCheck`. You can pass the whole module, as above, or an object with these functions alone.
- `lists` is the one `liveLists` of your page. The terminal shows two lists of its own with it, so they share your page's one connection. Build the script `@cplieger/httpwire/lists/worker` and serve it at the address you give as `worker`.
- `server` takes the place of `wsPath` and of the session API under `/api/sessions`. It needs the tabs feature, and a terminal without it does not start.

- `signedOut` is for an app where people sign in. The terminal calls it when the server ends a connection because the sign-in is over, and connects again once it resolves. Cover the page and sign the person in there. Without it an ended sign-in looks like a lost connection.
- `mayKeepLines` is for a page with a [`persistScrollback`](scrollback-persistence.md) of its own. The terminal calls it with each list it takes, and passes `false` when the server does not want lines kept in the browser. Save nothing from then on, and delete what is there. [The whole page](whole-page.md) does so by itself.

This package imports neither the client's transport nor `@cplieger/httpwire`. It only describes the shape of what you hand it, so TypeScript tells you at your build when the two do not fit.

## What the page does with it

- **The tabs are the last list that was read.** The server says when the list has changed, and the page reads it again as a whole. After sleep or a lost connection one read puts everything right.
- **What a person does is shown at once.** A new name, a closed tab or a new order stays on the page until a read has it. When the server refuses it, the page shows the list again and says why.
- **A lost answer is not a failure.** The page sends the call again, for up to eight seconds. One new terminal opens however often it is asked for, because the page chooses its id. Before a name or a move goes out again, the page reads the list, so it never undoes what another device has done since.
- **A tab keeps its id when the server restarts.** So the tab of a restored terminal stays where it is, and only its program is a new one.
- **While saved terminals come back,** the page keeps what it shows and says that it waits. It opens no terminal beside them, and what a person asks for in that time is done afterwards.
- **A refused connection** is looked into with `terminalsOpenCheck` before the page tries it again. That call also renews a cookie or a login in front of your server.

A terminal that opened after its page had gone stays, and the next page shows it.

## Leaving `server` out

Without the option nothing changes: the page speaks the engine's session API. One page can choose at its start, for example when only some of the addresses your server answers at have the API.
