import assert from "node:assert/strict";
import { test } from "node:test";
import { isLocalHref, searchableName } from "../shared/href";

test("local files and folders are taken", () => {
  for (const href of [
    "report.xlsx",
    "./out/report.xlsx",
    "../other/a%20b.csv",
    "~/Downloads",
    "/Users/me/notes.md",
    "C:/work/report.xlsx",
    "C:\\work\\report.xlsx",
    "C:%5Cwork%5Creport.xlsx",
    "\\\\server\\share\\plan.xlsx",
    "%5C%5Cserver%5Cshare",
    "file:///C:/work/a%20b.xlsx",
    "file://server/share/plan.xlsx",
    "FILE:///tmp/a.txt",
    "docs/guide.md#install",
    "C:/work/Report%20(2).xlsx",
    "C:/work/Backup%20(2)",
    "src/app.ts",
  ]) {
    assert.ok(isLocalHref(href), href);
  }
});

test("web links, other schemes and source positions are left to Paseo", () => {
  for (const href of [
    "",
    "  ",
    "#section",
    "?tab=1",
    "http://localhost:3000/a.txt",
    "https://example.com/report.xlsx",
    "HTTPS://example.com",
    "//example.org/report.pdf",
    "//server/share/plan.xlsx",
    "mailto:me@example.com",
    "tel:123",
    "javascript:alert(1)",
    "vscode://file/a.ts",
    "ms-excel:ofe|u|https://example.com/a.xlsx",
    "src/app.ts:42",
    "src/app.ts:42:7",
    "src/app.ts:42-50",
    "C:/work/app.ts:42",
    "C:%5Cwork%5Capp.ts:42",
    "file:///C:/work/app.ts:42",
    "src/app.ts#L42",
    "src/app.ts#L42-L50",
    "src/app.ts#L42C3-L50C1",
    "/work/app.ts%23L42",
    "src/app.ts(42)",
    "src/app.ts(42,7)",
    "src/app.ts line 42",
    "src/app.ts%20lines%2042-50",
    "src/app.ts:42#x",
  ]) {
    assert.ok(!isLocalHref(href), href);
  }
});

test("only names inside the workspace are searched for", () => {
  assert.equal(searchableName("./report%201.xlsx"), "report 1.xlsx");
  assert.equal(searchableName("out\\report.xlsx"), "out/report.xlsx");
  for (const href of ["/a", "~/a", "../a", "C:/a", "file:///a", "%5C%5Cserver%5Ca"]) {
    assert.equal(searchableName(href), null, href);
  }
});
