import { execFile as execFileCallback } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { retryNetwork } from "./providers/utils.js";

const execFile = promisify(execFileCallback);

const MEGABYTE = 1024 * 1024;
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * MEGABYTE;
const MAX_TOTAL_BYTES = 20 * MEGABYTE;

export interface PromptImage {
  data: string;
  mimeType: string;
}

export interface SharedImages {
  /** Tells the cloud session how to open the images. */
  note: string;
  ref: string;
  /** Deletes the ref. A failure goes to `report`, because the turn itself is not affected. */
  remove: () => Promise<void>;
}

interface ShareOptions {
  /** How long network errors are retried. */
  budgetMs?: number;
  report?: (message: string) => Promise<void> | void;
}

export function deleteRefCommand(ref: string): string {
  return `git push origin --delete ${ref}`;
}

export function decodeImages(images: PromptImage[]): Array<{ bytes: Buffer; extension: string }> {
  if (images.length > MAX_IMAGES) throw new Error(`Attach at most ${MAX_IMAGES} images to one prompt.`);
  let total = 0;
  return images.map(({ data, mimeType }, index) => {
    const label = images.length === 1 ? "The attached image" : `Attached image ${index + 1}`;
    const extension = mimeType.toLowerCase().match(/^image\/(png|jpe?g|gif|webp)$/)?.[1];
    if (!extension) throw new Error(`${label} has the type ${mimeType || "(none)"}. Only PNG, JPEG, GIF and WebP images are supported.`);
    const base64 = data.replace(/\s+/g, "");
    if (!base64) throw new Error(`${label} is empty.`);
    const bytes = Buffer.from(base64, "base64");
    // Buffer skips what it cannot decode, so only a round trip shows that the data was valid.
    if (bytes.toString("base64").replace(/=+$/, "") !== base64.replace(/=+$/, "")) throw new Error(`${label} is not valid base64.`);
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`${label} is larger than ${MAX_IMAGE_BYTES / MEGABYTE} MB.`);
    total += bytes.length;
    if (total > MAX_TOTAL_BYTES) throw new Error(`The attached images are larger than ${MAX_TOTAL_BYTES / MEGABYTE} MB together.`);
    return { bytes, extension };
  });
}

/** What the remote or git said, without the command line that Node puts in the message. */
function gitReason(error: unknown): string {
  const { stderr = "", killed = false } = error as { stderr?: string; killed?: boolean };
  const lines = stderr.split(/\r?\n/);
  const line = lines.find((text) => /^(?:remote|ERROR): *\S|rejected\]/.test(text)) ?? lines.findLast((text) => text.startsWith("fatal: "));
  if (line) return ` (${line.trim().slice(0, 200)})`;
  return killed ? " (git timed out)" : "";
}

/**
 * `claude --cloud` takes text only. The session can read the checkout's own remote, so the images travel
 * there, encrypted, on a hidden ref: it is no branch, starts no CI run, and the key is only in the prompt.
 */
export async function shareImages(
  cwd: string,
  images: PromptImage[],
  signal: AbortSignal = new AbortController().signal,
  { budgetMs = 0, report }: ShareOptions = {},
): Promise<SharedImages> {
  const decoded = decodeImages(images);
  const id = randomBytes(8).toString("hex");
  const ref = `refs/cloud-acp/images/${id}`;
  const directory = await mkdtemp(join(tmpdir(), "cloud-acp-images-"));
  // A throwaway index builds the tree without touching the user's staged changes.
  const env = { ...process.env, GIT_INDEX_FILE: join(directory, "index") };
  const git = async (...args: string[]): Promise<string> =>
    (await execFile("git", ["-C", cwd, "-c", "user.name=cloud-acp", "-c", "user.email=cloud-acp@localhost", "-c", "commit.gpgSign=false", ...args], {
      env,
      timeout: 120_000,
      signal,
    })).stdout.trim();
  // Cleanup also runs after Stop, so it does not listen to the turn's signal.
  const remove = async (): Promise<void> => {
    try {
      await retryNetwork(
        () => execFile("git", ["-C", cwd, "push", "-q", "--no-verify", "origin", `:${ref}`], { timeout: 30_000 }),
        { signal: new AbortController().signal, budgetMs: Math.min(budgetMs, 30_000) },
      );
    } catch (error) {
      await report?.(`The encrypted images could not be removed from \`origin\`${gitReason(error)}. Delete them with \`${deleteRefCommand(ref)}\`.`);
    }
  };

  let pushing = false;
  try {
    const files: Array<{ path: string; key: string; iv: string }> = [];
    for (const [index, { bytes, extension }] of decoded.entries()) {
      const key = randomBytes(32);
      const iv = randomBytes(16);
      const cipher = createCipheriv("aes-256-ctr", key, iv);
      const file = join(directory, String(index));
      await writeFile(file, Buffer.concat([cipher.update(bytes), cipher.final()]), { mode: 0o600 });
      await git("update-index", "--add", "--cacheinfo", `100644,${await git("hash-object", "-w", "--no-filters", file)},${index}`);
      files.push({ path: `/tmp/image-${id}-${index}.${extension}`, key: key.toString("hex"), iv: iv.toString("hex") });
    }
    const commit = await git("commit-tree", "-m", "Images for a Claude Cloud prompt", await git("write-tree"));
    pushing = true;
    await retryNetwork(() => git("push", "-q", "--no-verify", "origin", `${commit}:${ref}`), { signal, budgetMs });

    // The cipher does not detect changes. The commit ID does, and no other fetch can replace it as FETCH_HEAD.
    const steps = [
      `git fetch -q origin ${ref}`,
      ...files.flatMap(({ path, key, iv }, index) => [
        `git show ${commit}:${index} > ${path}.enc`,
        `openssl enc -d -aes-256-ctr -K ${key} -iv ${iv} -in ${path}.enc -out ${path}`,
      ]),
    ];
    return {
      note:
        `(The user attached ${images.length === 1 ? "an image" : `${images.length} images`}. Before you answer, run ` +
        `\`${steps.join(" && ")}\` in the repository, then open ${files.map(({ path }) => path).join(", ")} with the Read tool.)`,
      ref,
      remove,
    };
  } catch (error) {
    if (pushing) await remove();
    signal.throwIfAborted();
    throw new Error(
      pushing
        ? `The attached images could not be pushed to \`origin\`${gitReason(error)}. Check that you can push to this repository.`
        : "The attached images could not be prepared in this checkout. Check that there is free disk space and that git can write to it.",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
