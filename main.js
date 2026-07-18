const { Plugin, PluginSettingTab, Setting, Notice, Modal } = require('obsidian');

const DEFAULT_SETTINGS = {
  fonts: [],
  textFont: '',
  interfaceFont: '',
  monospaceFont: '',
  chatBubbleFont: '',
  forceMode: false
};

const FONT_DIR = '.obsidian/fonts/uploaded';
const STYLE_ID = 'custom-font-uploader-style';

function debounce(fn, wait) {
  let timer = null;
  const debounced = (...args) => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      fn(...args);
    }, wait);
  };
  debounced.cancel = () => {
    if (timer) {
      window.clearTimeout(timer);
      timer = null;
    }
  };
  return debounced;
}

const INTERFACE_SELECTORS = [
  'body',
  '.app-container',
  '.workspace-tab-header',
  '.workspace-tab-header-inner-title',
  '.nav-folder-title-content',
  '.nav-file-title-content',
  '.modal',
  '.menu',
  '.menu-item',
  '.suggestion-item',
  '.setting-item',
  '.titlebar',
  '.status-bar',
  '.prompt',
  '.clickable-icon',
  '.ggai-detail',
  '.view-content',
  '.setting-item-name:not(.sfs-list-name)',
  'button',
  '.ggai-detail-tab',
  '.ggai-sidebar-tab',
  'textarea',
  'div[class*="ggai"]:not(.ggai-session-body):not(.ggai-session-translation):not(.ggai-chat-bubble):not(.ggai-chat-para)',
  '[class*="modal"]'
].join(', ');

const TEXT_SELECTORS = [
  '.markdown-source-view',
  '.markdown-preview-view',
  '.markdown-rendered',
  '.cm-editor',
  '.cm-content',
  '.cm-line',
  '.ggai-session-body',
  '.ggai-session-body span',
  '.ggai-session-body p',
  '.ggai-session-translation',
  '.ggai-session-translation span',
  '.ggai-session-translation p'
].join(', ');

const MONOSPACE_SELECTORS = [
  'code',
  'pre',
  '.HyperMD-codeblock',
  '.cm-inline-code',
  '.markdown-rendered code',
  '.cm-content code'
].join(', ');

const CHAT_BUBBLE_SELECTORS = [
  '.ggai-chat-bubble *',
  '.ggai-chat-para',
  '.ggai-chat-bubble p',
  '.ggai-chat-bubble:not(:focus) > p',
  '.ggai-chat-bubble:focus',
  '.ggai-chat-input'
].join(', ');

async function extractFontEntriesFromZip(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  const bytes = new Uint8Array(arrayBuffer);
  const EOCD_SIG = 0x06054b50;
  const CENTRAL_SIG = 0x02014b50;
  const LOCAL_SIG = 0x04034b50;

  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('유효한 APK/ZIP 파일이 아닙니다.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  const results = [];
  let offset = centralDirOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (view.getUint32(offset, true) !== CENTRAL_SIG) break;

    const compMethod = view.getUint16(offset + 10, true);
    const compSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const nameBytes = bytes.slice(offset + 46, offset + 46 + nameLen);
    const fileName = new TextDecoder().decode(nameBytes);

    if (/\.(ttf|otf)$/i.test(fileName) && view.getUint32(localHeaderOffset, true) === LOCAL_SIG) {
      const localNameLen = view.getUint16(localHeaderOffset + 26, true);
      const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const compressedData = bytes.slice(dataStart, dataStart + compSize);

      let fileData;
      if (compMethod === 0) {
        fileData = compressedData;
      } else if (compMethod === 8 && typeof DecompressionStream !== 'undefined') {
        fileData = await inflateRawDeflate(compressedData);
      } else {
        continue;
      }

      results.push({ name: fileName.split('/').pop(), data: fileData.buffer || fileData });
    }

    offset += 46 + nameLen + extraLen + commentLen;
  }

  return results;
}

