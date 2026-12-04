// Sends one Live Activity push by hand, for rehearsing on a device with the
// app's throwaway season (2099), which the Ceremony screen does not write to.
//
//   node rehearsal-push.js <development|production> '<winners json>' [latest category] [year]
//   node rehearsal-push.js development '{"Best Director":"Hamnet"}' "Best Director"
//
// The channel comes from local-channels.json (set one up with
// POST /api/ceremony/2099/live-activity/channels while the editor runs).
// A "Best Picture" winner ends the activity, as on the night.
const fs = require('fs');
const path = require('path');

for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
  const match = line.match(/^(APNS_[A-Z_]+)=(.*)$/);
  if (match && match[2]) process.env[match[1]] = match[2];
}
const apns = require('./apns');

const [environment, winnersJson, latestCategory, year = '2099'] = process.argv.slice(2);
if (!apns.ENVIRONMENTS.includes(environment) || !winnersJson) {
  console.error("usage: node rehearsal-push.js <development|production> '<winners json>' [latest category] [year]");
  process.exit(1);
}
const channels = JSON.parse(fs.readFileSync(path.join(__dirname, 'local-channels.json'), 'utf8'))[year] || {};
if (!channels[environment]) {
  console.error(`No ${environment} channel for ${year} in local-channels.json`);
  process.exit(1);
}

(async () => {
  const now = Math.floor(Date.now() / 1000);
  const payload = apns.buildPayload(JSON.parse(winnersJson), latestCategory || null, now);
  const result = await apns.sendBroadcast(environment, channels[environment], payload, { nowSeconds: now });
  console.log(`${payload.aps.event} (${payload.aps['content-state'].phase}):`, result.ok ? 'sent' : `failed ${result.status || ''} ${result.reason || ''}`);
  process.exit(result.ok ? 0 : 1);
})();
