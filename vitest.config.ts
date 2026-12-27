import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "happy-dom",
    globals: true,
    include: ["tests/**/*.test.ts"],
    environmentOptions: {
      happyDOM: {
        settings: {
          disableJavaScriptFileLoading: true,
          disableCSSFileLoading: true,
          disableIframePageLoading: true,
          disableComputedStyleRendering: true,
          // @ts-expect-error happy-dom 15 supports this flag at runtime to silence disabled file load rejections.
          handleDisabledFileLoadingAsSuccess: true
        }
      }
    }
  }
});
