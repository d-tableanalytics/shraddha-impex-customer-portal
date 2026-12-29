import cron from 'node-cron';

import { readInventoryReportConfig, describeInventoryReportConfig } from '../../config/inventoryReport.js';
import { readHistoryReportConfig, describeHistoryReportConfig } from '../../config/historyReport.js';
import { runWeeklyInventoryReport } from '../inventory/inventoryReport.job.js';
import { runWeeklyHistoryReport } from '../orders/historyReport.job.js';
import { reportEnv } from '../../utils/emailConfig.js';

/**
 * The two weekly report schedules, owned here so Admin → Email Settings can
 * move them without a restart.
 *
 * The admin's values are laid over .env (utils/emailConfig.js reportEnv) and
 * read through the SAME config readers the reports always used, so a bad cron
 * expression or a missing address is refused by the same validation. Nothing
 * stored = exactly the .env behaviour.
 */

const tasks = { inventory: null, history: null };

/** Both reports' effective configuration (.env + Email Settings). */
export const effectiveReportConfigs = async () => {
  const env = await reportEnv();
  return {
    inventory: readInventoryReportConfig(env),
    history: readHistoryReportConfig(env),
  };
};

const stop = (name) => {
  try { tasks[name]?.stop?.(); } catch { /* already stopped */ }
  tasks[name] = null;
};

/**
 * (Re)register both schedules from the current settings. Called at boot and
 * after every save of the Reports tab. Never throws — a report must not be able
 * to take the portal down.
 */
export const scheduleEmailReports = async ({ describe = true } = {}) => {
  let configs;
  try {
    configs = await effectiveReportConfigs();
  } catch (err) {
    console.error('[Reports] Could not read the report settings:', err.message);
    return null;
  }

  stop('inventory');
  stop('history');

  if (describe) {
    describeInventoryReportConfig(configs.inventory);
    describeHistoryReportConfig(configs.history);
  }

  if (configs.inventory.usable) {
    tasks.inventory = cron.schedule(
      configs.inventory.schedule,
      async () => {
        console.log('[Cron] Running the weekly inventory health report...');
        // Re-read at run time so a recipient changed since scheduling is used.
        const { inventory } = await effectiveReportConfigs();
        runWeeklyInventoryReport({ trigger: 'schedule', config: inventory });
      },
      { timezone: configs.inventory.timezone },
    );
  }

  if (configs.history.usable) {
    tasks.history = cron.schedule(
      configs.history.schedule,
      async () => {
        console.log('[Cron] Running the weekly booking & indent history report...');
        const { history } = await effectiveReportConfigs();
        runWeeklyHistoryReport({ trigger: 'schedule', config: history });
      },
      { timezone: configs.history.timezone },
    );
  }

  return configs;
};

/** Unregister both schedules (shutdown, tests). */
export const stopEmailReports = () => {
  stop('inventory');
  stop('history');
};

export default { scheduleEmailReports, effectiveReportConfigs, stopEmailReports };
