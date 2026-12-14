import js from "@eslint/js"
import sonarjs from "eslint-plugin-sonarjs"
import globals from "globals"

export default [
  { ignores: ["**/node_modules/**", "lib/unicode.js", "lib/cli.js"] },
  {
    files: ["lib/**/*.js"],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.node },
    },
    plugins: { sonarjs },
    rules: {
      ...js.configs.recommended.rules,
      "sonarjs/cognitive-complexity": ["error", 15],
    },
  },
]
