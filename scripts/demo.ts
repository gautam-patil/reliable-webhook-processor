import { burst } from './burst';
import { crash } from './crash';
import { duplicate } from './duplicate';
import { finish } from './lib';
import { parallel } from './parallel';
import { permanentFailure } from './permanent-failure';
import { temporaryFailure } from './temporary-failure';

const scenarios: Record<string, () => Promise<void>> = {
  duplicate,
  'temporary-failure': temporaryFailure,
  'permanent-failure': permanentFailure,
  parallel,
  crash,
  burst,
};

async function main() {
  const picked = process.argv.slice(2);
  const names = picked.length ? picked : Object.keys(scenarios);
  for (const name of names) {
    const scenario = scenarios[name];
    if (!scenario) {
      console.error(`unknown scenario "${name}". available: ${Object.keys(scenarios).join(', ')}`);
      process.exit(1);
    }
    await scenario();
  }
  finish();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
