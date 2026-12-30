// The pictures in a paste: made small enough, sent to the host in one request, and
// answered with the paths they are stored under. The clipboard feature types those.

import type { PicturePaste, StoredPictures } from "./clipboard.js";

/** Room for the multipart framing around the files. */
const FRAMING_BYTES = 1024 * 1024;
const SEND_TIMEOUT_MS = 120_000;

/** A model that looks at a picture is billed by its pixels and is told no more by a
 *  5000 px screenshot; at 2000 px text in one is still legible. */
const LONGEST_EDGE = 2000;

const ENDINGS = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
]);

/** Options of `pictures`. */
export interface PicturesOptions {
  /** The address of your server that stores pictures. It gets one `multipart/form-data`
   *  POST with every picture of the paste in the field `files`, and answers
   *  `{ "uploaded": ["<path>", …] }`, a path for each in the same order. A 413 says that
   *  they are too large. */
  readonly url: string;
  /** The folder your server stores them in: an absolute path of letters, digits and
   *  `. _ - /`. An answer with a path that is not directly in it types nothing. */
  readonly folder: string;
  /** How many pictures of one paste are sent, 25 by default. The rest are left out, and a
   *  toast says how many. */
  readonly maxFiles?: number;
  /** The largest request your server takes, in bytes, 256 MiB by default. */
  readonly maxBytes?: number;
}

/** `pasted-2026-08-15T08-42-11.png`, in UTC, and `-2`, `-3` and so on behind the time of
 *  the later pictures of one paste. */
function nameOf(type: string, now: Date, index: number): string {
  const stamp = now.toISOString().slice(0, 19).replaceAll(":", "-");
  const nth = index > 0 ? `-${String(index + 1)}` : "";
  return `pasted-${stamp}${nth}${ENDINGS.get(type) ?? ""}`;
}

/** The picture with its longest edge in bounds and in a type every server knows. One that
 *  the browser cannot decode comes back as it is. */
async function shrink(picture: Blob): Promise<Blob> {
  const keep = ENDINGS.has(picture.type);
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

/** Every path the answer names, or null when one of them is not directly in `folder`: a
 *  path is typed into a shell, so nothing else may stand in it. */
function pathsIn(answer: unknown, folder: string, count: number): readonly string[] | null {
  const list = (answer as { readonly uploaded?: unknown } | null)?.uploaded;
  if (!Array.isArray(list) || list.length !== count) {
    return null;
  }
  const own = (path: unknown): path is string =>
    typeof path === "string" &&
    path.startsWith(`${folder}/`) &&
    /^\w[\w.-]*$/.test(path.slice(folder.length + 1));
  return list.every(own) ? list : null;
}

const FAILED: StoredPictures = { ok: false, tooLarge: false };
const TOO_LARGE: StoredPictures = { ok: false, tooLarge: true };

/** Lets a paste carry pictures: hand it to `clipboard` or to a preset as `pictures`. Each
 *  picture is stored by your server, and its path is typed at the prompt, without Enter. */
export function pictures(options: PicturesOptions): PicturePaste {
  const { url, folder, maxFiles = 25, maxBytes = 256 * 1024 * 1024 } = options;
  if (!/^(?:\/[\w-][\w.-]*)+$/.test(folder)) {
    throw new Error(`web-terminal-ui: pictures: "${folder}" is no absolute path of plain names`);
  }

  async function send(files: readonly File[], signal: AbortSignal): Promise<StoredPictures> {
    const form = new FormData();
    for (const file of files) {
      form.append("files", file, file.name);
    }
    const answer = await fetch(url, {
      method: "POST",
      body: form,
      credentials: "same-origin",
      signal: AbortSignal.any([signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]),
    });
    if (!answer.ok) {
      return answer.status === 413 ? TOO_LARGE : FAILED;
    }
    const paths = pathsIn(await answer.json(), folder, files.length);
    return paths === null ? FAILED : { ok: true, paths };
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
      const now = new Date();
      const files: File[] = [];
      for (const [i, picture] of found.entries()) {
        // Named after the bytes it has now: Safari answers a request for WebP with PNG.
        const small = await shrink(picture);
        if (!ENDINGS.has(small.type)) {
          return FAILED;
        }
        files.push(new File([small], nameOf(small.type, now, i), { type: small.type }));
      }
      if (files.reduce((sum, { size }) => sum + size, 0) > maxBytes - FRAMING_BYTES) {
        return TOO_LARGE;
      }
      try {
        return await send(files, signal);
      } catch {
        return FAILED;
      }
    },
  };
}
