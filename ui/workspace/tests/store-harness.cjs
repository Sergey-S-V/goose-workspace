const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('../../node_modules/typescript');
const { webcrypto } = require('node:crypto');

module.exports = function createStore() {
  const source = fs.readFileSync(path.join(__dirname, '../src/store.ts'), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exportsObject = {};
  const saved = new Map();
  vm.runInNewContext(compiled, {
    exports: exportsObject, crypto: webcrypto,
    setTimeout: () => 1, clearTimeout: () => {},
    localStorage: { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) },
    require: name => {
      if (name === 'react') return { useSyncExternalStore: () => {} };
      if (name === '@tauri-apps/api/core') return { invoke: async () => ({}) };
      if (name === './agent') return { agent: {}, ext: async () => ({}) };
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  return exportsObject;
};
