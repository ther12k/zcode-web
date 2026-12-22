import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultReasoningLevel, isSolModel } from "../server/reasoning-default.mjs";

describe("defaultReasoningLevel", () => {
  it("defaults gpt-6.2-sol to max when max is declared", () => {
    assert.equal(defaultReasoningLevel("gpt-6.2-sol", ["low", "medium", "high", "max"]), "max");
    assert.equal(defaultReasoningLevel("GPT-6.2-SOL", ["low", "high", "max"], "high"), "max");
  });

  it("falls back for sol without a max level", () => {
    assert.equal(defaultReasoningLevel("gpt-6.2-sol", ["low", "high"]), "high");
    assert.equal(defaultReasoningLevel("gpt-6.2-sol", ["low", "medium"], "medium"), "medium");
  });

  it("keeps previous defaults for other models", () => {
    assert.equal(defaultReasoningLevel("deep-think-1", ["low", "high", "max"]), "high");
    assert.equal(defaultReasoningLevel("plain-1", ["disabled", "enabled"]), "enabled");
    assert.equal(defaultReasoningLevel("custom", ["alpha", "beta"]), "alpha");
    assert.equal(defaultReasoningLevel("custom", ["alpha", "beta"], "beta"), "beta");
    assert.equal(defaultReasoningLevel("custom", ["alpha", "beta"], "gone"), "alpha");
  });

  it("returns registry default or null without levels", () => {
    assert.equal(defaultReasoningLevel("gpt-6.2-sol", [], "high"), "high");
    assert.equal(defaultReasoningLevel("gpt-6.2-sol", null), null);
    assert.equal(defaultReasoningLevel("", undefined), null);
  });
});

describe("isSolModel exact identity (Astra PR68 P2)", () => {
  it("matches exact sol case-insensitively only", () => {
    assert.equal(isSolModel("gpt-6.2-sol"), true);
    assert.equal(isSolModel("GPT-6.2-SOL"), true);
    for (const id of ["gpt-6.2-solar", "custom-gpt-6.2-sol", "gpt-6.2-sol-extra", "", null]) {
      assert.equal(isSolModel(id), false, String(id));
      assert.equal(defaultReasoningLevel(id, ["low", "high", "max"]), "high");
    }
  });
});
