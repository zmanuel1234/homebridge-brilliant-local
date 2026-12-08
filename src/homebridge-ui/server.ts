// The plugin's settings page backend (Homebridge UI): status, finding panels, and the setup steps.
import { HomebridgePluginUiServer } from '@homebridge/plugin-ui-utils';

import { realDeps, SetupRoutes } from './routes.js';

class SettingsServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    const deps = realDeps(this.homebridgeStoragePath ?? '/var/lib/homebridge');
    const plugin = deps.versions().plugin;
    deps.versions = () => ({ plugin, ui: this.homebridgeUiVersion ?? 'unknown' });
    const routes = new SetupRoutes(deps);
    this.onRequest('/status', (body: Record<string, unknown> | undefined) => routes.status(body));
    this.onRequest('/discover', () => routes.discover());
    this.onRequest('/setup-panel', (body: Record<string, unknown> | undefined) => routes.setUpPanel(body));
    this.onRequest('/report', (body: Record<string, unknown> | undefined) => routes.report(body));
    this.onRequest('/panel-lights', (body: Record<string, unknown> | undefined) => routes.panelLights(body));
    this.onRequest('/limits', () => routes.limits());
    this.onRequest('/limits-request', (body: Record<string, unknown> | undefined) => routes.limitsRequest(body));
    this.onRequest('/details', () => routes.details());
    this.onRequest('/details-request', (body: Record<string, unknown> | undefined) => routes.detailsRequest(body));
    this.onRequest('/rules', () => routes.rules());
    this.onRequest('/reset-names', () => routes.resetNames());
    this.onRequest('/rules-test', (body: Record<string, unknown> | undefined) => routes.rulesTest(body));
    this.onRequest('/tuning', () => routes.tuning());
    this.onRequest('/tuning-request', (body: Record<string, unknown> | undefined) => routes.tuningRequest(body));
    this.onRequest('/panel-self', () => routes.panelSelf());
    this.onRequest('/panel-self-request', (body: Record<string, unknown> | undefined) => routes.panelSelfRequest(body));
    this.onRequest('/backup', (body: Record<string, unknown> | undefined) => routes.backup(body));
    this.onRequest('/backup-check', (body: Record<string, unknown> | undefined) => routes.backupCheck(body));
    this.onRequest('/forget-password', (body: Record<string, unknown> | undefined) => routes.forgetPassword(body));
    this.onRequest('/remove-agent', (body: Record<string, unknown> | undefined) => routes.removeAgent(body));
    this.ready();
  }
}

(() => new SettingsServer())();
