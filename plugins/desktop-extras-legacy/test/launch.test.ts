import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { command, mayOpen, run } from "../server/launch";

const file = (name: string) => ({ path: name, isDirectory: false });
const folder = (name: string) => ({ path: name, isDirectory: true });

test("Windows: Explorer gets a verbatim command line with only the path quoted", () => {
  const line = (...input: Parameters<typeof command>) => command(...input).args.join(" ");
  const xlsx = file("C:\\a b\\x, y & z.xlsx");
  assert.equal(line("reveal", xlsx, "win32"), '/select,"C:\\a b\\x, y & z.xlsx"');
  assert.equal(line("open", xlsx, "win32"), '"C:\\a b\\x, y & z.xlsx"');
  assert.equal(line("reveal", folder("C:\\a b"), "win32"), '"C:\\a b"');
  assert.equal(line("open", folder("C:\\"), "win32"), "C:\\");
  const explorer = command("open", xlsx, "win32", "C:\\Windows");
  assert.equal(explorer.file, "C:\\Windows\\explorer.exe");
  assert.equal(explorer.ignoreExit, true);
});

test("macOS: open gets the path as one argument", () => {
  const pdf = file("/a b/$(x);.pdf");
  assert.deepEqual(command("reveal", pdf, "darwin").args, ["-R", "/a b/$(x);.pdf"]);
  assert.deepEqual(command("open", pdf, "darwin").args, ["/a b/$(x);.pdf"]);
});

test("Explorer's exit code 1 is a success; a program that is not there is not", async () => {
  const fails = { file: process.execPath, args: ["-e", "process.exit(1)"] };
  await run({ ...fails, ignoreExit: true });
  await assert.rejects(run({ ...fails, ignoreExit: false }), /exited with 1/);
  await assert.rejects(run({ file: "/no/such/program", args: [], ignoreExit: true }), /ENOENT/);
});

test("only documents are opened; what could run is not", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "finder-links-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const platform = process.platform === "win32" ? "win32" : "darwin";
  const allowed = async (name: string) => {
    await writeFile(path.join(root, name), "");
    return mayOpen(file(path.join(root, name)), platform);
  };
  for (const name of ["a.xlsx", "b.CSV", "c.pdf", "d.docx", "e.pbix", "f.png", "g.exe.pdf"]) {
    assert.equal(await allowed(name), true, name);
  }
  for (const extension of [
    ..."xlsm xlsb docm pptm xls xlt doc dot ppt pps vsd mpp".split(" "),
    ..."exe com scr pif msi msix bat cmd ps1 psm1 vbs vbe js jse wsf wsh hta cpl reg lnk url".split(" "),
    ..."scf chm jar py pyw sh command tool app pkg dmg iso vhd appref-ms application".split(" "),
    ..."xll iqy slk rdp settingcontent-ms library-ms search-ms key webloc terminal scpt".split(" "),
  ]) {
    assert.equal(await allowed(`x.${extension}`), false, extension);
  }
  assert.equal(await allowed("no-extension"), false);

  if (platform === "win32") return; // Making links there needs a privilege.
  await symlink(path.join(root, "x.sh"), path.join(root, "disguised.pdf"));
  assert.equal(await mayOpen(file(path.join(root, "disguised.pdf")), platform), false);
  await symlink(path.join(root, "c.pdf"), path.join(root, "link.pdf"));
  assert.equal(await mayOpen(file(path.join(root, "link.pdf")), platform), true);

  await mkdir(path.join(root, "Some.app"));
  await mkdir(path.join(root, "reports"));
  await mkdir(path.join(root, "reports.2026"));
  await mkdir(path.join(root, "disguised.dir", "Contents"), { recursive: true });
  await writeFile(path.join(root, "disguised.dir", "Contents", "Info.plist"), "");
  await symlink(path.join(root, "Some.app"), path.join(root, "innocent"));
  assert.equal(await mayOpen(folder(path.join(root, "reports")), platform), true);
  assert.equal(await mayOpen(folder(path.join(root, "reports.2026")), platform), true);
  assert.equal(await mayOpen(folder(path.join(root, "Some.app")), platform), false);
  assert.equal(await mayOpen(folder(path.join(root, "disguised.dir")), platform), false);
  assert.equal(await mayOpen(folder(path.join(root, "innocent")), platform), false);
});
