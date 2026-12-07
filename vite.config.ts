import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  define: {
    global: "globalThis",
  },
  resolve: {
    alias: {
      buffer: "buffer",
    },
    dedupe: ["@solana/web3.js", "@anchor-lang/core", "@solana/spl-token"],
  },
  optimizeDeps: {
    include: ["buffer", "bs58", "@solana/web3.js", "@anchor-lang/core", "@solana/spl-token", "@pm-amm/sdk"],
  },
  build: {
    target: "esnext",
    sourcemap: false,
  },
});
