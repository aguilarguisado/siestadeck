// Puts a double-clickable Siesta.app on the Desktop (or in the folder given as
// the first argument), for the day you need the menu bar app and don't remember
// how to start it.
//
// It is a launcher, not a packaged build: a tiny AppleScript applet that runs
// launch.sh from this checkout and quits. Move the checkout and it has to be
// installed again, which is what the applet tells you when it can't find it.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Resvg } from "@resvg/resvg-js";

const BUNDLE_ID = "io.github.aguilarguisado.siesta.launcher";

if (process.platform !== "darwin") {
  console.error("The launcher is macOS-only, like the menu bar app.");
  process.exit(1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const launchScript = path.join(here, "launch.sh");
const brandIcon = path.resolve(here, "../../streamdeck/assets/icons/marketplace.svg");
const targetDir = path.resolve(process.argv[2] ?? path.join(os.homedir(), "Desktop"));
const target = path.join(targetDir, "Siesta.app");

const run = (cmd, args) => execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"] }).toString();
const appleString = (s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

function bundleIdOf(app) {
  try {
    return run("plutil", ["-extract", "CFBundleIdentifier", "raw", path.join(app, "Contents/Info.plist")]).trim();
  } catch {
    return null;
  }
}

// Only ever replace a launcher this script made.
if (fs.existsSync(target) && bundleIdOf(target) !== BUNDLE_ID) {
  console.error(`${target} already exists and is not a siesta launcher — leaving it alone.`);
  process.exit(1);
}

const script = `on run
  set launchScript to ${appleString(launchScript)}
  try
    do shell script "test -x " & quoted form of launchScript
  on error
    display alert "Siesta has moved" message "Nothing at " & launchScript & return & return & "Run npm run desktop:launcher from the siesta folder to make a new launcher." as critical
    return
  end try
  do shell script quoted form of launchScript & " > /dev/null 2>&1 &"
end run
`;

const work = fs.mkdtempSync(path.join(os.tmpdir(), "siesta-launcher-"));
try {
  const app = path.join(work, "Siesta.app");
  const source = path.join(work, "main.applescript");
  fs.writeFileSync(source, script);
  run("osacompile", ["-o", app, source]);

  const iconset = path.join(work, "siesta.iconset");
  fs.mkdirSync(iconset);
  const svg = fs.readFileSync(brandIcon, "utf8");
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const png = new Resvg(svg, { fitTo: { mode: "width", value: size * scale } }).render().asPng();
      fs.writeFileSync(path.join(iconset, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`), png);
    }
  }
  const resources = path.join(app, "Contents/Resources");
  run("iconutil", ["-c", "icns", iconset, "-o", path.join(resources, "applet.icns")]);
  // The compiled asset catalog outranks applet.icns, so the stock script icon
  // would win if either it or the key naming it were left behind.
  fs.rmSync(path.join(resources, "Assets.car"), { force: true });

  const plist = path.join(app, "Contents/Info.plist");
  run("plutil", ["-remove", "CFBundleIconName", plist]);
  run("plutil", ["-replace", "CFBundleIdentifier", "-string", BUNDLE_ID, plist]);
  run("plutil", ["-replace", "LSUIElement", "-bool", "true", plist]);
  // Signing in opens Terminal, and macOS asks on behalf of whoever launched us.
  run("plutil", [
    "-replace", "NSAppleEventsUsageDescription", "-string",
    "Siesta opens Terminal when you sign in to Claude.", plist,
  ]);
  // Everything above invalidated the ad-hoc signature osacompile left.
  run("codesign", ["--force", "--sign", "-", app]);

  fs.mkdirSync(targetDir, { recursive: true });
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(app, target, { recursive: true });
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

console.log(`installed ${target}`);
