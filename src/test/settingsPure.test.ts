import assert from "node:assert/strict";
import test from "node:test";
import {
	DEFAULT_MODEL_CODE,
	FALLBACK_MODELS,
	normalizeModelDefinitions,
	pickExplicitSettingValue,
	pickSettingValue,
} from "../config/settingsPure";

test("pickSettingValue prefers workspace/folder values over global and default", () => {
	assert.equal(pickSettingValue({ defaultValue: "a", globalValue: "b" }), "b");
	assert.equal(pickSettingValue({ defaultValue: "a", globalValue: "b", workspaceValue: "c" }), "c");
	assert.equal(
		pickSettingValue({
			defaultValue: "a",
			globalValue: "b",
			workspaceValue: "c",
			workspaceFolderValue: "d",
		}),
		"d",
	);
	// Falls back to the contributed default from package.json.
	assert.equal(pickSettingValue({ defaultValue: "a" }), "a");
	assert.equal(pickSettingValue(undefined), undefined);
});

test("pickExplicitSettingValue ignores the contributed default", () => {
	assert.equal(pickExplicitSettingValue({ defaultValue: "a" }), undefined);
	assert.equal(pickExplicitSettingValue({ defaultValue: "a", workspaceValue: "c" }), "c");
	assert.equal(pickExplicitSettingValue(undefined), undefined);
});

test("normalizeModelDefinitions keeps workspace models and sanitizes entries", () => {
	const models = normalizeModelDefinitions([
		{ name: "  Local Model  ", code: " local-code ", inputPrice: 1.5, outputPrice: -2 },
		{ name: "", code: "missing-name" },
		{ name: "No Code" },
		{ name: "Duplicate", code: "local-code" },
		"not-an-object",
		null,
	]);

	// Capture the entry before deepEqual: its `asserts actual is T` signature would
	// otherwise narrow `models` to the literal type and hide the optional prices.
	const [model] = models;

	assert.deepEqual(models, [{ name: "Local Model", code: "local-code", inputPrice: 1.5 }]);
	// Invalid prices are dropped instead of being passed through as NaN/negative.
	assert.equal(model.outputPrice, undefined);
	assert.equal(model.cachedInputPrice, undefined);
});

test("normalizeModelDefinitions falls back only when nothing usable is left", () => {
	for (const value of [undefined, null, [], "text", [{}], [{ name: "x", code: " " }]]) {
		const models = normalizeModelDefinitions(value);
		assert.equal(models.length, FALLBACK_MODELS.length);
		assert.equal(models[0].code, DEFAULT_MODEL_CODE);
	}
	// The fallback is a copy, so callers cannot mutate the shared constant.
	const copied = normalizeModelDefinitions(undefined);
	copied[0].name = "mutated";
	assert.equal(FALLBACK_MODELS[0].name, "DeepSeek V4.1 Flash 1017");
});
