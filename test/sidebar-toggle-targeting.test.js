const assert = require("assert");

class FakeElement {
  constructor({ attrs = {}, className = "", rect, parent = null } = {}) {
    this.attrs = attrs;
    this.className = className;
    this.rect = rect || { left: 0, top: 0, width: 0, height: 0 };
    this.parentElement = parent;
    this.children = [];
    this.dataset = {};
    this.isConnected = true;
    this.textContent = attrs.textContent || "";
    if (parent) parent.children.push(this);
  }

  getAttribute(name) {
    return this.attrs[name] ?? null;
  }

  getBoundingClientRect() {
    return this.rect;
  }
}

global.HTMLElement = FakeElement;
global.window = {
  innerWidth: 1200,
  innerHeight: 800,
  getComputedStyle: () => ({ display: "flex", visibility: "visible", opacity: "1" }),
};

const body = new FakeElement();
global.document = { body, querySelectorAll: () => [] };

const { SidebarToggle } = require("../src/renderer/sidebar-toggle");
const toggle = new SidebarToggle({}, (key) => key);

const legacySettings = new FakeElement({
  attrs: { "aria-label": "Settings" },
  rect: { left: 16, top: 730, width: 32, height: 32 },
  parent: body,
});
assert.equal(toggle._isSettingsControl(legacySettings), true);

const footer = new FakeElement({
  className: "flex h-toolbar items-center gap-2 px-row-x",
  rect: { left: 0, top: 740, width: 300, height: 40 },
  parent: body,
});
const profileSlot = new FakeElement({
  className: "min-w-0 flex-1",
  rect: { left: 8, top: 745, width: 220, height: 30 },
  parent: footer,
});
const profileButton = new FakeElement({
  attrs: { "aria-label": "Abrir menu de perfil", "aria-haspopup": "menu" },
  rect: { left: 8, top: 745, width: 220, height: 30 },
  parent: profileSlot,
});
assert.equal(toggle._isSettingsControl(profileButton), true);

document.querySelectorAll = () => [profileButton];
const target = toggle._findSettingsFooterTarget();
assert.equal(target.anchor, footer);
assert.equal(target.insertAfter, profileSlot);
assert.equal(target.placement, "footer-row");

const threadMenu = new FakeElement({
  attrs: { "aria-label": "More", "aria-haspopup": "menu" },
  rect: { left: 260, top: 700, width: 32, height: 32 },
  parent: body,
});
assert.equal(toggle._isSettingsControl(threadMenu), false);

console.log("sidebar toggle targeting: ok");
