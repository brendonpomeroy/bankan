import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  base: "./", plugins: [react()],
  build: { outDir: "../plugins/runner/ticket-ui", emptyOutDir: true, rollupOptions: { input: "runner-ticket.html" } },
});
