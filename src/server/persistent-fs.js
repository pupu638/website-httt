// Local mode uses Node fs unchanged. Cloud mode also records durable mutations.
const fs = require('node:fs');
const persistence = require('./cloud-persistence');
module.exports = {
  ...fs,
  writeFileSync(filename, ...args) { const value = fs.writeFileSync(filename, ...args); persistence.mark(filename); return value; },
  appendFileSync(filename, content, options) { const value = fs.appendFileSync(filename, content, options); persistence.append(filename, content, options); return value; },
  renameSync(from, to) { const value = fs.renameSync(from, to); persistence.mark(from); persistence.mark(to); return value; },
  unlinkSync(filename) { const value = fs.unlinkSync(filename); persistence.mark(filename); return value; },
  rmSync(filename, options) { const value = fs.rmSync(filename, options); persistence.mark(filename); return value; }
};
