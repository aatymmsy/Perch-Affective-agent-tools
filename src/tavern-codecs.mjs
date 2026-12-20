// Both clients use the same card, preset and history rules. Only the bundled,
// allow-listed source files are compiled here. Imports are always inert data.
import { readFileSync } from 'node:fs';
import { compileFunction } from 'node:vm';
import { AsyncLocalStorage } from 'node:async_hooks';

const assets = new URL('./tavern/', import.meta.url);
const read = file => readFileSync(new URL(file, assets), 'utf8');
const archives = new AsyncLocalStorage();
const scope = { MeijuMobileTavern: { current: () => archives.getStore() } };
const browserFiles = new Map();
function publish(file, source) {
  const type = file.endsWith('.js') ? 'text/javascript' : 'text/css';
  browserFiles.set('/tavern/' + file, { source, type });
}
const codecs = ['Card','Preset','Archive','Recall','History'];
for (const suffix of [...codecs, '', 'Bundle','UI','HistoryUI','Reading']) {
  const file = 'MobileTavern' + suffix + '.js';
  const source = read(file);
  publish(file, source);
  if (codecs.includes(suffix)) compileFunction(source, ['window'], { filename: file })(scope);
}
for (const suffix of ['', 'History','Reading']) {
  const file = 'MobileTavern' + suffix + '.css';
  publish(file, read(file));
}
const worldInfo = readFileSync(new URL('./world-info.mjs', import.meta.url), 'utf8');
publish('WorldInfoEngine.js', '(() => {\n' + worldInfo.replace(/^export (?=function )/gm,'') +
  '\nwindow.MeijuWorldInfoEngine = {parseWorldInfo, applyWorldInfo};\n})();');
export const tavernAsset = path => browserFiles.get(path);
export const { MeijuTavernCard: Card, MeijuTavernPreset: Preset, MeijuTavernHistory: History,
  MeijuTavernArchive: Archive, MeijuTavernRecall: Recall } = scope;

export function prepareHistory(archive, messages, visible, end, options) {
  return archives.run({archive}, () => History.prepare(messages, visible, end, options));
}
