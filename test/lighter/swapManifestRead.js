// Test preload for 6_deploy_script.js ("one manifest snapshot"), required into the script's child
// process before hardhat: every read of the manifest file after the first returns another file, as
// if a writer replaced the manifest between two reads. Inert unless both variables are set (mocha
// also loads this file as a test file in its own process, where they are not).
const fs = require("node:fs");
const path = require("node:path");

const target = process.env.LUMINA_TEST_SWAP_MANIFEST;
const replacement = process.env.LUMINA_TEST_SWAP_WITH;

if (target && replacement) {
  const readFileSync = fs.readFileSync;
  let reads = 0;
  // The loader reads through process.getBuiltinModule("node:fs"): the same module object.
  fs.readFileSync = function (file, ...rest) {
    if ((typeof file === "string" || file instanceof URL) && path.resolve(file instanceof URL ? file.pathname : file) === target) {
      reads += 1;
      if (reads > 1) return readFileSync.call(this, replacement, ...rest);
    }
    return readFileSync.call(this, file, ...rest);
  };
}
