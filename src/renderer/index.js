const IPC = require("../shared/ipc-channels");
const { setLanguage, t } = require("../shared/i18n");
const { SettingsUI } = require("./settings-ui");
const { SidebarToggle } = require("./sidebar-toggle");

let sidebar;

async function start(api) {
  try {
    setLanguage(await api.ipc.invoke(IPC.LANGUAGE_GET));
  } catch {
    setLanguage(navigator.language);
  }
  await new SettingsUI(api, t).register();
  sidebar = new SidebarToggle(api, t);
  await sidebar.init();
}

function stop() {
  sidebar?.destroy();
  sidebar = null;
}

module.exports = { start, stop };
