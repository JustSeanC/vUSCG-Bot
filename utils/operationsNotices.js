const { createHmac, randomBytes, createHash } = require('node:crypto');
const fetch = require('node-fetch');
const { ChannelType, ChannelFlags, OverwriteType, PermissionFlagsBits: Permissions, REST, Routes } = require('discord.js');
const { privateAudience } = require('./training/reviewCard');
const { configuredBridge, allowedQuestionAudience } = require('./training/managed');
const { replyPrefix } = require('./training/reviewQuestions');
const { findTrainingThread, instructorCanRead } = require('./training/threads');

const snowflake = value => typeof value === 'string' && /^[1-9][0-9]{15,19}$/.test(value);
const markerPattern = /^OC-[a-f0-9]{24}$/;
const trainingRequest = 'training-requested';
const trainingRequestRole = '1186042519029555330';
const questionKind = 'training-question';
const questionCapability = 'training-question-v2';
const questionTitle = 'Question from your instructor';
const pinnedTrainingNotice = kind => [trainingRequest, questionKind, 'training-assigned', 'training-next', 'training-repeat'].includes(kind);
const { validIntent, sameIntent, syncFerryPin } = require('./ferryPins');
const ferryEditCapability = 'ferry-message-edit-v1';
const pinCapability = 'ferry-message-pin-v1';
const pinDispatches = new WeakMap();
const staffCapability = 'staff-storage-v1';
const progressionCapability = 'training-progression-v1';
const appointmentCapability = 'training-appointment-dm-v1';
const appointmentKind = 'training-appointment';
const examLimitCapability = 'training-exam-limit-dm-v1';
const examLimitKind = 'training-exam-limit';
const certificateCapability = 'training-certificate-dm-v1';
const certificateKind = 'training-certificate';
const certificatePrompt = {
  title: 'Training · Certificate ready', color: 0x005e9b,
  description: 'Open Training Center → My Certificates to view or download your certificate.',
};
const directTrainingDM = kind => kind === appointmentKind || kind === examLimitKind || kind === certificateKind;
const examLimitMessages = new Set([
  'Ask your instructor to review your next steps.\nOpen Training Center → Assessments.',
  'A trainee needs your review before another attempt.\nOpen Training Center → Assessments.',
]);
const recoveryCapability = 'notice-recovery-v1';
const replacementKinds = new Set(['event-published', 'event-changed', 'event-resumed']);
const checkKinds = new Set([...replacementKinds, 'event-reminder', 'event-start', 'event-suspended', 'event-cancelled',
  'event-closed', 'mission-published', 'mission-changed', 'mission-suspended', 'mission-cancelled', 'stable-release']);
const staffKinds = new Set(['storage-capacity', 'staff-notice-test']);
const kinds = new Map([
  [ChannelType.GuildText, 'text'], [ChannelType.GuildAnnouncement, 'announcement'],
  [ChannelType.PublicThread, 'thread'], [ChannelType.AnnouncementThread, 'thread'], [ChannelType.GuildForum, 'forum'],
]);

function createNoticeBridge({ origin, secret, environment, guild, ferryPins, trainingAppointments, trainingExamLimits,
  trainingCertificates, trainingQuestions, fetchImpl = fetch }) {
  let root;
  try {
    root = new URL(origin);
    if (root.protocol !== 'https:' || root.username || root.password || root.search || root.hash || root.pathname !== '/' ||
        !/^[a-f0-9]{64}$/.test(secret ?? '') || !['internal', 'production'].includes(environment) || !snowflake(guild)) return null;
  } catch { return null; }
  let recovery = false;
  let pins = false;
  let appointments = false;
  let examLimits = false;
  let certificates = false;
  let questions = false;
  // The worker finishes each batch (including settlement retries) before polling again.
  const pinLeases = new Set();
  const leaseKey = job => job.id + ':' + job.lease;
  const bridge = async (operation, data) => {
    const leasing = ['lease', 'recovery-lease', 'pin-lease'].includes(operation);
    const pinAction = operation === 'pin-begin' || operation === 'pin-settle';
    if (!leasing && !pinAction && !['catalog', 'begin', 'settle', 'check-result'].includes(operation)) {
      throw new Error('Unknown notice operation');
    }
    const pinLease = operation === 'pin-lease';
    const has = capability => Array.isArray(data.capabilities) && data.capabilities.includes(capability);
    const recoveryLease = operation === 'recovery-lease' || (pinLease && has(recoveryCapability));
    if (leasing) {
      if (has(questionCapability) && !questions) throw new Error('Question delivery is not advertised');
      if (has(certificateCapability) && !certificates) throw new Error('Certificate delivery is not advertised');
      if (has(examLimitCapability) && !examLimits) throw new Error('Exam limit delivery is not advertised');
      if (has(appointmentCapability) && !appointments) throw new Error('Appointment delivery is not advertised');
      if (pinLease && (!pins || !has(ferryEditCapability) || !has(pinCapability))) throw new Error('Invalid pin lease');
      if (recoveryLease && !recovery) throw new Error('Notice recovery is not advertised');
      if ((!pinLease && has(pinCapability)) || (operation === 'lease' && has(recoveryCapability))) {
        throw new Error('Invalid notice operation');
      }
      // Ambiguous or failed polls cannot negotiate another upgraded lease.
      pins = false;
      appointments = false;
      examLimits = false;
      certificates = false;
      questions = false;
      recovery = false;
      pinLeases.clear();
    } else if (operation !== 'catalog') {
      const pinReceipt = ['pinOwned', 'pinAt', 'pinWarning'].some(field => data.receipt?.[field] !== undefined);
      if (pinAction !== pinLeases.has(leaseKey(data)) || (pinReceipt && operation !== 'pin-settle') ||
          (operation === 'check-result' && data.receipt?.status !== 'checked') ||
          (operation.endsWith('settle') && data.receipt?.status === 'checked')) throw new Error('Invalid notice operation');
    }
    const url = new URL(`/api/oc/v1/service/notifications/${operation}`, root);
    const body = JSON.stringify({ environment, guild, data });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString('hex');
    const signature = createHmac('sha256', secret).update(['POST', url.pathname, timestamp, nonce, body].join('\n')).digest('hex');
    const res = await fetchImpl(url, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(7500), size: 96000,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-VUSCG-Timestamp': timestamp,
        'X-VUSCG-Nonce': nonce, 'X-VUSCG-Signature': signature } });
    if (!res.ok) {
      let code;
      try { code = (await res.json())?.code; } catch { /* An unreadable failure cannot negotiate legacy behavior. */ }
      throw Object.assign(new Error(`Notice service returned ${res.status}`), {
        status: res.status, noticeServiceCode: code === 'NOTICE_INVALID' ? code : undefined,
      });
    }
    const response = await res.json();
    const questionPeer = trainingQuestions === 'true' &&
      res.headers?.get?.('X-OC-Training-Questions') === questionCapability;
    const certificatePeer = trainingCertificates === 'true' &&
      res.headers?.get?.('X-OC-Training-Certificates') === certificateCapability;
    if (leasing) {
      if (!Array.isArray(response?.deliveries) || response.deliveries.length > 5 ||
          response.deliveries.some(job => job?.kind === questionKind &&
            (!has(questionCapability) || !questionPeer || !privateTrainingJob(job))) ||
          response.deliveries.some(job => job?.kind === certificateKind &&
            (!has(certificateCapability) || !certificatePeer || !privateDMJob(job))) ||
          response.deliveries.some(job => job?.kind === appointmentKind && (!has(appointmentCapability) || !privateDMJob(job))) ||
          response.deliveries.some(job => job?.kind === examLimitKind && (!has(examLimitCapability) || !privateDMJob(job))) ||
          (!recoveryLease && response.deliveries.some(job => job?.checkOnly !== undefined ||
            job?.replacement !== undefined || job?.missingThread !== undefined))) {
        throw new Error('Invalid notice lease');
      }
      const pinJobs = response.deliveries.filter(job => job?.edit && !sameIntent(job.edit, {}));
      for (const job of pinJobs) {
        if (!pinLease || job.checkOnly !== undefined || job.replacement !== undefined || job.missingThread !== undefined) {
          throw new Error('Invalid notice lease');
        }
        editJob(job);
      }
      for (const job of pinJobs) pinLeases.add(leaseKey(job));
    }
    if (leasing || operation === 'catalog') {
      questions = questionPeer;
      certificates = certificatePeer;
      examLimits = trainingExamLimits === 'true' && res.headers?.get?.('X-OC-Training-Exam-Limits') === examLimitCapability;
      appointments = trainingAppointments === 'true' && res.headers?.get?.('X-OC-Training-Appointments') === appointmentCapability;
      pins = ferryPins === 'true' && res.headers?.get?.('X-OC-Ferry-Pins') === pinCapability;
      recovery = recoveryLease || (operation === 'catalog' && recovery) ||
        res.headers?.get?.('X-OC-Notice-Recovery') === recoveryCapability;
    }
    return response;
  };
  bridge.pinsAvailable = () => pins;
  bridge.appointmentsAvailable = () => appointments;
  bridge.examLimitsAvailable = () => examLimits;
  bridge.questionsAvailable = () => questions;
  bridge.certificatesAvailable = () => certificates;
  bridge.recoveryAvailable = () => recovery;
  return bridge;
}

