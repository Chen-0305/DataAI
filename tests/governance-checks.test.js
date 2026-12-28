"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const governanceChecks = require("../web/governance-checks.js");

test("empty input and legacy imports never invent successful checks", () => {
  const { rules, tags } = governanceChecks({ data: { last_import: null } });
  assert.deepEqual(tags, []);
  assert.deepEqual(rules.map((rule) => rule.id), ["acceptance", "duplicate", "documents", "images"]);
  for (const rule of rules) {
    assert.equal(rule.total, 0);
    assert.equal(rule.failed, 0);
    assert.equal(rule.enabled, true);
    assert.deepEqual(rule.issues, []);
  }
  const legacy = { received: 20, rejected: 2, duplicates: 12 };
  const result = governanceChecks({ data: { last_import: legacy } });
  assert.equal(result.rules[0].failed, 2);
  assert.equal(result.rules[1].total, 0);
});

test("distinguish rejected rows, batch duplicates and unchanged skips", () => {
  const batch = {
    received: 112, accepted: 0, rejected: 3, duplicates: 109, errors: ["仅展示一项"],
    trace: { counts: { batch_duplicates: 1, existing_duplicates: 108 } },
  };
  const status = { data: { orders: 108, last_import: batch } };
  const { rules } = governanceChecks(status, [], ["duplicate"]);
  assert.deepEqual(rules.slice(0, 2).map(({ total, failed, enabled, issues }) => [total, failed, enabled, issues]),
    [[112, 3, true, []], [109, 1, false, []]]);
});

test("document issues identify missing title and source once per record", () => {
  const documents = [
    { title: "销售说明", source: "sales.md" }, { title: "  ", source: "empty.md" },
    { title: "产品目录" }, { id: "no-fields" },
  ];
  const { rules } = governanceChecks({ documents });
  const check = rules.find(({ id }) => id === "documents");
  assert.equal(check.total, 4);
  assert.equal(check.failed, 3);
  assert.deepEqual(check.issues.map(({ label }) => label), ["empty.md", "产品目录", "no-fields"]);
  assert.match(check.issues[2].reason, /标题和来源/);
});

test("require both review and a nonempty official label, count each source once per image", () => {
  const images = [
    { filename: "A", review_status: "reviewed", business_tags: ["品牌", " 品牌 ", "AI"],
      suggested_tags: ["品牌", "ai", "AI"], tags: ["品牌", "品牌", "Ai", "  "] },
    { filename: "B", review_status: "pending", tags: ["AI"], suggested_tags: ["苹果"] },
    { filename: "C", review_status: "reviewed", tags: [" "] },
    { filename: "D", review_status: "none", business_tags: ["苹果"] },
  ];
  const { rules, tags } = governanceChecks({}, images);
  const check = rules.find(({ id }) => id === "images");
  assert.equal(check.total, 4);
  assert.equal(check.failed, 3);
  assert.deepEqual(check.issues.map(({ label }) => label), ["B", "C", "D"]);
  assert.match(check.issues[0].reason, /复核/);
  assert.match(check.issues[1].reason, /正式标签/);
  assert.deepEqual(tags, [
    { name: "AI", business: 1, suggested: 1, official: 2, reviewed: 1 },
    { name: "苹果", business: 1, suggested: 1, official: 0, reviewed: 0 },
    { name: "品牌", business: 1, suggested: 1, official: 1, reviewed: 1 },
  ]);
});
