import { createDeepSeekIntegration as connectHarness, type HarnessOptions } from '../../../deepseek/index.js';
import { createOpenCodeClient } from '../openchamber-sessions/opencode-client.js';
import { createProjectIdFromPath } from '../projects/project-id.js';
import { isEnterpriseMode } from '../enterprise-mode.js';

export { decorateDeepSeekSession } from '../../../deepseek/index.js';

export function createDeepSeekIntegration(options: HarnessOptions) {
  let timer: NodeJS.Timeout | undefined;
  const integration = connectHarness({
    ...options, createOpenCodeClient, createProjectIdFromPath, isEnterpriseMode,
    onProjectsChanged() {
      clearTimeout(timer);
      timer = setTimeout(options.onProjectsChanged, 150);
      timer.unref();
    },
  });
  return { ...integration, stop() { clearTimeout(timer); return integration.stop(); } };
}