async function leaseNotices(bridge) {
  const recovery = bridge.recoveryAvailable?.();
  const capabilities = [ferryEditCapability, staffCapability, progressionCapability];
  if (bridge.appointmentsAvailable?.()) capabilities.push(appointmentCapability);
  if (bridge.examLimitsAvailable?.()) capabilities.push(examLimitCapability);
  if (bridge.questionsAvailable?.()) capabilities.push(questionCapability);
  if (bridge.certificatesAvailable?.()) capabilities.push(certificateCapability);
  const versions = recovery ? [[...capabilities, recoveryCapability]] :
    [capabilities, [ferryEditCapability, staffCapability], [ferryEditCapability], []];
  if (bridge.pinsAvailable?.()) {
    return bridge('pin-lease', { capabilities: [...versions[0], pinCapability] });
  }
  for (const version of versions) {
    try {
      return await bridge(recovery ? 'recovery-lease' : 'lease', version.length ? { capabilities: version } : {});
    } catch (error) {
      // Only an explicit schema rejection may negotiate an older compatible worker contract.
      if (error.noticeServiceCode !== 'NOTICE_INVALID' || error.status !== 422 || version === versions.at(-1)) throw error;
    }
  }
}

function failure(code) {
  return Object.assign(new Error(code), { noticeFailure: code });
}

// A failed destination read before a POST is retryable. A lost POST reply is not.
class FollowUpReadFailure extends Error {}

function classify(error, sending) {
  if (error instanceof FollowUpReadFailure) return classify(error.cause, false);
  if (error.noticeFailure) return { status: 'failed', failure: error.noticeFailure };
  const status = Number(error.status ?? error.statusCode);
  const code = Number(error.code);
  if (status === 429 || typeof error.retryAfter === 'number') return { status: 'retry', failure: 'rate_limit',
    retryAfter: Math.max(1, Math.ceil(Number(error.retryAfter ?? 1000) / 1000)) };
  if (code === 50007) return { status: 'failed', failure: 'private_delivery_closed' };
  if (status === 403) return { status: 'failed', failure: 'permission_changed' };
  if (status === 404) return { status: 'failed', failure: 'destination_missing' };
  if (status === 400) return { status: 'failed', failure: 'invalid_message' };
  return sending ? { status: 'ambiguous', failure: 'uncertain_send' } : { status: 'retry', failure: 'temporary' };
}

function onlyKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key));
}

function privateDMJob(job) {
  if (job.kind === certificateKind && (!onlyKeys(job, ['id', 'lease', 'kind', 'audience', 'target', 'pilot', 'marker',
    'reconcile', 'discordThread', 'discordTarget', 'forumThread']) || !onlyKeys(job.target, ['method']) ||
    typeof job.id !== 'string' || !/^[1-9]\d{0,17}$/.test(job.id) || typeof job.lease !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(job.lease) || typeof job.pilot !== 'string' ||
    typeof job.marker !== 'string' || !markerPattern.test(job.marker))) return false;
  return job.audience === 'individual' && job.target?.method === 'dm' && job.target.id == null &&
    job.target.tag == null && job.forumThread == null && job.staff == null && job.operation === undefined &&
    job.edit === undefined && job.checkOnly === undefined && job.replacement === undefined && job.missingThread === undefined &&
    /^[1-9][0-9]{0,14}$/.test(job.pilot ?? '') && (job.reconcile === true
      ? snowflake(job.discordThread) && snowflake(job.discordTarget)
      : job.reconcile === false && job.discordThread == null && job.discordTarget == null);
}

function privateTrainingJob(job) {
  return job.audience === 'training' && job.target?.method === 'training' && job.target?.id == null &&
    job.target?.tag == null && job.forumThread == null && job.staff == null &&
    job.operation === undefined && job.edit === undefined && /^[0-9]{1,15}$/.test(job.pilot ?? '');
}

function hasNoticeMarker(footer, marker) {
  return typeof footer === 'string' && (footer === marker || footer.endsWith(' · ' + marker));
}

function recoveryJob(job) {
  const target = job.target;
  if (job.audience !== 'public' || job.operation !== undefined || job.edit !== undefined ||
      job.staff != null || job.pilot != null || job.discordThread != null || !snowflake(target?.id) ||
      (job.discordTarget != null && job.discordTarget !== target.id) ||
      !['forum', 'post'].includes(target.method) ||
      (target.tag != null && (target.method !== 'forum' || !snowflake(target.tag)))) return false;
  if (job.checkOnly === true) {
    return !job.reconcile && (job.kind === undefined || checkKinds.has(job.kind)) &&
      job.replacement === undefined && job.missingThread == null &&
      (job.forumThread == null || (target.method === 'forum' && snowflake(job.forumThread) && job.forumThread !== target.id));
  }
  return job.replacement === true && job.checkOnly === undefined && replacementKinds.has(job.kind) &&
    target.method === 'forum' && job.forumThread == null && snowflake(job.missingThread) && job.missingThread !== target.id;
}

async function dispatchNotice(bridge, discord, job) {
  if (!job || !/^\d{1,18}$/.test(job.id) || !/^[a-f0-9-]{36}$/.test(job.lease) || !markerPattern.test(job.marker) ||
      !['public', 'individual', 'training', 'beta', 'staff'].includes(job.audience) ||
      (directTrainingDM(job.kind) && !privateDMJob(job)) ||
      (pinnedTrainingNotice(job.kind) && !privateTrainingJob(job))) return;
  const identity = { id: job.id, lease: job.lease };
  if (job.checkOnly !== undefined || job.replacement !== undefined || job.missingThread !== undefined) {
    if (!recoveryJob(job)) return settle(bridge, identity, { status: 'failed', failure: 'invalid_message' });
    if (job.checkOnly) {
      const result = await discord.check(job);
      return settle(bridge, identity, { status: 'checked', failure: result });
    }
  }
  if (job.audience === 'staff' || staffKinds.has(job.kind)) {
    try { staffJob(job); }
    catch { return settle(bridge, identity, { status: 'failed', failure: 'invalid_message' }); }
  }
  if (job.operation === 'edit') {
    if (job.edit?.pinned === undefined) return dispatchEdit(bridge, discord, job, identity);
    // The backend owns durable serialization. Coalesce simultaneous callbacks for
    // the same lease in this worker so only one observes a pin and its system notice.
    if (!pinDispatches.has(discord)) pinDispatches.set(discord, new Map());
    const pending = pinDispatches.get(discord);
    const key = job.id + ':' + job.lease;
    if (!pending.has(key)) {
      pending.set(key, dispatchEdit(bridge, discord, job, identity).finally(() => pending.delete(key)));
    }
    return pending.get(key);
  }
  // An unknown operation or incomplete edit must never become a new announcement.
  if (job.operation !== undefined || job.edit !== undefined || job.kind === 'ferry-status') {
    return settle(bridge, identity, { status: 'failed', failure: 'invalid_message' });
  }
  if (job.reconcile) {
    let found;
    let problem = 'marker_not_found';
    try { found = await discord.find(job); }
    catch (error) {
      // Read failures cannot authorize a resend. Keep a useful sanitized private-route classification.
      if (job.audience === 'staff') problem = error.noticeFailure ?? (Number(error.status) === 403 ? 'permission_changed' : 'marker_not_found');
    }
    const receipt = found ? { status: 'delivered', ...found } : { status: 'ambiguous', failure: problem };
    return settle(bridge, identity, receipt);
  }
  let destination;
  try { destination = await discord.resolve(job); }
  catch (error) { return settle(bridge, identity, classify(error, false)); }
  const target = { ...identity, recipient: destination.recipient ?? null };
  if (pinnedTrainingNotice(job.kind) || directTrainingDM(job.kind)) {
    if (!snowflake(destination.channel?.id) || !snowflake(destination.recipient)) {
      return settle(bridge, identity, { status: 'failed', failure: 'thread_missing' });
    }
    target.thread = destination.channel.id;
  }
  const permit = await bridge('begin', target);
  if (permit?.state !== 'sending') return;
  let receipt;
  try { receipt = { status: 'delivered', ...await discord.send(job, destination, permit) }; }
  catch (error) { receipt = classify(error, true); }
  return settle(bridge, identity, receipt);
}

