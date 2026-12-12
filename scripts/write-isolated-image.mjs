import { writeFileSync } from "node:fs";

const [image, digest] = process.argv.slice(2);
const imagePattern = /^[a-z0-9][a-z0-9.-]*\/[a-z0-9][a-z0-9._/-]*$/i;
const digestPattern = /^sha256:[a-f0-9]{64}$/;

if (typeof image !== "string" || !imagePattern.test(image)) {
  console.error(`invalid image reference: ${image ?? "(missing)"}`);
  process.exit(1);
}
if (typeof digest !== "string" || !digestPattern.test(digest)) {
  console.error(`invalid image digest: ${digest ?? "(missing)"}`);
  process.exit(1);
}

writeFileSync(
  new URL("../src/isolated-image.json", import.meta.url),
  `${JSON.stringify({ image, digest }, null, 2)}\n`,
);
console.log(`pinned ${image}@${digest}`);
