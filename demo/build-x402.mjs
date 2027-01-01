// Bundles the official x402 packages, x402-kit.mjs and a small QR encoder for
// docs/try.html, which loads the result only when somebody uses them.
// stellar-sdk is not bundled: the page already has it as window.StellarSdk.
//
//   npm run build-x402
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const fromWindow = {
  name: "stellar-sdk-from-window",
  setup(b) {
    b.onResolve({ filter: /^@stellar\/stellar-sdk(\/.*)?$/ }, (a) => ({ path: a.path, namespace: "sdk" }));
    b.onLoad({ filter: /.*/, namespace: "sdk" }, (a) => {
      const part = a.path.split("/")[2];
      return { contents: `module.exports = window.StellarSdk${part ? `.${part}` : ""};`, loader: "js" };
    });
  },
};
const out = path.join(here, "..", "docs", "x402.js");
await build({
  stdin: { contents: 'export * from "./x402-kit.mjs"; export { default as qrcode } from "qrcode-generator";', resolveDir: here },
  banner: { js: "/* Veto Window: x402-kit.mjs (MIT) with @x402/core and @x402/stellar (Apache-2.0), zod (MIT) and qrcode-generator (MIT). Built by demo/build-x402.mjs */" },
  bundle: true, minify: true, format: "iife", globalName: "VetoX402", platform: "browser", target: "es2022",
  legalComments: "linked", plugins: [fromWindow], outfile: out,
});
console.log("Wrote docs/x402.js");