function validEdit(edit) {
  return edit && validIntent(edit) && snowflake(edit.messageId) && snowflake(edit.channelId) &&
    Number.isInteger(edit.revision) && edit.revision > 0 && edit.revision <= 1000000000 &&
    typeof edit.digest === 'string' && /^[a-f0-9]{64}$/.test(edit.digest);
}

function editJob(job) {
  if (job.operation !== 'edit' || job.kind !== 'ferry-status' || job.audience !== 'public' || !validEdit(job.edit) ||
      !snowflake(job.target?.id) || !['post', 'forum'].includes(job.target?.method)) throw failure('invalid_message');
}

function editFailure(error, sending = false, reconcile = false) {
  const receipt = classify(error, sending);
  if (receipt.failure === 'uncertain_send') receipt.failure = 'uncertain_edit';
  if (reconcile) {
    receipt.status = 'ambiguous';
    delete receipt.retryAfter;
  }
  return receipt;
}

async function dispatchEdit(bridge, discord, job, identity) {
  const pin = job.edit?.pinned !== undefined;
  const finish = receipt => settle(bridge, identity, receipt, pin);
  try { editJob(job); }
  catch (error) { return finish(editFailure(error, false, !!job.reconcile)); }
  if (job.reconcile) {
    let receipt;
    try { receipt = { status: 'delivered', ...await discord.findEdit(job) }; }
    catch (error) { receipt = editFailure(error, false, true); }
    return finish(receipt);
  }
  try { await discord.resolveEdit(job); }
  catch (error) { return finish(editFailure(error)); }
  const permit = await bridge(pin ? 'pin-begin' : 'begin', { ...identity, recipient: null });
  if (permit?.state !== 'sending') return;
  let receipt;
  try { receipt = { status: 'delivered', ...await discord.edit(job, permit) }; }
  catch (error) { receipt = editFailure(error, true); }
  return finish(receipt);
}

async function settle(bridge, identity, receipt, pin = false) {
  const command = { ...identity, receipt };
  const operation = pin ? 'pin-settle' : receipt.status === 'checked' ? 'check-result' : 'settle';
  try { return await bridge(operation, command); }
  catch { return bridge(operation, command); }
}

