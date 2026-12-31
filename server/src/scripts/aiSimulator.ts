// Run the AI simulator as its own process (when the API runs with AI_SIMULATOR=false).
import { startSimulator } from '../ai/simulator';

const log = { info: console.log, warn: console.warn, error: console.error, debug: () => {} } as never;
startSimulator(log);
console.log('AI simulator running. Ctrl+C to stop.');
