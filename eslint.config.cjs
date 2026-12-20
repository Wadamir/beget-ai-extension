const eslint = require("@eslint/js");
const tseslint = require("typescript-eslint");

module.exports = tseslint.config(
	{ ignores: ["out/**", "node_modules/**", "media/**"] },
	eslint.configs.recommended,
	...tseslint.configs.recommended.map((config) => ({
		...config,
		rules: {
			...config.rules,
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
			],
		},
	})),
);
