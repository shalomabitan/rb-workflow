import { defineConfig } from 'vitest/config';
// Explicit opt-in: these are blocking release requirements, not deployed handlers.
export default defineConfig({ test: { include: ['pilot/native-routing/release-checks/**/*.gate.ts'] } });
