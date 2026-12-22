#!/usr/bin/env node
/*
  Reset a forgotten ApexWMS password from the server PC (for example when nobody can sign in as Admin).

  Run it ON THE SERVER, in the folder ApexWMS runs from, while ApexWMS is running:

      cd C:\ApexWMS\service
      node reset-password.cjs <e-mail or badge code> <temporary password>

  On the dev laptop (with "npm run dev" running in C:\Dev\apexwms):

      npm run reset-password -- <e-mail or badge code> <temporary password>

  The password is temporary: at the next sign-in the person must choose their own.
  The reset is written to the audit log.

  How it works: ApexWMS keeps its data in memory, so this does NOT write to SQL Server. It asks the
  running ApexWMS on this same PC (http://localhost:<PORT>) to do the reset, and proves it runs on
  the server by sending the key from the file "reset-password.key" that ApexWMS writes at every start.
*/
const fs = require('fs');
const path = require('path');

const [login, password] = process.argv.slice(2);
if (!login || !password) {
  console.log('Usage: node reset-password.cjs <e-mail or badge code> <temporary password>');
  console.log('Example: node reset-password.cjs admin@mayralab.local Temp-2026-xyz');
  process.exit(1);
}
if (password.length < 8) {
  console.error('The temporary password must be at least 8 characters.');
  process.exit(1);
}

// Port: the PORT environment variable, else PORT in .env, else 3000.
let port = Number(process.env.PORT) || 3000;
if (!process.env.PORT) try {
  const env = fs.readFileSync(path.join(process.cwd(), '.env'), 'utf8');
  const m = env.match(/^\s*PORT\s*=\s*"?(\d+)"?\s*$/m);
  if (m) port = Number(m[1]);
} catch {
  // no .env here: keep 3000
}

const keyFile = process.env.RESET_KEY_FILE || path.join(process.cwd(), 'reset-password.key');
let key;
try {
  key = fs.readFileSync(keyFile, 'utf8').trim();
} catch {
  console.error(`Cannot read ${keyFile}.`);
  console.error('Run this in the folder ApexWMS runs from (on the server: C:\\ApexWMS\\service), while ApexWMS is running.');
  console.error('If you are not an administrator on this PC, open PowerShell with "Run as administrator".');
  process.exit(1);
}

(async () => {
  let res;
  try {
    res = await fetch(`http://localhost:${port}/api/local/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Reset-Key': key },
      body: JSON.stringify({ login, password })
    });
  } catch {
    console.error(`ApexWMS does not answer at http://localhost:${port}. Start ApexWMS first, then try again.`);
    process.exit(1);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`Not reset: ${body.error || `ApexWMS answered ${res.status}`}`);
    if (res.status === 403) console.error('(If ApexWMS was restarted after this file was read, just run the command again.)');
    process.exit(1);
  }
  console.log(`Password reset for ${body.name} (${body.email}, role ${body.role}).`);
  console.log('Give them the temporary password. At their next sign-in they must choose their own.');
})();
