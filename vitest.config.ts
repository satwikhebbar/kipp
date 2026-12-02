import { configDefaults, defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    pool: "forks",
    include: configDefaults.include.map((pattern) => `src/${pattern}`),
    exclude: [...configDefaults.exclude, "src/__integration__/**"],
  },
})
