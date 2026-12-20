import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const check = (f) => spawnSync("bash", ["scripts/check-dockerfile.sh", f], { encoding: "utf8" });
test("the real Dockerfile pins its base image by digest", () => assert.equal(check("Dockerfile").status, 0));
test("a FROM without a digest is refused", () => {
  const r = check("test/fixtures/Dockerfile.unpinned");
  assert.equal(r.status, 1); assert.match(r.stdout, /not pinned by digest/);
});
test("the latest tag is refused even with a digest", () => {
  const r = check("test/fixtures/Dockerfile.latest");
  assert.equal(r.status, 1); assert.match(r.stdout, /latest tag/);
});
test("scratch and flags are handled", () => assert.equal(check("test/fixtures/Dockerfile.pinned").status, 0));
