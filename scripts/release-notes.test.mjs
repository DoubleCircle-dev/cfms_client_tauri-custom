import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

function exportNotes(version) {
  const directory = mkdtempSync(path.join(tmpdir(), "cfms-release-notes-"));
  const files = ["release-notes.md", "updater-notes.md", "changelog-entry.md"];
  try {
    execFileSync(process.execPath, [
      "scripts/release-notes.mjs", "export", "--version", version, "--out-dir", directory,
    ]);
    return {
      release: readFileSync(path.join(directory, files[0]), "utf8"),
      updater: readFileSync(path.join(directory, files[1]), "utf8"),
    };
  } finally {
    for (const file of files) {
      try {
        unlinkSync(path.join(directory, file));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    rmdirSync(directory);
  }
}

test("a custom release can explicitly use the stable channel", () => {
  const notes = exportNotes("0.61.0-custom-0.3");
  assert.match(notes.release, /^<!-- channel: stable -->\n/);
  assert.doesNotMatch(notes.updater, /<!-- channel:/);
  assert.match(notes.release, /Linux: AppImage and deb packages\./);
});

test("custom releases without a channel override remain alpha", () => {
  const notes = exportNotes("0.60.0-custom-0.2");
  assert.match(notes.release, /^<!-- channel: alpha -->\n/);
});
