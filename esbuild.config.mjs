import { build, context } from "esbuild";

const watch = process.argv.includes("--watch");
const options = {
  entryPoints: ["src/main.ts"],
  outfile: "main.js",
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: ["es2020", "safari15", "chrome89"],
  // Desktop-only Node modules stay external and are required lazily at runtime,
  // so mobile bundles never try to resolve them.
  external: ["obsidian", "node:fs/promises", "node:https"],
  sourcemap: watch ? "inline" : false,
  minify: false,
  logLevel: "info",
};

if (watch) await (await context(options)).watch();
else await build(options);
