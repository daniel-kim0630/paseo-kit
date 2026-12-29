import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { candidates, locate, type Platform } from "../server/locate";

const windows = (href: string, base = "D:\\work") =>
  candidates(href, base, "win32", "C:\\Users\\me");
const mac = (href: string, base = "/work") => candidates(href, base, "darwin", "/Users/me");

test("Windows: every way to write a path", () => {
  for (const [href, expected] of [
    ["out/a.xlsx", "D:\\work\\out\\a.xlsx"],
    ["..\\a%20b.xlsx", "D:\\a b.xlsx"],
    ["C:/x/a.xlsx", "C:\\x\\a.xlsx"],
    ["C:%5Cx%5Ca,b.xlsx", "C:\\x\\a,b.xlsx"],
    ["C:\\", "C:\\"],
    ["C:/x/", "C:\\x"],
    ["file:///C:/x/a%20b.xlsx", "C:\\x\\a b.xlsx"],
    ["file:///C:%5Cx%5Ca.xlsx", "C:\\x\\a.xlsx"],
    ["file://C:/x/a.xlsx", "C:\\x\\a.xlsx"],
    ["file://localhost/C:/x", "C:\\x"],
    ["file://server/share/a%20b.xlsx", "\\\\server\\share\\a b.xlsx"],
    ["file:////server/share/a.xlsx", "\\\\server\\share\\a.xlsx"],
    ["\\\\server\\share\\a.xlsx", "\\\\server\\share\\a.xlsx"],
    ["~/Downloads", "C:\\Users\\me\\Downloads"],
    ["~", "C:\\Users\\me"],
    ["한글 보고서.xlsx", "D:\\work\\한글 보고서.xlsx"],
  ] as const) {
    assert.equal(windows(href)[0], expected, href);
  }
  assert.equal(windows("/c/Users/me/a.xlsx")[0], "C:\\Users\\me\\a.xlsx", "Git Bash takes priority");
  assert.ok(windows("%5Cserver%5Cshare%5Ca.xlsx").includes("\\\\server\\share\\a.xlsx"), "Markdown");
});

test("Windows: protocol-relative URLs, device paths, reserved names, trailing dots/spaces, WebDAV and quotes are refused", () => {
  for (const href of [
    "//example.org/report.pdf",
    "//server/share/a.xlsx",
    "\\\\?\\C:\\x",
    "//./pipe/x",
    "\\\\host@SSL\\DavWWWRoot\\a.xlsx",
    "file://host@8080/a/b.xlsx",
    "file://host/DavWWWRoot/report.pdf",
    "\\\\host\\davwwwroot\\report.pdf",
    "file://host/share./a.pdf",
    "file://host/CON/a.pdf",
    "C:/x/a.txt:evil.exe",
    'C:/x/a" /root,b',
    "CON.txt",
    "C:/work/NUL",
    "C:/work/com1.log",
    "C:/work/a.txt.",
    "C:/work/a.txt ",
    "C:/work/dir /a.txt",
    "C:/work/dir./a.txt",
  ]) {
    assert.deepEqual(windows(href), [], href);
  }
  assert.ok(!windows("C:/work/a.txt%20").includes("C:\\work\\a.txt "));
  // Still percent-encoded, it is an ordinary name.
  assert.deepEqual(windows("C:/x/a%22%0Ab.txt"), ["C:\\x\\a%22%0Ab.txt"]);
});

test("macOS paths, and names with characters that mean something in a URL", () => {
  assert.deepEqual(mac("out/a%20b.pdf"), ["/work/out/a b.pdf", "/work/out/a%20b.pdf"]);
  assert.equal(mac("file:///Users/me/a.pdf")[0], "/Users/me/a.pdf");
  assert.deepEqual(mac("file://server/share/a.pdf"), []);
  assert.deepEqual(mac("Report #3.xlsx"), ["/work/Report #3.xlsx", "/work/Report "]);
  assert.ok(mac("100%.txt").includes("/work/100%.txt"));
  assert.deepEqual(candidates("a.txt", undefined, "darwin", "/Users/me"), []);
  assert.deepEqual(candidates("/a.txt", undefined, "darwin", "/Users/me"), ["/a.txt"]);
});

test("finds what is on disk", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "finder-links-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "my out"));
  for (const name of ["Report #3.xlsx", "guide.md", "50%25.txt"]) {
    await writeFile(path.join(root, "my out", name), "");
  }
  const platform = process.platform === "win32" ? "win32" : ("darwin" satisfies Platform);
  const find = async (href: string) => {
    const target = await locate(href, root, platform);
    return target && [path.relative(root, target.path), target.isDirectory];
  };
  assert.deepEqual(await find("my%20out/"), ["my out", true]);
  assert.deepEqual(await find("my%20out/Report #3.xlsx"), [
    path.join("my out", "Report #3.xlsx"),
    false,
  ]);
  assert.deepEqual(await find("my%20out/guide.md#install"), [path.join("my out", "guide.md"), false]);
  assert.deepEqual(await find("my out/50%25.txt"), [path.join("my out", "50%25.txt"), false]);
  assert.equal(await find("my out/none.txt"), null);
  assert.equal(await find("guide.md/x"), null);
  assert.equal(await find("a%00b"), null);
});
