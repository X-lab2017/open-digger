import { existsSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import cron from 'node-cron';
import { getLogger } from '../utils';
import getConfig from '../config';

export interface Task {
  cron: string;
  singleInstance: boolean;
  callback: (date: Date | 'manual' | 'init', args?: string[]) => Promise<void>;
}

(async () => {
  const logger = getLogger('TaskRunner');
  const config = await getConfig();

  const taskDir = join(__dirname, './tasks');
  if (!existsSync(taskDir)) {
    logger.info('Task dir not exists.');
    return;
  }

  // If a task name is passed as a CLI argument, run that task immediately
  // and ignore enable/immediate/cron config as well as all other tasks.
  const targetTaskName = process.argv[2];
  if (targetTaskName) {
    const normalizedName = targetTaskName.endsWith('.js') ? targetTaskName.slice(0, -3) : targetTaskName;
    const taskFiles = readdirSync(taskDir);
    const matchedFile = taskFiles.find(taskFile => {
      const name = taskFile.endsWith('.js') ? taskFile.slice(0, -3) : taskFile;
      return name === normalizedName;
    });
    if (!matchedFile) {
      logger.error(`Task ${normalizedName} not found in ${taskDir}.`);
      return;
    }
    const task: Task = await import(join(taskDir, matchedFile));
    if (!task.callback) {
      logger.error(`Task in ${matchedFile} is invalid.`);
      return;
    }
    logger.info(`Manually run task: ${normalizedName}`);
    try {
      await task.callback('manual', process.argv.slice(3));
      logger.info(`Task ${normalizedName} finished.`);
    } catch (e) {
      process.exitCode = 1;
      logger.error(`Error on running ${normalizedName}, e=${e}`);
    }
    return;
  }

  const enableTasks = new Set<string>(config.task.enable);
  const immediateTasks = new Set<string>(config.task.immediate);

  const taskFiles = readdirSync(taskDir);
  taskFiles.forEach(async taskFile => {
    const taskName = taskFile.endsWith('.js') ? taskFile.slice(0, -3) : taskFile;
    if (!enableTasks.has(taskName)) return;
    let path = join(taskDir, taskFile);
    if (statSync(path).isDirectory()) {
      path = join(path, 'index.js');
    }
    if (!existsSync(path)) {
      logger.error(`Task not exists for ${path}`);
      return;
    }
    const task: Task = await import(join(taskDir, taskFile));
    if (!task.cron || !task.callback) {
      logger.error(`Task in ${taskFile} is invalid.`);
      return;
    }
    const schedule = config.task.configs[taskName]?.cron ?? task.cron;
    logger.info(`Enable task: ${taskName} (${schedule})`);
    let running = false;
    cron.schedule(schedule, async t => {
      if (task.singleInstance && running) {
        logger.info(`Task ${taskName} is running, skip.`);
        return;
      }
      running = true;
      try {
        logger.info(`Start to run task: ${taskName}`);
        await task.callback(t);
        logger.info(`Task ${taskName} finished.`);
      } catch (e) {
        logger.error(`Error on running ${taskName}, e=${e}`);
      } finally {
        running = false;
      }
    }, { runOnInit: immediateTasks.has(taskName) });
  });
})();