async function inflateRawDeflate(compressedUint8) {
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([compressedUint8]).stream().pipeThrough(ds);
  const arrayBuffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(arrayBuffer);
}

module.exports = class CustomFontUploaderPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    await this.ensureFontDir();
    this.addSettingTab(new FontSettingTab(this.app, this));

    this._resourcePathCache = new Map();
    this._scheduleApplyFonts = debounce(() => this.applyFonts(), 200);

    this.applyFonts();

    this.registerEvent(this.app.workspace.on('css-change', () => this._scheduleApplyFonts()));

    this.app.workspace.onLayoutReady(() => this.applyFonts());

    this.registerInterval(
      window.setTimeout(() => this.applyFonts(), 1500)
    );
  }

  onunload() {
    if (this._scheduleApplyFonts) this._scheduleApplyFonts.cancel();
    this.removeStyle();
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async ensureFontDir() {
    const adapter = this.app.vault.adapter;
    const exists = await adapter.exists(FONT_DIR);
    if (!exists) {
      await adapter.mkdir(FONT_DIR);
    }
  }

  async addFontBuffer(originalName, arrayBuffer) {
    const adapter = this.app.vault.adapter;

    const displayName = originalName.replace(/\.(ttf|otf|woff2?|TTF|OTF|WOFF2?)$/i, '');

    const safeName = originalName.replace(/[\\/:*?"<>|]/g, '_');
    const path = `${FONT_DIR}/${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${safeName}`;
    await adapter.writeBinary(path, arrayBuffer);

    this.settings.fonts.push({ name: displayName, path });
    await this.saveSettings();
    return displayName;
  }

  async addFontFile(file) {
    const arrayBuffer = await file.arrayBuffer();
    return this.addFontBuffer(file.name, arrayBuffer);
  }

  async addFontsFromApk(file) {
    const apkBuffer = await file.arrayBuffer();
    const entries = await extractFontEntriesFromZip(apkBuffer);
    const addedNames = [];
    for (const entry of entries) {
      const name = await this.addFontBuffer(entry.name, entry.data);
      addedNames.push(name);
    }
    return addedNames;
  }

  async removeFont(fontEntry) {
    const adapter = this.app.vault.adapter;
    try {
      await adapter.remove(fontEntry.path);
    } catch (e) {
    }
    this.settings.fonts = this.settings.fonts.filter((f) => f.path !== fontEntry.path);
    if (this.settings.textFont === fontEntry.name) this.settings.textFont = '';
    if (this.settings.interfaceFont === fontEntry.name) this.settings.interfaceFont = '';
    if (this.settings.monospaceFont === fontEntry.name) this.settings.monospaceFont = '';
    if (this.settings.chatBubbleFont === fontEntry.name) this.settings.chatBubbleFont = '';
    await this.saveSettings();
    this.applyFonts();
  }

  async renameFont(fontEntry, newName) {
    const trimmed = (newName || '').trim();
    if (!trimmed || trimmed === fontEntry.name) return false;

    if (this.settings.fonts.some((f) => f !== fontEntry && f.name === trimmed)) {
      new Notice('이미 같은 이름의 폰트가 있습니다.');
      return false;
    }

    const oldName = fontEntry.name;
    fontEntry.name = trimmed;

    if (this.settings.textFont === oldName) this.settings.textFont = trimmed;
    if (this.settings.interfaceFont === oldName) this.settings.interfaceFont = trimmed;
    if (this.settings.monospaceFont === oldName) this.settings.monospaceFont = trimmed;
    if (this.settings.chatBubbleFont === oldName) this.settings.chatBubbleFont = trimmed;

    await this.saveSettings();
    this.applyFonts();
    return true;
  }

  removeStyle() {
    const el = document.getElementById(STYLE_ID);
    if (el) el.remove();
    document.body.style.removeProperty('--font-text-override');
    document.body.style.removeProperty('--font-interface-override');
    document.body.style.removeProperty('--font-monospace-override');
    this._cssVarCache = {};
  }

  applyFonts() {
    const adapter = this.app.vault.adapter;
    if (!this._resourcePathCache) this._resourcePathCache = new Map();

    let css = '';

    for (const font of this.settings.fonts) {
      let resourcePath = this._resourcePathCache.get(font.path);
      if (!resourcePath) {
        resourcePath = adapter.getResourcePath(font.path);
        this._resourcePathCache.set(font.path, resourcePath);
      }
      css += `@font-face { font-family: "${font.name}"; src: url("${resourcePath}"); font-display: swap; }\n`;
    }

    const chatBubbleFontName = this.settings.chatBubbleFont || this.settings.textFont;
    if (chatBubbleFontName) {
      css += `${CHAT_BUBBLE_SELECTORS} { font-family: "${chatBubbleFontName}" !important; }\n`;
    }

    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      document.head.appendChild(style);
    }

    this._applyCssVar('--font-text-override', this.settings.textFont ? `"${this.settings.textFont}"` : null);
    this._applyCssVar('--font-interface-override', this.settings.interfaceFont ? `"${this.settings.interfaceFont}"` : null);
    this._applyCssVar('--font-monospace-override', this.settings.monospaceFont ? `"${this.settings.monospaceFont}"` : null);

    if (this.settings.forceMode) {
      let forceCss = '';

      const themeVarOverrides = [];
      if (this.settings.interfaceFont) {
        themeVarOverrides.push(`--font-interface-theme: "${this.settings.interfaceFont}" !important;`);
      }
      if (this.settings.textFont) {
        themeVarOverrides.push(`--font-text-theme: "${this.settings.textFont}" !important;`);
      }
      if (this.settings.monospaceFont) {
        themeVarOverrides.push(`--font-monospace-theme: "${this.settings.monospaceFont}" !important;`);
      }
      if (themeVarOverrides.length > 0) {
        forceCss += `body {\n  ${themeVarOverrides.join('\n  ')}\n}\n`;
      }

      if (this.settings.interfaceFont) {
        forceCss += `${INTERFACE_SELECTORS} { font-family: "${this.settings.interfaceFont}" !important; }\n`;
      }
      if (this.settings.textFont) {
        forceCss += `${TEXT_SELECTORS} { font-family: "${this.settings.textFont}" !important; }\n`;
      }
      if (this.settings.monospaceFont) {
        forceCss += `${MONOSPACE_SELECTORS} { font-family: "${this.settings.monospaceFont}" !important; }\n`;
      }

      css += forceCss;
    }
    
    if (style.textContent !== css) {
      style.textContent = css;
    }
  }

  _applyCssVar(name, value) {
    if (this._cssVarCache === undefined) this._cssVarCache = {};
    if (this._cssVarCache[name] === value) return;
    this._cssVarCache[name] = value;
    if (value) {
      document.body.style.setProperty(name, value);
    } else {
      document.body.style.removeProperty(name);
    }
  }
};

class RenameFontModal extends Modal {
  constructor(app, currentName, onSubmit) {
    super(app);
    this.currentName = currentName;
    this.onSubmit = onSubmit;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: '폰트 이름 변경' });

    let value = this.currentName;
    const inputSetting = new Setting(contentEl).setName('새 이름').addText((text) => {
      text.setValue(this.currentName);
      text.inputEl.style.width = '100%';
      text.onChange((v) => {
        value = v;
      });
      text.inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submit();
        }
      });
      window.setTimeout(() => {
        text.inputEl.focus();
        text.inputEl.select();
      }, 0);
    });
    inputSetting.settingEl.style.padding = '0';

    const submit = () => {
      this.onSubmit(value);
      this.close();
    };

    new Setting(contentEl)
      .addButton((btn) => {
        btn.setButtonText('취소').onClick(() => this.close());
      })
      .addButton((btn) => {
        btn.setButtonText('변경').setCta().onClick(submit);
      });
  }

  onClose() {
    this.contentEl.empty();
  }
}

class FontSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Simple Font Setting' });

    new Setting(containerEl)
      .setName('폰트 파일 업로드')
      .setDesc('.ttf, .otf, .woff, .woff2 파일을 선택하면 볼트에 저장되고 아래 목록에 추가됩니다. .apk 파일을 선택하면 안에 들어있는 .ttf/.otf를 자동으로 찾아 등록합니다.')
      .addButton((btn) => {
        btn.setButtonText('파일 선택').onClick(() => {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = '.ttf,.otf,.woff,.woff2,.apk';
          input.onchange = async () => {
            const file = input.files && input.files[0];
            if (!file) return;

            if (/\.apk$/i.test(file.name)) {
              new Notice('APK에서 폰트를 찾는 중...');
              try {
                const names = await this.plugin.addFontsFromApk(file);
                if (names.length === 0) {
                  new Notice('APK 안에서 .ttf/.otf 폰트를 찾지 못했습니다.');
                } else {
                  new Notice(`폰트 ${names.length}개 추가됨: ${names.join(', ')}`);
                }
              } catch (err) {
                console.error(err);
                new Notice(`APK 처리 중 오류: ${err.message}`);
              }
            } else {
              const name = await this.plugin.addFontFile(file);
              new Notice(`폰트 추가됨: ${name}`);
            }

            this.plugin.applyFonts();
            this.display();
          };
          input.click();
        });
      });

    containerEl.createEl('h3', { text: '업로드된 폰트' });

    if (this.plugin.settings.fonts.length === 0) {
      containerEl.createEl('p', { text: '아직 업로드된 폰트가 없습니다.' });
    }

    for (const font of this.plugin.settings.fonts) {
      const setting = new Setting(containerEl)
        .setName(font.name)
        .addButton((btn) => {
          btn
            .setButtonText('이름변경')
            .onClick(() => {
              new RenameFontModal(this.app, font.name, async (newName) => {
                const renamed = await this.plugin.renameFont(font, newName);
                if (renamed) {
                  new Notice(`폰트 이름이 "${newName.trim()}"(으)로 변경되었습니다.`);
                  this.display();
                }
              }).open();
            });
        })
        .addButton((btn) => {
          btn
            .setButtonText('삭제')
            .setWarning()
            .onClick(async () => {
              await this.plugin.removeFont(font);
              this.display();
            });
        });
      setting.nameEl.className += 'sfs-list-name';
      setting.nameEl.style.fontFamily = `"${font.name}"`;
      setting.nameEl.style.fontSize = 'calc(var(--font-text-size) - 2px)';
    }

    containerEl.createEl('h3', { text: '적용할 폰트 선택' });

    const fontNames = this.plugin.settings.fonts.map((f) => f.name);
    const buildDropdown = (settingKey, label, emptyLabel = '(기본값 사용)') => {
      new Setting(containerEl).setName(label).addDropdown((drop) => {
        drop.addOption('', emptyLabel);
        fontNames.forEach((n) => drop.addOption(n, n));
        drop.setValue(this.plugin.settings[settingKey] || '');
        drop.onChange(async (value) => {
          this.plugin.settings[settingKey] = value;
          await this.plugin.saveSettings();
          this.plugin.applyFonts();
        });
      });
    };

    buildDropdown('interfaceFont', '인터페이스 폰트');
    buildDropdown('textFont', '텍스트 폰트');
    buildDropdown('monospaceFont', '모노스페이스 폰트');
    buildDropdown('chatBubbleFont', '채팅 버블 폰트', '(텍스트 폰트 기본값)');

    new Setting(containerEl)
      .setName('강제 적용')
      .setDesc('이 플러그인에서 지정한 폰트를 강제로 덮어씌웁니다. 커스텀 테마의 폰트 설정때문에 적용되지 않을 경우에만 이 설정을 켜세요.')
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.forceMode).onChange(async (value) => {
          this.plugin.settings.forceMode = value;
          await this.plugin.saveSettings();
          this.plugin.applyFonts();
        });
      });
  }
}