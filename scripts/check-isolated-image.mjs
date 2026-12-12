import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const tag = process.argv[2];
if (tag === undefined || tag === "") {
  console.error("usage: node scripts/check-isolated-image.mjs <tag>");
  process.exit(1);
}

const pinned = JSON.parse(
  readFileSync(new URL("../src/isolated-image.json", import.meta.url), "utf8"),
);
const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
if (!/^sha256:[a-f0-9]{64}$/.test(pinned.digest ?? "")) {
  console.error("src/isolated-image.json does not contain a sha256 digest");
  process.exit(1);
}

const expected = `${pinned.image}@${pinned.digest}`;
const built = await import(new URL("../dist/index.js", import.meta.url));
if (built.DEFAULT_ISOLATED_IMAGE !== expected) {
  console.error(
    `DEFAULT_ISOLATED_IMAGE is ${built.DEFAULT_ISOLATED_IMAGE}, expected ${expected}`,
  );
  process.exit(1);
}

const manifest = JSON.parse(
  execFileSync(
    "docker",
    [
      "buildx",
      "imagetools",
      "inspect",
      `${pinned.image}:${tag}`,
      "--format",
      "{{json .Manifest}}",
    ],
    { encoding: "utf8" },
  ),
);
if (manifest.digest !== pinned.digest) {
  console.error(
    `tag ${pinned.image}:${tag} resolves to ${manifest.digest}, expected ${pinned.digest}`,
  );
  process.exit(1);
}

console.log(
  `isolated image ${pinned.image}:${tag} is pinned by ${pinned.digest} (package ${pkg.version})`,
);
