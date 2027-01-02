import { execFile as execFileCallback } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

export interface PromptImage {
  data: string;
  mimeType: string;
}

export interface SharedImages {
  /** Tells the cloud session how to open the images. */
  note: string;
  remove: () => Promise<void>;
}

/**
 * `claude --cloud` takes text only. The session can read the checkout's own remote, so the images travel
 * there, encrypted, on a hidden ref: it is no branch, starts no CI run, and the key is only in the prompt.
 */
export async function shareImages(cwd: string, images: PromptImage[], signal?: AbortSignal): Promise<SharedImages> {
  const git = async (...args: string[]): Promise<string> =>
    (await execFile("git", ["-C", cwd, "-c", "user.name=cloud-acp", "-c", "user.email=cloud-acp@localhost", "-c", "commit.gpgSign=false", ...args], {
      timeout: 120_000,
      signal,
    })).stdout.trim();
  const id = randomBytes(8).toString("hex");
  const ref = `refs/cloud-acp/images/${id}`;
  const directory = await mkdtemp(join(tmpdir(), "cloud-acp-images-"));
  try {
    const steps: string[] = [`git fetch -q origin ${ref}`];
    const paths: string[] = [];
    const entries: string[] = [];
    for (const [index, image] of images.entries()) {
      const key = randomBytes(32);
      const iv = randomBytes(16);
      const cipher = createCipheriv("aes-256-ctr", key, iv);
      const file = join(directory, String(index));
      await writeFile(file, Buffer.concat([cipher.update(Buffer.from(image.data, "base64")), cipher.final()]), { mode: 0o600 });
      entries.push(`100644,${await git("hash-object", "-w", "--no-filters", file)},${index}`);
      const path = `/tmp/image-${id}-${index}.${image.mimeType.match(/^image\/(png|jpeg|gif|webp)$/)?.[1] ?? "png"}`;
      steps.push(`git show FETCH_HEAD:${index} | openssl enc -d -aes-256-ctr -K ${key.toString("hex")} -iv ${iv.toString("hex")} > ${path}`);
      paths.push(path);
    }
    // A throwaway index builds the tree without touching the user's staged changes.
    const env = { ...process.env, GIT_INDEX_FILE: join(directory, "index") };
    for (const entry of entries) await execFile("git", ["-C", cwd, "update-index", "--add", "--cacheinfo", entry], { env, signal });
    const tree = (await execFile("git", ["-C", cwd, "write-tree"], { env, signal })).stdout.trim();
    const commit = await git("commit-tree", "-m", "Images for a Claude Cloud prompt", tree);
    await git("push", "-q", "--no-verify", "origin", `${commit}:${ref}`);
    return {
      note:
        `(The user attached ${images.length === 1 ? "an image" : `${images.length} images`}. Before you answer, run ` +
        `\`${steps.join(" && ")}\` in the repository, then open ${paths.join(", ")} with the Read tool.)`,
      remove: async () => {
        await execFile("git", ["-C", cwd, "push", "-q", "--no-verify", "origin", `:${ref}`], { timeout: 30_000 }).catch(() => {});
      },
    };
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(`The attached image could not be sent to the cloud session: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
