import { defineConfig } from "vite";
import { publishToApi, publishToLocal, publishToPtr } from "./scripts/deploy.ts";

export default defineConfig(({ mode }) => ({
  plugins: [],
  test: {
    include: ["tests/**/*.test.ts"],
  },
  build: {
    sourcemap: true,
    minify: false,
    lib: {
      entry: "src/main.ts",
      name: "ScreepsWorldAI",
      fileName: "main",
      formats: ["umd"],
    },
    rollupOptions: {
      external: [],
      output: {
        globals: {},
      },
      plugins: [
        {
          name: "screeps-deploy",
          writeBundle: async () => {
            if (mode === "loc") await publishToLocal();
            else if (mode === "ptr") await publishToPtr();
            else if (mode === "rem") await publishToApi();
          },
        },
      ],
    },
    outDir: "dist",
    emptyOutDir: true,
  },
}));
