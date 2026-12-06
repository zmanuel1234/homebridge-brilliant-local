// Writes src/homebridge-ui/public/ranges.js from src/ranges.ts (npm run gen:ranges).
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rangesScript } from '../src/ranges.js';

writeFileSync(fileURLToPath(new URL('../src/homebridge-ui/public/ranges.js', import.meta.url)), rangesScript());
