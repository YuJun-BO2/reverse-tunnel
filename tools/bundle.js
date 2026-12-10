'use strict';
// This project and its four vendored packages use only literal CommonJS imports.
// Resolve those once at build time. Node built-ins still use the runtime loader.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire, isBuiltin } = require('node:module');
const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'build');
fs.mkdirSync(outDir, { recursive: true });
for (const role of ['relay','client']) {
  const modules = new Map();
  function load(filename) {
    const id = path.relative(root, filename).split(path.sep).join('/');
    if (id.startsWith('../')) throw new Error('dependency outside project');
    if (modules.has(id)) return id;
    modules.set(id, '');
    const resolve = createRequire(filename).resolve;
    const code = fs.readFileSync(filename, 'utf8').replace(/^#![^\n]*\n/, '')
      .replace(/\brequire\((['"])([^'"]+)\1\)/g, (original, _quote, name) =>
        isBuiltin(name) ? original : 'load(' + JSON.stringify(load(resolve(name))) + ')');
    modules.set(id, code);
    return id;
  }
  const entry = load(path.join(root, role + '.js'));
  const functions = Array.from(modules, ([id, code]) =>
    JSON.stringify(id) + ': function(module, exports, load, require) {\n' + code + '\n}').join(',\n');
  const output = "#!/usr/bin/env node\n'use strict';\nconst factories = {\n" + functions +
    '\n};\nconst cache = new Map();\nfunction load(id) {\n' +
    '  if (cache.has(id)) return cache.get(id).exports;\n' +
    '  const mod = {exports:{}}; cache.set(id, mod);\n' +
    '  factories[id](mod, mod.exports, load, require); return mod.exports;\n}\nload(' + JSON.stringify(entry) + ');\n';
  const main = path.join(outDir, role + '.cjs');
  fs.writeFileSync(main, output, { mode:0o755 });
  fs.writeFileSync(path.join(outDir, role + '.sea.json'), JSON.stringify({
    main, output: path.join(outDir,role), disableExperimentalSEAWarning:true,
    useSnapshot:false, useCodeCache:false,
  }, null, 2));
}