function allowedPayload(message, job) {
  const { embed, content, mentions } = message ?? {};
  // The private prompt cannot be routed through an appointment or a generic channel job.
  if (job.kind === certificateKind) {
    if (!onlyKeys(message, ['content', 'mentions', 'embed']) || !onlyKeys(mentions, ['users', 'roles']) ||
        !onlyKeys(embed, ['title', 'description', 'color', 'footer']) || embed.footer?.text !== job.marker ||
        embed.title !== certificatePrompt.title || embed.description !== certificatePrompt.description ||
        embed.color !== certificatePrompt.color) throw failure('invalid_message');
  } else if (embed?.title === certificatePrompt.title || embed?.description === certificatePrompt.description) {
    throw failure('invalid_message');
  }
  const authorized = role => snowflake(role);
  if (!embed || typeof embed.title !== 'string' || typeof content !== 'string' || !embed.footer?.text?.endsWith(job.marker) ||
      !Array.isArray(mentions?.roles) || mentions.roles.length > 5 || !mentions.roles.every(authorized) ||
      !Array.isArray(mentions.users) || mentions.users.length > 1 || !mentions.users.every(snowflake) ||
      (job.kind === trainingRequest ? (job.audience !== 'training' || mentions.roles.length !== 1 ||
        mentions.roles[0] !== trainingRequestRole) :
        (job.audience === 'individual' || job.audience === 'training') && mentions.roles.length > 0) ||
      (job.audience !== 'individual' && mentions.users.length > 0)) throw failure('invalid_message');
  if (content !== [...mentions.roles.map(id => `<@&${id}>`), ...mentions.users.map(id => `<@${id}>`)].join(' ')) throw failure('invalid_message');
  if (directTrainingDM(job.kind)) {
    if (!privateDMJob(job) || mentions.users.length || embed.footer.text !== job.marker ||
        !embed.title.startsWith('Training · ') || !embed.description ||
        /@|<#/.test(JSON.stringify(embed))) throw failure('invalid_message');
    canonicalEmbed(embed);
    // No author-supplied text, identity, score, evidence link or answer may enter these DMs.
    if (job.kind === examLimitKind && (embed.title !== 'Training · Exam attempt limit reached' ||
        !examLimitMessages.has(embed.description) || embed.color !== 0x005e9b || embed.fields !== undefined)) {
      throw failure('invalid_message');
    }
  }
  if (job.audience === 'staff') {
    staffJob(job);
    if (embed.footer.text !== job.marker || JSON.stringify(mentions.roles) !== JSON.stringify(job.staff.pingRoles)) throw failure('invalid_message');
    canonicalEmbed(embed);
  }
  return { content, embeds: [embed], allowed_mentions: { parse: [], users: mentions.users, roles: mentions.roles, replied_user: false } };
}

function staffJob(job) {
  const access = job.staff?.accessRoles;
  const pings = job.staff?.pingRoles;
  if (job.audience !== 'staff' || !staffKinds.has(job.kind) || job.operation !== undefined || job.edit !== undefined ||
      job.target?.method !== 'post' || !snowflake(job.target.id) || job.target.tag != null || job.forumThread != null || job.pilot != null ||
      !Array.isArray(access) || access.length < 1 || access.length > 16 || !access.every(snowflake) || new Set(access).size !== access.length ||
      !Array.isArray(pings) || pings.length > 1 || pings.some(id => !access.includes(id)) ||
      (job.kind === 'staff-notice-test' && pings.length)) throw failure('invalid_message');
}

function staffAccessProof(room, roles, botId, owner, dynoAccess) {
  const proof = { version: 1, everyoneDenied: false, memberAccess: false, ownerCovered: false, complete: false, roles: [] };
  const overwrites = room.permissionOverwrites?.cache;
  if (room.type !== ChannelType.GuildText || !roles || typeof roles.values !== 'function' || roles.size < 1 || roles.size > 300 ||
      !overwrites || typeof overwrites.values !== 'function' || overwrites.size > 250 || !owner?.roles?.cache ||
      owner.roles.cache.size > 300 || !roles.has(room.guildId)) return proof;
  const everyone = overwrites.get(room.guildId);
  proof.everyoneDenied = everyone?.type === OverwriteType.Role &&
    everyone.deny?.has(Permissions.ViewChannel, false) === true && everyone.allow?.has(Permissions.ViewChannel, false) === false &&
    roles.get(room.guildId)?.permissions?.has(Permissions.Administrator) === false;
  for (const item of overwrites.values()) {
    if (!snowflake(item.id) || ![OverwriteType.Role, OverwriteType.Member].includes(item.type) ||
        typeof item.allow?.has !== 'function' || typeof item.deny?.has !== 'function' ||
        (item.type === OverwriteType.Role && !roles.has(item.id))) return proof;
    if (item.type === OverwriteType.Member && item.id !== botId && item.allow.has(Permissions.ViewChannel, false)) proof.memberAccess = true;
  }
  for (const role of roles.values()) {
    if (!snowflake(role.id) || typeof role.permissions?.has !== 'function') return proof;
    if (role.id === room.guildId || (role.managed && role.tags?.botId === botId)) continue;
    const visible = overwrites.get(role.id)?.allow.has(Permissions.ViewChannel, false);
    const admin = role.permissions.has(Permissions.Administrator);
    // Owner approval covers Dyno's existing guild-wide access only. A direct channel grant still counts.
    if (admin && !visible && role.managed === true && snowflake(role.tags?.botId) && snowflake(room.guildId) &&
        snowflake(room.id) && dynoAccess === `${room.guildId}:${room.id}:${role.id}:${role.tags.botId}`) continue;
    if (admin || visible) proof.roles.push(role.id);
  }
  if (proof.roles.length > 32) { proof.roles = []; return proof; }
  proof.roles.sort();
  proof.ownerCovered = proof.roles.some(id => owner.roles.cache.has(id));
  proof.complete = true;
  return proof;
}

function staffProofAllows(proof, access) {
  return proof.complete && proof.everyoneDenied && !proof.memberAccess && proof.ownerCovered &&
    JSON.stringify(proof.roles) === JSON.stringify([...access].sort());
}

function canonicalEmbed(input, { observed = false } = {}) {
  const embed = typeof input?.toJSON === 'function' ? input.toJSON() : input;
  const keys = ['type', 'title', 'description', 'color', 'footer', 'fields'];
  if (observed && Object.hasOwn(embed ?? {}, 'content_scan_version')) {
    // Discord reports the scan version in REST responses and fetched SDK embeds.
    if (!Number.isSafeInteger(embed.content_scan_version) || embed.content_scan_version < 0) throw failure('invalid_message');
    keys.push('content_scan_version');
  }
  if (!embed || Object.keys(embed).some(key => !keys.includes(key)) ||
      typeof embed.title !== 'string' || (embed.description !== undefined && typeof embed.description !== 'string') ||
      (embed.color !== undefined && (!Number.isInteger(embed.color) || embed.color < 0 || embed.color > 0xffffff)) ||
      typeof embed.footer?.text !== 'string' || Object.keys(embed.footer).some(key => key !== 'text') ||
      (embed.fields !== undefined && (!Array.isArray(embed.fields) || embed.fields.length > 25))) throw failure('invalid_message');
  const fields = (embed.fields ?? []).map(field => {
    if (!field || Object.keys(field).some(key => !['name', 'value', 'inline'].includes(key)) ||
        typeof field.name !== 'string' || typeof field.value !== 'string' ||
        (field.inline !== undefined && typeof field.inline !== 'boolean')) throw failure('invalid_message');
    return { name: field.name, value: field.value, inline: field.inline ?? false };
  });
  return { title: embed.title, description: embed.description ?? '', color: embed.color ?? null,
    footer: embed.footer.text, fields };
}

function editPayload(message, job, edit) {
  if (!message || message.content !== '' || !Array.isArray(message.mentions?.roles) || message.mentions.roles.length ||
      !Array.isArray(message.mentions.users) || message.mentions.users.length ||
      message.embed?.footer?.text !== `${job.marker}\nFerry update ${edit.revision}`) throw failure('invalid_message');
  canonicalEmbed(message.embed);
  return { content: '', embeds: [message.embed], allowed_mentions: { parse: [], roles: [], users: [], replied_user: false } };
}

function observedRevision(message, marker) {
  if (!Array.isArray(message.embeds) || message.embeds.length !== 1) throw failure('message_changed');
  const footer = message.embeds[0].footer?.text;
  if (typeof footer !== 'string') throw failure('message_changed');
  const suffix = footer.match(/^OC-[a-f0-9]{24}\nFerry update ([1-9][0-9]{0,9})$/);
  if (suffix && footer.startsWith(`${marker}\n`) && Number(suffix[1]) <= 1000000000) return Number(suffix[1]);
  if (footer === marker || footer.endsWith(` · ${marker}`)) return 0;
  throw failure('message_changed');
}

function matchesEdit(message, payload) {
  try {
    return message.content === payload.content && message.embeds?.length === 1 &&
      JSON.stringify(canonicalEmbed(message.embeds[0], { observed: true })) === JSON.stringify(canonicalEmbed(payload.embeds[0]));
  } catch { return false; }
}

function matchesPrivateNotice(message, job) {
  const embed = message.embeds[0];
  if (job.kind === certificateKind) {
    return !(message.attachments?.size ?? message.attachments?.length) && !message.components?.length &&
      !(message.stickers?.size ?? message.sticker_items?.length) && (!embed?.type || embed.type === 'rich') &&
      matchesEdit(message, { content: '', embeds: [{ ...certificatePrompt, footer: { text: job.marker } }] });
  }
  if (job.kind === examLimitKind) {
    return embed.footer?.text === job.marker && embed.title === 'Training · Exam attempt limit reached' &&
      examLimitMessages.has(embed.description) && !message.content && !embed.fields?.length;
  }
  return hasNoticeMarker(embed.footer?.text, job.marker);
}

async function resolveLinkedRecipient(db, guild, pilot) {
  if (!/^\d{1,15}$/.test(pilot ?? '')) throw failure('recipient_unlinked');
  const [rows] = await db.query(`SELECT CAST(l.discord_id AS CHAR) AS id FROM discord_links l
    JOIN users u ON u.pilot_id = l.pilot_id AND u.deleted_at IS NULL
    WHERE l.pilot_id = ? AND (SELECT COUNT(*) FROM discord_links r WHERE r.discord_id = l.discord_id) = 1 LIMIT 2`, [pilot]);
  if (rows.length !== 1 || !snowflake(rows[0].id)) throw failure('recipient_unlinked');
  const recipient = await guild.members.fetch({ user: rows[0].id, force: true });
  if (recipient?.id !== rows[0].id) throw failure('recipient_unlinked');
  return recipient.id;
}

function verifyDirectChannel(room, recipient) {
  if (room?.type !== ChannelType.DM || room.guildId != null || !snowflake(room.id) ||
      room.recipientId !== recipient) throw failure('recipient_unlinked');
}

function trainingControls(job, origin, questionId) {
  if (job.kind === questionKind) {
    if (!/^[a-f0-9]{32}$/.test(questionId ?? '')) throw failure('invalid_message');
    return [{ type: 1, components: [{ type: 2, style: 1, label: 'Reply to instructor', custom_id: replyPrefix + questionId }] }];
  }
  if (!pinnedTrainingNotice(job.kind) || job.kind === trainingRequest) return undefined;
  let base;
  try { base = new URL(origin); } catch { throw failure('invalid_message'); }
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' ||
      base.search || base.hash) throw failure('invalid_message');
  return [{ type: 1, components: [{ type: 2, style: 5, label: 'Open Training Center',
    url: base.origin + '/operations-center/training-center/manage?personal=1&briefing=1' }] }];
}

function confirmsButton(message, expected) {
  const button = message.components?.[0]?.components?.[0];
  const control = expected[0].components[0];
  return message.components?.length === 1 && message.components[0].components?.length === 1 &&
    button?.type === 2 && button.style === control.style && button.label === control.label && !button.disabled &&
    (button.customId ?? button.custom_id ?? undefined) === control.custom_id && (button.url ?? undefined) === control.url;
}

