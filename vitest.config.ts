import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config';

export default mergeConfig(viteConfig, defineConfig({
  test: {
    // Node SDK/CLI suites run through node --test. Historical desktop fixtures
    // contain snapshots of source trees and must not become duplicate suites.
    include: ['src/**/*.{test,spec}.{ts,tsx,js,jsx}', 'plugins/**/*.{test,spec}.{ts,tsx,js,jsx}'],
  },
}));
