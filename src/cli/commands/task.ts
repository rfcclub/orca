import { getProjectRoot, getChangeDir } from '../utils.js';
import { skipTask } from '../../loop/skip.js';

const USAGE = 'Usage: orca task skip <name> <task-id> --reason "..."';

export async function cmdTask(args: string[]): Promise<void> {
  const [action, name, taskId] = args;
  if (action !== 'skip' || !name || !taskId || name.startsWith('--') || taskId.startsWith('--')) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const i = args.indexOf('--reason');
  const reason = i === -1 ? undefined : args[i + 1];
  if (!reason || reason.startsWith('--')) {
    console.error(`${USAGE}\n✗  --reason is required`);
    process.exitCode = 1;
    return;
  }
  try {
    const result = skipTask({ root: getProjectRoot(), changeDir: getChangeDir(name), taskId, reason });
    console.log(`✓  Skipped optional task ${result.task}: ${result.reason}`);
    console.log(`  It records no test or evidence; orca verify still needs evidence for every required scenario.`);
  } catch (error) {
    console.error(`✗  ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
