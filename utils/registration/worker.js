const { classify } = require('../operationsNotices');
const { createRegistrationBridge } = require('./bridge');
const { deliverCard, steps } = require('./card');
const { onboard } = require('./onboarding');

// Only an unequivocal Discord rejection is retryable after a create/send.
// Never re-issue an invitation, thread or message to compensate for a missing receipt.
async function post(send) {
  try { return await send(); }
  catch (error) {
    return { outcome: classify(error || {}, true).status === 'ambiguous' ? 'uncertain' : 'retry' };
  }
}

function validJob(job) {
  const decimal = id => typeof id === 'string' && /^[1-9]\d*$/.test(id);
  const discord = id => typeof id === 'string' && /^\d{17,20}$/.test(id);
  if (!decimal(job.id) || typeof job.lease !== 'string' || !/^[a-f0-9]{32}$/.test(job.lease) ||
      typeof job.step !== 'string' || !Object.hasOwn(steps, job.step) || !decimal(job.pilotId) || job.pilotId.length > 15 ||
      typeof job.requestId !== 'string' || !/^\d{18}$/.test(job.requestId)) return false;
  // A restricted edit carries only claim identity and the existing receipt. Never render it as an applicant.
  if (Object.hasOwn(job, 'clearOnly')) {
    return job.clearOnly === true && job.step === 'hours' && discord(job.messageId) && Object.keys(job).length === 7;
  }
  if (typeof job.name !== 'string' || !job.name.trim() || !['pending', 'active', 'incomplete'].includes(job.status)) return false;
  if (job.step === 'registration') return true;
  if (job.step === 'hours') {
    return job.status === 'pending' && job.activatedAt == null && discord(job.messageId) &&
      (job.discordId == null || discord(job.discordId));
  }
  return decimal(job.userId) && discord(job.discordId) &&
    (job.step === 'member' ? job.status === 'pending' : job.status !== 'pending') &&
    (job.step !== 'welcome' || typeof job.existingThread === 'boolean');
}

async function processJob(context, job) {
  const { guild, bridge } = context;
  try {
    if (guild?.id !== bridge.guildId || !validJob(job)) throw new Error();
    const result = ['registration', 'hours', 'status'].includes(job.step) ?
      await deliverCard(guild, job, bridge, post) : await onboard(context, job, post);
    return { outcome: 'sent', ...result };
  } catch { return { outcome: 'retry' }; }
}

async function poll(client, db, bridge) {
  const guild = await client.guilds.fetch(bridge.guildId);
  if (guild?.id !== bridge.guildId || !guild.available) return false;
  const { job } = await bridge.call('claim');
  if (!job) return false;
  const { id, lease } = job;
  if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id) || !/^[a-f0-9]{32}$/.test(lease)) throw new Error();
  const result = await processJob({ guild, bridge, db }, job);
  await bridge.call('receipt', { id, lease, ...result });
  return result.outcome === 'sent';
}

function startRegistration(client, db) {
  const bridge = createRegistrationBridge();
  if (!bridge) return;
  let stopped = false;
  let timer;
  const run = async () => {
    let delay = 30000;
    try {
      delay = await poll(client, db, bridge) ? 1500 : 10000;
    } catch { /* Durable leases and retries live in Crew Center. Keep private data and raw errors out of logs. */ }
    if (!stopped) timer = setTimeout(run, delay).unref();
  };
  timer = setTimeout(run, 3000).unref();
  return () => { stopped = true; clearTimeout(timer); };
}

module.exports = { startRegistration, processJob, poll, validJob };
