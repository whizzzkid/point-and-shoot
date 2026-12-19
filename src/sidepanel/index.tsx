/// <reference lib="dom" />
/** Side-panel entry point for the active session review workspace. */

import { render } from "preact";
import { loadSettings } from "../shared/settings.ts";
import { browser, displayVersion } from "../shared/browser.ts";
import componentStyles from "../ui/components/components.css" with { type: "text" };
import { createSidePanelAgentController } from "./agent-run-controller.ts";
import { NotesPanel } from "./NotesPanel.tsx";
import { browserNotePreviewController } from "./note-preview.ts";
import { createNotesRepository } from "./repository.ts";
import historyStyles from "./history.css" with { type: "text" };
import panelStyles from "./sidepanel.css" with { type: "text" };

const styleSheet = new CSSStyleSheet();
styleSheet.replaceSync(`${componentStyles}\n${panelStyles}\n${historyStyles}`);
document.adoptedStyleSheets = [...document.adoptedStyleSheets, styleSheet];

const agentController = createSidePanelAgentController({
  permissions: browser.permissions,
  sessionStorage: browser.storage.session,
  openOptionsPage: () => browser.runtime.openOptionsPage(),
});

const root = document.getElementById("app");
if (root === null) throw new Error("sidepanel/index.html is missing #app");
render(
  <NotesPanel
    agentController={agentController}
    exportDelivery={{
      clipboard: navigator.clipboard,
      createObjectURL: (blob) => URL.createObjectURL(blob),
      downloads: browser.downloads,
      revokeObjectURL: (url) => URL.revokeObjectURL(url),
    }}
    iconSpriteUrl="/src/shared/design/icons.svg"
    loadSettings={() => loadSettings(browser.storage.local)}
    notePreview={browserNotePreviewController(browser)}
    repository={createNotesRepository(
      browser.storage.local,
      browser.storage.onChanged,
      browser.tabs,
    )}
    version={displayVersion(browser.runtime.getManifest())}
  />,
  root,
);
