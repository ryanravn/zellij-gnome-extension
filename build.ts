import { $ } from "bun";
import { cp, mkdir, rm } from "fs/promises";
import { join } from "path";

const DIST = join(import.meta.dir, "dist");
const SRC = join(import.meta.dir, "src");

// Clean
await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });

// Bundle extension.ts → extension.js
// GNOME Shell needs a single extension.js with ESM imports using gi:// and resource:// protocols
// We use bun build with --external to preserve those imports as-is
const result = await Bun.build({
    entrypoints: [join(SRC, "extension.ts")],
    outdir: DIST,
    target: "browser", // Don't try to resolve node builtins
    format: "esm",
    external: ["gi://*", "resource://*"],
});

if (!result.success) {
    console.error("Build failed:");
    for (const log of result.logs) {
        console.error(log);
    }
    process.exit(1);
}

// Copy static files
await cp(join(SRC, "metadata.json"), join(DIST, "metadata.json"));
await cp(join(SRC, "stylesheet.css"), join(DIST, "stylesheet.css"));

console.log("Build complete → dist/");
