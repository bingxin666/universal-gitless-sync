import { build, context } from "esbuild";

const watch = process.argv.includes("--watch");
const options = {
  entryPoints: ["src/main.ts"],
  outfile: "main.js",
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: ["es2020", "safari15", "chrome89"],
  external: ["obsidian", "node:fs/promises"],
  sourcemap: watch ? "inline" : false,
  minify: false,
  logLevel: "info",
};

if (watch) await (await context(options)).watch();
else await build(options);
