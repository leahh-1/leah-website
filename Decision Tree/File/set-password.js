'use strict';
/*
 * Set or change a password. There are two fixed accounts: "admin" and "user".
 *   node set-password.js admin
 *   node set-password.js user
 * Only a salted hash is stored (data/users.json), never the password itself.
 * For scripts you can pass PASSWORD=... in the environment instead of typing it.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const FILE = path.join(__dirname, 'data', 'users.json');
const name = String(process.argv[2] || '').toLowerCase();
if (name !== 'admin' && name !== 'user') { console.log('Usage: node set-password.js <admin|user>'); process.exit(1); }

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    const write = rl._writeToOutput.bind(rl);
    rl._writeToOutput = (s) => { if (!muted) write(s); };
    rl.question(question, (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
    muted = true;
  });
}

(async () => {
  let pw = process.env.PASSWORD;
  if (pw === undefined) {
    pw = await askHidden(`New password for "${name}" (at least 8 characters): `);
    const again = await askHidden('Type it again: ');
    if (pw !== again) { console.error('The two passwords do not match. Nothing was changed.'); process.exit(1); }
  }
  if (pw.length < 8) { console.error('Use at least 8 characters. Nothing was changed.'); process.exit(1); }
  if (pw.toLowerCase() === name) { console.error('The password cannot be the same as the username.'); process.exit(1); }

  const users = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {};
  const salt = crypto.randomBytes(16);
  users[name] = { role: name, salt: salt.toString('hex'), hash: crypto.scryptSync(pw, salt, 64).toString('hex'), updatedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(users, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, FILE);
  console.log(`Password saved for "${name}".`);
})();
