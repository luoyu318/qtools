import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    // These contain running plugin installations and build outputs. Watching
    // them holds directory handles on Windows and prevents atomic upgrades.
    watch: { ignored: ['**/.test-data/**', '**/test-artifacts/**', '**/releases/**', '**/src-tauri/target/**'] },
  },
  envPrefix: ['VITE_', 'TAURI_ENV_'],
  build: { target: 'es2022' },
});