function createDiscordNotices(client, db, guild, { origin, trainingQuestions, trainingParent, trainingBridge, ferryPins, ferryPinCleanup,
  dynoAccess = process.env.OC_NOTICE_DYNO_ACCESS, rest = new REST({ version: '10', retries: 0,
  timeout: 8000, rejectOnRateLimit: ['/channels'] }).setToken(client.token) } = {}) {
  const member = () => guild.members.me ?? guild.members.fetchMe();
  const scope = channel => channel?.guildId === guild.id;
  const base = channel => channel.isThread() ? channel.parent : channel;
  const restricted = channel => base(channel)?.permissionsFor(guild.roles.everyone)?.has(Permissions.ViewChannel) === false;
  async function channel(id) {
    const match = await guild.channels.fetch(id, { force: true });
    if (!scope(match) || match.id !== id) throw failure('destination_missing');
    return match;
  }
  async function staffContext() {
    const current = await guild.fetch();
    if (current.id !== guild.id || !snowflake(current.ownerId)) throw failure('permission_changed');
    const [roles, own, owner] = await Promise.all([current.roles.fetch(), current.members.fetchMe({ force: true }),
      current.members.fetch({ user: current.ownerId, force: true })]);
    if (own?.id !== client.user.id || owner?.id !== current.ownerId) throw failure('permission_changed');
    return { roles, own, owner };
  }
  const staffProof = (room, context) => staffAccessProof(room, context.roles, client.user.id, context.owner, dynoAccess);
  async function staffTarget(job, verifyWrite = true) {
    staffJob(job);
    const [room, context] = await Promise.all([channel(job.target.id), staffContext()]);
    const proof = staffProof(room, context);
    if (!staffProofAllows(proof, job.staff.accessRoles) ||
        room.permissionsFor(context.roles.get(guild.id))?.has(Permissions.ViewChannel) !== false) throw failure('permission_changed');
    const permissions = room.permissionsFor(context.own);
    if (!permissions?.has([Permissions.ViewChannel, Permissions.ReadMessageHistory]) ||
        (verifyWrite && !permissions.has([Permissions.SendMessages, Permissions.EmbedLinks]))) throw failure('permission_changed');
    return room;
  }
  async function publicTarget(job, verifyWrite = true, currentMember = null) {
    if (!['post', 'forum'].includes(job.target?.method) || job.pilot != null) throw failure('invalid_message');
    let parent, item;
    try {
      parent = await channel(job.target.id);
      item = job.forumThread ? await channel(job.forumThread) : parent;
    } catch (error) {
      if (!verifyWrite || job.operation !== undefined || job.audience !== 'public' ||
          job.target.method !== 'forum' || !job.forumThread) throw error;
      const code = Number(error?.code);
      const status = Number(error?.status ?? error?.statusCode);
      if (code === 50001 || code === 50013 || status === 403) throw failure('permission_changed');
      if (status !== 404) {
        if (error?.noticeFailure) throw failure('forum_inaccessible');
        throw error; // Preserve rate limits and transient retries.
      }
      if (code !== 10003) throw failure('forum_inaccessible');
      if (!parent) throw failure('destination_missing');
      // A confirmed parent and matching second observation are required to report a missing post.
      throw forumFailure((await inspectDestination(job)).result);
    }
    const kind = kinds.get(item.type);
    if (!kind || (job.forumThread ? parent.type !== ChannelType.GuildForum || item.parentId !== parent.id || kind !== 'thread' :
        (job.target.method === 'forum') !== (kind === 'forum'))) throw failure('destination_missing');
    if (job.audience === 'beta' && !restricted(item)) throw failure('permission_changed');
    const permissions = item.permissionsFor(currentMember ?? await member());
    const need = item.isThread() ? Permissions.SendMessagesInThreads : Permissions.SendMessages;
    if (!permissions?.has([Permissions.ViewChannel, Permissions.ReadMessageHistory]) ||
        (verifyWrite && (!permissions.has([need, Permissions.EmbedLinks]) || item.locked))) throw failure('permission_changed');
    // Sending to an archived Discord thread may reopen it. Never treat a closed
    // topic as missing, and keep read-only reconciliation available.
    if (verifyWrite && item.isThread() && job.operation === undefined &&
        ((job.forumThread && item.type !== ChannelType.PublicThread) || item.archived !== false || item.locked !== false)) {
      throw failure('forum_inaccessible');
    }
    return item;
  }
  async function checkMessageAccess(job, room, payload) {
    const followUp = ['public', 'beta'].includes(job.audience) && room.isThread();
    try {
      let current;
      if (followUp) {
        [current] = await Promise.all([guild.members.fetchMe({ force: true }), guild.roles.fetch()]);
        if (current?.id !== client.user.id) throw failure('permission_changed');
      }
      const references = new Set([...JSON.stringify(payload.embeds).matchAll(/<#([1-9][0-9]{15,19})>/g)].map(match => match[1]));
      if (references.size > 2) throw failure('invalid_message');
      for (const id of references) {
        const reference = await channel(id);
        if (!reference.permissionsFor(current ?? await member())?.has(Permissions.ViewChannel) ||
            (job.audience === 'beta' && !restricted(reference))) throw failure('permission_changed');
      }
      for (const id of payload.allowed_mentions.roles) {
        const role = await guild.roles.fetch(id, { force: true });
        const own = job.audience === 'staff' ? await guild.members.fetchMe({ force: true }) : current ?? await member();
        if (!role || role.managed || id === guild.id || (!role.mentionable && !room.permissionsFor(own)?.has(Permissions.MentionEveryone))) {
          throw failure('permission_changed');
        }
      }
      // The permit and mention checks can take time. Recheck the exact thread
      // and its write permissions last, after any other Discord reads.
      if (followUp) {
        const latest = await publicTarget(job, true, current);
        if (latest.id !== room.id || !latest.isThread()) throw failure('destination_missing');
      }
    } catch (cause) {
      if (followUp) throw new FollowUpReadFailure('Thread follow-up not sent', { cause });
      throw cause;
    }
  }
  // A failed lookup is not proof of a deleted thread. Only classify Unknown Channel
  // at the specific read which failed, after validating the approved parent.
  async function inspectDestination(job) {
    let reading, parent;
    try {
      const { id, method, tag } = job.target;
      const own = await guild.members.fetchMe({ force: true });
      if (own?.id !== client.user.id) return { result: 'check_unavailable' };
      await guild.roles.fetch();
      const access = room => {
        const perms = room.permissionsFor(own);
        if (!perms?.has(Permissions.ViewChannel)) return 'access_denied';
        if (room.isThread()) {
          if (room.locked || room.archived) return 'thread_closed';
          if (room.locked !== false || room.archived !== false) return 'check_unavailable';
        }
        const write = room.isThread() ? Permissions.SendMessagesInThreads : Permissions.SendMessages;
        return perms.has([Permissions.ReadMessageHistory, write, Permissions.EmbedLinks]) ? 'available' : 'permission_missing';
      };
      reading = 'destination_missing';
      parent = await channel(id);
      reading = null;
      if (!kinds.has(parent.type) || (method === 'forum') !== (parent.type === ChannelType.GuildForum)) {
        return { result: 'check_unavailable' };
      }
      const result = access(parent);
      if (result !== 'available' || method !== 'forum') return { result };
      if (tag != null) {
        const choice = parent.availableTags?.find(candidate => candidate.id === tag);
        if (!choice || (choice.moderated && !parent.permissionsFor(own).has(Permissions.ManageThreads))) {
          return { result: 'permission_missing' };
        }
      } else if (parent.flags?.has(ChannelFlags.RequireTag)) return { result: 'permission_missing' };
      const old = job.missingThread ?? job.forumThread;
      if (!old) return { result };
      reading = 'thread_missing';
      const child = await channel(old);
      reading = null;
      if (child.parentId !== id || child.type !== ChannelType.PublicThread) return { result: 'check_unavailable' };
      return { result: access(child) };
    } catch (error) {
      const code = Number(error?.code);
      const status = Number(error?.status ?? error?.statusCode);
      if (code === 50013) return { result: 'permission_missing' };
      if (code === 50001 || status === 403) return { result: 'access_denied' };
      if (reading && code === 10003 && status === 404) return { result: reading, parent };
      return { result: 'check_unavailable' };
    }
  }
  function forumFailure(result) {
    if (result === 'thread_missing' || result === 'destination_missing') return failure(result);
    if (result === 'permission_missing' || result === 'access_denied') return failure('permission_changed');
    return failure('forum_inaccessible');
  }
  async function replacementForum(job) {
    if (!job.replacement || job.reconcile || !recoveryJob(job)) throw failure('invalid_message');
    const { result, parent } = await inspectDestination(job);
    if (result !== 'thread_missing') throw forumFailure(result);
    return parent;
  }
  async function privateThreadPermissions(room, recipient) {
    if (!scope(room) || room.type !== ChannelType.PrivateThread || room.parentId !== trainingParent ||
        (await room.members.fetch({ member: recipient, force: true }))?.id !== recipient) throw failure('thread_missing');
    const own = await guild.members.fetchMe({ force: true });
    if (own?.id !== client.user.id) throw failure('permission_changed');
    const permissions = room.permissionsFor(own);
    if (!permissions?.has([Permissions.ViewChannel, Permissions.ReadMessageHistory])) throw failure('permission_changed');
    return permissions;
  }
  async function trainingThreadAccess(room, recipient, requireInstructorRole) {
    if (room?.locked || room?.archived) throw failure('thread_missing');
    const permissions = await privateThreadPermissions(room, recipient);
    if (!permissions.has([Permissions.SendMessagesInThreads, Permissions.EmbedLinks])) throw failure('permission_changed');
    if (!requireInstructorRole) return;
    const role = await guild.roles.fetch(trainingRequestRole, { force: true });
    if (!await instructorCanRead(guild, room, role, trainingRequestRole) ||
        (!role.mentionable && !permissions.has(Permissions.MentionEveryone))) throw failure('permission_changed');
  }
  async function checkQuestionRoom(room, recipient, beforeSend = false) {
    if (trainingQuestions !== 'true' || room.archived !== false || room.locked !== false) throw failure('thread_missing');
    const roles = [process.env.INSTRUCTOR_PILOT_ROLE_ID, process.env.COMMAND_STAFF_ROLE_ID]
      .filter(role => snowflake(role) && role !== guild.id);
    const trainee = await guild.members.fetch({ user: recipient, force: true, cache: false });
    if (trainee?.id !== recipient || trainee.user?.bot !== false || trainee.partial || trainee.pending ||
        !room.permissionsFor(trainee)?.has([Permissions.ViewChannel, Permissions.ReadMessageHistory])) throw failure('permission_changed');
    const audience = await privateAudience(guild, room, recipient, client.user.id, roles);
    if (!audience) throw failure('permission_changed');
    if (beforeSend) {
      // The individual guild role checks above can take time. Read the room last.
      const latest = await room.members.fetch({ withMember: true, limit: 100 });
      if (latest.size !== audience.size || [...latest.keys()].some(id => !audience.has(id))) {
        throw failure('permission_changed');
      }
    }
    return [...audience.keys()].filter(id => id !== recipient && id !== client.user.id).sort();
  }
  async function authorizeQuestion(job, room, recipient, questionId) {
    const observers = await checkQuestionRoom(room, recipient);
    if (observers.length > 64) throw failure('permission_changed');
    try {
      const permission = await (trainingBridge ?? configuredBridge())('questionAudience', {
        guildId: guild.id, questionId, discordUserId: recipient, observerIds: [...observers],
      });
      if (!allowedQuestionAudience(permission)) throw failure('permission_changed');
    } catch { throw failure('permission_changed'); }
    // Discord membership may change during the signed read. Never extend the approval to a new observer.
    if (await resolveLinkedRecipient(db, guild, job.pilot) !== recipient) throw failure('recipient_unlinked');
    const current = await channel(room.id);
    await trainingThreadAccess(current, recipient, false);
    const latest = await checkQuestionRoom(current, recipient, true);
    if (latest.length !== observers.length || latest.some((id, index) => id !== observers[index])) {
      throw failure('permission_changed');
    }
  }
  async function privateTarget(job) {
    if (directTrainingDM(job.kind) ? !privateDMJob(job) : job.audience === 'individual' &&
        (job.target?.method !== 'dm' || job.target.id != null || job.target.tag != null ||
        job.forumThread != null || job.discordThread != null)) throw failure('invalid_message');
    const recipient = await resolveLinkedRecipient(db, guild, job.pilot);
    if (job.target.method === 'dm' && job.audience === 'individual') {
      if (job.reconcile && recipient !== job.discordTarget) throw failure('recipient_unlinked');
      const dm = await client.users.createDM(recipient);
      verifyDirectChannel(dm, recipient);
      if (directTrainingDM(job.kind) && job.reconcile && dm.id !== job.discordThread) throw failure('recipient_unlinked');
      return { channel: dm, recipient };
    }
    if (job.target.method === 'training' && job.audience === 'training' && snowflake(trainingParent)) {
      const thread = await findTrainingThread(await channel(trainingParent), { pilotId: job.pilot, discordId: recipient },
        pinnedTrainingNotice(job.kind) ? 3 : undefined);
      if (!scope(thread) || thread.archived || thread.type !== ChannelType.PrivateThread) throw failure('thread_missing');
      if (pinnedTrainingNotice(job.kind)) await trainingThreadAccess(thread, recipient, job.kind === trainingRequest);
      if (job.kind === questionKind) await checkQuestionRoom(thread, recipient);
      return { channel: thread, recipient };
    }
    throw failure('thread_missing');
  }
  async function findMessage(room, marker) {
    const messages = await room.messages.fetch({ limit: 35 });
    return messages.find(msg => msg.author.id === client.user.id && msg.embeds.some(embed => embed.footer?.text?.endsWith(marker)));
  }
  async function editTarget(job, edit = job.edit, verifyWrite = true) {
    editJob(job);
    if (edit.pinned !== undefined && ferryPins !== 'true') throw failure('invalid_message');
    if (job.target.method === 'post' && edit.channelId !== job.target.id) throw failure('destination_missing');
    const scoped = { ...job, forumThread: job.target.method === 'forum' ? edit.channelId : null };
    const room = await publicTarget(scoped, verifyWrite);
    if (room.id !== edit.channelId || (job.forumThread && job.forumThread !== edit.channelId) ||
        room.type === ChannelType.GuildForum || (verifyWrite && room.archived)) throw failure('destination_missing');
    return room;
  }
  async function exactMessage(room, job, edit) {
    let message;
    try { message = await room.messages.fetch({ message: edit.messageId, force: true, cache: false }); }
    catch (error) {
      if (Number(error.code) === 10008 || Number(error.status ?? error.statusCode) === 404) throw failure('message_missing');
      throw error;
    }
    if (!message || message.id !== edit.messageId || (message.channelId ?? message.channel_id) !== room.id) throw failure('message_missing');
    if (message.author?.id !== client.user.id || message.webhookId || message.webhook_id) throw failure('message_owner');
    if ((message.attachments?.size ?? message.attachments?.length ?? 0) || message.components?.length) throw failure('message_changed');
    if (observedRevision(message, job.marker) > edit.revision) throw failure('stale_edit');
    return message;
  }
  async function confirmEdit(room, job, edit, payload, reconcile = false) {
    const receipt = { thread: room.id, message: edit.messageId };
    if (edit.pinned === undefined) return receipt;
    const pin = await syncFerryPin({ rest, edit, guildId: guild.id, botId: client.user.id,
      reconcile, cleanupEnabled: ferryPinCleanup === 'true',
      read: async () => {
        const message = await exactMessage(room, job, edit);
        if (!matchesEdit(message, payload)) throw failure('message_changed');
        return message;
      },
      permissions: async () => {
        const [fresh, own] = await Promise.all([editTarget(job, edit), guild.members.fetchMe({ force: true }), guild.roles.fetch()]);
        if (own?.id !== client.user.id) throw failure('permission_changed');
        const rights = fresh.permissionsFor(own);
        if (!rights?.has([Permissions.ViewChannel, Permissions.ReadMessageHistory])) throw failure('permission_changed');
        return rights;
      },
    });
    return { ...receipt, ...pin };
  }
  return {
    async catalog() {
      const own = await member();
      const [channels, active, roles] = await Promise.all([guild.channels.fetch(), guild.channels.fetchActiveThreads(), guild.roles.fetch()]);
      let staff;
      try { staff = await staffContext(); } catch { /* Optional staff observation cannot interrupt the legacy catalog. */ }
      const combined = new Map([...channels, ...active.threads]);
      return [
        ...[...combined.values()].filter(item => item && scope(item) && kinds.has(item.type)).map(item => {
          const kind = kinds.get(item.type);
          const permissions = item.permissionsFor(kind === 'text' && staff ? staff.own : own);
          const write = item.isThread() ? Permissions.SendMessagesInThreads : Permissions.SendMessages;
          const tags = Object.fromEntries((item.availableTags ?? []).filter(tag => !tag.moderated || permissions?.has(Permissions.ManageThreads))
            .slice(0, 20).map(tag => [tag.id, tag.name]));
          return { id: item.id, guild: guild.id, kind, label: item.name, category: base(item)?.parent?.name ?? '',
            restricted: restricted(item), tags, usable: !!permissions?.has([Permissions.ViewChannel, Permissions.ReadMessageHistory, write, Permissions.EmbedLinks]) && !item.locked,
            ...(kind === 'text' && staff ? { staff: staffProof(item, staff) } : {}) };
        }),
        ...[...roles.values()].filter(role => role.id !== guild.id && !role.managed).map(role => ({ id: role.id,
          guild: guild.id, kind: 'role', label: role.name, category: '', restricted: false, tags: {}, usable: true })),
      ].slice(0, 1100);
    },
    async staffCatalog(ids) {
      if (!Array.isArray(ids) || ids.length > 2 || ids.some(id => !snowflake(id)) || new Set(ids).size !== ids.length) throw failure('invalid_message');
      if (!ids.length) return [];
      const context = await staffContext();
      const entries = [];
      for (const id of ids) {
        try {
          const room = await channel(id);
          const permissions = room.permissionsFor(context.own);
          entries.push({ id, guild: guild.id, kind: kinds.get(room.type) ?? 'text', label: room.name, category: room.parent?.name ?? '',
            restricted: restricted(room), tags: {}, usable: room.type === ChannelType.GuildText &&
              !!permissions?.has([Permissions.ViewChannel, Permissions.ReadMessageHistory, Permissions.SendMessages, Permissions.EmbedLinks]),
            staff: staffProof(room, context) });
        } catch (error) {
          if (![403, 404].includes(Number(error.status ?? error.statusCode)) && !error.noticeFailure) throw error;
          entries.push({ id, guild: guild.id, kind: 'text', label: 'Unavailable staff destination', category: '', restricted: false, usable: false, tags: {} });
        }
      }
      return entries;
    },
    async check(job) {
      if (!job.checkOnly || !recoveryJob(job)) throw failure('invalid_message');
      return (await inspectDestination(job)).result;
    },
    async resolve(job) {
      if (directTrainingDM(job.kind) && !privateDMJob(job)) throw failure('invalid_message');
      if (job.checkOnly !== undefined) throw failure('invalid_message');
      if (job.replacement !== undefined || job.missingThread !== undefined) {
        return { channel: await replacementForum(job), recipient: null };
      }
      if (pinnedTrainingNotice(job.kind) && !privateTrainingJob(job)) throw failure('invalid_message');
      if (job.audience === 'staff') return { channel: await staffTarget(job), recipient: null };
      return ['public', 'beta'].includes(job.audience) ? { channel: await publicTarget(job), recipient: null } : privateTarget(job);
    },
    async resolveEdit(job) {
      const room = await editTarget(job);
      await exactMessage(room, job, job.edit);
    },
    async edit(job, permit) {
      editJob(job);
      const edit = permit.edit;
      if (!validEdit(edit) || !sameIntent(job.edit, edit) || edit.messageId !== job.edit.messageId || edit.channelId !== job.edit.channelId ||
          edit.revision < job.edit.revision || (edit.revision === job.edit.revision && edit.digest !== job.edit.digest) ||
          permit.tag !== null) throw failure('invalid_message');
      const payload = editPayload(permit.message, job, edit);
      const room = await editTarget(job, edit);
      const current = await exactMessage(room, job, edit);
      if (matchesEdit(current, payload)) return confirmEdit(room, job, edit, payload);
      // A replay for the same version may confirm its exact bytes, never replace different bytes.
      if (observedRevision(current, job.marker) === edit.revision) throw failure('message_changed');
      const references = new Set([...JSON.stringify(payload.embeds).matchAll(/<#([1-9][0-9]{15,19})>/g)].map(match => match[1]));
      if (references.size > 2) throw failure('invalid_message');
      for (const id of references) {
        if (!(await channel(id)).permissionsFor(await member())?.has(Permissions.ViewChannel)) throw failure('permission_changed');
      }
      let result;
      try { result = await rest.patch(Routes.channelMessage(room.id, edit.messageId), { body: payload }); }
      catch (error) {
        if (Number(error.code) === 10008 || Number(error.status ?? error.statusCode) === 404) throw failure('message_missing');
        throw error;
      }
      if (result?.id !== edit.messageId || result.channel_id !== room.id || result.author?.id !== client.user.id ||
          result.webhook_id || result.attachments?.length || result.components?.length ||
          !matchesEdit(result, payload)) throw new Error('Unconfirmed edit receipt');
      return confirmEdit(room, job, edit, payload);
    },
    async findEdit(job) {
      editJob(job);
      const payload = editPayload(job.expectedMessage, job, job.edit);
      const room = await editTarget(job, job.edit, false);
      const message = await exactMessage(room, job, job.edit);
      if (!matchesEdit(message, payload)) throw failure('message_changed');
      return confirmEdit(room, job, job.edit, payload, true);
    },
    async send(job, destination, permit) {
      if (job.operation !== undefined || job.edit !== undefined || job.kind === 'ferry-status' || job.checkOnly !== undefined) {
        throw failure('invalid_message');
      }
      if (job.replacement !== undefined || job.missingThread !== undefined) {
        const message = permit.message;
        if (!job.replacement || !recoveryJob(job) || permit.state !== 'sending' || destination.channel?.id !== job.target.id ||
            (permit.tag ?? null) !== (job.target.tag ?? null) || message?.content !== '' ||
            message.mentions?.roles?.length !== 0 || message.mentions?.users?.length !== 0 ||
            !hasNoticeMarker(message.embed?.footer?.text, job.marker) ||
            /<@|@everyone|@here/i.test(JSON.stringify(message.embed))) throw failure('invalid_message');
        canonicalEmbed(message.embed);
      }
      if (job.kind === certificateKind && !onlyKeys(permit, ['state', 'tag', 'expiresUtc', 'message'])) {
        throw failure('invalid_message');
      }
      if (directTrainingDM(job.kind) ? !privateDMJob(job) || job.reconcile ||
          permit.state !== 'sending' || permit.tag !== null || !Number.isSafeInteger(permit.expiresUtc)
          : permit.expiresUtc !== undefined) throw failure('invalid_message');
      const pinned = pinnedTrainingNotice(job.kind);
      if (pinned && !privateTrainingJob(job)) throw failure('invalid_message');
      const room = job.audience === 'staff' ? await staffTarget(job) :
        (pinned ? await channel(destination.channel.id) : destination.channel);
      if (job.audience === 'staff' && destination.channel?.id !== room.id) throw failure('destination_missing');
      if (pinned || job.audience === 'individual') {
        if (await resolveLinkedRecipient(db, guild, job.pilot) !== destination.recipient) throw failure('recipient_unlinked');
        if (pinned) await trainingThreadAccess(room, destination.recipient, job.kind === trainingRequest);
        else {
          if (job.target?.method !== 'dm' || permit.tag != null) throw failure('invalid_message');
          verifyDirectChannel(room, destination.recipient);
        }
      }
      const payload = allowedPayload(permit.message, job);
      if (job.kind === questionKind) {
        if (permit.tag !== null || permit.state !== 'sending' || job.reconcile ||
            payload.embeds[0].title !== questionTitle || !payload.embeds[0].description || payload.content ||
            payload.embeds[0].color !== 0x005e9b || payload.embeds[0].footer.text !== job.marker || payload.embeds[0].fields?.length ||
            !onlyKeys(permit.message, ['questionId', 'embed', 'content', 'mentions'])) throw failure('invalid_message');
        canonicalEmbed(payload.embeds[0]);
      } else if (permit.message.questionId !== undefined || payload.embeds[0].title === questionTitle) {
        throw failure('invalid_message');
      }
      const controls = trainingControls(job, origin, permit.message.questionId);
      if (controls) payload.components = controls;
      if ((pinned || job.audience === 'individual') && !hasNoticeMarker(payload.embeds[0].footer.text, job.marker)) {
        throw failure('invalid_message');
      }
      if (payload.allowed_mentions.users.some(id => id !== destination.recipient)) throw failure('recipient_unlinked');
      if (scope(room)) await checkMessageAccess(job, room, payload);
      if (job.target.method === 'forum' && !job.forumThread) {
        const forum = job.replacement ? await replacementForum(job) : room;
        if (permit.tag && !forum.availableTags?.some(tag => tag.id === permit.tag)) throw failure('forum_inaccessible');
        const name = payload.embeds[0].title.replace(/\\/g, '').slice(0, 100).trim() || 'Operations notice';
        const post = await rest.post(Routes.threads(forum.id), { body: { name, message: payload, applied_tags: permit.tag ? [permit.tag] : [] } });
        if (!snowflake(post?.id) || !snowflake(post.message?.id)) throw new Error('Unconfirmed forum receipt');
        if (job.replacement && (post.parent_id !== forum.id || post.id === job.missingThread || post.id === forum.id ||
            post.message.channel_id !== post.id || post.message.author?.id !== client.user.id ||
            post.message.webhook_id || !matchesEdit(post.message, payload))) throw new Error('Unconfirmed replacement receipt');
        return { thread: post.id, message: post.message.id };
      }
      const nonce = createHash('sha256').update(job.marker).digest('hex').slice(0, 25);
      // The last recipient check can wait on Discord. Never send a stale reminder after it.
      if (directTrainingDM(job.kind) && Date.now() >= permit.expiresUtc * 1000) throw failure('invalid_message');
      if (job.kind === questionKind) await authorizeQuestion(job, room, destination.recipient, permit.message.questionId);
      const sent = await rest.post(Routes.channelMessages(room.id), { body: { ...payload, nonce, enforce_nonce: true } });
      if (!snowflake(sent?.id) || sent.channel_id !== room.id) throw new Error('Unconfirmed channel receipt');
      if (['staff', 'individual'].includes(job.audience) && (sent.author?.id !== client.user.id || sent.webhook_id ||
          sent.attachments?.length || sent.components?.length || !matchesEdit(sent, payload))) throw new Error('Unconfirmed private receipt');
      if (controls && (!confirmsButton(sent, controls) || sent.attachments?.length ||
          (job.kind === questionKind && !matchesEdit(sent, payload)))) throw new Error('Unconfirmed training action');
      if (pinned && (sent.author?.id !== client.user.id || sent.webhookId || sent.webhook_id || sent.embeds?.length !== 1 ||
          !hasNoticeMarker(sent.embeds[0].footer?.text, job.marker))) throw new Error('Unconfirmed private training receipt');
      return { thread: room.id, message: sent.id };
    },
    async find(job) {
      if (directTrainingDM(job.kind) && (!privateDMJob(job) || !job.reconcile)) throw failure('invalid_message');
      if (job.checkOnly !== undefined || (job.replacement && (!job.reconcile || !recoveryJob(job)))) throw failure('invalid_message');
      if (pinnedTrainingNotice(job.kind) && !privateTrainingJob(job)) throw failure('invalid_message');
      if (job.audience === 'staff') {
        const room = await staffTarget(job, false);
        const payload = allowedPayload(job.expectedMessage, job);
        const message = await findMessage(room, job.marker);
        if (!message) return null;
        if ((message.channelId ?? message.channel_id) !== room.id || message.webhookId || message.webhook_id ||
            (message.attachments?.size ?? message.attachments?.length ?? 0) || message.components?.length ||
            !matchesEdit(message, payload)) throw failure('message_changed');
        return { thread: room.id, message: message.id };
      }
      if (pinnedTrainingNotice(job.kind)) {
        if (!snowflake(job.discordThread)) throw failure('thread_missing');
        const recipient = await resolveLinkedRecipient(db, guild, job.pilot);
        if (recipient !== job.discordTarget) throw failure('recipient_unlinked');
        const room = await channel(job.discordThread);
        await privateThreadPermissions(room, recipient);
        if (job.kind === questionKind) await checkQuestionRoom(room, recipient);
        const messages = await room.messages.fetch({ limit: 35 });
        const matches = messages.filter(candidate => snowflake(candidate.id) &&
          (candidate.channelId ?? candidate.channel_id) === room.id && candidate.author?.id === client.user.id &&
          !candidate.webhookId && !candidate.webhook_id && candidate.embeds?.length === 1 &&
          hasNoticeMarker(candidate.embeds[0].footer?.text, job.marker));
        const message = matches.size === 1 ? matches.first() : null;
        if (message && job.kind === questionKind && (message.content || message.attachments?.size ||
            message.embeds[0].title !== questionTitle || !confirmsButton(message, trainingControls(job, origin, job.questionId)))) {
          throw failure('message_changed');
        }
        return message && { thread: room.id, message: message.id };
      }
      const target = ['public', 'beta'].includes(job.audience) ? { channel: await publicTarget(job, false) } : await privateTarget(job);
      if (target.recipient && target.recipient !== job.discordTarget) throw failure('recipient_unlinked');
      const room = target.channel;
      if (job.audience === 'individual') {
        const messages = await room.messages.fetch({ limit: 35, cache: false });
        const matches = messages.filter(message => snowflake(message.id) &&
          (message.channelId ?? message.channel_id) === room.id && message.author?.id === client.user.id &&
          !message.webhookId && !message.webhook_id && message.embeds?.length === 1 &&
          matchesPrivateNotice(message, job));
        return matches.size === 1 ? { thread: room.id, message: matches.first().id } : null;
      }
      if (job.target.method !== 'forum' || job.forumThread) {
        const message = await findMessage(room, job.marker);
        return message && { thread: room.id, message: message.id };
      }
      const [active, archived] = await Promise.all([room.threads.fetchActive(), room.threads.fetchArchived({ type: 'public', limit: 25 })]);
      const posts = new Map([...active.threads, ...archived.threads]);
      let replacement;
      for (const post of [...posts.values()].filter(thread => thread.parentId === room.id && thread.ownerId === client.user.id).slice(0, 30)) {
        // An old cached marker cannot confirm a replacement whose starter was edited or removed.
        const starter = await post.fetchStarterMessage(job.replacement ? { force: true, cache: false } : undefined).catch(() => null);
        if (job.replacement) {
          if (!scope(post) || post.type !== ChannelType.PublicThread || post.id === job.missingThread || post.id === room.id || !snowflake(post.id) ||
              !snowflake(starter?.id) || starter.channelId !== post.id || starter.author?.id !== client.user.id ||
              starter.webhookId || starter.webhook_id || starter.content || starter.embeds?.length !== 1 ||
              !hasNoticeMarker(starter.embeds[0].footer?.text, job.marker)) continue;
          if (replacement) return null;
          replacement = { thread: post.id, message: starter.id };
          continue;
        }
        if (starter?.author.id === client.user.id && starter.embeds.some(embed => embed.footer?.text?.endsWith(job.marker))) {
          return { thread: post.id, message: starter.id };
        }
      }
      return replacement ?? null;
    },
  };
}

// A group workshop can fill several leases at the same instant. Fetch the next five
// promptly only after successful receipts. A slow, paused or uncertain batch keeps
// the existing poll delay. Individual retries remain entirely under Crew Center control.
async function dispatchBatch(bridge, discord, deliveries) {
  const started = Date.now();
  let drain = deliveries.length === 5 && deliveries.some(item => item?.kind === appointmentKind);
  for (const delivery of deliveries) {
    try {
      const receipt = await dispatchNotice(bridge, discord, delivery);
      if (receipt?.state !== 'delivered') drain = false;
    } catch {
      // Keep the lease for Crew Center recovery. Never repeat an ambiguous send here.
      drain = false;
    }
  }
  // Five begin/receipt pairs plus one lease. A five-second floor leaves capacity
  // on the shared 180 requests/minute service route for catalog and recovery calls.
  return drain && Date.now() - started < 30000 ? 5000 : 30000;
}

function startOperationsNotices(client, db, settings) {
  if (settings.enabled !== 'true') return () => {};
  const bridge = createNoticeBridge(settings);
  if (!bridge) return () => {};
  let stopped = false;
  let timer;
  let catalogAt = 0;
  let discord;
  const poll = async () => {
    let delay = 30000;
    try {
      if (!client.isReady()) return;
      discord ??= createDiscordNotices(client, db, await client.guilds.fetch(settings.guild), settings);
      if (Date.now() >= catalogAt) {
        catalogAt = Date.now() + 5 * 60000;
        const catalog = await discord.catalog();
        for (let index = 0; index < catalog.length; index += 150) await bridge('catalog', { entries: catalog.slice(index, index + 150) });
        catalogAt = Date.now() + 30 * 60000;
      }
      const response = await leaseNotices(bridge);
      if (!Array.isArray(response?.deliveries) || response.deliveries.length > 5) return;
      if (response.staffTargets !== undefined) {
        try {
          const entries = await discord.staffCatalog(response.staffTargets);
          if (entries.length) await bridge('catalog', { entries });
        } catch { /* A missing fresh staff observation holds that route; ordinary leases still run. */ }
      }
      delay = await dispatchBatch(bridge, discord, response.deliveries);
    } catch { /* The Crew Center monitor retains delivery state. Never log raw transport objects. */ }
    finally { if (!stopped) timer = setTimeout(poll, delay).unref(); }
  };
  timer = setTimeout(poll, 2500).unref();
  return () => { stopped = true; clearTimeout(timer); };
}

module.exports = { createNoticeBridge, leaseNotices, dispatchNotice, dispatchBatch, createDiscordNotices, startOperationsNotices, classify,
  staffAccessProof, staffProofAllows };
