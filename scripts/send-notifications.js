// Sends every text and email that's due (lib/notify.js). Render runs this every
// 5 minutes as a cron job; run it by hand with `node scripts/send-notifications.js`.
const db = require('../db');
const { sendDue } = require('../lib/notify');

async function main() {
  await db.init({ setup: false }); // the web service runs migrations, not this job
  let total = { sent: 0, skipped: 0, retrying: 0, failed: 0 };
  // Up to 50 at a time; keep going while there's a full batch.
  for (let round = 0; round < 20; round++) {
    const c = await sendDue();
    for (const k of Object.keys(total)) total[k] += c[k];
    if (c.sent + c.skipped + c.retrying + c.failed < 50) break;
  }
  console.log(`Notifications: ${total.sent} sent, ${total.skipped} skipped, ${total.retrying} to retry, ${total.failed} failed`);
  await db.close();
  if (total.failed) process.exitCode = 1;
}

main().catch(async (e) => {
  console.error('Sending notifications failed:', e.message);
  try { await db.close(); } catch (e2) { /* ignore */ }
  process.exit(1);
});
