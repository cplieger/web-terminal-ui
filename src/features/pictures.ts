// The pictures in a paste: made small enough, sent to the host one after the other, each in a
// request of its own, and answered with the paths they are stored under. The clipboard feature
// types those.

import type { PicturePaste, StoredPictures } from "./clipboard.js";

const SEND_TIMEOUT_MS = 120_000;

/** A model that looks at a picture is billed by its pixels and is told no more by a
 *  5000 px screenshot; at 2000 px text in one is still legible. */
const LONGEST_EDGE = 2000;

const TYPES: readonly string[] = ["image/png", "image/jpeg", "image/webp"];

/** Stores one picture and answers its path, or the HTTP status of the refusal: 413 says that
 *  the picture is too large. */
export type StorePicture = (
  picture: Blob,
  signal: AbortSignal,
) => Promise<{ readonly path: string } | { readonly status: number }>;

/** Options of `pictures`. */
export interface PicturesOptions {
  /** The address of your server that stores a picture, or a function that stores it. The
   *  address gets one POST for each picture of the paste, with the picture as the body and its
   *  type as `Content-Type`, and answers `{ "path": "<path>" }`. A 413 says that it is too
   *  large. */
  readonly store: string | StorePicture;
  /** The folder your server stores them in: an absolute path of letters, digits and
   *  `. _ - /`. An answer with a path that is not directly in it types nothing. */
  readonly folder: string;
  /** How many pictures of one paste are sent, 25 by default. The rest are left out, and a
   *  toast says how many. */
  readonly maxFiles?: number;
  /** The largest picture your server takes, in bytes, 256 MiB by default. */
  readonly maxBytes?: number;
}

/** The picture with its longest edge in bounds and in a type every server knows. One that
 *  the browser cannot decode comes back as it is. */
async function shrink(picture: Blob): Promise<Blob> {
  const keep = TYPES.includes(picture.type);
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(picture);
  } catch {
    return picture;
  }
  try {
    const longest = Math.max(bitmap.width, bitmap.height);
    if (longest <= LONGEST_EDGE && keep) {
      return picture;
    }
    const scale = Math.min(1, LONGEST_EDGE / longest);
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    );
    const pen = canvas.getContext("2d");
    if (pen === null) {
      return picture;
    }
    pen.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await canvas.convertToBlob({ type: keep ? picture.type : "image/png" });
  } catch {
    return picture;
  } finally {
    bitmap.close();
  }
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** Stores pictures at `url`. */
const at =
  (url: string): StorePicture =>
  async (picture, signal) => {
    const answer = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": picture.type },
      body: picture,
      credentials: "same-origin",
      signal,
    });
    return answer.ok ? ((await answer.json()) as { path: string }) : { status: answer.status };
  };

const FAILED: StoredPictures = { ok: false, tooLarge: false };
const TOO_LARGE: StoredPictures = { ok: false, tooLarge: true };

/** Lets a paste carry pictures: hand it to `clipboard` or to a preset as `pictures`. Each
 *  picture is stored by your server, and its path is typed at the prompt, without Enter. */
export function pictures(options: PicturesOptions): PicturePaste {
  const { store, folder, maxFiles = 25, maxBytes = 256 * 1024 * 1024 } = options;
  if (!/^(?:\/[\w-][\w.-]*)+$/.test(folder)) {
    throw new Error(`web-terminal-ui: pictures: "${folder}" is no absolute path of plain names`);
  }

  const put = typeof store === "string" ? at(store) : store;

  /** The path of one stored picture, or why there is none. The path has to be directly in
   *  `folder`: it is typed into a shell, so nothing else may stand in it. */
  async function send(picture: Blob, signal: AbortSignal): Promise<string | StoredPictures> {
    const answer: unknown = await put(
      picture,
      AbortSignal.any([signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]),
    );
    const { path, status } = isObject(answer) ? answer : {};
    if (
      typeof path === "string" &&
      path.startsWith(`${folder}/`) &&
      /^\w[\w.-]*$/.test(path.slice(folder.length + 1))
    ) {
      return path;
    }
    return status === 413 ? TOO_LARGE : FAILED;
  }

  return {
    maxFiles,

    inEvent: (data) => [...(data?.files ?? [])].filter(({ type }) => type.startsWith("image/")),

    async inClipboard(clip) {
      const items = await clip.read();
      const found: Blob[] = [];
      for (const item of items) {
        const type = item.types.find((one) => one.startsWith("image/"));
        if (type !== undefined) {
          found.push(await item.getType(type));
        }
      }
      if (found.length > 0) {
        return found;
      }
      const text = items.find(({ types }) => types.includes("text/plain"));
      return text === undefined ? "" : (await text.getType("text/plain")).text();
    },

    async store(found, signal) {
      const ready: Blob[] = [];
      for (const picture of found) {
        // Judged by the type it has now: Safari answers a request for WebP with PNG.
        const small = await shrink(picture);
        if (!TYPES.includes(small.type)) {
          return FAILED;
        }
        if (small.size > maxBytes) {
          return TOO_LARGE;
        }
        ready.push(small);
      }
      const paths: string[] = [];
      try {
        // One after the other, so that the server stores them in the order of the paste.
        for (const picture of ready) {
          signal.throwIfAborted();
          const path = await send(picture, signal);
          if (typeof path !== "string") {
            return path;
          }
          paths.push(path);
        }
      } catch {
        return FAILED;
      }
      return { ok: true, paths };
    },
  };
}
