// The plugin's settings page backend (Homebridge UI): status, finding panels, and the setup steps.
import { HomebridgePluginUiServer } from '@homebridge/plugin-ui-utils';

import { realDeps, SetupRoutes } from './routes.js';

class SettingsServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    const routes = new SetupRoutes(realDeps(this.homebridgeStoragePath ?? '/var/lib/homebridge'));
    this.onRequest('/status', (body: Record<string, unknown> | undefined) => routes.status(body));
    this.onRequest('/discover', () => routes.discover());
    this.onRequest('/setup-panel', (body: Record<string, unknown> | undefined) => routes.setUpPanel(body));
    this.onRequest('/remove-agent', (body: Record<string, unknown> | undefined) => routes.removeAgent(body));
    this.ready();
  }
}

(() => new SettingsServer())();
