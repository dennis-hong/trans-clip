import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Prefer a short, curated summary. Fall back to the actual changes since the
// previous tag. Encode JSON here so quotes, Korean and line breaks survive.
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
function releaseNotes(tag) {
  const path = join("docs", "releases", tag + ".md");
  if (existsSync(path)) {
    const notes = readFileSync(path, "utf8").trim();
    if (notes) return notes;
  }
  const previous = git("tag", "--merged", "HEAD^", "--list", "v*", "--sort=-version:refname").split("\n")[0];
  const messages = git("log", "--no-merges", "--format=%s", previous ? previous + "..HEAD" : "HEAD")
    .split("\n").filter((line) => line && !/^chore: bump version/i.test(line));
  const highlights = messages.filter((line) => /^(feat|fix|perf)(\(.*\))?!?:/.test(line));
  return (highlights.length ? highlights : messages).slice(0, 5)
    .map((line) => "• " + line.replace(/^(feat|fix|perf)(\(.*\))?!?:\s*/, "")).join("\n");
}

const [directory, bundleVersion] = process.argv.slice(2);
const { GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repository } = process.env;
if (!bundleVersion || tag !== "v" + bundleVersion || !repository) {
  throw new Error("Release tag must match CFBundleShortVersionString");
}
const file = "TransClip.app.tar.gz";
const signature = readFileSync(join(directory, file + ".sig"), "utf8").trim();
if (!signature) throw new Error("Missing updater signature");
const manifest = {
  version: bundleVersion,
  notes: releaseNotes(tag),
  pub_date: new Date().toISOString(),
  platforms: {
    "darwin-aarch64": {
      signature,
      url: `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${file}`,
    },
  },
};
writeFileSync(join(directory, "latest.json"), JSON.stringify(manifest, null, 2) + "\n");
