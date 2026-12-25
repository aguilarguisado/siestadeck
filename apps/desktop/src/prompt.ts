import { execFile } from "node:child_process";

/**
 * Ask for one line of text; null if the user cancels.
 *
 * Electron has no text prompt, and this app has no window to put a field in, so
 * the question goes through AppleScript. Its words travel as arguments, never
 * spliced into the script, so nothing in them can be read as code.
 */
const SCRIPT = `on run argv
  activate
  set answer to display dialog (item 2 of argv) with title (item 1 of argv) default answer "" buttons {"Cancel", "Create"} default button "Create" cancel button "Cancel"
  return text returned of answer
end run`;

export function askForText(title: string, message: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-e", SCRIPT, title, message], (err, stdout) => {
      const text = err ? "" : stdout.trim();
      resolve(text === "" ? null : text);
    });
  });
}
