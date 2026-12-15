// Entry point: one strategy instance behind the kit shim.
import { runBot } from './vendor/makefun-bot.ts';
import { SprintStrategy } from './strategy.ts';

const strategy = new SprintStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
