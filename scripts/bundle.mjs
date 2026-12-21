// One composition policy for the shipped daemon and its in-process fixture.
import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const upstream = (path) => resolve(root, "upstream", path);

export function bundleComputerd({
  entryPoints,
  stdin,
  outfile,
  metafile = false,
}) {
  return build({
    entryPoints,
    stdin,
    outfile,
    metafile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["fuse-native"],
    alias: {
      "@cloudflare/dofs/testing": upstream("dofs/src/testing.ts"),
      "@cloudflare/dofs": upstream("dofs/src/index.ts"),
      "@cloudflare/computer-rpc/client": upstream("rpc/src/client.ts"),
      "@cloudflare/computer-rpc/server": upstream("rpc/src/server.ts"),
      "@cloudflare/computer-rpc/driver": upstream("rpc/src/sync-driver.ts"),
      "@cloudflare/computer-rpc/debug": upstream("rpc/src/debug.ts"),
      "@cloudflare/computer-rpc": upstream("rpc/src/index.ts"),
    },
    logLevel: "warning",
  });
}
