import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { projectRoot } from "./coordinator-build.ts";

/** Every file baked into the SFU image. The tag is a hash of their contents, so
 * an image built from older code (for example by another branch or checkout on
 * the same Docker host) is never reused by mistake: changed code = new tag. */
export const MEDIA_IMAGE_INPUTS = [
  "services/media/Dockerfile", "services/media/package.json", "services/media/package-lock.json", "services/media/kernel.mjs",
  "coordination/wire.ts", "coordination/logical-clock.ts", "media/kernel-fence.ts",
] as const;

export function mediaImageTag(root = projectRoot): string {
  const hash = createHash("sha256");
  for (const file of MEDIA_IMAGE_INPUTS) {
    hash.update(file + "\0");
    hash.update(readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n")); // same tag on Windows and Linux checkouts
    hash.update("\0");
  }
  return `zoomclone-media:${hash.digest("hex").slice(0, 16)}`;
}

/** Builds the image for the current code only when no image with that tag exists. */
export async function ensureMediaImage(docker: (args: string[]) => Promise<string>, onBuild?: () => void): Promise<string> {
  const tag = mediaImageTag();
  try { await docker(["image", "inspect", tag]); }
  catch (error) {
    if (!/no such/i.test(String(error))) throw error;
    onBuild?.();
    await docker(["build", "--file", "services/media/Dockerfile", "--tag", tag, "."]);
  }
  return tag;
}

if (import.meta.main) {
  // `npm run build:media-image`: build (if needed) and print the tag for the current code.
  const { boundedCommand } = await import("./bounded-command.ts");
  const tag = await ensureMediaImage(args => boundedCommand("docker", args, { timeoutMs: 300000 }), () => console.error("Building the SFU image…"));
  console.log(tag);
}
